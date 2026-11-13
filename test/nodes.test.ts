import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Sessions } from '../src/sessions.ts';
import { startMcp } from '../src/mcp.ts';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/`;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
const text = (reply: Awaited<ReturnType<Client['callTool']>>) => {
  assert.equal(reply.content[0].type, 'text'); return (reply.content[0] as { text: string }).text;
};

test('node discovery shares a session cache across queries and pages; upload clears catalog and exact definitions', async t => {
  const authorization = 'Basic nodes-auth', specialType = 'Loader: 🧩|V2';
  const definition = { name: specialType, display_name: 'Checkpoint Loader', description: 'Choose a checkpoint.', category: 'loaders',
    input: { required: { ckpt_name: [['model ą.safetensors', 'folder/model2.safetensors'], { default: 'model ą.safetensors' }] },
      optional: { strength: ['FLOAT', { default: 1, min: 0, max: 2 }] }, hidden: { unique_id: 'UNIQUE_ID' } },
    input_order: { required: ['ckpt_name'], optional: ['strength'] },
    output: ['MODEL', 'CLIP', 'VAE'], output_name: ['model', 'clip', 'vae'], output_is_list: [false, false, false],
    is_input_list: false, output_node: false, api_node: false,
    search_aliases: ['load weights'], custom_future_flag: { preserve: true } };
  const catalog: Record<string, unknown> = {
    ZSampler: { input: {}, output: ['LATENT'], category: 'sampling', description: 'z'.repeat(5000) },
    [specialType]: definition,
    AImage: { input: {}, output: ['IMAGE'], display_name: null, category: 'image', description: null, search_aliases: null },
  };
  const paths: string[] = [];
  let uploadStatus = 200;
  const upstream = createServer((req, res) => {
    if (req.url === '/base/') { res.setHeader('set-cookie', 'sid=node-cookie; HttpOnly; Path=/base'); res.end('backend'); return; }
    if (req.url === '/base/auth') { res.end('ok'); return; }
    assert.equal(req.headers.authorization, authorization);
    assert.equal(req.headers.cookie, 'sid=node-cookie');
    paths.push(req.url!); res.setHeader('content-type', 'application/json');
    if (req.url === '/base/object_info') res.end(JSON.stringify(catalog));
    else if (req.url === '/base/upload/image' && req.method === 'POST') { req.resume(); res.statusCode = uploadStatus; res.end('{"name":"new.png","subfolder":"","type":"input"}'); }
    else if (req.url === '/base/object_info/' + encodeURIComponent(specialType)) res.end(JSON.stringify({ [specialType]: definition }));
    else res.end('{}');
  });
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'node-info-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await close(upstream); });
  const session = await sessions.connect(new URL('base/', await listen(upstream)).href) as { session_id: string; proxy_url: string };
  await fetch(session.proxy_url + 'auth', { headers: { authorization } });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  async function call(args: Record<string, unknown>) {
    const reply = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id, ...args } });
    assert(!reply.isError, text(reply)); return JSON.parse(text(reply));
  }
  const search = await call({ query: 'LOAD weights' });
  assert.equal(search.total, 1); assert.equal(search.next_offset, null);
  assert.deepEqual(search.nodes.map((node: any) => node.node_type), [specialType]);
  assert(!JSON.stringify(search).includes('safetensors'));
  const first = await call({ limit: 2 });
  assert.deepEqual(first.nodes.map((node: any) => node.node_type), ['AImage', specialType]);
  assert.equal(first.nodes[0].display_name, 'AImage'); assert.equal(first.nodes[0].description, '');
  assert.equal(first.next_offset, 2); assert.equal(first.total, 3);
  const second = await call({ offset: first.next_offset, limit: 2 });
  assert.equal(second.nodes[0].node_type, 'ZSampler'); assert.equal(second.nodes[0].description.length, 300);
  assert.equal(second.next_offset, null);
  assert.deepEqual((await call({ offset: 100 })).nodes, []);
  assert.deepEqual((await call({ query: 'not available' })).nodes, []);
  assert.deepEqual(paths, ['/base/object_info'], 'All queries and pages must share one catalog request');
  catalog.NewImage = { input: {}, output: ['IMAGE'], category: 'image' };
  assert.equal((await call({ query: 'image' })).total, 1, 'The catalog remains cached without a TTL');
  uploadStatus = 400;
  const failedUpload = await fetch(session.proxy_url + 'upload/image', { method: 'POST', body: 'upload' }); await failedUpload.text();
  assert.equal((await call({ query: 'image' })).total, 1);
  assert.equal(paths.filter(path => path === '/base/object_info').length, 1, 'Failed uploads must not evict the catalog');
  uploadStatus = 200;
  paths.length = 0;
  const detail = await call({ node_type: specialType });
  assert.deepEqual(detail, { session_id: session.session_id, node_type: specialType, definition });
  assert.deepEqual(paths, ['/base/object_info/' + encodeURIComponent(specialType)]);
  await call({ node_type: specialType }); assert.equal(paths.length, 1);
  const upload = await fetch(session.proxy_url + 'upload/image', { method: 'POST', body: 'upload' }); await upload.text();
  assert.equal((await call({ query: 'image' })).total, 2);
  await call({ node_type: specialType });
  assert.deepEqual(paths, ['/base/object_info/' + encodeURIComponent(specialType), '/base/upload/image',
    '/base/object_info', '/base/object_info/' + encodeURIComponent(specialType)]);
  assert(!JSON.stringify(detail).includes(authorization)); assert(!JSON.stringify(detail).includes('node-cookie'));
  const missing = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id, node_type: 'Unknown' } });
  assert(missing.isError); assert.deepEqual(JSON.parse(text(missing)), {
    session_id: session.session_id, error: 'NODE_TYPE_NOT_FOUND', node_type: 'Unknown',
  });
  await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id, node_type: 'Unknown' } });
  assert.equal(paths.filter(path => path.endsWith('/Unknown')).length, 2, 'Missing node types must not be cached');
  assert.match(JSON.stringify(await sessions.status(session.session_id)), /"browser_connections":0/);
});

test('node reads deduplicate concurrent calls, retry transient failures and start fresh after reconnect', async t => {
  let calls = 0, transient = 1, catalogVersion = 1;
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    calls++;
    if (transient-- > 0) { res.writeHead(503).end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ Example: { input: {}, output: ['IMAGE'], description: String(catalogVersion) } }));
  });
  const sessions = new Sessions(async () => {}, 1000, null);
  t.after(async () => { await sessions.close(); await close(upstream); });
  const url = await listen(upstream);
  const first = await sessions.connect(url) as { session_id: string; proxy_url: string };
  const args = { node_type: 'Example', offset: 0, limit: 30 };
  const results = await Promise.all(Array.from({ length: 8 }, () => sessions.backendNodeInfo(first.session_id, args)));
  assert(results.every(result => result.definition?.description === '1')); assert.equal(calls, 2);
  catalogVersion = 2;
  assert.equal((await sessions.backendNodeInfo(first.session_id, args)).definition?.description, '1');
  assert.equal(calls, 2);
  await fetch(first.proxy_url + 'auth', { headers: { authorization: 'Basic changed-auth' } });
  const afterAuth = calls;
  assert.equal((await sessions.backendNodeInfo(first.session_id, args)).definition?.description, '2');
  assert.equal(calls, afterAuth + 1, 'Changed Authorization must invalidate the old cache');
  catalogVersion = 3;
  const second = await sessions.connect(url) as { session_id: string };
  const beforeReconnectRead = calls;
  assert.equal((await sessions.backendNodeInfo(second.session_id, args)).definition?.description, '3');
  assert.equal(calls, beforeReconnectRead + 1);
  await assert.rejects(sessions.backendNodeInfo(first.session_id, args), /SESSION_NOT_FOUND/);
});

test('node info rejects bad arguments before backend requests and reports HTTP, login and malformed schema errors', async t => {
  let mode = 'ok', requests = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    requests++;
    if (mode === 'unauthorized') { res.writeHead(401).end(); return; }
    if (mode === 'missing') { res.writeHead(404).end(); return; }
    if (mode === 'transient') { res.writeHead(503).end(); return; }
    if (mode === 'login') { res.setHeader('content-type', 'text/html'); res.end('<html>login</html>'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(mode === 'invalid' ? { Broken: { input: null, output: [] } } : {}));
  });
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'node-errors-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await close(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string };
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  for (const args of [{ node_type: '.' }, { node_type: '..' }, { node_type: '' },
    { node_type: 'X', query: 'x' }, { node_type: 'X', offset: 2 }, { node_type: 'X', limit: 1 },
    { offset: -1 }, { limit: 101 }, { unexpected: true }]) {
    const reply = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id, ...args } });
    assert(reply.isError);
  }
  const unknown = await client.callTool({ name: 'backend_node_info', arguments: { session_id: 'unknown' } });
  assert(unknown.isError); assert.match(text(unknown), /SESSION_NOT_FOUND/);
  assert.equal(requests, 0);
  for (const [next, error] of [['unauthorized', 'BACKEND_HTTP_401'], ['missing', 'BACKEND_HTTP_404'],
    ['login', 'BACKEND_INVALID_NODE_INFO'], ['invalid', 'BACKEND_INVALID_NODE_INFO']]) {
    mode = next;
    const reply = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id } });
    assert(reply.isError); assert.equal(text(reply), error);
  }
  assert.equal(requests, 4);
  mode = 'transient';
  const exhausted = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id } });
  assert(exhausted.isError); assert.equal(text(exhausted), 'BACKEND_HTTP_503'); assert.equal(requests, 7);
  mode = 'ok';
  const recovered = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id } });
  assert(!recovered.isError); assert.equal(requests, 8, 'Exhausted failures must not remain cached');
});
