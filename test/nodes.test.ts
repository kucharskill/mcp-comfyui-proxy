import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Sessions } from '../src/sessions.js';
import { startMcp } from '../src/mcp.js';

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

test('node discovery is fresh, paged, compact and authenticated; exact lookup preserves the native definition', async t => {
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
  const upstream = createServer((req, res) => {
    if (req.url === '/base/') { res.setHeader('set-cookie', 'sid=node-cookie; HttpOnly; Path=/base'); res.end('backend'); return; }
    if (req.url === '/base/auth') { res.end('ok'); return; }
    assert.equal(req.headers.authorization, authorization);
    assert.equal(req.headers.cookie, 'sid=node-cookie');
    paths.push(req.url!); res.setHeader('content-type', 'application/json');
    if (req.url === '/base/object_info') res.end(JSON.stringify(catalog));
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
  catalog.NewImage = { input: {}, output: ['IMAGE'], category: 'image' };
  assert.equal((await call({ query: 'image' })).total, 2, 'Discovery must use the current backend catalog');
  paths.length = 0;
  const detail = await call({ node_type: specialType });
  assert.deepEqual(detail, { session_id: session.session_id, node_type: specialType, definition });
  assert.deepEqual(paths, ['/base/object_info/' + encodeURIComponent(specialType)]);
  assert(!JSON.stringify(detail).includes(authorization)); assert(!JSON.stringify(detail).includes('node-cookie'));
  const missing = await client.callTool({ name: 'backend_node_info', arguments: { session_id: session.session_id, node_type: 'Unknown' } });
  assert(missing.isError); assert.deepEqual(JSON.parse(text(missing)), {
    session_id: session.session_id, error: 'NODE_TYPE_NOT_FOUND', node_type: 'Unknown',
  });
  assert.match(JSON.stringify(await sessions.status(session.session_id)), /"browser_connections":0/);
});

test('node info rejects bad arguments before backend requests and reports HTTP, login and malformed schema errors', async t => {
  let mode = 'ok', requests = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    requests++;
    if (mode === 'unauthorized') { res.writeHead(401).end(); return; }
    if (mode === 'missing') { res.writeHead(404).end(); return; }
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
});
