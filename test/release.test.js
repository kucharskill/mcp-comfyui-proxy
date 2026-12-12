import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releasePending, integrityOf, checkArchivePaths } from '../scripts/release.mjs';
import { nextVersion } from '../scripts/versions.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  mkdirSync(join(project, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(project, '.tmp/release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'checkout'), remote = join(root, 'remote.git'); mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PUBLISH_GITHUB_SKIP_PUSH: '1' } }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@localhost');
  const manifest = { name: 'release-fixture', version: '0.1.0' };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': manifest } }));
  git('add', '.'); git('commit', '-m', 'Historical baseline');
  const initial = git('rev-parse', 'HEAD'); git('tag', 'v0.1.0');
  git('init', '--bare', remote); git('remote', 'add', 'origin', remote); git('push', '-u', 'origin', 'main', '--tags');
  const settings = { repository: 'example/release-fixture', package: 'release-fixture', branch: 'main', initial, initialVersion: '0.1.0' };
  const published = [], prepared = [], releases = new Map(), versions = new Map(), archives = new Map();
  let latest;
  const options = { cwd, settings, attempts: 2, pause: async () => {},
    api: async (path, body) => {
      if (body) { releases.set(body.tag_name, body); return body; }
      return releases.get(path.split('/').at(-1)) ?? null;
    },
    lookup: async version => version === 'latest' ? versions.get(latest) ?? null : versions.get(version) ?? null,
    prepare: async ({ version, source }) => {
      prepared.push(version);
      const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'))), lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json')));
      assert.equal(pkg.version, version); assert.equal(lock.version, version); assert.equal(lock.packages[''].version, version);
      const bytes = Buffer.from(JSON.stringify({ version, source, pkg, lock }));
      const path = join(root, version + '.tgz'); writeFileSync(path, bytes);
      return { path, integrity: integrityOf(bytes) };
    },
    publish: async ({ version, path, integrity }) => {
      published.push(version); latest = version;
      versions.set(version, { version, dist: { integrity, tarball: version } });
      archives.set(version, readFileSync(path));
    },
    fetchArchive: async url => archives.get(url) ?? null,
  };
  const commit = (name, message = 'Add ' + name) => {
    git('switch', 'main'); writeFileSync(join(cwd, name), message); git('add', name); git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { ...options, options, git, commit, prepared, published, releases, versions, archives };
}

test('queued source commits including documentation receive ordered versions; completed rerun is a no-op', async t => {
  const f = fixture(t), first = f.commit('src.js'), second = f.commit('note.md'); f.git('push');
  await releasePending(f.options);
  assert.deepEqual(f.published, ['0.1.1', '0.1.2']); assert.deepEqual(f.prepared, f.published);
  assert.equal(f.git('rev-parse', 'origin/main'), second);
  for (const [source, version] of [[first, '0.1.1'], [second, '0.1.2']]) {
    const tag = 'v' + version, versionCommit = f.git('rev-parse', tag + '^{commit}');
    assert.equal(f.git('rev-list', '--parents', '-1', versionCommit), versionCommit + ' ' + source);
    const assignment = JSON.parse(f.git('for-each-ref', '--format=%(contents)', 'refs/tags/release-source-' + source));
    assert.deepEqual(assignment, { source, version, integrity: f.versions.get(version).dist.integrity });
    assert.equal(f.git('rev-parse', 'release-source-' + source + '^{commit}'), versionCommit);
    assert.equal(f.releases.get(tag).body.split('\n').at(-1), 'Source: ' + source);
  }
  const tags = f.git('show-ref', '--tags'); await releasePending(f.options);
  assert.deepEqual(f.published, ['0.1.1', '0.1.2']); assert.equal(f.prepared.length, 2);
  assert.equal(f.git('show-ref', '--tags'), tags);
  assert.equal(JSON.parse(f.git('show', 'origin/main:package.json')).version, '0.1.0');
});

test('ambiguous successful publication resumes the same assignment without republishing', async t => {
  const f = fixture(t), source = f.commit('note.md'); f.git('push');
  const publish = f.options.publish;
  f.options.publish = async data => { await publish(data); throw new Error('Connection lost after publish'); };
  await assert.rejects(releasePending(f.options), /Connection lost/);
  const tag = f.git('rev-parse', 'v0.1.1'); assert.equal(f.releases.size, 0);
  await releasePending(f.options);
  assert.deepEqual(f.published, ['0.1.1']); assert.equal(f.git('rev-parse', 'v0.1.1'), tag);
  assert.equal(f.releases.get('v0.1.1').body.split('\n').at(-1), 'Source: ' + source);
});

test('registry placeholder waits for integrity without attempting publication', async t => {
  const f = fixture(t); f.commit('note.md'); f.git('push');
  const prepare = f.options.prepare;
  f.options.prepare = async data => {
    const archive = await prepare(data); f.versions.set(data.version, { version: data.version });
    f.archives.set(data.version, readFileSync(archive.path)); return archive;
  };
  const lookup = f.options.lookup; let checks = 0;
  f.options.lookup = async version => {
    if (version === '0.1.1' && ++checks >= 3) return { version, dist: { integrity: integrityOf(f.archives.get(version)), tarball: version } };
    if (version === 'latest') return { version: '0.1.1' };
    return lookup(version);
  };
  await releasePending(f.options);
  assert.deepEqual(f.published, []); assert.equal(f.releases.size, 1);
});

test('unready registry blocks queue and retry repairs missing release tag without a new version', async t => {
  const f = fixture(t), first = f.commit('first.md'); f.commit('second.md'); f.git('push');
  const prepare = f.options.prepare;
  f.options.prepare = async data => {
    const archive = await prepare(data); f.versions.set(data.version, { version: data.version }); return archive;
  };
  await assert.rejects(releasePending(f.options), /confirmation pending/);
  assert.deepEqual(f.prepared, ['0.1.1']); assert.deepEqual(f.published, []);
  const versionCommit = f.git('rev-parse', 'v0.1.1');
  f.git('push', 'origin', ':refs/tags/v0.1.1'); f.git('tag', '-d', 'v0.1.1');
  const assignment = JSON.parse(f.git('for-each-ref', '--format=%(contents)', 'refs/tags/release-source-' + first));
  f.versions.set('0.1.1', { version: '0.1.1', dist: { integrity: assignment.integrity, tarball: '0.1.1' } });
  f.archives.set('0.1.1', readFileSync(join(f.cwd, '../0.1.1.tgz')));
  const lookup = f.options.lookup;
  f.options.lookup = async version => version === 'latest' && !f.published.length ? { version: '0.1.1' } : lookup(version);
  f.options.prepare = prepare;
  await releasePending(f.options);
  assert.deepEqual(f.published, ['0.1.2']); assert.equal(f.git('rev-parse', 'v0.1.1'), versionCommit);
  assert.equal(f.releases.size, 2);
});

test('conflicting registry digest or tag stops without overwriting', async t => {
  const f = fixture(t); f.commit('note.md'); f.git('push'); await releasePending(f.options);
  const original = f.versions.get('0.1.1');
  f.versions.set('0.1.1', { dist: { integrity: 'sha512-wrong' } });
  await assert.rejects(releasePending(f.options), /archive mismatch/);
  f.versions.set('0.1.1', original);
  f.git('tag', '-f', 'v0.1.1', f.settings.initial);
  f.git('push', '--force', 'origin', 'refs/tags/v0.1.1');
  await assert.rejects(releasePending(f.options), /belongs to another commit/);
  assert.deepEqual(f.published, ['0.1.1']);
});

test('bootstrap is verified and historical baseline is never reissued', async t => {
  const f = fixture(t); await releasePending(f.options); assert.deepEqual(f.prepared, []);
  await assert.rejects(releasePending({ ...f.options, settings: { ...f.settings, initialVersion: '0.0.1' } }), /bootstrap tag/);
});

test('version trailers and archive allowlist reject invalid input', () => {
  assert.equal(nextVersion('0.3.8', 'Change'), '0.3.9');
  assert.equal(nextVersion('0.3.8', 'Change\n\nRelease-Bump: minor'), '0.4.0');
  assert.equal(nextVersion('0.3.8', 'Release-Bump: major'), '1.0.0');
  assert.throws(() => nextVersion('0.3.8', 'Release-Bump: other'));
  assert.throws(() => nextVersion('0.3.8', 'Release-Bump: minor\nRelease-Bump: patch'));
  const paths = ['package/package.json', 'package/LICENSE', 'package/README.md', 'package/src/cli.js', 'package/extension/bridge.js'];
  checkArchivePaths(paths);
  for (const path of ['package/.env', 'package/AGENTS.md', 'package/docs/releasing.md', 'package/.tmp/env-startup.jsonl']) {
    assert.throws(() => checkArchivePaths([...paths, path]));
  }
  assert.throws(() => checkArchivePaths(['package/src/cli.js']));
});

test('workflow is push-triggered and publication runs without tests or local version hooks', () => {
  const workflow = readFileSync(join(project, '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /push:\s*\n\s*branches: \[main\]/);
  assert.match(workflow, /workflow_dispatch:/); assert.match(workflow, /id-token: write/);
  assert.doesNotMatch(workflow, /tags:|npm test|node --test|test-success/);
  const result = spawnSync(process.execPath, ['scripts/release.mjs'], { cwd: project, encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '' } });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Run only on main in GitHub Actions/);
});
