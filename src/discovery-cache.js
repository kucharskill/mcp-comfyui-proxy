import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ListToolsResultSchema, ImplementationSchema, ServerCapabilitiesSchema } from '@modelcontextprotocol/core';
import * as z from 'zod/v4';

const catalogSchema = z.object({
  tools: ListToolsResultSchema.shape.tools,
  serverInfo: ImplementationSchema.optional(),
  capabilities: ServerCapabilitiesSchema.optional(),
  protocolVersion: z.number().int().optional(),
  publicResult: ListToolsResultSchema.optional(),
});
const recordSchema = z.strictObject({
  format: z.literal(2), key: z.string(), savedAt: z.number().finite(), expiresAt: z.number().finite(), catalog: z.unknown(),
});

export function validateCatalog(value) {
  catalogSchema.parse(value);
  const result = value.publicResult ?? value;
  ListToolsResultSchema.parse(result);
  if (new Set(result.tools.map(tool => tool.name)).size !== result.tools.length) throw new Error('DUPLICATE_TOOL_NAME');
  // Validate without using Zod's parsed output: it strips unknown fields inside tools.
  return value;
}

function replayable(catalog) {
  const result = catalog.publicResult ?? catalog;
  const scopedFields = ['sessionId', 'session_id', 'mcpSessionId', 'progressToken', 'requestId', 'subscriptionId', 'nextCursor', 'task', 'requestState', 'inputRequests'];
  const scopes = [result, result._meta ?? {}];
  return (result.resultType === undefined || result.resultType === 'complete')
    && !scopes.some(scope => scopedFields.some(key => scope[key] !== undefined && scope[key] !== null))
    && !['io.modelcontextprotocol/related-task', 'io.modelcontextprotocol/session-id', 'io.modelcontextprotocol/subscriptionId']
      .some(key => result._meta?.[key] !== undefined);
}

// Hash only the actual target invocation. Environment values never leave this function.
export function discoveryKey({ command, args, cwd, env }, ignored = [], platform = process.platform) {
  const normalize = name => platform === 'win32' ? name.toUpperCase() : name;
  const excluded = new Set(['CODEX_TOOL_CALL_ID', ...ignored].map(normalize));
  const entries = new Map();
  for (const name of Object.keys(env).sort()) {
    if (/^(?:PATH$|CODEX_TOOL_CALL_ID$|INIT_|NPM_)/i.test(name)) continue;
    const key = normalize(name);
    if (!excluded.has(key) && env[name] !== undefined && !entries.has(key)) entries.set(key, String(env[name]));
  }
  return createHash('sha256').update(JSON.stringify([command, args, cwd, [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])).digest('hex');
}

export class DiscoveryCache {
  constructor(target, {
    directory = process.env.COMFY_MCP_DISCOVERY_CACHE_DIR ?? join(tmpdir(), 'comfyui-mcp-runtime', 'discovery'),
    ttlMs = Number(process.env.COMFY_MCP_DISCOVERY_TTL_MS ?? 600_000),
    ignoredEnv = (process.env.COMFY_MCP_CACHE_IGNORE_ENV ?? '').split(',').map(name => name.trim()).filter(Boolean),
    now = Date.now,
  } = {}) {
    this.target = target; this.directory = directory; this.ignoredEnv = ignoredEnv;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 600_000;
    this.now = now;
  }
  location() {
    const key = discoveryKey(this.target(), this.ignoredEnv);
    return { key, file: join(this.directory, `${key}.json`) };
  }
  async read({ key, file } = this.location()) {
    try {
      if ((await stat(file)).size > 8 * 1024 * 1024) return undefined;
      const record = recordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      const age = this.now() - record.savedAt;
      if (record.key !== key || age < 0 || age >= this.ttlMs || this.now() >= record.expiresAt) return undefined;
      const catalog = validateCatalog(record.catalog);
      return replayable(catalog) ? catalog : undefined;
    } catch { return undefined; }
  }
  async lock(file, signal) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 5000, lockPath = file + '.lock';
    while (true) {
      signal?.throwIfAborted();
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        return async () => { await handle.close(); await rm(lockPath, { force: true }); };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // CLI subprocesses have a 180-second deadline; recover locks left by a crashed writer.
        const info = await stat(lockPath).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > 200_000) await rm(lockPath, { force: true });
        if (Date.now() >= deadline) throw new Error('DISCOVERY_CACHE_BUSY');
        await delay(25, undefined, { signal });
      }
    }
  }
  async get(load, signal) {
    const location = this.location();
    const hit = await this.read(location);
    signal?.throwIfAborted();
    if (hit) return hit;
    let unlock;
    try { unlock = await this.lock(location.file, signal); }
    catch (error) {
      signal?.throwIfAborted();
      // Cache availability must not prevent discovery. An unlocked reader never writes.
      return validateCatalog(await load());
    }
    const temporary = `${location.file}.${randomUUID()}.tmp`;
    try {
      const shared = await this.read(location);
      if (shared) return shared;
      const catalog = validateCatalog(await load());
      signal?.throwIfAborted();
      if (!replayable(catalog)) {
        await rm(location.file, { force: true }).catch(() => {});
        return catalog;
      }
      try {
        const savedAt = this.now();
        await writeFile(temporary, JSON.stringify({ format: 2, key: location.key, savedAt, expiresAt: savedAt + this.ttlMs, catalog }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, location.file);
      } catch { /* Discovery still succeeds if the optional cache is unwritable. */ }
      return catalog;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
      await unlock();
    }
  }
  async clear() {
    const { file } = this.location();
    const unlock = await this.lock(file);
    try { await rm(file, { force: true }); }
    finally { await unlock(); }
  }
}
