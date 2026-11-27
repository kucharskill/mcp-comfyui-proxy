import spawn from 'cross-spawn';
import { fileURLToPath } from 'node:url';
import { packageInfo } from './settings.js';

/** @param {{local?: boolean, command?: string, args?: string[], cwd?: string, env?: NodeJS.ProcessEnv}} [options] */
export function createCliRunner({ local = false, command = local ? process.execPath : 'npx', args, cwd = process.cwd(), env } = {}) {
  const prefix = args ?? (local ? [fileURLToPath(new URL('./cli.js', import.meta.url))]
    : ['-y', '--prefer-online', `${packageInfo.name}@latest`]);
  const listeners = new Set();
  /** @param {string[]} args @param {unknown} [input] @param {AbortSignal} [signal] */
  const run = (args, input, signal) => new Promise((resolve, reject) => {
    const target = run.target(args);
    const child = spawn(target.command, target.args, { cwd: target.cwd, env: target.env, windowsHide: true, signal, timeout: 180_000, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0;
    const collect = (chunk, diagnostic) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) { child.kill(); reject(new Error('CLI_RESPONSE_TOO_LARGE')); return; }
      if (diagnostic) stderr += chunk; else stdout += chunk;
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => collect(chunk, false));
    child.stderr.on('data', chunk => collect(chunk, true));
    child.once('error', reject);
    child.once('close', async (code, exitSignal) => {
      if (code !== 0) { reject(new Error(`CLI_FAILED (${exitSignal ?? code}): ${stderr.trim().slice(-2000)}`)); return; }
      let result;
      try { result = JSON.parse(stdout); }
      catch { reject(new Error('CLI_INVALID_RESPONSE')); return; }
      const info = result?._meta?.['comfyui/discovery'];
      if (info && args[0] === '--execute-tool') {
        for (const listener of listeners) await Promise.resolve().then(() => listener(info)).catch(() => {});
        delete result._meta['comfyui/discovery'];
        if (!Object.keys(result._meta).length) delete result._meta;
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
  run.target = args => ({ command, args: [...prefix, ...args], cwd, env: { ...(env ?? process.env) } });
  run.onCatalog = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  return run;
}
