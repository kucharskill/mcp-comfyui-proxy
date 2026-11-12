import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

export function sessionLogPath(id: string) {
  if (!/^[a-f0-9]{8}$/.test(id)) throw new Error('INVALID_SESSION_ID');
  return join(tmpdir(), 'comfyui-mcp', `${id}.jsonl`);
}

export type LogEvent = (event: string, data?: Record<string, unknown>) => void;

export async function createSessionLog(id: string) {
  const path = sessionLogPath(id);
  await mkdir(join(tmpdir(), 'comfyui-mcp'), { recursive: true });
  const file = await open(path, 'wx');
  const stream = file.createWriteStream();
  let failed = false;
  stream.on('error', () => { failed = true; });
  const write: LogEvent = (event, data = {}) => {
    if (!failed && !stream.writableEnded) stream.write(JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');
  };
  return {
    path, write,
    flush: async () => {
      if (failed) throw new Error('LOG_WRITE_FAILED');
      await new Promise<void>((resolve, reject) => stream.write('', error => error ? reject(new Error('LOG_WRITE_FAILED')) : resolve()));
    },
    close: async () => { stream.end(); await finished(stream).catch(() => {}); },
  };
}

// Values of query parameters may contain credentials; only their names are useful here.
export function describeUrl(input: string) {
  const url = new URL(input, 'http://local');
  return { path: url.pathname, query_keys: [...new Set(url.searchParams.keys())] };
}
