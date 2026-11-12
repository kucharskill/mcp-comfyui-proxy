import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startMcp } from '../src/mcp.js';
import { Sessions } from '../src/sessions.js';
import { BrowserBridge, bridgePath } from '../src/browser.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
async function browser(url: string) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + bridgePath, { origin: url });
  const welcome = once(ws, 'message'); await once(ws, 'open'); await welcome;
  return ws;
}
async function publish(ws: WebSocket, tabs: unknown[]) {
  ws.send(JSON.stringify({ type: 'tabs', tabs }));
  const pong = once(ws, 'pong'); ws.ping(); await pong;
}
const tab = (id: string) => ({ workflow_tab_id: id, name: id, active: true, modified: false, temporary: true });
const graph = { nodes: [{ id: 1, type: 'TestNode', pos: [11, 22], widgets_values: ['hello'] }], links: [], groups: [{ title: 'Group' }], version: 0.4 };

test('workflow tools route across pages and sessions; JSON/file round trip preserves workflow metadata', async t => {
  const upstream = createServer((_req, res) => res.end('ok'));
  const sessions = new Sessions(async () => {});
  const app = await startMcp(0, sessions);
  const client = new Client({ name: 'workflow-test', version: '1' });
  const dir = await mkdtemp(join(tmpdir(), 'comfy-workflow-test-'));
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await client.close(); await app.close(); await stop(upstream); await rm(join(dir, 'workflow.json'), { force: true }); await rmdir(dir); });
  const target = await listen(upstream);
  const a = await sessions.connect(target) as { session_id: string; proxy_url: string };
  const b = await sessions.connect(target + '/second/') as { session_id: string; proxy_url: string };
  const pageA = await browser(a.proxy_url.slice(0, -1)), pageB = await browser(a.proxy_url.slice(0, -1));
  sockets.push(pageA, pageB);
  await publish(pageA, [tab('a')]); await publish(pageB, [tab('b')]);
  let state = structuredClone(graph);
  pageA.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type !== 'request') return;
    if (message.method === 'replace') state = message.workflow;
    pageA.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true, result: {
      workflow_tab_id: 'a', workflow: state, modified: message.method === 'replace', temporary: true,
      ...(message.method === 'replace' ? { replaced: true, saved: false } : {}),
    } }));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const args = { session_id: a.session_id, workflow_tab_id: 'a' };
  const output = join(dir, 'workflow.json');
  const first = await client.callTool({ name: 'workflow_read', arguments: { ...args, file: output } });
  assert(!first.isError); assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), graph);
  assert(!JSON.stringify(first).includes('widgets_values'));
  assert((await client.callTool({ name: 'workflow_read', arguments: { ...args, file: output } })).isError);
  const changed = { ...graph, groups: [{ title: 'Changed' }] };
  const replaced = await client.callTool({ name: 'workflow_replace', arguments: { ...args, workflow: changed } });
  assert(!replaced.isError); assert.match(JSON.stringify(replaced), /saved/);
  assert.deepEqual(state, changed);
  const read = await client.callTool({ name: 'workflow_read', arguments: args });
  assert(!read.isError); assert.match(JSON.stringify(read), /Changed/);
  assert(!(await client.callTool({ name: 'workflow_replace', arguments: { ...args, file: output } })).isError);
  assert.deepEqual(state, graph);
  await assert.rejects(sessions.workflowRequest(b.session_id, 'a', 'read'), /TAB_NOT_FOUND/);
  await assert.rejects(sessions.workflowRequest('unknown', 'a', 'read'), /SESSION_NOT_FOUND/);
  await publish(pageA, []);
  await assert.rejects(sessions.workflowRequest(a.session_id, 'a', 'read'), /TAB_NOT_FOUND/);
  assert((await client.callTool({ name: 'workflow_replace', arguments: { ...args, workflow: { '1': { class_type: 'TestNode' } } } })).isError);
});

test('bridge ignores another page response and cancels requests on tab close/disconnect/timeout', async t => {
  const bridge = new BrowserBridge(() => {}, 100);
  const server = createServer();
  const url = await listen(server);
  server.on('upgrade', (req, socket, head) => bridge.upgrade(req, socket as import('node:net').Socket, head, url));
  const a = await browser(url), b = await browser(url);
  t.after(async () => { a.terminate(); b.terminate(); bridge.close(); await stop(server); });
  await publish(a, [tab('a')]); await publish(b, [tab('b')]);
  const requested = once(a, 'message');
  const read = bridge.request('a', 'read');
  const request = JSON.parse(String((await requested)[0]));
  b.send(JSON.stringify({ type: 'result', request_id: request.request_id, ok: true, result: { workflow_tab_id: 'a', stolen: true } }));
  await publish(b, [tab('b')]);
  a.send(JSON.stringify({ type: 'result', request_id: request.request_id, ok: true, result: { workflow_tab_id: 'a', correct: true } }));
  assert.deepEqual(await read, { workflow_tab_id: 'a', correct: true });
  const closing = assert.rejects(bridge.request('a', 'read'), /TAB_CLOSED/);
  await publish(a, []); await closing;
  const disconnected = assert.rejects(bridge.request('b', 'read'), /BROWSER_DISCONNECTED/);
  b.close(); await once(b, 'close'); await disconnected;
  await publish(a, [tab('a')]);
  await assert.rejects(bridge.request('a', 'replace', graph), /BROWSER_TIMEOUT_OUTCOME_UNKNOWN/);
  assert.equal(bridge.status().browser_connections, 1);
});
