import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import * as z from 'zod/v4';
import type { LogEvent } from './log.js';

export const bridgePath = '/_comfy_mcp/ws';
const tabsSchema = z.array(z.object({ workflow_tab_id: z.string().min(1).max(100), name: z.string().max(1000),
  active: z.boolean(), modified: z.boolean(), temporary: z.boolean(), workflow_uuid: z.string().max(100).nullable().default(null) })).max(1000);
type Tab = z.infer<typeof tabsSchema>[number];
let nextWorkflowId = 1;
type Pending = { tab: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Connection = { tabs: (Tab & { id: string })[]; pending: Map<string, Pending>; alive: boolean };

export class BrowserBridge {
  private server = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  private connections = new Map<WebSocket, Connection>();
  private heartbeat: NodeJS.Timeout;
  constructor(private log: LogEvent, private timeout = 30_000, private backendUrl?: string) {
    this.heartbeat = setInterval(() => {
      for (const [socket, connection] of this.connections) {
        if (!connection.alive) { socket.terminate(); continue; }
        connection.alive = false; socket.ping();
      }
    }, 15_000);
    this.heartbeat.unref();
  }
  upgrade(req: IncomingMessage, socket: Socket, head: Buffer, origin: string) {
    if (req.headers.origin !== origin) { socket.destroy(); return; }
    this.server.handleUpgrade(req, socket, head, ws => this.connect(ws));
  }
  private connect(socket: WebSocket) {
    const connection: Connection = { tabs: [], pending: new Map(), alive: true };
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
        if (message.type === 'tabs') {
          const tabs = tabsSchema.parse(message.tabs);
          if (new Set(tabs.map(t => t.workflow_tab_id)).size !== tabs.length) throw new Error('DUPLICATE_TAB');
          connection.tabs = tabs.map(tab => ({ ...tab,
            id: connection.tabs.find(t => t.workflow_tab_id === tab.workflow_tab_id)?.id ?? `w${nextWorkflowId++}` }));
          for (const [id, pending] of connection.pending) if (!tabs.some(tab => tab.workflow_tab_id === pending.tab)) {
            clearTimeout(pending.timer); connection.pending.delete(id); pending.reject(new Error('TAB_CLOSED'));
          }
          this.log('bridge.tabs', { count: tabs.length });
        } else if (message.type === 'result') {
          const pending = connection.pending.get(message.request_id);
          if (!pending) return;
          clearTimeout(pending.timer); connection.pending.delete(message.request_id);
          if (message.ok === true && message.result?.workflow_tab_id === pending.tab) pending.resolve(message.result);
          else pending.reject(new Error(typeof message.error?.code === 'string' && /^[A-Z_]+$/.test(message.error.code) ? message.error.code : 'BROWSER_OPERATION_FAILED'));
        } else throw new Error('UNKNOWN_MESSAGE');
      } catch { socket.close(1008, 'Invalid bridge message'); }
    });
    socket.send(JSON.stringify({ type: 'welcome', protocol: 1, backend_url: this.backendUrl }));
  }
  status() {
    return { browser_connections: this.connections.size, workflow_tabs: [...this.connections.values()].flatMap(c =>
      c.tabs.map(({ workflow_tab_id: _internal, ...tab }) => tab)) };
  }
  hasWorkflow(id: string) {
    return [...this.connections].some(([socket, c]) => socket.readyState === WebSocket.OPEN && c.tabs.some(t => t.id === id));
  }
  request(workflowId: string, method: 'read' | 'replace' | 'run', workflow?: unknown) {
    const found = [...this.connections].find(([socket, c]) => socket.readyState === WebSocket.OPEN && c.tabs.some(t => t.id === workflowId));
    if (!found) return Promise.reject(new Error('WORKFLOW_NOT_FOUND'));
    const [socket, connection] = found;
    const tab = connection.tabs.find(t => t.id === workflowId)!.workflow_tab_id;
    const id = randomUUID();
    this.log('workflow.request', { request_id: id, id: workflowId, method });
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id); this.log('workflow.timeout', { request_id: id, method });
        reject(new Error('BROWSER_TIMEOUT_OUTCOME_UNKNOWN'));
      }, this.timeout);
      connection.pending.set(id, { tab, timer, resolve: value => {
        const { workflow_tab_id: _internal, ...result } = value as Record<string, unknown>;
        this.log(result.accepted === false ? 'workflow.rejected' : 'workflow.completed', { request_id: id, method }); resolve({ ...result, id: workflowId }); },
        reject: error => { this.log('workflow.failed', { request_id: id, method, code: error.message }); reject(error); } });
      socket.send(JSON.stringify({ type: 'request', request_id: id, workflow_tab_id: tab, method, workflow }));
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
