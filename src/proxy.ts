import { createServer, ServerResponse, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { createProxyServer } from 'httpxy';
import { Cookie, CookieJar } from 'tough-cookie';

export async function createSessionProxy(target: URL, initialCookies: string[] = []) {
  const jar = new CookieJar();
  const sockets = new Set<Socket>();
  const upstreamSockets = new Set<Socket>();
  let requests = 0;
  let lastActivity: string | null = null;
  let lastError: string | null = null;
  let localUrl = '';
  let authorization: string | undefined;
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
    lastActivity = new Date().toISOString();
    if (req.headers.authorization) authorization = req.headers.authorization;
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
      capture(response.headers['set-cookie'] ?? [], upstreamUrl(req));
      delete response.headers['set-cookie'];
    };
    outgoing.on('upgrade', captureResponse);
    outgoing.on('response', captureResponse);
  });
  proxy.on('proxyRes', (response, req) => {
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
  proxy.on('error', (_error, _req, response) => {
    lastError = 'UPSTREAM_REQUEST_FAILED';
    if (response instanceof ServerResponse) {
      if (!response.headersSent) response.writeHead(502);
      response.end('Upstream request failed');
    } else response?.destroy();
  });
  const server = createServer((req, res) => {
    if (!allowed(req)) { res.writeHead(403).end(); return; }
    prepare(req);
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
    if (!allowed(req)) { socket.destroy(); return; }
    prepare(req);
    void proxy.ws(req, socket as Socket, {}, head).catch(() => { socket.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('PROXY_LISTEN_FAILED');
  localUrl = `http://127.0.0.1:${address.port}`;
  function allowed(req: IncomingMessage) {
    return req.headers.host === new URL(localUrl).host && (!req.headers.origin || req.headers.origin === localUrl);
  }
  return {
    url: localUrl + '/', requestHeaders,
    status: () => ({ requests, last_activity: lastActivity, last_error: lastError, authorization_present: Boolean(authorization),
      cookie_count: (jar.serializeSync()?.cookies ?? []).filter(c => (Cookie.fromJSON(c)?.expiryTime() ?? 0) > Date.now()).length }),
    close: async () => {
      for (const socket of [...sockets, ...upstreamSockets]) socket.destroy();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      jar.removeAllCookiesSync();
      authorization = undefined;
    },
  };
}
