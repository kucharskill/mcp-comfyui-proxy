import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, cp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startMcp } from '../src/mcp.js';
import { serverInfo } from '../src/settings.js';
import { Sessions } from '../src/sessions.js';
import { HttpBackend } from '../src/daemon.js';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
async function unusedPort() {
  const server = createServer(), port = await listen(server);
  await new Promise(resolve => server.close(() => resolve()));
  return port;
}
async function stdio(port) {
  const client = new Client({ name: 'stdio-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url)), '--local'],
    env: { ...process.env, COMFY_MCP_PORT: String(port) }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}
const health = async (port) => (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).json();
async function absent(port) {
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }));
}
async function stopDaemon(port) {
  const data = await health(port).catch(() => null);
  if (!data) return;
  process.kill(data.pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    try { await health(port); } catch { return; }
    await delay(50);
  }
  throw new Error('Test daemon did not stop');
}
const data = (result) => {
  const content = result.content[0]; assert.equal(content.type, 'text');
  return JSON.parse(content.text);
};

test('running HTTP daemon leaves package and source directories replaceable on Windows', async t => {
  const project = fileURLToPath(new URL('../', import.meta.url));
  const parent = join(project, '.tmp'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'runtime-update-'));
  const installed = join(directory, 'package'), source = join(installed, 'src');
  const port = await unusedPort();
  t.after(async () => { await stopDaemon(port); await rm(directory, { recursive: true, force: true }); });
  await mkdir(installed);
  await cp(join(project, 'src'), source, { recursive: true });
  await cp(join(project, 'package.json'), join(installed, 'package.json'));
  const result = JSON.parse(execFileSync(process.execPath, [join(source, 'cli.js'), '--execute-tool', 'status'], {
    cwd: project, env: { ...process.env, COMFY_MCP_PORT: String(port) }, input: '{}', encoding: 'utf8', windowsHide: true,
  }));
  assert.deepEqual(data(result), { sessions: [] });
  const before = await health(port);
  await rename(source, join(installed, 'src-retired'));
  await rename(join(installed, 'src-retired'), source);
  await rename(installed, join(directory, 'package-retired'));
  await rename(join(directory, 'package-retired'), installed);
  assert.equal((await health(port)).pid, before.pid);
});

test('HTTP startup accepts direct Bun and nested Node connection-refused errors only', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const shape of ['direct', 'cause']) await t.test(shape, async t => {
    const port = await unusedPort(), backend = new HttpBackend(port);
    let injected = false;
    globalThis.fetch = (url, options) => {
      if (!injected && String(url) === `http://127.0.0.1:${port}/health`) {
        injected = true;
        return Promise.reject(Object.assign(new TypeError('Fixture connection refused'),
          shape === 'direct' ? { code: 'ECONNREFUSED' } : { cause: { code: 'ECONNREFUSED' } }));
      }
      return originalFetch(url, options);
    };
    t.after(async () => { globalThis.fetch = originalFetch; await backend.close(); await stopDaemon(port); });
    const client = await backend.getClient();
    assert.deepEqual(data(await client.callTool({ name: 'status', arguments: {} })), { sessions: [] });
    assert(injected);
  });
});

test('stdio discovery stays offline; concurrent first calls share one detached HTTP server and use the same catalog', async t => {
  const port = await unusedPort();
  const a = await stdio(port), b = await stdio(port);
  t.after(async () => { await Promise.allSettled([a.client.close(), b.client.close()]); await stopDaemon(port); });
  const listed = await a.client.listTools();
  assert.equal(listed.tools.length, 16);
  await Promise.all([a.client.ping(), b.client.listTools(), b.client.ping()]);
  const invalid = await a.client.callTool({ name: 'backend_upload', arguments: { session_id: 'missing', file: 'relative.png' } });
  assert.equal(invalid.isError, true);
  await delay(200);
  await absent(port);

  const replies = await Promise.all([a.client.callTool({ name: 'status', arguments: {} }), b.client.callTool({ name: 'status', arguments: {} })]);
  for (const reply of replies) assert.deepEqual(data(reply), { sessions: [] });
  const first = await health(port);
  assert.notEqual(first.pid, process.pid);
  const direct = new Client({ name: 'http-catalog-test', version: '1' });
  await direct.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  try { assert.deepEqual((await direct.listTools()).tools, listed.tools); }
  finally { await direct.close(); }
  const failure = await b.client.callTool({ name: 'disconnect', arguments: { session_id: 'not-existing' } });
  assert.equal(failure.isError, true);
  assert.match((failure.content[0]).text, /SESSION_NOT_FOUND/);
  assert.equal((await health(port)).pid, first.pid);

  await stopDaemon(port);
  // Existing stdio adapters delegate to a fresh CLI after an actual daemon exit.
  await a.client.listTools(); await a.client.ping(); await absent(port);
  assert.deepEqual(data(await a.client.callTool({ name: 'status', arguments: {} })), { sessions: [] });
  const replacement = await health(port);
  assert.notEqual(replacement.pid, first.pid);
  await Promise.all([a.client.close(), b.client.close()]);
  await delay(200);
  assert.equal((await health(port)).pid, replacement.pid, 'Closing stdio must leave HTTP alive');
  assert.equal(a.stderr(), ''); assert.equal(b.stderr(), '');
});

test('newer CLI releases reuse compatible HTTP sessions without replacing the server', async t => {
  const backend = createServer((_req, res) => res.writeHead(200).end('fixture'));
  const backendPort = await listen(backend);
  const sessions = new Sessions(async () => {}, 1000, null);
  const existing = await sessions.connect(`http://127.0.0.1:${backendPort}/`);
  const app = await startMcp(0, sessions);
  const port = Number(new URL(app.url).port), version = serverInfo.version;
  serverInfo.version = '0.0.0-older-runtime';
  const connection = await stdio(port);
  t.after(async () => {
    serverInfo.version = version; await connection.client.close(); await app.close();
    await new Promise(resolve => backend.close(resolve));
  });
  assert.equal((await health(port)).version, '0.0.0-older-runtime');
  const result = data(await connection.client.callTool({ name: 'status', arguments: {} }));
  assert.equal(result.sessions[0].session_id, existing.session_id);
  assert.equal(result.sessions[0].proxy_url, existing.proxy_url);
  assert.equal((await health(port)).pid, process.pid);
});

test('stdio refuses an incompatible or unresponsive listener without starting or replacing a server', async t => {
  for (const mode of ['foreign', 'incompatible', 'hanging']) await t.test(mode, async t => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      if (mode === 'foreign') res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ name: 'another-app', pid: process.pid }));
      if (mode === 'incompatible') res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ name: 'comfyui-proxy', protocol_version: 999, pid: process.pid }));
    });
    const port = await listen(server), connection = await stdio(port);
    t.after(async () => {
      await connection.client.close(); server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    });
    await connection.client.listTools(); await connection.client.ping(); assert.equal(requests, 0);
    const reply = await connection.client.callTool({ name: 'status', arguments: {} });
    assert.equal(reply.isError, true);
    assert.match((reply.content[0]).text, mode === 'hanging' ? /HTTP_SERVER_UNRESPONSIVE/ : /HTTP_SERVER_INCOMPATIBLE/);
    assert.equal(requests, 1); assert(server.listening);
  });
});
