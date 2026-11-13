import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/publish-commit.js', import.meta.url));

test('publication hooks version and push commits without running tests; failed publication preserves the local commit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'comfy-publish-hooks-'));
  const repo = join(root, 'checkout'), remote = join(root, 'remote.git');
  await mkdir(repo);
  t.after(async () => {
    assert(resolve(root).startsWith(resolve(tmpdir()) + sep));
    await rm(root, { recursive: true, force: true });
  });
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  git('init'); git('config', 'user.name', 'Hook Fixture'); git('config', 'user.email', 'fixture@localhost');
  const pkg = { name: 'hook-fixture', version: '0.1.0', private: true, license: 'MIT', repository: 'https://github.com/example/hook-fixture',
    files: ['src/'], scripts: { test: 'node -e "process.exit(98)"', preversion: 'node -e "process.exit(99)"' } };
  await mkdir(join(repo, '.github', 'workflows'), { recursive: true });
  await mkdir(join(repo, '.githooks'));
  await writeFile(join(repo, 'LICENSE'), 'Synthetic license fixture');
  await writeFile(join(repo, '.github', 'workflows', 'release.yml'), '# Synthetic workflow fixture\n');
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  git('add', '.'); git('-c', 'core.hooksPath=.disabled-hooks', 'commit', '-m', 'Initial fixture');
  for (const [name, mode] of [['pre-commit', 'prepare'], ['post-commit', 'publish']]) {
    await writeFile(join(repo, '.githooks', name), `#!/bin/sh\nexec node "${script.replaceAll('\\', '/')}" ${mode}\n`, { mode: 0o755 });
  }
  git('config', 'core.hooksPath', '.githooks');
  await writeFile(join(repo, 'note.md'), 'First local note\n');
  git('add', 'note.md'); git('commit', '-m', 'Private local note');
  assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '0.1.0');

  git('init', '--bare', remote); git('remote', 'add', 'origin', remote);
  pkg.private = false;
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  git('add', 'package.json'); git('commit', '-m', 'Enable fixture publication');
  assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '0.1.1');
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/tags/v0.1.1'), git('rev-parse', 'HEAD'));

  await writeFile(join(repo, 'note.md'), 'Second local note\n');
  git('add', 'note.md'); git('commit', '-m', 'Publish another note');
  assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '0.1.2');
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/tags/v0.1.2'), git('rev-parse', 'HEAD'));

  git('remote', 'set-url', 'origin', join(root, 'missing.git'));
  await writeFile(join(repo, 'note.md'), 'Note with unavailable remote\n');
  git('add', 'note.md'); git('commit', '-m', 'Retain local commit on push failure');
  assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '0.1.3');
  assert.equal(git('rev-parse', 'refs/tags/v0.1.3'), git('rev-parse', 'HEAD'));
  git('remote', 'set-url', 'origin', remote);
  const retry = spawnSync(process.execPath, [script, 'publish'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/tags/v0.1.3'), git('rev-parse', 'HEAD'));

});
