import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { mkdtemp, readFile, writeFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startMcp } from '../src/mcp.ts';
import { Sessions } from '../src/sessions.ts';
import { BrowserBridge, bridgePath } from '../src/browser.ts';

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
const tab = (id: string) => ({ workflow_tab_id: id, name: id, active: true, modified: false, temporary: true, workflow_uuid: graph.id });
const graph = { id: 'a6e21aad-53d6-44a5-a41e-dc07ab266f0f', nodes: [{ id: 1, type: 'TestNode', pos: [11, 22], widgets_values: ['hello'] }], links: [], groups: [{ title: 'Group' }], version: 0.4 };

test('application heartbeat echoes its ID without logging noise or changing workflow IDs', async t => {
  const events: string[] = [], bridge = new BrowserBridge(event => { events.push(event); });
  const server = createServer();
  const url = await listen(server);
  server.on('upgrade', (req, socket, head) => bridge.upgrade(req, socket as Socket, head, url));
  const ws = await browser(url);
  t.after(async () => { ws.terminate(); bridge.close(); await stop(server); });
  await publish(ws, [tab('a')]);
  const before = bridge.status(); events.length = 0;
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'ping', id: 'heartbeat-123' }));
  assert.deepEqual(JSON.parse((await reply)[0].toString()), { type: 'pong', id: 'heartbeat-123' });
  assert.deepEqual(bridge.status(), before); assert.deepEqual(events, []);
});

test('file-only workflow tools route across pages and sessions and preserve workflow metadata', async t => {
  const upstream = createServer((_req, res) => res.end('ok'));
  const sessions = new Sessions(async () => {}, 10_000, null);
  const app = await startMcp(0, sessions);
  const client = new Client({ name: 'workflow-test', version: '1' });
  const dir = await mkdtemp(join(tmpdir(), 'comfy-workflow-test-'));
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await client.close(); await app.close(); await stop(upstream);
    for (const name of ['workflow.json', 'changed.json', 'read.json', 'other.json']) await rm(join(dir, name), { force: true });
    await rmdir(dir); });
  const target = await listen(upstream);
  const a = await sessions.connect(target) as { session_id: string; proxy_url: string };
  const b = await sessions.connect(target + '/second/') as { session_id: string; proxy_url: string };
  const pageA = await browser(a.proxy_url.slice(0, -1)), pageB = await browser(a.proxy_url.slice(0, -1));
  const otherPage = await browser(b.proxy_url.slice(0, -1));
  sockets.push(pageA, pageB, otherPage);
  await publish(pageA, [tab('a')]); await publish(pageB, [tab('b')]);
  await publish(otherPage, [tab('a')]);
  const getId = async (sessionId: string, name: string) => {
    const status = await sessions.status(sessionId) as { workflows_opened: { id: string; name: string }[] };
    return status.workflows_opened.find(t => t.name === name)!.id;
  };
  const workflowId = await getId(a.session_id, 'a'), otherId = await getId(b.session_id, 'a');
  assert.match(JSON.stringify(await sessions.status(a.session_id)), new RegExp(graph.id));
  assert.match(workflowId, new RegExp(`^${a.session_id}-w\\d+$`)); assert.notEqual(workflowId, otherId);
  await publish(pageA, [tab('a')]); assert.equal(await getId(a.session_id, 'a'), workflowId);
  otherPage.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'request') otherPage.send(JSON.stringify({ type: 'result', request_id: message.request_id,
      ok: true, result: { workflow_tab_id: 'a', workflow: graph, modified: false, temporary: true } }));
  });
  let state = structuredClone(graph);
  let runCount = 0, rejectRun = false, replaceCount = 0, rejectReplacement = false;
  pageA.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type !== 'request') return;
    if (message.method === 'run') {
      runCount++;
      pageA.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true, result: {
        workflow_tab_id: 'a', ...(rejectRun ? { accepted: false, http_status: 400,
          error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' },
          node_errors: { '1': { class_type: 'TestNode', errors: [{ type: 'value_not_in_list', message: 'Model missing', details: 'missing.safetensors', extra_info: { secret: 'input-secret' } }] } },
        } : { accepted: true, prompt_id: `queued-${runCount}` }),
      } })); return;
    }
    if (message.method === 'replace') {
      replaceCount++;
      if (rejectReplacement) {
        pageA.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true, result: {
          workflow_tab_id: 'a', error: 'WORKFLOW_VALIDATION_FAILED', validation: { valid: false, validator: 'frontend', error_count: 1,
            errors: [{ code: 'REFERENCE_MISSING', message: 'missing.png', node_id: '1', field: 'image' }] },
        } })); return;
      }
      state = message.workflow;
    }
    pageA.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true, result: {
      workflow_tab_id: 'a', workflow: state, modified: message.method === 'replace', temporary: true,
      ...(message.method === 'replace' ? { replaced: true, saved: false } : {}),
    } }));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const tools = (await client.listTools()).tools;
  for (const tool of tools.filter(t => ['workflow_download', 'workflow_upload'].includes(t.name))) {
    assert.deepEqual(tool.inputSchema.required, ['id', 'file']);
    assert(!('session_id' in tool.inputSchema.properties!) && !('workflow_tab_id' in tool.inputSchema.properties!));
    assert(!('workflow' in tool.inputSchema.properties!));
  }
  const args = { id: workflowId };
  assert.deepEqual(tools.find(tool => tool.name === 'run')!.inputSchema.required, ['id']);
  const accepted = await client.callTool({ name: 'run', arguments: args });
  assert(!accepted.isError);
  assert.deepEqual(JSON.parse((accepted.content as { text: string }[])[0].text), { id: workflowId, accepted: true, prompt_id: 'queued-1' });
  assert.equal(runCount, 1); assert.deepEqual(state, graph);
  rejectRun = true;
  const rejected = await client.callTool({ name: 'run', arguments: args });
  assert.equal(rejected.isError, true);
  const rejection = JSON.parse((rejected.content as { text: string }[])[0].text);
  assert.equal(rejection.accepted, false); assert.equal(rejection.http_status, 400);
  assert.equal(rejection.node_errors['1'].errors[0].details, 'missing.safetensors');
  assert(!JSON.stringify(rejected).includes('input-secret'));
  assert.equal(runCount, 2);
  assert((await client.callTool({ name: 'run', arguments: { id: 'unknown' } })).isError);
  const output = join(dir, 'workflow.json');
  const first = await client.callTool({ name: 'workflow_download', arguments: { ...args, file: output } });
  assert(!first.isError); assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), graph);
  assert(!JSON.stringify(first).includes('widgets_values'));
  assert((await client.callTool({ name: 'workflow_download', arguments: { ...args, file: output } })).isError);
  const changed = { ...graph, groups: [{ title: 'Changed' }] };
  const input = join(dir, 'changed.json');
  await writeFile(input, JSON.stringify(changed));
  assert((await client.callTool({ name: 'workflow_download', arguments: args })).isError);
  assert((await client.callTool({ name: 'workflow_upload', arguments: { ...args, workflow: changed } })).isError);
  assert((await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: input, workflow: changed } })).isError);
  const replaced = await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: input } });
  assert(!replaced.isError); assert.match(JSON.stringify(replaced), /saved/);
  assert.deepEqual(state, changed);
  const read = await client.callTool({ name: 'workflow_download', arguments: { ...args, file: join(dir, 'read.json') } });
  assert(!read.isError); assert.deepEqual(JSON.parse(await readFile(join(dir, 'read.json'), 'utf8')), changed);
  assert(!JSON.stringify(read).includes('widgets_values'));
  assert(!JSON.stringify(read).includes('workflow_tab_id'));
  const replacedBefore = replaceCount;
  await writeFile(input, '{invalid json');
  const invalidJson = await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: input } });
  assert(invalidJson.isError); assert.match(JSON.stringify(invalidJson), /WORKFLOW_INVALID_JSON/);
  assert.equal(replaceCount, replacedBefore); assert.deepEqual(state, changed);
  await writeFile(input, JSON.stringify(graph)); rejectReplacement = true;
  const invalidGraph = await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: input } });
  assert(invalidGraph.isError);
  const issues = JSON.parse((invalidGraph.content as { text: string }[])[0].text);
  assert.equal(issues.error, 'WORKFLOW_VALIDATION_FAILED'); assert.equal(issues.id, workflowId);
  assert.equal(issues.validation.errors[0].code, 'REFERENCE_MISSING'); assert.deepEqual(state, changed);
  rejectReplacement = false;
  const other = await client.callTool({ name: 'workflow_download', arguments: { id: otherId, file: join(dir, 'other.json') } });
  assert(!other.isError); assert.deepEqual(JSON.parse(await readFile(join(dir, 'other.json'), 'utf8')), graph);
  assert(!(await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: output } })).isError);
  assert.deepEqual(state, graph);
  await writeFile(input, JSON.stringify({ '1': { class_type: 'TestNode' } }));
  assert((await client.callTool({ name: 'workflow_upload', arguments: { ...args, file: input } })).isError);
  assert.deepEqual(state, graph);
  await assert.rejects(sessions.workflowRequest('unknown', 'read'), /WORKFLOW_NOT_FOUND/);
  await publish(pageA, []);
  await assert.rejects(sessions.workflowRequest(workflowId, 'read'), /WORKFLOW_NOT_FOUND/);
  await publish(pageA, [tab('a')]);
  const reopenedId = await getId(a.session_id, 'a');
  assert.notEqual(reopenedId, workflowId);
  await sessions.disconnect(a.session_id);
  await assert.rejects(sessions.workflowRequest(reopenedId, 'read'), /WORKFLOW_NOT_FOUND/);
  assert(!(await client.callTool({ name: 'workflow_download', arguments: { id: otherId, file: join(dir, 'other.json'), overwrite: true } })).isError);
});

test('bridge ignores another page response and cancels requests on tab close/disconnect/timeout', async t => {
  const bridge = new BrowserBridge(() => {}, 100);
  const server = createServer();
  const url = await listen(server);
  server.on('upgrade', (req, socket, head) => bridge.upgrade(req, socket as import('node:net').Socket, head, url));
  const a = await browser(url), b = await browser(url);
  t.after(async () => { a.terminate(); b.terminate(); bridge.close(); await stop(server); });
  await publish(a, [tab('a')]); await publish(b, [tab('b')]);
  const idA = bridge.status().workflows_opened.find(t => t.name === 'a')!.id;
  const idB = bridge.status().workflows_opened.find(t => t.name === 'b')!.id;
  const requested = once(a, 'message');
  const read = bridge.request(idA, 'read');
  const request = JSON.parse(String((await requested)[0]));
  b.send(JSON.stringify({ type: 'result', request_id: request.request_id, ok: true, result: { workflow_tab_id: 'a', stolen: true } }));
  await publish(b, [tab('b')]);
  a.send(JSON.stringify({ type: 'result', request_id: request.request_id, ok: true, result: { workflow_tab_id: 'a', correct: true } }));
  assert.deepEqual(await read, { id: idA, correct: true });
  const closing = assert.rejects(bridge.request(idA, 'read'), /TAB_CLOSED/);
  await publish(a, []); await closing;
  const disconnected = assert.rejects(bridge.request(idB, 'read'), /BROWSER_DISCONNECTED/);
  b.close(); await once(b, 'close'); await disconnected;
  await publish(a, [tab('a')]);
  const reopenedId = bridge.status().workflows_opened.find(t => t.name === 'a')!.id;
  await assert.rejects(bridge.request(reopenedId, 'replace', graph), /BROWSER_TIMEOUT_OUTCOME_UNKNOWN/);
  assert.equal(bridge.status().browser_connections, 1);
});

test('workflow_new follows focus events, falls back to first connection and returns the newly inventoried id', async t => {
  const upstream = createServer((_req, res) => res.end('backend'));
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'workflow-lifecycle-test', version: '1' });
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await client.close(); await app.close(); await stop(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string; proxy_url: string };
  const first = await browser(session.proxy_url.slice(0, -1)), second = await browser(session.proxy_url.slice(0, -1));
  sockets.push(first, second);
  const inventories = new Map<WebSocket, ReturnType<typeof tab>[]>(), created: string[] = [];
  for (const [socket, label] of [[first, 'first'], [second, 'second']] as const) {
    inventories.set(socket, [tab(label)]);
    await publish(socket, inventories.get(socket)!);
    socket.on('message', async raw => {
      const message = JSON.parse(raw.toString());
      if (message.type !== 'request') return;
      const items = inventories.get(socket)!;
      if (message.method === 'new') {
        created.push(label);
        const item = { ...tab(label + '-new-' + created.length), path: null };
        for (const previous of items) previous.active = false;
        items.push(item);
        await publish(socket, items);
        socket.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true,
          result: { workflow_tab_id: item.workflow_tab_id, name: item.name, path: null, modified: false, temporary: true } }));
      } else if (message.method === 'save') {
        const item = items.find(t => t.workflow_tab_id === message.workflow_tab_id)!;
        if (!message.name) socket.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: false, error: { code: 'NAME_REQUIRED' } }));
        else {
          const saved = { ...item, name: message.name, path: 'workflows/' + message.name, temporary: false, modified: false };
          items.splice(items.indexOf(item), 1, saved); await publish(socket, items);
          socket.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true,
            result: { workflow_tab_id: saved.workflow_tab_id, name: saved.name, path: saved.path, modified: false, temporary: false, saved: true } }));
        }
      }
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const create = async () => {
    const response = await client.callTool({ name: 'workflow_new', arguments: { session_id: session.session_id } });
    assert(!response.isError, JSON.stringify(response));
    const value = JSON.parse((response.content as { text: string }[])[0].text);
    const status = await sessions.status(session.session_id) as { workflows_opened: { id: string; path: string | null; active: boolean }[] };
    assert(status.workflows_opened.some(tab => tab.id === value.id && tab.active));
    assert(!('workflow' in value) && !('workflow_tab_id' in value));
    return value;
  };
  const initial = await create(); assert.match(initial.name, /^first-new/);
  second.send(JSON.stringify({ type: 'focus' })); await publish(second, inventories.get(second)!);
  const focused = await create(); assert.match(focused.name, /^second-new/); assert.notEqual(focused.id, initial.id);
  const missing = await client.callTool({ name: 'workflow_save', arguments: { id: focused.id } });
  assert(missing.isError); assert.match(JSON.stringify(missing), /NAME_REQUIRED/);
  const saved = await client.callTool({ name: 'workflow_save', arguments: { id: focused.id, name: 'scene.json' } });
  assert(!saved.isError);
  assert.deepEqual(JSON.parse((saved.content as { text: string }[])[0].text), {
    id: focused.id, name: 'scene.json', path: 'workflows/scene.json', modified: false, temporary: false, saved: true,
  });
  first.send(JSON.stringify({ type: 'focus' })); await publish(first, inventories.get(first)!);
  assert.match((await create()).name, /^first-new/);
  first.close(); await once(first, 'close');
  assert.match((await create()).name, /^second-new/);
  assert.deepEqual(created, ['first', 'second', 'first', 'second']);
  await assert.rejects(sessions.workflowNew('unknown'), /SESSION_NOT_FOUND/);
  second.close(); await once(second, 'close');
  await assert.rejects(sessions.workflowNew(session.session_id), /BROWSER_NOT_CONNECTED/);
});

test('workflow_open returns existing ids across pages without activation and serializes simultaneous opens', async t => {
  const upstream = createServer((_req, res) => res.end('backend'));
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'workflow-open-test', version: '1' });
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const socket of sockets) socket.terminate(); await client.close(); await app.close(); await stop(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string; proxy_url: string };
  const first = await browser(session.proxy_url.slice(0, -1)), focused = await browser(session.proxy_url.slice(0, -1));
  sockets.push(first, focused);
  const saved = { ...tab('saved'), path: 'workflows/existing.json', temporary: false, modified: true };
  await publish(first, [saved]); await publish(focused, [tab('other')]);
  focused.send(JSON.stringify({ type: 'focus' })); await publish(focused, [tab('other')]);
  let firstRequests = 0, openRequests = 0;
  first.on('message', () => { firstRequests++; });
  const items = [{ ...tab('other'), path: null as string | null }];
  focused.on('message', async raw => {
    const message = JSON.parse(raw.toString());
    if (message.type !== 'request') return;
    assert.equal(message.method, 'open'); openRequests++;
    if (message.path === 'workflows/missing.json') {
      focused.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: false, error: { code: 'WORKFLOW_NOT_FOUND' } })); return;
    }
    const item = { ...tab('opened-' + openRequests), path: message.path, temporary: false };
    for (const previous of items) previous.active = false;
    items.push(item); await publish(focused, items);
    focused.send(JSON.stringify({ type: 'result', request_id: message.request_id, ok: true, result: {
      workflow_tab_id: item.workflow_tab_id, name: item.name, path: item.path, modified: false, temporary: false,
      ...(message.path === 'workflows/race.json' ? { error: 'WORKFLOW_ALREADY_OPEN' } : {}),
    } }));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const initial = await sessions.status(session.session_id) as { workflows_opened: { id: string; path: string | null }[] };
  assert(!('workflow_tabs' in initial));
  const existingId = initial.workflows_opened.find(tab => tab.path === saved.path)!.id;
  const open = (path: string) => client.callTool({ name: 'workflow_open', arguments: { session_id: session.session_id, path } });
  const duplicate = await open(saved.path);
  assert(duplicate.isError);
  assert.deepEqual(JSON.parse((duplicate.content as { text: string }[])[0].text), { error: 'WORKFLOW_ALREADY_OPEN', session_id: session.session_id, id: existingId });
  assert.equal(openRequests, 0); assert.equal(firstRequests, 0);
  const pair = await Promise.all([open('workflows/project/scene.json'), open('workflows/project/scene.json')]);
  assert(!pair[0].isError && pair[1].isError);
  const opened = JSON.parse((pair[0].content as { text: string }[])[0].text);
  assert.equal(opened.path, 'workflows/project/scene.json'); assert.equal(opened.session_id, session.session_id);
  assert.equal(JSON.parse((pair[1].content as { text: string }[])[0].text).id, opened.id);
  assert.equal(openRequests, 1); assert.equal(firstRequests, 0);
  const unchanged = await sessions.status(session.session_id) as { workflows_opened: { id: string; modified: boolean; active: boolean }[] };
  assert(unchanged.workflows_opened.find(tab => tab.id === existingId)!.modified);
  const race = await open('workflows/race.json');
  assert(race.isError); assert.match(JSON.stringify(race), /WORKFLOW_ALREADY_OPEN/);
  assert((await open('workflows/missing.json')).isError);
  const before = openRequests;
  for (const invalid of ['../outside.json', 'workflows/../outside.json', 'http://other/file.json', 'workflows/notes.txt']) {
    assert((await open(invalid)).isError);
  }
  assert.equal(openRequests, before);
  await assert.rejects(sessions.workflowOpen('unknown', saved.path), /SESSION_NOT_FOUND/);
});
