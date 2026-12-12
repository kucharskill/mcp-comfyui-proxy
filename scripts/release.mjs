import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { nextVersion } from './versions.mjs';

export const config = {
  repository: 'kucharskill/mcp-comfyui-proxy', package: 'mcp-comfyui-proxy', branch: 'main',
  initial: '00d04ed78e04d6406b71367991a10258fca7e1a1', initialVersion: '0.3.8',
};
export const integrityOf = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
export function checkArchivePaths(paths) {
  const allowed = /^package\/(?:src\/[^/]+\.js|extension\/[^/]+\.js|README\.md|LICENSE|package\.json)$/;
  if (paths.some(path => !allowed.test(path)) || !['package/package.json', 'package/LICENSE', 'package/README.md'].every(path => paths.includes(path))) {
    throw new Error('Unexpected or incomplete npm archive contents.');
  }
}
const run = (command, args, cwd, inherit = false) => execFileSync(command, args, {
  cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', windowsHide: true,
})?.trim();
const json = file => JSON.parse(readFileSync(file, 'utf8'));

async function github(path, body) {
  const response = await fetch('https://api.github.com/repos/' + config.repository + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 404 && body === undefined) return null;
  if (!response.ok) throw new Error('GitHub request failed: ' + response.status);
  return response.json();
}
async function registry(version) {
  const response = await fetch(`https://registry.npmjs.org/${config.package}/${version}?release_check=${Date.now()}`, { headers: { 'cache-control': 'no-cache' } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Registry check failed: ' + response.status);
  return response.json();
}
async function download(url) {
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Archive download failed: ' + response.status);
  return Buffer.from(await response.arrayBuffer());
}
export async function prepareArchive({ cwd, version, settings }) {
  const manifest = json(join(cwd, 'package.json'));
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
  if (manifest.name !== settings.package || manifest.version !== version || manifest.private === true || !manifest.license
    || repository?.replace(/^git\+/, '').replace(/\.git$/, '') !== 'https://github.com/' + settings.repository) {
    throw new Error('Package metadata does not match the authorized release.');
  }
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd, true);
  const directory = join(cwd, '.tmp', 'releases'); mkdirSync(directory, { recursive: true });
  const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], cwd));
  const info = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const path = join(directory, info.filename);
  const entries = run('tar', ['-tzf', path], cwd).split(/\r?\n/);
  checkArchivePaths(entries);
  if (JSON.stringify([...entries].sort()) !== JSON.stringify(info.files.map(file => 'package/' + file.path).sort())) throw new Error('Archive listing mismatch.');
  const integrity = integrityOf(readFileSync(path));
  if (integrity !== info.integrity) throw new Error('Archive integrity mismatch.');
  return { path, integrity };
}
async function publishArchive({ path, cwd }) {
  run('npm', ['publish', path, '--ignore-scripts', '--access', 'public', '--tag', 'latest', '--provenance'], cwd, true);
}

export async function releasePending({ cwd = process.cwd(), settings = config, api = github, lookup = registry,
  prepare = prepareArchive, publish = publishArchive, fetchArchive = download, pause = wait, attempts = 60 } = {}) {
  const git = (...args) => run('git', args, cwd);
  const tagCommit = name => git('tag', '--list', name) ? git('rev-parse', 'refs/tags/' + name + '^{commit}') : null;
  git('fetch', 'origin', `refs/heads/${settings.branch}:refs/remotes/origin/${settings.branch}`, '--tags');
  git('merge-base', '--is-ancestor', settings.initial, 'origin/' + settings.branch);
  if (tagCommit('v' + settings.initialVersion) !== settings.initial) throw new Error('Invalid bootstrap tag.');
  const baseline = JSON.parse(git('show', settings.initial + ':package.json'));
  if (baseline.version !== settings.initialVersion || baseline.name !== settings.package) throw new Error('Invalid bootstrap package.');
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  const pending = git('rev-list', '--reverse', '--topo-order', settings.initial + '..origin/' + settings.branch).split('\n').filter(Boolean);
  let previous = settings.initialVersion;
  for (const source of pending) {
    const marker = 'release-source-' + source, assigned = tagCommit(marker);
    const version = nextVersion(previous, git('log', '-1', '--format=%B', source)), tag = 'v' + version;
    previous = version;
    let assignment, existingRelease;
    if (assigned) {
      assignment = JSON.parse(git('for-each-ref', '--format=%(contents)', 'refs/tags/' + marker));
      if (assignment.source !== source || assignment.version !== version || !/^sha512-[A-Za-z0-9+/=]+$/.test(assignment.integrity)
        || git('rev-list', '--parents', '-1', assigned) !== assigned + ' ' + source
        || JSON.parse(git('show', assigned + ':package.json')).version !== version) throw new Error('Inconsistent release assignment.');
      if (tagCommit(tag) && tagCommit(tag) !== assigned) throw new Error('Release tag belongs to another commit.');
      const current = await lookup(version);
      if (current?.dist?.integrity && current.dist.integrity !== assignment.integrity) throw new Error('Published archive mismatch.');
      existingRelease = await api('/releases/tags/' + tag);
      if (existingRelease && current?.dist?.integrity === assignment.integrity && tagCommit(tag)) continue;
    } else if (tagCommit(tag)) throw new Error('Version already assigned: ' + tag);

    git('switch', '--detach', assigned ?? source);
    if (!assigned) {
      const manifestPath = join(cwd, 'package.json'), lockPath = join(cwd, 'package-lock.json');
      const manifest = json(manifestPath), lock = json(lockPath);
      if (manifest.name !== settings.package || lock.name !== settings.package || !lock.packages?.['']) throw new Error('Wrong package identity.');
      manifest.version = version; lock.version = version; lock.packages[''].version = version;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
      git('add', 'package.json', 'package-lock.json');
      git('-c', 'core.hooksPath=.disabled-release-hooks', 'commit', '-m', 'Release ' + tag + ' from ' + source);
    }
    const archive = await prepare({ cwd, version, source, settings });
    if (assigned && archive.integrity !== assignment.integrity) throw new Error('Rebuilt archive mismatch.');
    if (!assigned) {
      assignment = { source, version, integrity: archive.integrity };
      git('tag', '-a', marker, '-m', JSON.stringify(assignment));
    }
    if (!tagCommit(tag)) git('tag', tag, assigned ?? git('rev-parse', 'HEAD'));
    git('push', '--atomic', 'origin', 'refs/tags/' + marker, 'refs/tags/' + tag);
    const registered = await lookup(version);
    if (registered?.dist?.integrity && registered.dist.integrity !== archive.integrity) throw new Error('Published archive mismatch.');
    if (registered === null) await publish({ ...archive, cwd, version, source });
    let confirmed = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const current = await lookup(version);
      if (current?.dist?.integrity && current.dist.integrity !== archive.integrity) throw new Error('Published archive mismatch.');
      if (current?.dist?.integrity === archive.integrity && (await lookup('latest'))?.version === version) {
        const bytes = await fetchArchive(current.dist.tarball);
        if (bytes && integrityOf(bytes) === archive.integrity) { confirmed = true; break; }
        if (bytes) throw new Error('Downloaded archive mismatch.');
      }
      await pause(10_000);
    }
    if (!confirmed) throw new Error('Registry confirmation pending for ' + version);
    if (!existingRelease) await api('/releases', { tag_name: tag, name: tag,
      body: git('log', '-1', '--format=%s', source) + '\n\nSource: ' + source });
    console.log('Released ' + source + ' as ' + tag);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== config.repository
    || process.env.GITHUB_REF !== 'refs/heads/main' || !process.env.GH_TOKEN) throw new Error('Run only on main in GitHub Actions.');
  await releasePending();
}
