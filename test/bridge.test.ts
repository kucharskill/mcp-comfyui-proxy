import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Exercise the distributed script with a deterministic clock and a socket that can
// silently stop responding without ever emitting close, as seen in stale tabs.
async function page() {
  let now = 0, sequence = 0, unsubscribed = 0;
  const timers = new Map<number, { time: number; callback: () => void }>();
  const listeners = new Map<string, Set<() => void>>();
  const nodes: any[] = [];
  class Socket {
    static OPEN = 1;
    static instances: Socket[] = [];
    readyState = 0;
    sent: any[] = [];
    events = new Map<string, ((event: any) => void)[]>();
    url: string;
    constructor(url: string) { this.url = url; Socket.instances.push(this); }
    addEventListener(type: string, callback: (event: any) => void) {
      this.events.set(type, [...this.events.get(type) ?? [], callback]);
    }
    emit(type: string, event: any = {}) { this.events.get(type)?.forEach(fn => fn(event)); }
    receive(message: unknown) { this.emit('message', { data: JSON.stringify(message) }); }
    welcome() { this.readyState = 1; this.receive({ type: 'welcome', backend_url: 'http://backend:8188/' }); }
    pong() { this.receive({ type: 'pong', id: this.sent.findLast(message => message.type === 'ping')?.id }); }
    send(raw: string) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 2; }
  }
  const workflow = { filename: 'Unsaved', isTemporary: true };
  const window: any = { comfyAPI: {
    app: { app: { isGraphReady: true, rootGraph: { id: 'graph-uuid', serialize: () => ({ nodes: [], links: [] }) },
      loadGraphData: () => { throw new Error('Heartbeat must not load a graph'); },
      extensionManager: { workflow: { openWorkflows: [workflow], activeWorkflow: workflow,
        $subscribe: () => () => { unsubscribed++; }, $onAction: () => () => { unsubscribed++; } } } } },
    api: { api: { addEventListener() {}, removeEventListener() {} } },
  }, addEventListener(type: string, callback: () => void) {
    if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(callback);
  }, removeEventListener(type: string, callback: () => void) { listeners.get(type)?.delete(callback); } };
  window.top = window.self = window;
  const source = await readFile(new URL('../extension/bridge.js', import.meta.url), 'utf8');
  await runInNewContext(source.replace(/^import .*;\r?\n/, ''), {
    window, location: new URL('http://127.0.0.1:50000/'), WebSocket: Socket, URL,
    crypto: { randomUUID: () => `id-${++sequence}` }, createWorkflowValidator: () => () => {},
    console: { log() {}, warn() {} }, queueMicrotask,
    setTimeout(callback: () => void, ms: number) { const id = ++sequence; timers.set(id, { time: now + ms, callback }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    document: { body: { append(node: any) { nodes.push(node); } }, createElement() {
      const status = { textContent: '' }, url = { textContent: '' };
      return { dataset: {}, remove() { nodes.length = 0; }, attachShadow() {
        return this.shadowRoot = { innerHTML: '', querySelector: (selector: string) => selector === '.status' ? status : url };
      }, shadowRoot: null as any };
    } },
  });
  return { Socket, nodes, timers, status: () => window.__comfyMcpBridge.status(),
    dispose: () => window.__comfyMcpBridge.dispose(), unsubscribed: () => unsubscribed,
    event: (type: string) => listeners.get(type)?.forEach(fn => fn()),
    advance(ms: number) {
      const end = now + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.time <= end).sort((a, b) => a[1].time - b[1].time)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].time; next[1].callback();
      }
      now = end;
    } };
}

test('silent heartbeat loss turns the banner red, reconnects without close and republishes tabs after a confirmed reply', async () => {
  const p = await page(), first = p.Socket.instances[0];
  assert.equal(p.status().connected, false);
  first.welcome();
  assert.equal(p.nodes[0].dataset.connected, 'false');
  first.receive({ type: 'pong', id: 'wrong-id' });
  assert.equal(p.status().connected, false);
  first.pong();
  assert.equal(p.status().connected, true); assert.equal(p.nodes[0].dataset.connected, 'true');
  const tabs = JSON.stringify(first.sent.find(message => message.type === 'tabs'));
  p.advance(5000); first.receive({ type: 'request-not-a-heartbeat' });
  p.advance(9999); assert.equal(p.status().connected, true);
  p.advance(1);
  assert.equal(p.status().connected, false); assert.equal(p.nodes[0].dataset.connected, 'false');
  assert.equal(first.readyState, 2); assert.equal(p.Socket.instances.length, 1);
  first.pong(); assert.equal(p.status().connected, false, 'Late reply must not restore a dead connection');
  p.advance(1000);
  const second = p.Socket.instances[1]; second.welcome();
  assert.equal(p.status().connected, false);
  assert.equal(JSON.stringify(second.sent.find(message => message.type === 'tabs')), tabs);
  second.pong(); assert.equal(p.status().connected, true);
  first.emit('close'); first.emit('error'); p.advance(1000);
  assert.equal(p.Socket.instances.length, 2); assert.equal(p.status().connected, true);
  p.dispose(); assert.equal(p.timers.size, 0); assert.equal(p.unsubscribed(), 2);
});

test('missing handshake, socket errors and pause dispose timers without duplicate reconnects', async () => {
  const p = await page(), first = p.Socket.instances[0];
  first.readyState = 1; p.advance(10_000);
  assert.equal(first.readyState, 2); assert.equal(p.status().connected, false);
  p.advance(1000);
  const second = p.Socket.instances[1]; second.welcome(); second.pong();
  second.emit('error'); second.emit('close');
  assert.equal(p.status().connected, false); assert.equal(p.nodes[0].dataset.connected, 'false');
  p.advance(1000); assert.equal(p.Socket.instances.length, 3);
  const third = p.Socket.instances[2]; third.welcome(); third.pong();
  p.event('pagehide'); third.pong();
  assert.equal(p.status().connected, false); assert.equal(p.timers.size, 0);
  p.advance(60_000); assert.equal(p.Socket.instances.length, 3);
  p.event('pageshow'); assert.equal(p.Socket.instances.length, 4);
  const fourth = p.Socket.instances[3]; fourth.welcome(); fourth.pong();
  assert.equal(p.status().connected, true);
  p.dispose(); assert.equal(p.timers.size, 0);
  p.event('pageshow'); p.advance(60_000);
  assert.equal(p.Socket.instances.length, 4); assert.equal(p.status().connected, false);
});
