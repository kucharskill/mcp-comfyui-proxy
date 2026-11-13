import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import * as z from 'zod/v4';

export const bridgePath = '/_comfy_mcp/ws';
const tabsSchema = z.array(z.object({ workflow_tab_id: z.string().min(1).max(100), name: z.string().max(1000),
  active: z.boolean(), modified: z.boolean(), temporary: z.boolean(), path: z.string().max(4000).nullable().default(null), workflow_uuid: z.string().max(100).nullable().default(null) })).max(1000);

/** @typedef {z.infer<typeof tabsSchema>[number]} Tab */
/** @typedef {'read' | 'replace' | 'run' | 'save'} WorkflowMethod */
/** @typedef {{tab?: string, allowNewTab: boolean, resolve: (value: unknown) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout>}} Pending */
/** @typedef {{tabs: (Tab & {id: string})[], pending: Map<string, Pending>, alive: boolean, focus: number}} Connection */

export class BrowserBridge {
  server = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  /** @private @type {Map<WebSocket, Connection>} */
  connections = new Map();
  focusCounter = 0;
  nextWorkflowId = 1;
  /** @private @type {ReturnType<typeof setInterval>} */
  heartbeat;
  log;
  timeout;
  backendUrl;
  idPrefix;
  /** @param {import('./log.js').LogEvent} log @param {number} [timeout] @param {string} [backendUrl] @param {string} [idPrefix] */
  constructor(log, timeout = 30_000, backendUrl, idPrefix = randomUUID().slice(0, 8)) {
    this.log = log; this.timeout = timeout; this.backendUrl = backendUrl; this.idPrefix = idPrefix;
    this.heartbeat = setInterval(() => {
      for (const [socket, connection] of this.connections) {
        if (!connection.alive) { socket.terminate(); continue; }
        connection.alive = false; socket.ping();
      }
    }, 15_000);
    this.heartbeat.unref();
  }
  /** @param {import('node:http').IncomingMessage} req @param {import('node:net').Socket} socket @param {Buffer} head @param {string} origin */
  upgrade(req, socket, head, origin) {
    if (req.headers.origin !== origin) { socket.destroy(); return; }
    this.server.handleUpgrade(req, socket, head, ws => this.connect(ws));
  }
  /** @private @param {WebSocket} socket */
  connect(socket) {
    const connection = { tabs: [], pending: new Map(), alive: true, focus: 0 };
    this.connections.set(socket, connection);
    this.log('bridge.connected');
    socket.on('pong', () => { connection.alive = true; });
    socket.on('error', () => { this.log('bridge.error'); });
    socket.on('close', () => {
      this.connections.delete(socket);
      for (const pending of connection.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('BROWSER_DISCONNECTED')); }
      connection.pending.clear(); connection.tabs = [];
      this.log('bridge.disconnected');
    });
    socket.on('message', data => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === 'ping' && typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 100) {
          socket.send(JSON.stringify({ type: 'pong', id: message.id }));
        } else if (message.type === 'tabs') {
          const tabs = tabsSchema.parse(message.tabs);
          if (new Set(tabs.map(t => t.workflow_tab_id)).size !== tabs.length) throw new Error('DUPLICATE_TAB');
          connection.tabs = tabs.map(tab => ({ ...tab,
            id: connection.tabs.find(t => t.workflow_tab_id === tab.workflow_tab_id)?.id ?? `${this.idPrefix}-w${this.nextWorkflowId++}` }));
          for (const [id, pending] of connection.pending) if (pending.tab && !tabs.some(tab => tab.workflow_tab_id === pending.tab)) {
            clearTimeout(pending.timer); connection.pending.delete(id); pending.reject(new Error('TAB_CLOSED'));
          }
          this.log('bridge.tabs', { count: tabs.length });
        } else if (message.type === 'focus') {
          connection.focus = ++this.focusCounter;
        } else if (message.type === 'result') {
          const pending = connection.pending.get(message.request_id);
          if (!pending) return;
          clearTimeout(pending.timer); connection.pending.delete(message.request_id);
          const tab = message.result?.workflow_tab_id;
          if (message.ok === true && typeof tab === 'string' && (tab === pending.tab ||
            pending.allowNewTab && connection.tabs.some(t => t.workflow_tab_id === tab))) pending.resolve(message.result);
          else pending.reject(new Error(typeof message.error?.code === 'string' && /^[A-Z_]+$/.test(message.error.code) ? message.error.code : 'BROWSER_OPERATION_FAILED'));
        } else throw new Error('UNKNOWN_MESSAGE');
      } catch { socket.close(1008, 'Invalid bridge message'); }
    });
    socket.send(JSON.stringify({ type: 'welcome', protocol: 1, backend_url: this.backendUrl }));
  }
  status() {
    return { browser_connections: this.connections.size, workflows_opened: [...this.connections.values()].flatMap(c =>
      c.tabs.map(({ workflow_tab_id: _internal, ...tab }) => tab)) };
  }
  /** @param {string} id */
  hasWorkflow(id) {
    return [...this.connections].some(([socket, c]) => socket.readyState === WebSocket.OPEN && c.tabs.some(t => t.id === id));
  }
  /** @param {string} path */
  openedWorkflow(path) {
    for (const [socket, connection] of this.connections) if (socket.readyState === WebSocket.OPEN) {
      const found = connection.tabs.find(tab => !tab.temporary && tab.path === path);
      if (found) return found.id;
    }
  }
  selectedPage() {
    let selected;
    for (const entry of this.connections) if (entry[0].readyState === WebSocket.OPEN && (!selected || entry[1].focus > selected[1].focus)) selected = entry;
    if (!selected) throw new Error('BROWSER_NOT_CONNECTED');
    return selected;
  }
  async newWorkflow() {
    const [socket, connection] = this.selectedPage();
    return this.send(socket, connection, undefined, 'new');
  }
  /** @param {string} path */
  async openWorkflow(path) {
    const [socket, connection] = this.selectedPage();
    return this.send(socket, connection, undefined, 'open', { path });
  }
  /** @param {string} workflowId @param {WorkflowMethod} method @param {unknown} [workflow] @param {string} [name] */
  request(workflowId, method, workflow, name) {
    const found = [...this.connections].find(([socket, c]) => socket.readyState === WebSocket.OPEN && c.tabs.some(t => t.id === workflowId));
    if (!found) return Promise.reject(new Error('WORKFLOW_NOT_FOUND'));
    const [socket, connection] = found;
    const tab = connection.tabs.find(t => t.id === workflowId).workflow_tab_id;
    return this.send(socket, connection, tab, method, { workflow, name });
  }
  /**
   * @private
   * @param {WebSocket} socket
   * @param {Connection} connection
   * @param {string | undefined} tab
   * @param {WorkflowMethod | 'new' | 'open'} method
   * @param {{workflow?: unknown, name?: string, path?: string}} [params]
   * @returns {Promise<unknown>}
   */
  send(socket, connection, tab, method, params = {}) {
    const id = randomUUID();
    this.log('workflow.request', { request_id: id, method });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id); this.log('workflow.timeout', { request_id: id, method });
        reject(new Error('BROWSER_TIMEOUT_OUTCOME_UNKNOWN'));
      }, this.timeout);
      connection.pending.set(id, { tab, timer, allowNewTab: method === 'new' || method === 'save' || method === 'open', resolve: value => {
        const { workflow_tab_id: internal, ...result } = value;
        const workflowId = connection.tabs.find(t => t.workflow_tab_id === internal)?.id;
        if (!workflowId) { reject(new Error('WORKFLOW_NOT_FOUND')); return; }
        this.log(result.accepted === false || result.error ? 'workflow.rejected' : 'workflow.completed', { request_id: id, method }); resolve({ ...result, id: workflowId }); },
        reject: error => { this.log('workflow.failed', { request_id: id, method, code: error.message }); reject(error); } });
      socket.send(JSON.stringify({ type: 'request', request_id: id, workflow_tab_id: tab, method, ...params }));
    });
  }
  close() {
    clearInterval(this.heartbeat);
    for (const [socket, connection] of this.connections) {
      for (const pending of connection.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('BROWSER_DISCONNECTED')); }
      connection.pending.clear(); socket.terminate();
    }
    this.connections.clear(); this.server.close();
  }
}
