import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
const entry = fileURLToPath(new URL('../src/stdio.js', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
async function fixture(t) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'startup-env-')), clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    assert(dir.startsWith(root.endsWith(sep) ? root : root + sep));
    await rm(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, COMFY_MCP_DISCOVERY_CACHE_DIR: dir, STARTUP_TEST_TOKEN: 'local-fixture-token' };
  return { dir, env, async connect(extra = {}) {
    const client = new Client({ name: 'startup-env-test', version: '1' }); clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--local'], env: { ...env, ...extra }, stderr: 'pipe' }));
    return client;
  } };
}

test('each stdio startup appends the original wrapper env once; ping, discovery and CLI do not append', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.connect({ CODEX_TOOL_CALL_ID: 'fixture-a' }), f.connect({ CODEX_TOOL_CALL_ID: 'fixture-b' })]);
  await a.ping(); await b.ping();
  await a.listTools(); await a.listTools(); await b.listTools();
  await promisify(execFile)(process.execPath, [cli, '--tool-manifest'], { env: f.env });
  const path = join(f.dir, 'env-startup.jsonl');
  const records = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 2);
  assert.equal(new Set(records.map(record => record.pid)).size, 2);
  assert(records.every(record => Number.isInteger(record.pid) && Number.isFinite(Date.parse(record.startedAt))));
  assert(records.every(record => Object.keys(record).sort().join(',') === 'env,pid,startedAt'));
  // Assert booleans so a failure cannot print the captured environment or credentials.
  const normalize = key => process.platform === 'win32' ? key.toUpperCase() : key;
  assert(records.every(record => {
    const actual = new Map(Object.entries(record.env).map(([key, value]) => [normalize(key), value]));
    return Object.entries(f.env).filter(([key]) => normalize(key) !== 'CODEX_TOOL_CALL_ID')
      .every(([key, value]) => actual.get(normalize(key)) === value);
  }));
  assert(records.some(record => record.env.CODEX_TOOL_CALL_ID === 'fixture-a'));
  assert(records.some(record => record.env.CODEX_TOOL_CALL_ID === 'fixture-b'));
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('an unavailable environment dump never prevents MCP initialization, ping or discovery', async t => {
  const f = await fixture(t), unavailable = join(f.dir, 'not-a-directory');
  await writeFile(unavailable, 'fixture');
  const client = await f.connect({ COMFY_MCP_DISCOVERY_CACHE_DIR: unavailable });
  await client.ping();
  assert.equal((await client.listTools()).tools.length, 16);
});
