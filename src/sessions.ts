import { randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import open from 'open';
import { createSessionProxy } from './proxy.ts';
import { createSessionLog, describeUrl } from './log.ts';
import { PortPreferences, portPreferencesFile } from './ports.ts';
import { backendHistory, backendInputsList, backendWorkflowList } from './backend.ts';
import { backendUpload, backendDownload, type BackendFileType } from './files.ts';
import type { WorkflowMethod } from './browser.ts';
import { workflowPath } from './workflow.ts';
import { backendNodeInfo, type NodeInfoArgs } from './nodes.ts';

export function normalizeUrl(input: string) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_BACKEND_URL');
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export class Sessions {
  private sessions = new Map<string, { target: string; created: string; probeStatus: number; proxy: Awaited<ReturnType<typeof createSessionProxy>>; log: Awaited<ReturnType<typeof createSessionLog>> }>();
  private queue: Promise<unknown> = Promise.resolve();
  private ports: PortPreferences;
  onActivity: () => void = () => {};
  private opener: (url: string) => Promise<unknown>;
  private timeout: number;
  constructor(opener: (url: string) => Promise<unknown> = open, timeout = 10_000, preferencesFile: string | null = portPreferencesFile) {
    this.opener = opener; this.timeout = timeout;
    this.ports = new PortPreferences(preferencesFile);
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
  connect(input: string) {
    return this.serial(async () => {
      const target = normalizeUrl(input);
      let response: { status: number; cookies: string[] };
      try {
        response = await new Promise((resolve, reject) => {
          const get = target.protocol === 'https:' ? httpsGet : httpGet;
          const request = get(target, { rejectUnauthorized: false, agent: false, signal: AbortSignal.timeout(this.timeout) }, incoming => {
            resolve({ status: incoming.statusCode!, cookies: incoming.headers['set-cookie'] ?? [] });
            incoming.destroy();
          });
          request.once('error', reject);
        });
      } catch { throw new Error('BACKEND_UNREACHABLE'); }
      let id: string;
      let log: Awaited<ReturnType<typeof createSessionLog>>;
      while (true) {
        id = randomBytes(4).toString('hex');
        try { log = await createSessionLog(id); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      log.write('session.probed', { backend_origin: target.origin, ...describeUrl(target.href), status: response.status });
      let preferredPort: number | undefined;
      try { preferredPort = await this.ports.get(target); }
      catch { log.write('proxy.port_preference_error', { operation: 'read' }); }
      let proxy: Awaited<ReturnType<typeof createSessionProxy>>;
      try { proxy = await createSessionProxy(target, response.cookies, log.write, preferredPort,
        { sessionId: id, activity: () => this.onActivity() }); }
      catch (error) { log.write('session.failed', { reason: 'PROXY_START_FAILED' }); await log.close(); throw error; }
      log.write('session.created', { proxy_url: proxy.url });
      try { await this.opener(proxy.url); log.write('browser.opened'); }
      catch { await proxy.close(); log.write('session.closed', { reason: 'BROWSER_OPEN_FAILED' }); await log.close(); throw new Error('BROWSER_OPEN_FAILED'); }
      try { await this.ports.remember(target, Number(new URL(proxy.url).port)); }
      catch { log.write('proxy.port_preference_error', { operation: 'write' }); }
      for (const [id, previous] of this.sessions) {
        if (previous.target === target.href) {
          this.sessions.delete(id);
          await previous.proxy.close();
          previous.log.write('session.closed', { reason: 'replaced' });
          await previous.log.close();
        }
      }
      this.sessions.set(id, { target: target.href, created: new Date().toISOString(), probeStatus: response.status, proxy, log });
      return this.status(id);
    });
  }
  async status(id?: string): Promise<unknown> {
    if (id) {
      const session = this.sessions.get(id);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      await session.log.flush();
      return { session_id: id, backend_url: session.target, proxy_url: session.proxy.url,
        created_at: session.created, probe_status: session.probeStatus, reverse_proxy_log_path: session.log.path, ...session.proxy.status() };
    }
    return { sessions: await Promise.all([...this.sessions.keys()].map(key => this.status(key))) };
  }
  disconnect(id: string) {
    return this.serial(async () => {
      const session = this.sessions.get(id);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      this.sessions.delete(id);
      await session.proxy.close();
      session.log.write('session.closed', { reason: 'disconnect' });
      await session.log.close();
      return { disconnected: id };
    });
  }
  workflowNew(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return Promise.reject(new Error('SESSION_NOT_FOUND'));
    return session.proxy.browser.newWorkflow();
  }
  workflowOpen(sessionId: string, path: string) {
    return this.serial(async () => {
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      path = workflowPath(path);
      const id = session.proxy.browser.openedWorkflow(path);
      if (id) return { error: 'WORKFLOW_ALREADY_OPEN', session_id: sessionId, id };
      const data = await session.proxy.browser.openWorkflow(path) as Record<string, unknown>;
      return { session_id: sessionId, ...data };
    });
  }
  async backendWorkflowList(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendWorkflowList(session.proxy.url);
    session.log.write('backend.workflow_list', { count: data.workflows.length });
    return { session_id: sessionId, ...data };
  }
  async backendNodeInfo(sessionId: string, args: NodeInfoArgs) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendNodeInfo(session.proxy.url, args, session.proxy.promiseCache);
    session.log.write('backend.node_info', { mode: args.node_type ? 'definition' : 'search',
      ...(data.nodes ? { count: data.nodes.length, total: data.total } : {}), ...('error' in data ? { error: data.error } : {}) });
    return { session_id: sessionId, ...data };
  }
  workflowRequest(workflowId: string, method: WorkflowMethod, workflow?: unknown, name?: string) {
    const session = [...this.sessions.values()].find(s => s.proxy.browser.hasWorkflow(workflowId));
    if (!session) return Promise.reject(new Error('WORKFLOW_NOT_FOUND'));
    return session.proxy.browser.request(workflowId, method, workflow, name);
  }
  async backendInputsList(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendInputsList(session.proxy.url);
    session.log.write('backend.inputs_list', { count: data.files.length });
    return { session_id: sessionId, proxy_url: session.proxy.url, ...data };
  }
  async backendUpload(sessionId: string, file: string, name?: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendUpload(session.proxy.url, file, name);
    session.log.write('backend.upload', { path: data.path, bytes: data.bytes });
    return { session_id: sessionId, ...data };
  }
  async backendDownload(sessionId: string, remotePath: string, file: string, type: BackendFileType = 'input') {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendDownload(session.proxy.url, remotePath, file, type);
    session.log.write('backend.download', { path: data.path, type, bytes: data.bytes });
    return { session_id: sessionId, ...data };
  }
  backendStatus(sessionId?: string) { return this.jobStatus(sessionId, false); }
  backendHistory(sessionId?: string) { return this.jobStatus(sessionId, true); }
  private async jobStatus(sessionId: string | undefined, history: boolean) {
    if (sessionId && !this.sessions.has(sessionId)) throw new Error('SESSION_NOT_FOUND');
    return { backends: await Promise.all([...this.sessions].filter(([id]) => !sessionId || id === sessionId).map(async ([id, session]) => {
      const base = { session_id: id, backend_url: session.target };
      try {
        const data = await (history ? backendHistory(session.proxy.url) : session.proxy.jobs.status(session.proxy.url));
        session.log.write(history ? 'backend.history' : 'backend.status', { active: data.active.length, recent: data.recent.length });
        return { ...base, ok: true, ...data };
      } catch (error) {
        const code = error instanceof Error ? error.message : 'BACKEND_STATUS_FAILED';
        session.log.write('backend.status_error', { code });
        return { ...base, ok: false, error: code };
      }
    })) };
  }
  async close() {
    await this.serial(async () => {
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.all(sessions.map(async session => {
        await session.proxy.close();
        session.log.write('session.closed', { reason: 'shutdown' });
        await session.log.close();
      }));
    });
  }
}
