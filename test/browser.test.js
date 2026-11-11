import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import WebSocket from 'ws';
import { startHttpServer } from '../src/http.js';
import { createServer } from '../src/index.js';

let http, client;
const sockets = [];
before(async () => {
  http = await startHttpServer({ createMcpServer: createServer, port: 0 });
  client = new Client({ name: 'browser-tests', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.url + '/mcp')));
});
after(async () => { for (const ws of sockets) ws.terminate(); await client.close(); await http.close(); });
const wait = async condition => {
  for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise(r => setTimeout(r, 10)); }
  throw Error('Condition not reached');
};
async function browser(token = http.browserBridge.token) {
  const socket = new WebSocket(http.url.replace('http', 'ws') + '/ws', { origin: 'http://127.0.0.1:8188' });
  sockets.push(socket); await once(socket, 'open');
  const incoming = once(socket, token === http.browserBridge.token ? 'message' : 'close');
  socket.send(JSON.stringify({ type: 'hello', protocol: 1, token }));
  await incoming;
  return socket;
}
function inventory(socket, ids) {
  socket.send(JSON.stringify({ type: 'tabs', tabs: ids.map(id => ({ workflow_tab_id: id, name: 'Same name', page_url: 'http://127.0.0.1:8188/', api_url: 'http://127.0.0.1:8188/api/', backend_url: 'http://127.0.0.1:8188/', active: true })) }));
}

test('bridge rejects unauthenticated pages', async () => {
  const ws = await browser('wrong-token');
  assert.equal(ws.readyState, WebSocket.CLOSED);
  assert.equal(http.browserBridge.list().length, 0);
});

test('same-name tabs route to their own page, close removes only that target', async () => {
  const a = await browser(), b = await browser(), idA = randomUUID(), idB = randomUUID();
  inventory(a, [idA]); inventory(b, [idB]);
  await wait(() => http.browserBridge.list().length === 2);
  const receivedA = once(a, 'message'), receivedB = once(b, 'message');
  const resultA = http.browserBridge.request(idA, 'read'), resultB = http.browserBridge.request(idB, 'read');
  const reqA = JSON.parse((await receivedA)[0]), reqB = JSON.parse((await receivedB)[0]);
  assert.equal(reqA.workflow_tab_id, idA); assert.equal(reqB.workflow_tab_id, idB);
  // Spoofed response on another socket must not resolve the pending request.
  b.send(JSON.stringify({ type: 'result', request_id: reqA.request_id, ok: true, result: 'wrong page' }));
  a.send(JSON.stringify({ type: 'result', request_id: reqA.request_id, ok: true, result: 'page A' }));
  b.send(JSON.stringify({ type: 'result', request_id: reqB.request_id, ok: true, result: 'page B' }));
  assert.deepEqual(await Promise.all([resultA, resultB]), ['page A', 'page B']);
  inventory(a, []); await wait(() => !http.browserBridge.tabs.has(idA));
  assert.throws(() => http.browserBridge.request(idA, 'read'), { code: 'TAB_UNAVAILABLE' });
  assert.ok(http.browserBridge.tabs.has(idB));
  b.close(); a.close(); await wait(() => http.browserBridge.list().length === 0);
});

test('disconnect rejects an in-flight write, reconnect can register the same live tab', async () => {
  const ws = await browser(), id = randomUUID(); inventory(ws, [id]);
  await wait(() => http.browserBridge.tabs.has(id));
  const pending = http.browserBridge.request(id, 'replace', {});
  const rejected = assert.rejects(pending, e => e.code === 'TAB_CLOSED' || e.code === 'DISCONNECTED');
  ws.close(); await rejected;
  const reconnected = await browser(); inventory(reconnected, [id]);
  await wait(() => http.browserBridge.tabs.has(id));
  const response = await client.callTool({ name: 'workflow_tabs', arguments: {} });
  assert.equal(response.structuredContent.tabs[0].workflow_tab_id, id);
  reconnected.close(); await wait(() => http.browserBridge.list().length === 0);
});

test('MCP preserves browser stale-state errors and rejects API-format data', async () => {
  const ws = await browser(), id = randomUUID(); inventory(ws, [id]); await wait(() => http.browserBridge.tabs.has(id));
  const response = once(ws, 'message');
  const pending = client.callTool({ name: 'workflow_replace', arguments: { workflow_tab_id: id, expected_token: 'old', workflow: { nodes: [], links: [], version: 0.4 } } });
  const request = JSON.parse((await response)[0]);
  ws.send(JSON.stringify({ type: 'result', request_id: request.request_id, ok: false, error: { code: 'STALE_STATE', message: 'Changed since read' } }));
  const rejected = await pending;
  assert.equal(rejected.isError, true); assert.equal(rejected.structuredContent.code, 'STALE_STATE');
  const invalid = await client.callTool({ name: 'workflow_replace', arguments: { workflow_tab_id: id, expected_token: 'old', workflow: { '1': { class_type: 'SaveImage', inputs: {} } } } });
  assert.equal(invalid.isError, true);
  ws.close(); await wait(() => http.browserBridge.list().length === 0);
});
