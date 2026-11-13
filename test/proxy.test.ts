import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { WebSocket, WebSocketServer } from 'ws';
import { Sessions } from '../src/sessions.js';
import { createSessionProxy } from '../src/proxy.js';
import { startMcp } from '../src/mcp.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { scriptPath } from '../src/inject.js';

type Status = { session_id: string; proxy_url: string; probe_status: number; cookie_count: number; reverse_proxy_log_path: string };
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/`;
}
async function stop(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

test('connect probes first, accepts auth pages, replaces and forgets sessions', async t => {
  const upstream = createServer((_req, res) => { res.writeHead(401, { 'set-cookie': 'login=secret; HttpOnly; Path=/' }).end('login'); });
  const url = await listen(upstream);
  const opened: string[] = [];
  const sessions = new Sessions(async url => { opened.push(url); }, 150, null);
  t.after(async () => { await sessions.close(); await stop(upstream); });
  const first = await sessions.connect(url) as Status;
  assert.equal(first.probe_status, 401);
  assert.equal(first.cookie_count, 1);
  assert.deepEqual(opened, [first.proxy_url]);
  const second = await sessions.connect(url.replace(/\/$/, '')) as Status;
  assert.notEqual(second.session_id, first.session_id);
  assert.notEqual(second.proxy_url, first.proxy_url);
  await assert.rejects(sessions.status(first.session_id), /SESSION_NOT_FOUND/);
  await assert.rejects(fetch(first.proxy_url));
  await stop(upstream);
  await assert.rejects(sessions.connect(url), /BACKEND_UNREACHABLE/);
  assert.equal((await sessions.status(second.session_id) as Status).session_id, second.session_id);
  assert.equal(opened.length, 2);
  await sessions.disconnect(second.session_id);
  assert.deepEqual(await sessions.status(), { sessions: [] });
  await assert.rejects(sessions.disconnect(second.session_id), /SESSION_NOT_FOUND/);
});

test('timeout and browser launch failure do not leave sessions', async t => {
  const hanging = createServer(() => {});
  const url = await listen(hanging);
  const sessions = new Sessions(async () => { throw Error('no browser'); }, 60, null);
  t.after(async () => { await sessions.close(); await stop(hanging); });
  await assert.rejects(sessions.connect(url), /BACKEND_UNREACHABLE/);
  assert.deepEqual(await sessions.status(), { sessions: [] });
  hanging.removeAllListeners('request');
  hanging.on('request', (_req, res) => res.end('ok'));
  await assert.rejects(sessions.connect(url), /BROWSER_OPEN_FAILED/);
  assert.deepEqual(await sessions.status(), { sessions: [] });
});

test('HTTP streams bodies, cookies and authorization stay isolated, WS closes', async t => {
  const seen: { cookie?: string; authorization?: string; url?: string; origin?: string }[] = [];
  const upstream = createServer(async (req, res) => {
    seen.push({ cookie: req.headers.cookie, authorization: req.headers.authorization, url: req.url, origin: req.headers.origin });
    if (req.url === '/base/login') res.setHeader('set-cookie', ['sid=secret; HttpOnly; Path=/base', 'secure=yes; Secure; Path=/base']);
    if (req.url === '/base/logout') res.setHeader('set-cookie', 'sid=; Max-Age=0; Path=/base');
    if (req.url === '/base/redirect') { res.writeHead(302, { location: '/base/next?a=1' }).end(); return; }
    if (req.headers.range) { res.writeHead(206, { 'content-range': 'bytes 1-2/4' }).end(Buffer.from([1, 2])); return; }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    res.end(Buffer.concat(chunks));
  });
  const url = await listen(upstream);
  const wss = new WebSocketServer({ server: upstream });
  wss.on('connection', (ws, req) => { ws.send(req.headers.cookie ?? ''); ws.on('message', value => ws.send(value)); });
  const a = await createSessionProxy(new URL('base/', url));
  const b = await createSessionProxy(new URL('base/', url));
  t.after(async () => { await a.close(); await b.close(); wss.close(); await stop(upstream); });
  const login = await fetch(a.url + 'login');
  assert.equal(login.headers.get('set-cookie'), null);
  await login.text();
  await fetch(a.url + 'check', { headers: { cookie: 'foreign=bad', authorization: 'Bearer once', origin: a.url.slice(0, -1) } });
  assert.match(seen.at(-1)?.cookie ?? '', /sid=secret/);
  assert.doesNotMatch(seen.at(-1)?.cookie ?? '', /foreign/);
  assert.equal(seen.at(-1)?.authorization, 'Bearer once');
  assert.equal(seen.at(-1)?.origin, new URL(url).origin);
  await fetch(a.url + 'check'); assert.equal(seen.at(-1)?.authorization, 'Bearer once');
  await fetch(b.url + 'check');
  assert.equal(seen.at(-1)?.cookie, undefined);
  assert.equal(seen.at(-1)?.authorization, undefined);
  assert.equal(a.status().authorization_present, true);
  assert.equal(b.status().authorization_present, false);
  assert.match(a.requestHeaders(new URL('base/check', url).href).cookie, /sid=secret/);
  assert.equal(a.requestHeaders().authorization, 'Bearer once');
  assert.throws(() => a.requestHeaders('https://example.com/'), /CROSS_ORIGIN/);
  assert(!JSON.stringify(a.status()).includes('secret'));
  assert(!JSON.stringify(a.status()).includes('Bearer once'));
  await fetch(a.url + 'check', { headers: { authorization: 'Bearer replacement' } });
  assert.equal(a.requestHeaders().authorization, 'Bearer replacement');
  const binary = Buffer.from([0, 255, 1, 127]);
  assert.deepEqual(Buffer.from(await (await fetch(a.url + 'upload?q=1', { method: 'POST', body: binary })).arrayBuffer()), binary);
  assert.equal(seen.at(-1)?.url, '/base/upload?q=1');
  const range = await fetch(a.url + 'video', { headers: { range: 'bytes=1-2' } });
  assert.equal(range.status, 206); assert.deepEqual([...new Uint8Array(await range.arrayBuffer())], [1, 2]);
  const redirect = await fetch(a.url + 'redirect', { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), a.url + 'next?a=1');
  await fetch(a.url + 'logout');
  assert.doesNotMatch(a.requestHeaders(new URL('base/check', url).href).cookie ?? '', /sid=/);
  await fetch(a.url + 'login');
  assert.equal((await fetch(a.url + 'check', { headers: { origin: 'https://foreign.example' } })).status, 403);
  const ws = new WebSocket(a.url.replace('http:', 'ws:') + 'ws');
  const message = once(ws, 'message');
  await once(ws, 'open'); assert.match(String((await message)[0]), /sid=secret/);
  const closed = once(ws, 'close');
  // a.close is deliberately tested once here; cleanup uses an already closed server.
  await a.close(); await closed;
  assert.deepEqual(a.requestHeaders(), {});
  assert.equal(a.status().authorization_present, false);
  await fetch(b.url + 'logout');
  await assert.rejects(fetch(a.url));
});

test('redirect probe does not follow login; backend failure becomes 502', async t => {
  const upstream = createServer((_req, res) => res.writeHead(302, { location: 'https://login.invalid/' }).end());
  const url = await listen(upstream);
  const sessions = new Sessions(async () => {}, 10_000, null);
  t.after(async () => { await sessions.close(); await stop(upstream); });
  const session = await sessions.connect(url) as Status;
  assert.equal(session.probe_status, 302);
  const redirect = await fetch(session.proxy_url, { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), 'https://login.invalid/');
  await stop(upstream);
  const failure = await fetch(session.proxy_url);
  assert.equal(failure.status, 502);
  assert.match(JSON.stringify(await sessions.status()), /UPSTREAM_REQUEST_FAILED/);
});

test('secure HttpOnly cookies are retained for HTTPS requests only', async t => {
  const proxy = await createSessionProxy(new URL('https://example.com/'), [
    'auth=secret; Secure; HttpOnly; Path=/',
    'deleted=old; Max-Age=0; Path=/',
    'nested=yes; Path=/assets',
    'wrong=bad; Domain=other.example; Path=/',
  ]);
  t.after(() => proxy.close());
  assert.equal(proxy.requestHeaders().cookie, 'auth=secret');
  assert.match(proxy.requestHeaders('https://example.com/assets/file').cookie, /nested=yes/);
  assert.throws(() => proxy.requestHeaders('http://example.com/'), /CROSS_ORIGIN_REQUEST/);
  assert.equal(proxy.status().cookie_count, 2);
});

test('MCP HTTP exposes connect, status, disconnect with shared status including log path', async t => {
  const upstream = createServer((_req, res) => res.end('ok'));
  const url = await listen(upstream);
  const app = await startMcp(0, new Sessions(async () => {}, 10_000, null));
  const client = new Client({ name: 'test', version: '1' });
  const other = new Client({ name: 'other', version: '1' });
  t.after(async () => { await client.close(); await other.close(); await app.close(); await stop(upstream); });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  await other.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['backend_download', 'backend_history', 'backend_inputs_list', 'backend_node_info', 'backend_status', 'backend_upload', 'backend_workflow_list', 'connect', 'disconnect', 'run', 'status', 'workflow_download', 'workflow_new', 'workflow_open', 'workflow_save', 'workflow_upload']);
  const connected = await client.callTool({ name: 'connect', arguments: { url } });
  assert(!connected.isError);
  const status = await other.callTool({ name: 'status', arguments: {} });
  assert.match(JSON.stringify(status), /session_id/);
  const session = JSON.parse((connected.content as { text: string }[])[0].text) as Status;
  const inspected = await other.callTool({ name: 'status', arguments: { session_id: session.session_id } });
  const inspectedSession = JSON.parse((inspected.content as { text: string }[])[0].text) as Status;
  assert.deepEqual(inspectedSession, session);
  assert(session.reverse_proxy_log_path.endsWith(session.session_id + '.jsonl'));
  assert.match(await readFile(session.reverse_proxy_log_path, 'utf8'), /session.created/);
});

test('session logs record useful failures and writes without bodies, tokens or GET noise', async t => {
  const upstream = createServer((req, res) => {
    req.resume();
    if (req.url?.startsWith('/fail')) res.writeHead(403);
    res.end('ok');
  });
  const url = await listen(upstream);
  const wss = new WebSocketServer({ server: upstream });
  const sessions = new Sessions(async () => {}, 10_000, null);
  t.after(async () => { await sessions.close(); wss.close(); await stop(upstream); });
  const session = await sessions.connect(url) as Status;
  await fetch(session.proxy_url + 'assets/script.js');
  await fetch(session.proxy_url + 'prompt?token=query-secret', {
    method: 'POST', headers: { authorization: 'Bearer auth-secret', 'x-csrf-token': 'csrf-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'body-secret' }),
  });
  await fetch(session.proxy_url + 'fail?token=query-secret');
  const ws = new WebSocket(session.proxy_url.replace('http:', 'ws:') + 'ws?token=ws-secret');
  await once(ws, 'open'); ws.close(); await once(ws, 'close');
  const log = await sessions.status(session.session_id) as Status;
  const text = await readFile(log.reverse_proxy_log_path, 'utf8');
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  assert(events.some(e => e.event === 'session.created'));
  const post = events.find(e => e.event === 'http.end' && e.path === '/prompt');
  assert.equal(post.method, 'POST'); assert.equal(post.status, 200);
  assert.equal(post.authorization_present, true); assert.equal(post.csrf_header_present, true);
  assert.deepEqual(post.query_keys, ['token']);
  assert.equal(typeof post.duration_ms, 'number');
  assert(events.some(e => e.event === 'http.end' && e.status === 403));
  assert(events.some(e => e.event === 'ws.connect'));
  assert(events.some(e => e.event === 'ws.open' && e.status === 101));
  assert(!text.includes('/assets/script.js'));
  for (const secret of ['query-secret', 'auth-secret', 'csrf-secret', 'body-secret', 'ws-secret']) assert(!text.includes(secret));
  await stop(upstream);
  await fetch(session.proxy_url + 'unreachable');
  await sessions.status(session.session_id);
  const failed = await readFile(log.reverse_proxy_log_path, 'utf8');
  assert.match(failed, /upstream.error/); assert.match(failed, /ECONNREFUSED/);
  await sessions.disconnect(session.session_id);
  const closed = await readFile(log.reverse_proxy_log_path, 'utf8');
  assert.match(closed, /"reason":"disconnect"/);
  assert.match(closed, /ws.closed/);
  await assert.rejects(sessions.status(session.session_id), /SESSION_NOT_FOUND/);
});

test('untrusted HTTPS supports probing, Basic Auth, secure cookies and WSS', async t => {
  // Public test-only key; self-signed certificate deliberately has the wrong hostname.
  const credentials = 'Basic ' + Buffer.from('test-user:test-password').toString('base64');
  const challenge = 'Basic realm="comfy-test", charset="UTF-8"';
  const upstream = createHttpsServer({
    key: readFileSync(new URL('fixtures/backend-key.pem', import.meta.url)),
    cert: readFileSync(new URL('fixtures/backend-cert.pem', import.meta.url)),
  }, (req, res) => {
    if (req.headers.authorization !== credentials) {
      res.writeHead(401, { 'www-authenticate': challenge }).end('login');
      return;
    }
    if (req.url === '/login') res.setHeader('set-cookie', 'sid=secret; HttpOnly; Secure; Path=/');
    res.end(req.headers.cookie ?? 'authenticated');
  });
  const url = (await listen(upstream)).replace('http:', 'https:');
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== credentials) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => ws.send(req.headers.cookie ?? 'missing cookie'));
  });
  const sessions = new Sessions(async () => {}, 10_000, null);
  t.after(async () => { await sessions.close(); wss.close(); await stop(upstream); });
  // The ordinary validating client still rejects this certificate.
  await assert.rejects(fetch(url));
  const session = await sessions.connect(url) as Status;
  assert.equal(session.probe_status, 401);
  const unauthorized = await fetch(session.proxy_url);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), challenge);
  const login = await fetch(session.proxy_url + 'login', { headers: { authorization: credentials } });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('set-cookie'), null);
  const authenticated = await fetch(session.proxy_url);
  assert.equal(await authenticated.text(), 'sid=secret');
  // Once captured from HTTP, credentials are also reused for WSS upgrades.
  const ws = new WebSocket(session.proxy_url.replace('http:', 'ws:') + 'ws');
  const first = once(ws, 'message');
  await once(ws, 'open');
  assert.equal(String((await first)[0]), 'sid=secret');
  ws.close(); await once(ws, 'close');
  const status = JSON.stringify(await sessions.status());
  assert(!status.includes('secret') && !status.includes(credentials));
  const replacement = await sessions.connect(url) as Status;
  assert.equal((await fetch(replacement.proxy_url)).status, 401);
  await assert.rejects(sessions.status(session.session_id), /SESSION_NOT_FOUND/);
});

test('injects only HTML, decompresses with library and serves local no-cache script', async t => {
  const html = '<!doctype html><html><head><title>ComfyUI</title></head><body>Żółć</body></html>';
  const encodings = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync };
  const requested: string[] = [];
  const upstream = createServer((req, res) => {
    requested.push(req.url ?? '/');
    const codec = req.url?.slice(1) as keyof typeof encodings;
    if (encodings[codec]) {
      const data = encodings[codec](Buffer.from(html));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': codec, 'content-length': data.length,
        'content-security-policy': "script-src 'self'", etag: 'old', 'set-cookie': 'sid=secret; HttpOnly; Path=/' });
      res.end(data); return;
    }
    if (req.url === '/fragment') { res.setHeader('content-type', 'text/html'); res.end('<div>fragment</div>'); return; }
    if (req.url === '/latin') { res.setHeader('content-type', 'text/html; charset=iso-8859-1'); res.end('<body>original</body>'); return; }
    res.setHeader('content-type', 'application/json'); res.end('{"ok":true}');
  });
  const url = await listen(upstream);
  const events: string[] = [];
  const proxy = await createSessionProxy(new URL(url), [], event => { events.push(event); });
  t.after(async () => { await proxy.close(); await stop(upstream); });
  for (const codec of Object.keys(encodings)) {
    const response = await fetch(proxy.url + codec);
    const body = await response.text();
    assert.match(body, /Żółć/);
    assert(body.includes(`<script type="module" src="${scriptPath}"></script></body>`));
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(body));
    assert.equal(response.headers.get('etag'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-security-policy'), "script-src 'self'");
  }
  assert.match(proxy.requestHeaders().cookie, /sid=secret/);
  const script = await fetch(new URL(scriptPath, proxy.url));
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('cache-control'), 'no-store');
  assert.match(await script.text(), /console.log\('\[ComfyUI MCP\] Injected script loaded'\)/);
  assert(!requested.includes(scriptPath));
  const head = await fetch(new URL(scriptPath, proxy.url), { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal((await fetch(new URL(scriptPath, proxy.url), { method: 'POST' })).status, 405);
  assert.equal(await (await fetch(proxy.url + 'json')).text(), '{"ok":true}');
  assert.equal(await (await fetch(proxy.url + 'latin')).text(), '<body>original</body>');
  assert((await (await fetch(proxy.url + 'fragment')).text()).endsWith('</script>'));
  assert(events.includes('html.injected') && events.includes('inject.script_served') && events.includes('inject.skipped'));
});

test('binary responses still stream before upstream completes', { timeout: 2000 }, async t => {
  let finish = () => {};
  const upstream = createServer((_req, res) => {
    res.setHeader('content-type', 'application/octet-stream');
    res.write(Buffer.from([0, 255]));
    finish = () => res.end(Buffer.from([1, 127]));
  });
  const proxy = await createSessionProxy(new URL(await listen(upstream)));
  t.after(async () => { finish(); await proxy.close(); await stop(upstream); });
  const response = await fetch(proxy.url);
  const reader = response.body!.getReader();
  assert.deepEqual([...(await reader.read()).value!], [0, 255]);
  finish();
  assert.deepEqual([...(await reader.read()).value!], [1, 127]);
  assert.equal((await reader.read()).done, true);
});
