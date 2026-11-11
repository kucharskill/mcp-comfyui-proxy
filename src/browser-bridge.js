import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

export class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// One shared registry per HTTP process, independent of MCP client sessions.
export class BrowserBridge {
  constructor({ token = randomUUID(), timeout = 30000 } = {}) {
    this.token = token;
    this.timeout = timeout;
    this.connections = new Set();
    this.tabs = new Map();
    this.pending = new Map();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    this.wss.on('connection', (socket, req) => this.connect(socket, req));
    this.heartbeat = setInterval(() => {
      for (const c of this.connections) {
        if (!c.alive) { c.socket.terminate(); continue; }
        c.alive = false;
        c.socket.ping();
      }
    }, 15000);
    this.heartbeat.unref();
  }

  upgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws' || !/^https?:\/\//.test(req.headers.origin ?? '')) {
      socket.destroy(); return;
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req));
  }

  connect(socket, req) {
    const c = { socket, origin: req.headers.origin, authenticated: false, alive: true, tabs: new Set() };
    this.connections.add(c);
    const deadline = setTimeout(() => { if (!c.authenticated) socket.close(1008, 'Authentication required'); }, 5000);
    deadline.unref();
    socket.on('pong', () => { c.alive = true; });
    socket.on('error', () => {});
    socket.on('message', data => {
      try {
        const message = JSON.parse(data.toString());
        if (!c.authenticated) {
          const supplied = Buffer.from(String(message.token ?? ''));
          const expected = Buffer.from(this.token);
          if (message.type !== 'hello' || message.protocol !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            socket.close(1008, 'Invalid bridge credentials'); return;
          }
          c.authenticated = true;
          clearTimeout(deadline);
          socket.send(JSON.stringify({ type: 'welcome', protocol: 1 }));
          return;
        }
        if (message.type === 'tabs') {
          if (!Array.isArray(message.tabs) || message.tabs.length > 1000) throw Error('Invalid tab inventory');
          const next = new Set(), validated = [];
          for (const t of message.tabs) {
            if (typeof t.workflow_tab_id !== 'string' || t.workflow_tab_id.length > 100 || typeof t.name !== 'string') throw Error('Invalid tab');
            const existing = this.tabs.get(t.workflow_tab_id);
            if (existing && existing.connection !== c) throw Error('Tab ID collision');
            if (next.has(t.workflow_tab_id)) throw Error('Duplicate tab ID');
            const page = new URL(t.page_url);
            const api = new URL(t.api_url);
            const backend = new URL(t.backend_url);
            if (page.origin !== c.origin || !['http:', 'https:'].includes(api.protocol) || !['http:', 'https:'].includes(backend.protocol)) throw Error('Invalid frontend address');
            next.add(t.workflow_tab_id);
            validated.push([t.workflow_tab_id, { connection: c, info: {
              workflow_tab_id: t.workflow_tab_id, name: t.name, page_url: page.href,
              backend_url: String(t.backend_url), api_url: api.href, active: !!t.active,
              modified: !!t.modified, temporary: !!t.temporary,
              frontend_version: t.frontend_version ?? null, backend_version: t.backend_version ?? null,
            } }]);
          }
          for (const [id, entry] of validated) this.tabs.set(id, entry);
          for (const id of c.tabs) if (!next.has(id)) this.removeTab(id);
          c.tabs = next;
        } else if (message.type === 'result') {
          const pending = this.pending.get(message.request_id);
          // A different page can never answer a request addressed to this page.
          if (!pending || pending.connection !== c) return;
          this.pending.delete(message.request_id);
          clearTimeout(pending.timer);
          if (message.ok) pending.resolve(message.result);
          else pending.reject(new BridgeError(message.error?.code ?? 'BROWSER_ERROR', message.error?.message ?? 'Browser operation failed'));
        }
      } catch { socket.close(1008, 'Invalid bridge message'); }
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      this.connections.delete(c);
      for (const id of c.tabs) this.removeTab(id);
      for (const [id, p] of this.pending) if (p.connection === c) {
        clearTimeout(p.timer); this.pending.delete(id);
        p.reject(new BridgeError('DISCONNECTED', 'Browser disconnected. List tabs and read the workflow again.'));
      }
    });
  }

  removeTab(id) {
    this.tabs.delete(id);
    for (const [requestId, p] of this.pending) if (p.workflowTabId === id) {
      clearTimeout(p.timer); this.pending.delete(requestId);
      p.reject(new BridgeError('TAB_CLOSED', 'The requested workflow tab was closed. No other tab was selected.'));
    }
  }

  list() { return [...this.tabs.values()].map(t => ({ ...t.info })); }

  requireTab(id) {
    const t = this.tabs.get(id);
    if (!t || t.connection.socket.readyState !== WebSocket.OPEN) throw new BridgeError('TAB_UNAVAILABLE', 'Workflow tab is not connected. List tabs again; no fallback target is used.');
    return t;
  }

  request(workflowTabId, method, args = {}) {
    const { connection } = this.requireTab(workflowTabId);
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new BridgeError('TIMEOUT', 'Browser did not confirm the operation. Its outcome is unknown; read state again before retrying a write.'));
      }, this.timeout);
      this.pending.set(requestId, { connection, workflowTabId, resolve, reject, timer });
      connection.socket.send(JSON.stringify({ type: 'request', request_id: requestId, workflow_tab_id: workflowTabId, method, args }));
    });
  }

  close() {
    clearInterval(this.heartbeat);
    for (const c of this.connections) c.socket.terminate();
    this.wss.close();
  }
}
