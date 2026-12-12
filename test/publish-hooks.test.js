import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));

test('installed push-only hook sends commits without versions, tags or lifecycle scripts', async t => {
  let hook;
  try { hook = await readFile(join(project, '.git/hooks/post-commit'), 'utf8'); }
  catch { return t.skip('Local common hook is not installed in this checkout.'); }
  if (!hook.includes('# publish-github autopush v1')) return t.skip('Checkout uses another local hook.');
  const parent = join(project, '.tmp'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'push-hook-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'checkout'), remote = join(root, 'remote.git'); await mkdir(repo);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PUBLISH_GITHUB_SKIP_PUSH: '' } });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@localhost');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ version: '0.1.0', scripts: {
    test: 'node -e "process.exit(98)"', preversion: 'node -e "process.exit(99)"',
  } }));
  git('add', '.'); git('commit', '-m', 'Initial fixture');
  git('init', '--bare', remote); git('remote', 'add', 'origin', remote); git('push', '-u', 'origin', 'main');
  await writeFile(join(repo, '.git/hooks/post-commit'), hook, { mode: 0o755 });
  git('config', 'publishGithub.autopush', 'true');
  for (const name of ['src.js', 'note.md']) {
    await writeFile(join(repo, name), 'fixture\n'); git('add', name); git('commit', '-m', 'Add ' + name);
    assert.equal(git('--git-dir=' + remote, 'rev-parse', 'main'), git('rev-parse', 'HEAD'));
    assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '0.1.0');
    assert.equal(git('tag', '--list'), '');
  }
  const previous = git('rev-parse', 'HEAD');
  git('remote', 'set-url', 'origin', join(root, 'missing.git'));
  await writeFile(join(repo, 'note.md'), 'retained locally\n'); git('add', 'note.md');
  git('commit', '-m', 'Retain commit on failed push');
  assert.notEqual(git('rev-parse', 'HEAD'), previous);
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'main'), previous);
  git('remote', 'set-url', 'origin', remote); git('push');
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'main'), git('rev-parse', 'HEAD'));
  assert.equal(git('tag', '--list'), '');
});
