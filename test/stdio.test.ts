import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
async function unusedPort() {
  const server = createServer(), port = await listen(server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
async function stdio(port: number) {
  const client = new Client({ name: 'stdio-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../dist/src/stdio.js', import.meta.url))],
    env: { ...process.env as Record<string, string>, COMFY_MCP_PORT: String(port) }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}
const health = async (port: number) => (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).json() as Promise<{ pid: number }>;
async function absent(port: number) {
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }));
}
async function stopDaemon(port: number) {
  const data = await health(port).catch(() => null);
  if (!data) return;
  process.kill(data.pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    try { await health(port); } catch { return; }
    await delay(50);
  }
  throw new Error('Test daemon did not stop');
}
const data = (result: Awaited<ReturnType<Client['callTool']>>) => {
  const content = result.content[0]; assert.equal(content.type, 'text');
  return JSON.parse(content.text);
};

test('stdio discovery stays offline; concurrent first calls share one detached HTTP server and use the same catalog', async t => {
  const port = await unusedPort();
  const a = await stdio(port), b = await stdio(port);
  t.after(async () => { await Promise.allSettled([a.client.close(), b.client.close()]); await stopDaemon(port); });
  const listed = await a.client.listTools();
  assert.equal(listed.tools.length, 14);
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
  assert.match((failure.content[0] as { text: string }).text, /SESSION_NOT_FOUND/);
  assert.equal((await health(port)).pid, first.pid);

  await stopDaemon(port);
  // Existing CLI instances can start a replacement after an actual daemon exit.
  await a.client.listTools(); await a.client.ping(); await absent(port);
  assert.deepEqual(data(await a.client.callTool({ name: 'status', arguments: {} })), { sessions: [] });
  const replacement = await health(port);
  assert.notEqual(replacement.pid, first.pid);
  await Promise.all([a.client.close(), b.client.close()]);
  await delay(200);
  assert.equal((await health(port)).pid, replacement.pid, 'Closing stdio must leave HTTP alive');
  assert.equal(a.stderr(), ''); assert.equal(b.stderr(), '');
});

test('stdio refuses an incompatible or unresponsive listener without starting or replacing a server', async t => {
  for (const mode of ['foreign', 'hanging']) await t.test(mode, async t => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      if (mode === 'foreign') res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ name: 'another-app', pid: process.pid }));
    });
    const port = await listen(server), connection = await stdio(port);
    t.after(async () => {
      await connection.client.close(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await connection.client.listTools(); await connection.client.ping(); assert.equal(requests, 0);
    const reply = await connection.client.callTool({ name: 'status', arguments: {} });
    assert.equal(reply.isError, true);
    assert.match((reply.content[0] as { text: string }).text, mode === 'foreign' ? /HTTP_SERVER_INCOMPATIBLE/ : /HTTP_SERVER_UNRESPONSIVE/);
    assert.equal(requests, 1); assert(server.listening);
  });
});
