import { createServer, ServerResponse, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { createProxyServer } from 'httpxy';
import { Cookie, CookieJar } from 'tough-cookie';
import { describeUrl, type LogEvent } from './log.js';
import { attachInjection, scriptPath, validationPath, serveScript } from './inject.js';
import { BrowserBridge, bridgePath } from './browser.js';
import { SessionJobs } from './backend.js';
import { PromiseCache } from './cache-promise.js';

export async function createSessionProxy(target: URL, initialCookies: string[] = [], log: LogEvent = () => {}, preferredPort?: number,
  options: { sessionId?: string; activity?: () => void } = {}) {
  const jar = new CookieJar();
  const promiseCache = new PromiseCache();
  const browser = new BrowserBridge(log, 30_000, target.origin + target.pathname, options.sessionId);
  const jobs = new SessionJobs();
  const sockets = new Set<Socket>();
  const upstreamSockets = new Set<Socket>();
  let requests = 0;
  let lastActivity: string | null = null;
  let lastError: string | null = null;
  let localUrl = '';
  let authorization: string | undefined;
  const contexts = new WeakMap<IncomingMessage, { id: number; started: number; important: boolean; setCookies: number }>();
  const details = (req: IncomingMessage) => ({
    request_id: contexts.get(req)?.id,
    method: req.method, ...describeUrl(req.url ?? '/'),
    authorization_present: Boolean(req.headers.authorization),
    cookie_present: Boolean(req.headers.cookie),
    csrf_header_present: Boolean(req.headers['x-csrf-token'] || req.headers['x-xsrf-token']),
  });
  const capture = (cookies: string[], url: string) => {
    for (const cookie of cookies) jar.setCookieSync(cookie, url, { ignoreError: true });
  };
  capture(initialCookies, target.href);
  const upstreamUrl = (req: IncomingMessage) => {
    const incoming = new URL(req.url ?? '/', 'http://local');
    const url = new URL(target);
    url.pathname = target.pathname.replace(/\/$/, '') + incoming.pathname;
    url.search = incoming.search;
    return url.href;
  };
  // Cookies remain in Node, independently of cookies shared by localhost ports.
  const requestHeaders = (url = target.href) => {
    if (new URL(url).origin !== target.origin) throw new Error('CROSS_ORIGIN_REQUEST');
    const headers: Record<string, string> = {};
    const cookie = jar.getCookieStringSync(url);
    if (cookie) headers.cookie = cookie;
    if (authorization) headers.authorization = authorization;
    return headers;
  };
  const prepare = (req: IncomingMessage) => {
    requests++;
    contexts.set(req, { id: requests, started: Date.now(), important: !['GET', 'HEAD'].includes(req.method ?? '') || Boolean(req.headers.accept?.includes('text/html')), setCookies: 0 });
    lastActivity = new Date().toISOString();
    if (req.headers.authorization && req.headers.authorization !== authorization) {
      authorization = req.headers.authorization;
      promiseCache.clear();
      log('authorization.updated', { request_id: requests });
    }
    delete req.headers.cookie;
    Object.assign(req.headers, requestHeaders(upstreamUrl(req)));
    for (const name of ['origin', 'referer'] as const) {
      const value = req.headers[name];
      if (value && (value === localUrl || value.startsWith(localUrl + '/'))) {
        req.headers[name] = name === 'origin' ? target.origin : new URL(value.slice(localUrl.length).replace(/^\//, ''), target).href;
      }
    }
  };
  const proxy = createProxyServer({ target, changeOrigin: true, secure: false, proxyTimeout: 30_000, upgradeTimeout: 10_000 });
  proxy.on('proxyReq', (outgoing) => {
    outgoing.on('socket', (socket) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
    });
  });
  proxy.on('proxyReqWs', (outgoing, req) => {
    outgoing.on('socket', (socket) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
    });
    const captureResponse = (response: IncomingMessage) => {
      log(response.statusCode === 101 ? 'ws.open' : 'ws.rejected', { ...details(req), status: response.statusCode });
      capture(response.headers['set-cookie'] ?? [], upstreamUrl(req));
      delete response.headers['set-cookie'];
    };
    outgoing.on('upgrade', captureResponse);
    outgoing.on('upgrade', (_response, socket) => {
      socket.once('close', hadError => log('ws.closed', { ...details(req), had_error: hadError }));
    });
    outgoing.on('response', captureResponse);
  });
  proxy.on('proxyRes', (response, req) => {
    if (req.method === 'POST' && response.statusCode === 200 &&
      /^\/(api\/)?upload\/(image|mask)\/?$/.test(new URL(req.url ?? '/', localUrl).pathname)) promiseCache.clear('nodes');
    const context = contexts.get(req);
    if (context) context.setCookies = response.headers['set-cookie']?.length ?? 0;
    capture(response.headers['set-cookie'] ?? [], upstreamUrl(req));
    delete response.headers['set-cookie'];
    const location = response.headers.location;
    if (location) {
      try {
        const destination = new URL(location, upstreamUrl(req));
        const base = target.pathname.replace(/\/$/, '');
        if (destination.origin === target.origin && (destination.pathname === base || destination.pathname.startsWith(base + '/'))) {
          response.headers.location = localUrl + (destination.pathname.slice(base.length) || '/') + destination.search + destination.hash;
        }
      } catch { /* Forward malformed upstream Location unchanged. */ }
    }
    lastError = null;
  });
  attachInjection(proxy, log, id => { jobs.track(id); log('prompt.accepted', { prompt_id: id }); });
  proxy.on('error', (error, req, response) => {
    lastError = 'UPSTREAM_REQUEST_FAILED';
    const code = (error as NodeJS.ErrnoException).code;
    log('upstream.error', { ...(req ? details(req) : {}), code: code && /^[A-Z0-9_]+$/.test(code) ? code : 'UPSTREAM_REQUEST_FAILED' });
    if (response instanceof ServerResponse) {
      if (!response.headersSent) response.writeHead(502);
      response.end('Upstream request failed');
    } else response?.destroy();
  });
  const server = createServer((req, res) => {
    if (!allowed(req)) { log('http.blocked', { ...details(req), status: 403 }); res.writeHead(403).end(); return; }
    prepare(req);
    const context = contexts.get(req)!;
    if (context.important) log('http.start', details(req));
    res.once('finish', () => {
      if (context.important || res.statusCode >= 300 || context.setCookies) {
        log('http.end', { ...details(req), status: res.statusCode, duration_ms: Date.now() - context.started, set_cookie_count: context.setCookies });
      }
    });
    res.once('close', () => {
      if (!res.writableFinished) log('http.aborted', { ...details(req), duration_ms: Date.now() - context.started });
    });
    if ([scriptPath, validationPath].includes(new URL(req.url ?? '/', localUrl).pathname)) {
      void serveScript(req, res, log);
      return;
    }
    // Background GET polling and static assets must not keep an idle server alive.
    if (context.important || new URL(req.url ?? '/', localUrl).pathname === '/view') options.activity?.();
    void proxy.web(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end('Upstream request failed');
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!allowed(req)) { log('ws.blocked', details(req)); socket.destroy(); return; }
    if (new URL(req.url ?? '/', localUrl).pathname === bridgePath) {
      browser.upgrade(req, socket as Socket, head, localUrl);
      return;
    }
    prepare(req);
    log('ws.connect', details(req));
    void proxy.ws(req, socket as Socket, {}, head).catch(() => { socket.destroy(); });
  });
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  try {
    try { await listen(preferredPort ?? 0); }
    catch (error) {
      if (!preferredPort || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      log('proxy.preferred_port_unavailable', { port: preferredPort });
      await listen(0);
    }
  } catch (error) { browser.close(); throw error; }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('PROXY_LISTEN_FAILED');
  localUrl = `http://127.0.0.1:${address.port}`;
  function allowed(req: IncomingMessage) {
    return req.headers.host === new URL(localUrl).host && (!req.headers.origin || req.headers.origin === localUrl);
  }
  return {
    url: localUrl + '/', requestHeaders, browser, jobs, promiseCache,
    status: () => ({ ...browser.status(), requests, last_activity: lastActivity, last_error: lastError, authorization_present: Boolean(authorization),
      cookie_count: (jar.serializeSync()?.cookies ?? []).filter(c => (Cookie.fromJSON(c)?.expiryTime() ?? 0) > Date.now()).length }),
    close: async () => {
      promiseCache.clear();
      browser.close();
      for (const socket of [...sockets, ...upstreamSockets]) socket.destroy();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      jar.removeAllCookiesSync();
      authorization = undefined;
    },
  };
}
