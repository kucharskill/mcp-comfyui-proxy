import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Sessions } from '../src/sessions.ts';
import { startMcp } from '../src/mcp.ts';

test('backend transfers use session auth, native collision names and type/path without URLs or overwrite options', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'comfy-transfer-'));
  const authorization = 'Basic ' + Buffer.from('transfer-user:transfer-secret').toString('base64');
  const stored = new Map<string, Buffer>();
  const seen: { type: string; filename: string; subfolder: string }[] = [];
  let requests = 0;
  const upstream = createServer(async (req, res) => {
    if (req.url === '/base/') { res.end('backend'); return; }
    if (req.url === '/base/login') { res.setHeader('set-cookie', 'sid=transfer-cookie; HttpOnly; Path=/base'); res.end('ok'); return; }
    requests++;
    if (req.headers.authorization !== authorization || !req.headers.cookie?.includes('sid=transfer-cookie')) { res.writeHead(401).end(); return; }
    if (req.url === '/base/upload/image') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const post = await new Request('http://local/upload/image', {
        method: 'POST', headers: { 'content-type': req.headers['content-type']! }, body: new Uint8Array(Buffer.concat(chunks)),
      }).formData();
      assert.equal(post.get('overwrite'), null); assert.equal(post.get('type'), 'input');
      assert.equal(post.get('subfolder'), null);
      const image = post.get('image') as File, subfolder = String(post.get('subfolder') ?? '');
      const bytes = Buffer.from(await image.arrayBuffer());
      const ext = path.extname(image.name), stem = image.name.slice(0, image.name.length - ext.length);
      let name = image.name, counter = 1;
      const key = () => `input/${subfolder ? subfolder + '/' : ''}${name}`;
      while (stored.has(key()) && !stored.get(key())!.equals(bytes)) name = `${stem} (${counter++})${ext}`;
      stored.set(key(), bytes);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name, subfolder, type: 'input', asset: { secret: 'ignored-metadata' } })); return;
    }
    if (req.url?.startsWith('/base/view?')) {
      const params = new URL(req.url, 'http://local').searchParams;
      const type = params.get('type')!, filename = params.get('filename')!, subfolder = params.get('subfolder')!;
      seen.push({ type, filename, subfolder });
      const bytes = stored.get(`${type}/${subfolder ? subfolder + '/' : ''}${filename}`);
      if (!bytes) { res.writeHead(404).end(); return; }
      res.setHeader('content-type', 'application/octet-stream'); res.end(bytes); return;
    }
    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'transfer-test', version: '1' });
  t.after(async () => {
    await client.close(); await app.close(); upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve())); await rm(dir, { recursive: true, force: true });
  });
  const session = await sessions.connect(`http://127.0.0.1:${address.port}/base/`) as { session_id: string; proxy_url: string };
  await fetch(session.proxy_url + 'login', { headers: { authorization } });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const tools = (await client.listTools()).tools;
  for (const name of ['backend_upload', 'backend_download']) {
    const schema = tools.find(tool => tool.name === name)!.inputSchema;
    const properties = schema.properties as Record<string, { description?: string }>;
    assert.match(properties.session_id.description!, /authentication.*Not a workflow ID/);
    assert(!('overwrite' in properties)); assert(!('url' in properties));
    if (name === 'backend_upload') assert(!('subfolder' in properties));
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: { session_id: session.session_id, ...args } });
    assert(!reply.isError, JSON.stringify(reply));
    return JSON.parse((reply.content as { text: string }[])[0].text);
  };
  const file = path.join(dir, 'source.bin'), bytes = Buffer.alloc(256 * 1024, 0xab);
  await writeFile(file, bytes);
  const uploaded = await call('backend_upload', { file });
  assert.deepEqual(uploaded, { session_id: session.session_id, file, path: 'source.bin', type: 'input', bytes: bytes.length });
  assert.deepEqual(await call('backend_upload', { file }), uploaded);
  await writeFile(file, 'different');
  const collision = await call('backend_upload', { file });
  assert.equal(collision.path, 'source (1).bin');
  const named = await call('backend_upload', { file, name: 'ref ą #&.bin' });
  assert.equal(named.path, 'ref ą #&.bin'); assert(!('url' in named));
  const target = path.join(dir, 'download.bin');
  const downloaded = await call('backend_download', { path: named.path, file: target });
  assert.equal(downloaded.bytes, 9); assert.equal(await readFile(target, 'utf8'), 'different');
  assert.deepEqual(seen.at(-1), { type: 'input', filename: 'ref ą #&.bin', subfolder: '' });
  for (const type of ['output', 'temp']) {
    stored.set(`${type}/movies/render #1.mp4`, bytes);
    const result = await call('backend_download', { path: 'movies/render #1.mp4', type, file: path.join(dir, type + '.mp4') });
    assert.equal(result.type, type); assert.deepEqual(await readFile(result.file), bytes);
    assert.equal(seen.at(-1)!.type, type);
  }
  const existing = await client.callTool({ name: 'backend_download', arguments: { session_id: session.session_id, path: uploaded.path, file: target } });
  assert(existing.isError); assert.equal(await readFile(target, 'utf8'), 'different');
  for (const args of [{ path: 'missing.png', file: path.join(dir, 'missing.bin') },
    { path: '../outside', file: path.join(dir, 'bad.bin') }, { path: '/absolute', file: path.join(dir, 'bad.bin') }]) {
    assert((await client.callTool({ name: 'backend_download', arguments: { session_id: session.session_id, ...args } })).isError);
  }
  const before = requests;
  assert((await client.callTool({ name: 'backend_upload', arguments: { session_id: session.session_id, file, subfolder: 'project' } })).isError);
  assert((await client.callTool({ name: 'backend_upload', arguments: { session_id: session.session_id, file, name: 'project/file.bin' } })).isError);
  for (const name of ['backend_upload', 'backend_download']) {
    assert((await client.callTool({ name, arguments: { session_id: session.session_id, file, path: 'source.bin', overwrite: true } })).isError);
  }
  await assert.rejects(sessions.backendUpload('unknown', file), /SESSION_NOT_FOUND/);
  await assert.rejects(sessions.backendDownload('unknown', 'source.bin', target), /SESSION_NOT_FOUND/);
  assert.equal(requests, before);
  assert(!(await readdir(dir)).some(name => name.includes('.mcp-')));
  const other = await sessions.connect(`http://127.0.0.1:${address.port}/base/other/`) as { session_id: string };
  await assert.rejects(sessions.backendDownload(other.session_id, 'source.bin', path.join(dir, 'unauthorized.bin')), /BACKEND_HTTP_401/);
});

test('download removes partial files and reports redirects and malformed upload responses', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'comfy-transfer-failure-'));
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    if (req.url === '/upload/image') { req.resume(); res.end('<html>login</html>'); return; }
    if (req.url?.includes('redirect')) { res.writeHead(302, { location: '/login' }).end(); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 1000 });
    res.write('partial'); setTimeout(() => res.destroy(), 10);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const sessions = new Sessions(async () => {}, 1000, null);
  t.after(async () => {
    await sessions.close(); upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve())); await rm(dir, { recursive: true, force: true });
  });
  const session = await sessions.connect(`http://127.0.0.1:${address.port}/`) as { session_id: string };
  await assert.rejects(sessions.backendDownload(session.session_id, 'partial.bin', path.join(dir, 'partial.bin')));
  await assert.rejects(sessions.backendDownload(session.session_id, 'redirect', path.join(dir, 'redirect.bin')), /BACKEND_HTTP_302/);
  assert.deepEqual(await readdir(dir), []);
  const source = path.join(dir, 'source.bin'); await writeFile(source, 'bytes');
  await assert.rejects(sessions.backendUpload(session.session_id, source), /BACKEND_INVALID_UPLOAD_RESPONSE/);
  await assert.rejects(sessions.backendUpload(session.session_id, source, '../bad'), /INVALID_BACKEND_PATH/);
  await assert.rejects(sessions.backendUpload(session.session_id, source, 'bad/name'), /INVALID_BACKEND_FILENAME/);
});
