import { existsSync, readFileSync } from 'node:fs';
import spawn from 'cross-spawn';

function run(command, args, capture = false) {
  const result = spawn.sync(command, args, { encoding: 'utf8', windowsHide: true, stdio: capture ? 'pipe' : 'inherit' });
  if (result.error || result.status !== 0) throw new Error(result.error?.message ?? `${command} failed (${result.status})`);
  return result.stdout?.trim();
}

function ready(pkg) {
  return pkg.private !== true && pkg.license && pkg.repository && Array.isArray(pkg.files)
    && existsSync('LICENSE') && existsSync('.github/workflows/release.yml')
    && spawn.sync('git', ['remote', 'get-url', 'origin'], { stdio: 'ignore' }).status === 0;
}

try {
  const mode = process.argv[2];
  if (!['prepare', 'publish'].includes(mode)) throw new Error('Usage: node scripts/publish-commit.js prepare|publish');
  const pkg = mode === 'prepare' ? JSON.parse(readFileSync('package.json', 'utf8'))
    : JSON.parse(run('git', ['show', 'HEAD:package.json'], true));
  if (!ready(pkg)) {
    if (mode === 'publish') console.error('Auto-publication is configured but awaits initial package/license/origin setup. Local commit retained.');
  } else if (mode === 'prepare') {
    // Only version metadata changes here. Testing is a separate local work policy.
    if (run('git', ['diff', '--name-only', '--', 'package.json', 'package-lock.json'], true)) {
      throw new Error('Stage package metadata before committing; automatic versioning will not stage unrelated edits.');
    }
    const previous = JSON.parse(run('git', ['show', 'HEAD:package.json'], true));
    if (pkg.version === previous.version) run('npm', ['version', 'patch', '--no-git-tag-version', '--ignore-scripts']);
    run('git', ['add', 'package.json', ...(existsSync('package-lock.json') ? ['package-lock.json'] : [])]);
  } else {
    if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('Automatic latest releases require a stable npm version.');
    run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], true);
    const tag = `v${pkg.version}`, head = run('git', ['rev-parse', 'HEAD'], true);
    const existing = spawn.sync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { encoding: 'utf8' });
    if (existing.status === 0 && existing.stdout.trim() !== head) throw new Error(`Tag ${tag} already belongs to another commit. Assign a new package version.`);
    if (existing.status !== 0) run('git', ['tag', tag, head]);
    run('git', ['push', '--atomic', '--set-upstream', 'origin', 'HEAD', `refs/tags/${tag}`]);
    console.error(`Pushed ${tag}. GitHub Actions will publish npm and the GitHub Release; check the workflow result.`);
  }
} catch (error) {
  console.error(`Automatic publication: ${error.message}. A completed local commit is never rolled back.`);
  process.exitCode = 1;
}
