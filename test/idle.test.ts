import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { WebSocket } from 'ws';
import { Sessions } from '../src/sessions.js';
import { startMcp } from '../src/mcp.js';
import { bridgePath } from '../src/browser.js';

async function connectBrowser(url: string) {
  const ws = new WebSocket(url.replace('http:', 'ws:').replace(/\/$/, '') + bridgePath, { origin: url.slice(0, -1) });
  const welcome = once(ws, 'message'); await once(ws, 'open'); await welcome;
  ws.send(JSON.stringify({ type: 'tabs', tabs: [{ workflow_tab_id: 'same-tab', name: 'Test', active: true, modified: false, temporary: true }] }));
  const pong = once(ws, 'pong'); ws.ping(); await pong;
  return ws;
}
async function upstream() {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}/`, close: async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
async function waitClosed(app: Awaited<ReturnType<typeof startMcp>>, ms: number) {
  const controller = new AbortController();
  try {
    await Promise.race([app.closed, delay(ms, undefined, { signal: controller.signal }).then(() => { throw new Error('Server did not shut down'); })]);
  } finally { controller.abort(); }
}

test('idle shutdown ignores discovery, health, bridge focus/tabs/pings and background GET polling', async t => {
  const backend = await upstream(), sessions = new Sessions(async () => {}, 1000, null);
  const app = await startMcp(0, sessions, 700), client = new Client({ name: 'idle-test', version: '1' });
  const session = await sessions.connect(backend.url) as { session_id: string; proxy_url: string };
  const ws = await connectBrowser(session.proxy_url);
  t.after(async () => { ws.terminate(); await client.close(); await app.close(); await backend.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const interval = setInterval(() => {
    void fetch(new URL('/health', app.url)).then(r => r.text()).catch(() => {});
    void client.listTools().catch(() => {}); void client.ping().catch(() => {});
    void fetch(session.proxy_url + 'api/jobs').then(r => r.text()).catch(() => {});
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping(); ws.send(JSON.stringify({ type: 'focus' }));
      ws.send(JSON.stringify({ type: 'ping', id: 'idle-heartbeat' }));
    }
  }, 80);
  t.after(() => clearInterval(interval));
  const disconnected = once(ws, 'close');
  await waitClosed(app, 2500); await disconnected;
  assert.deepEqual(await sessions.status(), { sessions: [] });
  await assert.rejects(sessions.status(session.session_id), /SESSION_NOT_FOUND/);
  await assert.rejects(fetch(new URL('/health', app.url)));
});

test('actual tools and browser mutations reset idle countdown without an in-flight blocker', async t => {
  const backend = await upstream(), sessions = new Sessions(async () => {}, 1000, null);
  const app = await startMcp(0, sessions, 1000), client = new Client({ name: 'activity-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await backend.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const session = await sessions.connect(backend.url) as { proxy_url: string };
  await delay(550);
  await client.callTool({ name: 'status', arguments: {} });
  await delay(550);
  assert.equal((await fetch(new URL('/health', app.url))).status, 200);
  await fetch(session.proxy_url + 'prompt', { method: 'POST', body: '{}' });
  await delay(550);
  assert.equal((await fetch(new URL('/health', app.url))).status, 200);
  await waitClosed(app, 2000);
});

test('a fresh server session cannot route an old ID to a new workflow with the same internal tab ID', async t => {
  const backend = await upstream();
  const sockets: WebSocket[] = [], apps: Awaited<ReturnType<typeof startMcp>>[] = [];
  t.after(async () => { sockets.forEach(ws => ws.terminate()); await Promise.all(apps.map(app => app.close())); await backend.close(); });
  async function setup() {
    const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
    apps.push(app);
    const session = await sessions.connect(backend.url) as { session_id: string; proxy_url: string };
    const ws = await connectBrowser(session.proxy_url); sockets.push(ws);
    const status = await sessions.status(session.session_id) as { workflows_opened: { id: string }[] };
    return { sessions, session, ws, app, id: status.workflows_opened[0].id };
  }
  const old = await setup(); await old.app.close();
  const fresh = await setup();
  assert.equal(old.id, old.session.session_id + '-w1');
  assert.equal(fresh.id, fresh.session.session_id + '-w1');
  assert.notEqual(fresh.session.session_id, old.session.session_id);
  let routed = false; fresh.ws.on('message', () => { routed = true; });
  await assert.rejects(fresh.sessions.workflowRequest(old.id, 'read'), /WORKFLOW_NOT_FOUND/);
  await assert.rejects(fresh.sessions.status(old.session.session_id), /SESSION_NOT_FOUND/);
  assert.equal(routed, false);
});
