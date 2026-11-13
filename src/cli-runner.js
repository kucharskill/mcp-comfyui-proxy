import spawn from 'cross-spawn';
import { fileURLToPath } from 'node:url';
import { packageInfo } from './settings.js';

/** @param {{local?: boolean}} [options] */
export function createCliRunner({ local = false } = {}) {
  const command = local ? process.execPath : 'npx';
  const prefix = local ? [fileURLToPath(new URL('./cli.js', import.meta.url))]
    : ['-y', '--prefer-online', `${packageInfo.name}@latest`];
  /** @param {string[]} args @param {unknown} [input] @param {AbortSignal} [signal] */
  return (args, input, signal) => new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args], { windowsHide: true, signal, timeout: 180_000, stdio: ['pipe', 'pipe', 'pipe'] });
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
    child.once('close', (code, exitSignal) => {
      if (code !== 0) { reject(new Error(`CLI_FAILED (${exitSignal ?? code}): ${stderr.trim().slice(-2000)}`)); return; }
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error('CLI_INVALID_RESPONSE')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}
