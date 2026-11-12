import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, openAsBlob } from 'node:fs';
import { copyFile, stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as z from 'zod/v4';
import { readJson } from './backend.js';

export type BackendFileType = 'input' | 'output' | 'temp';

function relativePath(value: string, empty = false) {
  const normalized = value.replace(/\\/g, '/');
  if ((!normalized && !empty) || normalized.startsWith('/') || /^[a-z]:/i.test(normalized)
    || normalized.includes('\0') || normalized.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('INVALID_BACKEND_PATH');
  }
  return normalized.replace(/\/+$/g, '');
}

function filename(value: string) {
  const name = relativePath(value);
  if (name.includes('/')) throw new Error('INVALID_BACKEND_FILENAME');
  return name;
}

export async function backendUpload(proxyUrl: string, file: string, name?: string, subfolder = '') {
  if (!path.isAbsolute(file)) throw new Error('ABSOLUTE_LOCAL_FILE_REQUIRED');
  const requestedName = filename(name ?? path.basename(file));
  const folder = relativePath(subfolder, true);
  const info = await stat(file);
  if (!info.isFile()) throw new Error('LOCAL_FILE_REQUIRED');
  const body = new FormData();
  body.append('image', await openAsBlob(file), requestedName);
  body.append('type', 'input');
  if (folder) body.append('subfolder', folder);
  // Omit overwrite: the backend resolves collisions and reuses identical files.
  const uploaded = z.object({ name: z.string().min(1), subfolder: z.string(), type: z.literal('input') }).safeParse(
    await readJson(new URL('upload/image', proxyUrl), 'BACKEND_INVALID_UPLOAD_RESPONSE', {
      method: 'POST', body, signal: AbortSignal.timeout(120_000),
    }));
  if (!uploaded.success) throw new Error('BACKEND_INVALID_UPLOAD_RESPONSE');
  const actualName = filename(uploaded.data.name);
  const actualFolder = relativePath(uploaded.data.subfolder, true);
  return { file, path: [actualFolder, actualName].filter(Boolean).join('/'), type: uploaded.data.type, bytes: info.size };
}

export async function backendDownload(proxyUrl: string, remotePath: string, file: string, type: BackendFileType = 'input') {
  if (!path.isAbsolute(file)) throw new Error('ABSOLUTE_LOCAL_FILE_REQUIRED');
  const normalized = relativePath(remotePath);
  const split = normalized.lastIndexOf('/');
  const url = new URL('view', proxyUrl);
  url.search = new URLSearchParams({ type, filename: normalized.slice(split + 1), subfolder: split < 0 ? '' : normalized.slice(0, split) }).toString();
  let response: Response;
  try { response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) }); }
  catch { throw new Error('BACKEND_UNREACHABLE'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`BACKEND_HTTP_${response.status}`); }
  if (!response.body) throw new Error('BACKEND_EMPTY_RESPONSE');
  const temp = `${file}.mcp-${randomUUID()}.tmp`;
  try {
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), createWriteStream(temp, { flags: 'wx' }));
    await copyFile(temp, file, constants.COPYFILE_EXCL);
    return { file, path: normalized, type, bytes: (await stat(temp)).size };
  } finally { await unlink(temp).catch(() => {}); }
}
