import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/comfy-loader.user.js', import.meta.url), 'utf8');
function load(cookie) {
  const listeners = new Set(), origin = 'http://127.0.0.1:8188';
  const page = vm.createContext({});
  page.window = page;
  const unsafeWindow = vm.runInContext('globalThis', page);
  let download;
  const window = {
    addEventListener(type, listener) { if (type === 'message') listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
    postMessage(data) {
      const cloned = structuredClone(data);
      queueMicrotask(() => { for (const fn of [...listeners]) fn({ source: unsafeWindow, origin, data: cloned }); });
    },
  };
  vm.runInNewContext(source, { window, unsafeWindow, document: { getElementById: () => ({}), title: 'ComfyUI' },
    location: { origin }, GM_xmlhttpRequest: request => { download = request; },
    ...(cookie ? { GM_cookie: cookie } : {}), setTimeout, clearTimeout, console });
  download.onload({ status: 200, responseText: 'window.testGmEval = gmEval;' });
  return { gmEval: page.testGmEval, listeners };
}

test('loader passes gmEval to page JS and correlates parallel async GM operations', async () => {
  const { gmEval, listeners } = load({ list: (_details, callback) => callback([{ name: 'test', value: 'fake' }], null) });
  const [cookies, number] = await Promise.all([
    gmEval('return new Promise((resolve, reject) => GM_proxy.cookie.list({}, (cookies, error) => error ? reject(new Error(error)) : resolve(cookies)));'),
    gmEval('await new Promise(r => setTimeout(r, 5)); return 42;'),
  ]);
  assert.deepEqual(cookies, [{ name: 'test', value: 'fake' }]);
  assert.equal(number, 42);
  assert.equal(listeners.size, 1);
});

test('loader returns execution and serialization errors without leaking listeners', async () => {
  const { gmEval, listeners } = load();
  assert.equal(await gmEval('return GM_proxy.cookie === null;'), true);
  await assert.rejects(gmEval('throw new TypeError("example");'), { name: 'TypeError', message: 'example' });
  await assert.rejects(gmEval('return () => {};'), { name: 'DataCloneError' });
  assert.equal(listeners.size, 1);
});

test('loader times out hung requests and removes their response listeners', async () => {
  const { gmEval, listeners } = load();
  await assert.rejects(gmEval('await new Promise(() => {});', 10), /GM proxy timeout/);
  assert.equal(listeners.size, 1);
});
