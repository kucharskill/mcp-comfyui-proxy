import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';

const source = await readFile(new URL('../extension/comfy.user.js', import.meta.url), 'utf8');

test('extension skips unrelated pages without connecting', async () => {
  const result = await vm.runInNewContext(source, { window: {}, document: { getElementById: () => null, title: 'Other app' } });
  assert.equal(result, false);
});

test('tab events produce inventories without recursively triggering store actions', async () => {
  const messages = [], sockets = [], subscriptions = new Set(), actionSubscriptions = new Set();
  const first = { filename: 'Same name', isModified: false, isTemporary: true };
  const opened = [first];
  const workflows = {
    openWorkflows: opened, activeWorkflow: first,
    // Calling this action while reconciling would schedule another reconciliation.
    isActive() { throw Error('Observer must not call Pinia actions'); },
    $subscribe(cb) { subscriptions.add(cb); return () => subscriptions.delete(cb); },
    $onAction(cb) { actionSubscriptions.add(cb); return () => actionSubscriptions.delete(cb); },
  };
  class Socket {
    static OPEN = 1;
    constructor() { this.readyState = 1; this.listeners = new Map(); sockets.push(this); queueMicrotask(() => this.emit('open', {})); }
    addEventListener(type, cb) { this.listeners.set(type, cb); }
    emit(type, value) { this.listeners.get(type)?.(value); }
    send(data) {
      const m = JSON.parse(data); messages.push(m);
      if (m.type === 'hello') queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'welcome' }) }));
    }
    close() { this.readyState = 3; this.emit('close', {}); }
  }
  const api = { apiURL: () => '/proxy/api/', fileURL: () => '/proxy/', user: null,
    addEventListener() {}, removeEventListener() {}, getSystemStats: async () => ({ system: {} }) };
  const window = { comfyAPI: { app: { app: { isGraphReady: true, extensionManager: { workflow: workflows } } }, api: { api } }, addEventListener() {}, removeEventListener() {} };
  await vm.runInNewContext(source, { window, document: {}, location: { href: 'http://localhost:8188/proxy/?token=private#graph' },
    WebSocket: Socket, crypto: webcrypto, URL, queueMicrotask, setTimeout, clearTimeout, console: { log() {}, error() {} } });
  await nextTurn();
  const inventories = () => messages.filter(m => m.type === 'tabs');
  assert.equal(sockets.length, 1);
  assert.equal(inventories().at(-1).tabs.length, 1);
  const firstId = inventories().at(-1).tabs[0].workflow_tab_id;
  assert.equal(inventories().at(-1).tabs[0].page_url, 'http://localhost:8188/proxy/');
  assert.equal(inventories().at(-1).tabs[0].api_url, 'http://localhost:8188/proxy/api/');
  const second = { ...first }; opened.push(second);
  for (const cb of subscriptions) cb();
  await nextTurn();
  const two = inventories().at(-1).tabs;
  assert.equal(two.length, 2); assert.notEqual(two[0].workflow_tab_id, two[1].workflow_tab_id);
  const count = inventories().length;
  for (const cb of subscriptions) cb();
  await nextTurn(); assert.equal(inventories().length, count);
  opened.splice(0, 1);
  for (const cb of subscriptions) cb();
  await nextTurn(); assert.equal(inventories().at(-1).tabs.length, 1);
  assert.notEqual(inventories().at(-1).tabs[0].workflow_tab_id, firstId);
  window.__comfyMcpBridge.dispose();
  assert.equal(subscriptions.size, 0); assert.equal(actionSubscriptions.size, 0);
});
