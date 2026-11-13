import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, openAsBlob } from 'node:fs';
import { copyFile, stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as z from 'zod/v4';
import { readJson } from './backend.js';

/** @typedef {'input' | 'output' | 'temp'} BackendFileType */

/** @param {string} value */
function relativePath(value) {
  const normalized = value.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized)
    || normalized.includes('\0') || normalized.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('INVALID_BACKEND_PATH');
  }
  return normalized.replace(/\/+$/g, '');
}

/** @param {string} value */
function filename(value) {
  const name = relativePath(value);
  if (name.includes('/')) throw new Error('INVALID_BACKEND_FILENAME');
  return name;
}

/** @param {string} proxyUrl @param {string} file @param {string} [name] */
export async function backendUpload(proxyUrl, file, name) {
  if (!path.isAbsolute(file)) throw new Error('ABSOLUTE_LOCAL_FILE_REQUIRED');
  const requestedName = filename(name ?? path.basename(file));
  const info = await stat(file);
  if (!info.isFile()) throw new Error('LOCAL_FILE_REQUIRED');
  const body = new FormData();
  body.append('image', await openAsBlob(file), requestedName);
  body.append('type', 'input');
  // Omit overwrite: the backend resolves collisions and reuses identical files.
  const uploaded = z.object({ name: z.string().min(1), subfolder: z.literal(''), type: z.literal('input') }).safeParse(
    await readJson(new URL('upload/image', proxyUrl), 'BACKEND_INVALID_UPLOAD_RESPONSE', {
      method: 'POST', body, signal: AbortSignal.timeout(120_000),
    }));
  if (!uploaded.success) throw new Error('BACKEND_INVALID_UPLOAD_RESPONSE');
  const actualName = filename(uploaded.data.name);
  return { file, path: actualName, type: uploaded.data.type, bytes: info.size };
}

/** @param {string} proxyUrl @param {string} remotePath @param {string} file @param {BackendFileType} [type] */
export async function backendDownload(proxyUrl, remotePath, file, type = 'input') {
  if (!path.isAbsolute(file)) throw new Error('ABSOLUTE_LOCAL_FILE_REQUIRED');
  const normalized = relativePath(remotePath);
  const split = normalized.lastIndexOf('/');
  const url = new URL('view', proxyUrl);
  url.search = new URLSearchParams({ type, filename: normalized.slice(split + 1), subfolder: split < 0 ? '' : normalized.slice(0, split) }).toString();
  let response;
  try { response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) }); }
  catch { throw new Error('BACKEND_UNREACHABLE'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`BACKEND_HTTP_${response.status}`); }
  if (!response.body) throw new Error('BACKEND_EMPTY_RESPONSE');
  const temp = `${file}.mcp-${randomUUID()}.tmp`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temp, { flags: 'wx' }));
    await copyFile(temp, file, constants.COPYFILE_EXCL);
    return { file, path: normalized, type, bytes: (await stat(temp)).size };
  } finally { await unlink(temp).catch(() => {}); }
}
