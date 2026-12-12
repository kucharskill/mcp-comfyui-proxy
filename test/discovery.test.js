import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { DiscoveryCache, discoveryKey } from '../src/discovery-cache.js';
import { createAdapter } from '../src/adapter.js';
import { createCliRunner } from '../src/cli-runner.js';
import { startMcp } from '../src/mcp.js';
import * as z from 'zod/v4';

const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
const wrapper = fileURLToPath(new URL('./fixtures/discovery-wrapper.mjs', import.meta.url));
const manifest = { tools: [{ name: 'example', inputSchema: { type: 'object' } }], serverInfo: { name: 'fixture', version: '1' } };
const target = () => ({ command: 'fixture', args: ['--tool-manifest'], cwd: root, env: { SAFE: 'value', SECRET: 'do-not-persist' } });
const richResult = () => ({
  tools: [{ name: 'example', description: 'Original tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'adapter_extension', title: 'Extended catalog tool', description: 'Complete extended tool description',
      inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, 'x-schema-note': { preserved: true } },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      annotations: { readOnlyHint: true, idempotentHint: true }, _meta: { opaque: { nested: ['keep', 7] } } }],
  ttlMs: 0, cacheScope: 'public', resultType: 'complete', _meta: { provider: { revision: 3 } },
  futureField: { nested: [null, false, { untouched: 'value' }] },
});
async function directory(t) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'discovery-'));
  t.after(async () => { assert(dir.startsWith(root.endsWith(sep) ? root : root + sep)); await rm(dir, { recursive: true, force: true }); });
  return dir;
}
async function records(file) {
  return (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
async function fixture(t) {
  const dir = await directory(t), state = join(dir, 'state.json'), log = join(dir, 'cli.jsonl');
  await writeFile(state, '{}');
  const clients = [];
  t.after(async () => { await Promise.allSettled(clients.map(client => client.close())); });
  return {
    dir, state, log,
    async connect(callId = 'first') {
      const client = new Client({ name: 'cache-test', version: '1' });
      const transport = new StdioClientTransport({ command: process.execPath, args: [wrapper], stderr: 'pipe', env: {
        ...process.env, DISCOVERY_FIXTURE_STATE: state, DISCOVERY_FIXTURE_LOG: log,
        COMFY_MCP_DISCOVERY_CACHE_DIR: join(dir, 'cache'), CODEX_TOOL_CALL_ID: callId, FIXTURE_SECRET: 'fixture-private-value',
      } });
      client.discoveryPackets = [];
      const start = transport.start.bind(transport);
      transport.start = async () => {
        const dispatch = transport.onmessage;
        transport.onmessage = (message, extra) => {
          if (message.result?.tools) client.discoveryPackets.push(structuredClone(message));
          return dispatch?.(message, extra);
        };
        await start();
      };
      clients.push(client);
      await client.connect(transport);
      return client;
    },
  };
}

test('discovery SHA-256 includes exact target arguments, cwd and all sorted env except configured names', () => {
  const base = target(), hash = discoveryKey(base);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, discoveryKey({ ...base, env: { SECRET: 'do-not-persist', SAFE: 'value', CODEX_TOOL_CALL_ID: 'one' } }));
  assert.notEqual(hash, discoveryKey({ ...base, command: 'other' }));
  assert.notEqual(hash, discoveryKey({ ...base, args: ['--other'] }));
  assert.notEqual(hash, discoveryKey({ ...base, cwd: 'elsewhere' }));
  assert.notEqual(hash, discoveryKey({ ...base, env: { ...base.env, SAFE: 'changed' } }));
  assert.equal(discoveryKey({ ...base, env: { Token: 'one', codex_tool_call_id: 'a' } }, ['TOKEN'], 'win32'),
    discoveryKey({ ...base, env: { TOKEN: 'two', CODEX_TOOL_CALL_ID: 'b' } }, ['token'], 'win32'));
  assert.equal(discoveryKey({ ...base, env: { Path: 'same' } }, [], 'win32'),
    discoveryKey({ ...base, env: { PATH: 'same' } }, [], 'win32'));
  assert.notEqual(discoveryKey({ ...base, args: ['a', 'bc'] }), discoveryKey({ ...base, args: ['ab', 'c'] }));
});

test('launch-specific PATH, INIT_ and NPM_ env never change the key, including mixed case on every platform', () => {
  for (const platform of ['win32', 'linux']) {
    const base = target(), expected = discoveryKey(base, [], platform);
    for (const name of ['PATH', 'Path', 'pAtH', 'INIT_CWD', 'iNiT_other', 'INIT_', 'npm_config_local_prefix',
      'npm_package_json', 'NPM_CONFIG_LOCAL_PREFIX', 'NPM_PACKAGE_JSON', 'nPm_other', 'NPM_', 'coDEx_Tool_Call_Id']) {
      const env = { ...base.env, [name]: 'first-launch' };
      const before = JSON.stringify(env);
      assert.equal(discoveryKey({ ...base, env }, [], platform), expected);
      assert.equal(JSON.stringify(env), before);
      env[name] = 'another-launch';
      assert.equal(discoveryKey({ ...base, env }, [], platform), expected);
    }
    assert.notEqual(discoveryKey({ ...base, env: { ...base.env, APP_MODE: 'production' } }, [], platform), expected);
    for (const name of ['PATHEXT', 'PATH_EXTRA', 'INITIAL_VALUE', 'NPMISH']) {
      assert.notEqual(discoveryKey({ ...base, env: { ...base.env, [name]: 'significant' } }, [], platform), expected);
    }
    assert.equal(discoveryKey({ ...base, env: { ...base.env, CUSTOM_IGNORED: 'ignored' } }, ['CUSTOM_IGNORED'], platform), expected);
  }
});

test('CLI still receives original launch-specific env values excluded from the discovery key', async () => {
  const names = ['pAtH', 'iNiT_CwD', 'npm_config_local_prefix', 'NPM_PACKAGE_JSON', 'nPm_SAMPLE', 'APP_MODE'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:PATH$|INIT_|NPM_)/i.test(name)));
  const expected = Object.fromEntries(names.map(name => [name, `fixture-${name}`]));
  Object.assign(env, expected);
  const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name=>[name,process.env[name]]))))`;
  const run = createCliRunner({ command: process.execPath, args: ['--input-type=module', '-e', script], env });
  assert.deepEqual(await run([]), expected);
  assert(names.every(name => run.target([]).env[name] === expected[name]));
});

test('cache has fixed expiry, validates disk records and never persists invocation env or tool results', async t => {
  const dir = await directory(t);
  let now = 1000, calls = 0;
  const cache = new DiscoveryCache(target, { directory: dir, ttlMs: 100, now: () => now });
  const load = async () => { calls++; return manifest; };
  await cache.get(load);
  const file = cache.location().file, original = await readFile(file, 'utf8');
  assert.equal(JSON.parse(original).expiresAt, 1100);
  now = 1050;
  await cache.get(load);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(calls, 1);
  assert(!original.includes('do-not-persist'));
  assert(!original.includes('SECRET'));
  now = 1100; await cache.get(load); assert.equal(calls, 2);
  for (const corrupt of ['{broken', '{}', JSON.stringify({ ...JSON.parse(original), key: 'wrong' }),
    JSON.stringify({ ...JSON.parse(original), format: 1, savedAt: now, expiresAt: now + 100 }),
    JSON.stringify({ ...JSON.parse(original), savedAt: now, expiresAt: now + 100, catalog: { tools: [{ name: 'bad' }] } })]) {
    await writeFile(file, corrupt);
    await cache.get(load);
  }
  assert.equal(calls, 7);
  await cache.clear();
  await assert.rejects(readFile(file), /ENOENT/);
  await assert.rejects(cache.get(async () => ({ tools: [{ name: 'invalid' }] })));
  assert.equal(await cache.read(), undefined);
  const defaults = new DiscoveryCache(target, { directory: dir });
  assert.equal(defaults.ttlMs, 600_000);
});

test('local expiry is ten minutes despite upstream ttlMs zero, preserving every result field', async t => {
  const dir = await directory(t), result = richResult();
  result.tools[1].unknownToolField = { alsoPreserved: true };
  let now = 1000, loads = 0;
  const cache = new DiscoveryCache(target, { directory: dir, now: () => now });
  const load = async () => { loads++; return { ...result, publicResult: result }; };
  assert.deepEqual((await cache.get(load)).publicResult, result);
  const file = cache.location().file, original = await readFile(file, 'utf8');
  const record = JSON.parse(original);
  assert.equal(record.expiresAt, 601000);
  assert.equal(record.catalog.publicResult.ttlMs, 0);
  now = 600999;
  assert.deepEqual((await cache.get(load)).publicResult, result);
  assert.equal(loads, 1);
  assert.equal(await readFile(file, 'utf8'), original);
  now = 601000; await cache.get(load); assert.equal(loads, 2);
});

test('session/progress/task/cursor results bypass disk cache intact instead of stripping fields', async t => {
  const dir = await directory(t);
  for (const extra of [{ sessionId: 'session-sensitive' }, { nextCursor: 'session-cursor' }, { requestState: 'continuation-state' },
    { _meta: { progressToken: 'progress-sensitive', opaque: 'kept' } },
    { _meta: { 'io.modelcontextprotocol/related-task': { taskId: 'task-sensitive' } } }]) {
    const result = { ...richResult(), ...extra };
    const cache = new DiscoveryCache(target, { directory: dir });
    let loads = 0;
    const load = async () => { loads++; return { ...result, publicResult: result }; };
    assert.deepEqual((await cache.get(load)).publicResult, result);
    assert.deepEqual((await cache.get(load)).publicResult, result);
    assert.equal(loads, 2);
    assert.equal(await cache.read(), undefined);
    await assert.rejects(readFile(cache.location().file), /ENOENT/);
  }
});

test('SDK cold/warm public results are deep-equal across replicas, with final extensions and no discovery backend wake', async t => {
  const f = await fixture(t), expected = richResult();
  await writeFile(f.state, JSON.stringify({ publicResult: expected }));
  const a = await f.connect();
  await a.ping();
  const cold = await a.listTools();
  assert.deepEqual(a.discoveryPackets.at(-1).result, expected);
  const cacheFile = (await readdir(join(f.dir, 'cache'))).find(name => /^[a-f0-9]{64}\.json$/.test(name));
  const record = JSON.parse(await readFile(join(f.dir, 'cache', cacheFile), 'utf8'));
  assert.deepEqual(record.catalog.publicResult, expected);
  assert.equal(record.expiresAt - record.savedAt, 600000);
  const b = await f.connect('second-replica');
  await b.ping();
  assert.deepEqual(await b.listTools(), cold);
  assert.deepEqual(b.discoveryPackets.at(-1).result, expected);
  assert.equal((await records(f.log)).filter(row => row.command === '--tool-manifest').length, 1);
  const caps = b.getServerCapabilities();
  assert.equal(caps.prompts, undefined); assert.equal(caps.resources, undefined);
  for (const method of ['prompts/list', 'resources/list', 'resources/templates/list']) {
    await assert.rejects(b.request({ method }, z.unknown()));
  }
  assert.equal((await records(f.log)).length, 1);
  await b.callTool({ name: 'example', arguments: { text: 'first' } });
  await b.callTool({ name: 'example', arguments: { text: 'second' } });
  assert.equal((await records(f.log)).filter(row => row.command === '--execute-tool').length, 2);
  assert.deepEqual(await b.listTools(), cold);
  assert.deepEqual(b.discoveryPackets.at(-1).result, expected);
});

test('SDK transport reuses the complete result but gives every response its current JSON-RPC ID', async t => {
  const dir = await directory(t), expected = richResult();
  expected.tools[1].unknownToolField = { future: 'kept on wire' };
  let loads = 0;
  const cache = new DiscoveryCache(target, { directory: dir });
  const adapter = await createAdapter(async () => { loads++; return { ...expected, publicResult: expected }; }, cache);
  const client = new Client({ name: 'full-result-test', version: '1' }), packets = [];
  const [server, peer] = InMemoryTransport.createLinkedPair();
  const send = server.send.bind(server);
  server.send = async (message, ...rest) => { if (message.result?.tools) packets.push(structuredClone(message)); return send(message, ...rest); };
  t.after(async () => { await client.close(); await adapter.close(); });
  await Promise.all([adapter.connect(server), client.connect(peer)]);
  const cold = await client.request({ method: 'tools/list' }, z.unknown());
  assert.deepEqual(await client.request({ method: 'tools/list' }, z.unknown()), cold);
  assert.deepEqual(packets[0].result, expected);
  assert.deepEqual(packets[1].result, expected);
  assert.notEqual(packets[0].id, packets[1].id);
  assert.equal(loads, 1);
  const validated = await client.listTools();
  assert.equal(validated.ttlMs, 0); assert.deepEqual(validated.futureField, expected.futureField);
  assert.equal(validated.tools[1].name, 'adapter_extension');
});

test('local ping and init do not start CLI; cold catalog is shared by a second wrapper process', async t => {
  const f = await fixture(t), a = await f.connect();
  assert.deepEqual(a.getServerCapabilities(), { tools: { listChanged: true } });
  await a.ping();
  assert.deepEqual(await records(f.log), []);
  const first = await a.listTools();
  assert.equal(first.tools[0]._meta.fixture, 'catalog metadata');
  assert.equal(first.tools[0].annotations.readOnlyHint, true);
  assert.equal((await records(f.log)).length, 1);
  const b = await f.connect('different-call-id');
  await b.ping();
  assert.deepEqual(await b.listTools(), first);
  assert.equal((await records(f.log)).length, 1);
  const result = await b.callTool({ name: 'example', arguments: { input: 'unchanged' } });
  assert.deepEqual(JSON.parse(result.content[0].text), { input: { input: 'unchanged' }, callId: 'different-call-id', custom: 'fixture-private-value' });
  assert.equal(result._meta, undefined);
  assert.equal((await records(f.log)).filter(row => row.command === '--execute-tool').length, 1);
  const files = await readdir(join(f.dir, 'cache'));
  assert.equal(files.length, 1);
  assert(!(await readFile(join(f.dir, 'cache', files[0]), 'utf8')).includes('fixture-private-value'));
});

test('SDK legacy ping replies locally even before initialize', async t => {
  let calls = 0;
  const adapter = await createAdapter(async () => { calls++; throw new Error('CLI must not start'); });
  const [server, peer] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await peer.close(); await adapter.close(); });
  await adapter.connect(server); await peer.start();
  const response = new Promise(resolve => { peer.onmessage = resolve; });
  await peer.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.deepEqual(await response, { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(calls, 0);
});

test('two fixture wrappers safely share a cold cache and invalidation refreshes catalog metadata', async t => {
  const f = await fixture(t);
  await writeFile(f.state, JSON.stringify({ discoveryDelay: 150 }));
  const [a, b] = await Promise.all([f.connect('a'), f.connect('b')]);
  const lists = await Promise.all([a.listTools(), b.listTools()]);
  assert.deepEqual(lists[0], lists[1]);
  assert.equal((await records(f.log)).filter(row => row.command === '--tool-manifest').length, 1);
  await writeFile(f.state, JSON.stringify({ tool: 'updated', notify: true }));
  let notifications = 0;
  a.setNotificationHandler('notifications/tools/list_changed', () => { notifications++; });
  await a.callTool({ name: 'example', arguments: {} });
  assert.equal((await b.listTools()).tools[0].name, 'updated');
  assert(notifications > 0);
  await writeFile(f.state, JSON.stringify({ tool: 'identity_update', version: '2' }));
  await a.callTool({ name: 'example', arguments: {} });
  assert.equal((await b.listTools()).tools[0].name, 'identity_update');
  await writeFile(f.state, JSON.stringify({ tool: 'runtime_update', version: '2', pid: 2 }));
  await a.callTool({ name: 'example', arguments: {} });
  assert.equal((await b.listTools()).tools[0].name, 'runtime_update');
});

test('cancellation reaches the CLI once and never retries an uncertain operation', async t => {
  const f = await fixture(t), client = await f.connect();
  await client.listTools();
  const controller = new AbortController();
  const operation = client.callTool({ name: 'example', arguments: { sleepMs: 5000 } }, { signal: controller.signal });
  for (let i = 0; i < 100; i++) {
    if ((await records(f.log)).some(row => row.command === '--execute-tool')) break;
    await delay(10);
  }
  controller.abort();
  await assert.rejects(operation);
  await delay(150);
  assert.equal((await records(f.log)).filter(row => row.command === '--execute-tool').length, 1);
});

test('warm discovery and ping cannot reset the HTTP idle deadline', async t => {
  const dir = await directory(t), app = await startMcp(0, undefined, 600, 600);
  const port = new URL(app.url).port;
  const actual = createCliRunner({ local: true, env: { ...process.env, COMFY_MCP_PORT: port } });
  let discoveries = 0;
  const run = (...args) => { discoveries++; return actual(...args); };
  const adapter = await createAdapter(run, new DiscoveryCache(() => actual.target(['--tool-manifest']), { directory: dir }));
  const client = new Client({ name: 'idle-cache-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await adapter.close(); await app.close(); });
  await Promise.all([adapter.connect(a), client.connect(b)]);
  await client.listTools();
  let closed = false;
  app.closed.then(() => { closed = true; });
  const deadline = Date.now() + 2500;
  while (!closed && Date.now() < deadline) {
    await client.listTools(); await client.ping(); await delay(50);
  }
  assert(closed, 'Cache hits kept HTTP alive');
  assert.equal(discoveries, 1);
});
