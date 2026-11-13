import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sessions } from '../src/sessions.ts';
import { PortPreferences } from '../src/ports.ts';

async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/`;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
type Status = { session_id: string; proxy_url: string };

test('first proxy port persists across sessions and busy-port fallback never replaces preference', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-ports-test-'));
  const file = join(dir, 'proxy-ports.json');
  const upstream = createServer((_req, res) => res.end('backend'));
  const blocker = createServer((_req, res) => res.end('unrelated service'));
  const a = new Sessions(async () => {}, 1000, file);
  const b = new Sessions(async () => {}, 1000, file);
  t.after(async () => { await a.close(); await b.close(); await close(blocker); await close(upstream); await rm(file, { force: true }); await rmdir(dir); });
  const target = await listen(upstream);
  const first = await a.connect(target) as Status;
  const preferred = Number(new URL(first.proxy_url).port);
  const originalFile = await readFile(file, 'utf8');
  const key = new URL(target).host;
  assert.equal(JSON.parse(originalFile)[key], preferred);
  await a.disconnect(first.session_id);
  const again = await b.connect(target) as Status;
  assert.equal(again.proxy_url, first.proxy_url);
  await b.disconnect(again.session_id);
  await listen(blocker, preferred);
  const fallback = await b.connect(target) as Status;
  assert.notEqual(fallback.proxy_url, first.proxy_url);
  assert.equal(await (await fetch(fallback.proxy_url)).text(), 'backend');
  assert.equal(await (await fetch(first.proxy_url)).text(), 'unrelated service');
  assert.equal(await readFile(file, 'utf8'), originalFile);
  await b.disconnect(fallback.session_id);
  await close(blocker);
  const recovered = await b.connect(target) as Status;
  assert.equal(recovered.proxy_url, first.proxy_url);
  assert.equal(await readFile(file, 'utf8'), originalFile);
});

test('preferences use host and effective port, ignoring backend paths', async () => {
  const ports = new PortPreferences(null);
  await ports.remember(new URL('http://example.com/app/'), 23456);
  assert.equal(await ports.get(new URL('http://example.com:80/another/')), 23456);
  await ports.remember(new URL('http://example.com/'), 34567);
  assert.equal(await ports.get(new URL('http://example.com/')), 23456);
  assert.equal(await ports.get(new URL('http://example.org/')), undefined);
  assert.equal(await ports.get(new URL('https://example.com/')), undefined);
  assert.equal(await ports.get(new URL('http://example.com:8188/')), undefined);
});
