import { randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import open from 'open';
import { createSessionProxy } from './proxy.js';
import { createSessionLog, describeUrl } from './log.js';
import { PortPreferences, portPreferencesFile } from './ports.js';
import { backendHistory, backendInputsList, backendWorkflowList } from './backend.js';
import { backendUpload, backendDownload } from './files.js';
import { workflowPath } from './workflow.js';
import { backendNodeInfo } from './nodes.js';

/** @param {string} input */
export function normalizeUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_BACKEND_URL');
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** @typedef {{target: string, created: string, probeStatus: number, proxy: Awaited<ReturnType<typeof createSessionProxy>>, log: Awaited<ReturnType<typeof createSessionLog>>}} Session */

export class Sessions {
  /** @private @type {Map<string, Session>} */
  sessions = new Map();
  queue = Promise.resolve();
  ports;
  onActivity = () => {};
  opener;
  timeout;
  /** @param {(url: string) => Promise<unknown>} [opener] @param {number} [timeout] @param {string | null} [preferencesFile] */
  constructor(opener = open, timeout = 10_000, preferencesFile = portPreferencesFile) {
    this.opener = opener; this.timeout = timeout;
    this.ports = new PortPreferences(preferencesFile);
  }
  /** @private @template T @param {() => Promise<T>} action @returns {Promise<T>} */
  serial(action) {
    const result = this.queue.then(action);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
  /** @param {string} input */
  connect(input) {
    return this.serial(async () => {
      const target = normalizeUrl(input);
      let response;
      try {
        response = await new Promise((resolve, reject) => {
          const get = target.protocol === 'https:' ? httpsGet : httpGet;
          const request = get(target, { rejectUnauthorized: false, agent: false, signal: AbortSignal.timeout(this.timeout) }, incoming => {
            resolve({ status: incoming.statusCode, cookies: incoming.headers['set-cookie'] ?? [] });
            incoming.destroy();
          });
          request.once('error', reject);
        });
      } catch { throw new Error('BACKEND_UNREACHABLE'); }
      let id;
      let log;
      while (true) {
        id = randomBytes(4).toString('hex');
        try { log = await createSessionLog(id); break; }
        catch (error) { if ((error).code !== 'EEXIST') throw error; }
      }
      log.write('session.probed', { backend_origin: target.origin, ...describeUrl(target.href), status: response.status });
      let preferredPort;
      try { preferredPort = await this.ports.get(target); }
      catch { log.write('proxy.port_preference_error', { operation: 'read' }); }
      let proxy;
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
  /** @param {string} [id] @returns {Promise<unknown>} */
  async status(id) {
    if (id) {
      const session = this.sessions.get(id);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      await session.log.flush();
      return { session_id: id, backend_url: session.target, proxy_url: session.proxy.url,
        created_at: session.created, probe_status: session.probeStatus, reverse_proxy_log_path: session.log.path, ...session.proxy.status() };
    }
    return { sessions: await Promise.all([...this.sessions.keys()].map(key => this.status(key))) };
  }
  /** @param {string} id */
  disconnect(id) {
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
  /** @param {string} sessionId */
  workflowNew(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return Promise.reject(new Error('SESSION_NOT_FOUND'));
    return session.proxy.browser.newWorkflow();
  }
  /** @param {string} sessionId @param {string} path */
  workflowOpen(sessionId, path) {
    return this.serial(async () => {
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      path = workflowPath(path);
      const id = session.proxy.browser.openedWorkflow(path);
      if (id) return { error: 'WORKFLOW_ALREADY_OPEN', session_id: sessionId, id };
      const data = await session.proxy.browser.openWorkflow(path);
      return { session_id: sessionId, ...data };
    });
  }
  /** @param {string} sessionId */
  async backendWorkflowList(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendWorkflowList(session.proxy.url);
    session.log.write('backend.workflow_list', { count: data.workflows.length });
    return { session_id: sessionId, ...data };
  }
  /** @param {string} sessionId @param {import('./nodes.js').NodeInfoArgs} args */
  async backendNodeInfo(sessionId, args) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendNodeInfo(session.proxy.url, args, session.proxy.promiseCache);
    session.log.write('backend.node_info', { mode: args.node_type ? 'definition' : 'search',
      ...(data.nodes ? { count: data.nodes.length, total: data.total } : {}), ...('error' in data ? { error: data.error } : {}) });
    return { session_id: sessionId, ...data };
  }
  /** @param {string} workflowId @param {import('./browser.js').WorkflowMethod} method @param {unknown} [workflow] @param {string} [name] */
  workflowRequest(workflowId, method, workflow, name) {
    const session = [...this.sessions.values()].find(s => s.proxy.browser.hasWorkflow(workflowId));
    if (!session) return Promise.reject(new Error('WORKFLOW_NOT_FOUND'));
    return session.proxy.browser.request(workflowId, method, workflow, name);
  }
  /** @param {string} sessionId */
  async backendInputsList(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendInputsList(session.proxy.url);
    session.log.write('backend.inputs_list', { count: data.files.length });
    return { session_id: sessionId, proxy_url: session.proxy.url, ...data };
  }
  /** @param {string} sessionId @param {string} file @param {string} [name] */
  async backendUpload(sessionId, file, name) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendUpload(session.proxy.url, file, name);
    session.log.write('backend.upload', { path: data.path, bytes: data.bytes });
    return { session_id: sessionId, ...data };
  }
  /** @param {string} sessionId @param {string} remotePath @param {string} file @param {import('./files.js').BackendFileType} [type] */
  async backendDownload(sessionId, remotePath, file, type = 'input') {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const data = await backendDownload(session.proxy.url, remotePath, file, type);
    session.log.write('backend.download', { path: data.path, type, bytes: data.bytes });
    return { session_id: sessionId, ...data };
  }
  /** @param {string} [sessionId] */
  backendStatus(sessionId) { return this.jobStatus(sessionId, false); }
  /** @param {string} [sessionId] */
  backendHistory(sessionId) { return this.jobStatus(sessionId, true); }
  /** @private @param {string | undefined} sessionId @param {boolean} history */
  async jobStatus(sessionId, history) {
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
