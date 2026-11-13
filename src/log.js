import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

/** @typedef {(event: string, data?: Record<string, unknown>) => void} LogEvent */

/** @param {string} id */
export function sessionLogPath(id) {
  if (!/^[a-f0-9]{8}$/.test(id)) throw new Error('INVALID_SESSION_ID');
  return join(tmpdir(), 'comfyui-mcp', `${id}.jsonl`);
}

/** @param {string} id */
export async function createSessionLog(id) {
  const path = sessionLogPath(id);
  await mkdir(join(tmpdir(), 'comfyui-mcp'), { recursive: true });
  const file = await open(path, 'wx');
  const stream = file.createWriteStream();
  let failed = false;
  stream.on('error', () => { failed = true; });
  /** @type {LogEvent} */
  const write = (event, data = {}) => {
    if (!failed && !stream.writableEnded) stream.write(JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');
  };
  return {
    path, write,
    flush: async () => {
      if (failed) throw new Error('LOG_WRITE_FAILED');
      await new Promise((resolve, reject) => stream.write('', error => error ? reject(new Error('LOG_WRITE_FAILED')) : resolve()));
    },
    close: async () => { stream.end(); await finished(stream).catch(() => {}); },
  };
}

// Values of query parameters may contain credentials; only their names are useful here.
/** @param {string} input */
export function describeUrl(input) {
  const url = new URL(input, 'http://local');
  return { path: url.pathname, query_keys: [...new Set(url.searchParams.keys())] };
}
