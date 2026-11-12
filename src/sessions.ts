import { randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import open from 'open';
import { createSessionProxy } from './proxy.js';

export function normalizeUrl(input: string) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_BACKEND_URL');
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export class Sessions {
  private sessions = new Map<string, { target: string; created: string; probeStatus: number; proxy: Awaited<ReturnType<typeof createSessionProxy>> }>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private opener: (url: string) => Promise<unknown> = open, private timeout = 10_000) {}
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
      const proxy = await createSessionProxy(target, response.cookies);
      try { await this.opener(proxy.url); }
      catch { await proxy.close(); throw new Error('BROWSER_OPEN_FAILED'); }
      for (const [id, previous] of this.sessions) {
        if (previous.target === target.href) {
          this.sessions.delete(id);
          await previous.proxy.close();
        }
      }
      let id: string;
      do { id = randomBytes(4).toString('hex'); } while (this.sessions.has(id));
      this.sessions.set(id, { target: target.href, created: new Date().toISOString(), probeStatus: response.status, proxy });
      return this.status(id);
    });
  }
  status(id?: string): unknown {
    if (id) {
      const session = this.sessions.get(id);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      return { session_id: id, backend_url: session.target, proxy_url: session.proxy.url,
        created_at: session.created, probe_status: session.probeStatus, ...session.proxy.status() };
    }
    return { sessions: [...this.sessions.keys()].map(key => this.status(key)) };
  }
  disconnect(id: string) {
    return this.serial(async () => {
      const session = this.sessions.get(id);
      if (!session) throw new Error('SESSION_NOT_FOUND');
      this.sessions.delete(id);
      await session.proxy.close();
      return { disconnected: id };
    });
  }
  async close() {
    await this.serial(async () => {
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.all(sessions.map(session => session.proxy.close()));
    });
  }
}
