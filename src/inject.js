import { readFile } from 'node:fs/promises';
import { responseInterceptor } from 'http-proxy-middleware';
import { describeUrl } from './log.js';

export const scriptPath = '/_comfy_mcp/bridge.js';
export const validationPath = '/_comfy_mcp/validation.js';

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {import('./log.js').LogEvent} log */
export async function serveScript(req, res, log) {
  if (!['GET', 'HEAD'].includes(req.method ?? '')) { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
  try {
    const filename = new URL(req.url ?? '/', 'http://local').pathname === validationPath ? 'validation.js' : 'bridge.js';
    const source = await readFile(new URL(`../extension/${filename}`, import.meta.url));
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': source.length });
    res.end(req.method === 'HEAD' ? undefined : source);
    log('inject.script_served');
  } catch {
    log('inject.script_error');
    res.writeHead(500).end('Script unavailable');
  }
}

/** @param {ReturnType<import('httpxy').createProxyServer>} proxy @param {import('./log.js').LogEvent} log @param {(id: string) => void} [onPrompt] */
export function attachInjection(proxy, log, onPrompt = () => {}) {
  const intercepted = new WeakMap();
  // proxyReq exposes this request's options. Select interception after seeing headers,
  // before httpxy's response handler runs; non-HTML responses keep normal streaming.
  proxy.on('proxyReq', (outgoing, req, _res, options) => {
    if (req.headers.accept?.includes('text/html')) {
      outgoing.removeHeader('if-none-match');
      outgoing.removeHeader('if-modified-since');
    }
    outgoing.prependOnceListener('response', response => {
      const type = response.headers['content-type'] ?? '';
      const pathname = new URL(req.url ?? '/', 'http://local').pathname;
      if (req.method === 'POST' && /^\/(api\/)?prompt\/?$/.test(pathname) && response.statusCode === 200 && /^application\/json\b/i.test(type)) {
        options.selfHandleResponse = true;
        intercepted.set(response, 'prompt');
        return;
      }
      if (req.method !== 'GET' || response.statusCode !== 200 || !/^text\/html\b/i.test(type)) return;
      if (/charset\s*=\s*['"]?(?!utf-?8\b|us-ascii\b)[\w-]+/i.test(type)) {
        log('inject.skipped', { ...describeUrl(req.url ?? '/'), reason: 'UNSUPPORTED_CHARSET' });
        return;
      }
      options.selfHandleResponse = true;
      intercepted.set(response, 'html');
    });
  });
  const intercept = responseInterceptor(async (buffer, response, req, res) => {
    if (intercepted.get(response) === 'prompt') {
      try {
        const result = JSON.parse(buffer.toString('utf8'));
        if (typeof result.prompt_id === 'string' && result.prompt_id.length > 0) onPrompt(result.prompt_id);
      } catch { log('prompt.capture_error'); }
      return buffer;
    }
    const html = buffer.toString('utf8');
    const tag = `<script type="module" src="${scriptPath}"></script>`;
    const end = html.toLowerCase().lastIndexOf('</body>');
    const result = end < 0 ? html + tag : html.slice(0, end) + tag + html.slice(end);
    for (const header of ['etag', 'last-modified', 'accept-ranges', 'content-md5', 'digest', 'content-digest', 'repr-digest']) res.removeHeader(header);
    res.setHeader('cache-control', 'no-store');
    log('html.injected', { ...describeUrl(req.url ?? '/'), csp_present: Boolean(response.headers['content-security-policy'] || /http-equiv\s*=\s*["']content-security-policy["']/i.test(html)) });
    return result;
  });
  proxy.on('proxyRes', (response, req, res) => {
    if (intercepted.has(response)) void intercept(response, req, res).catch(() => {
      log('response.interception_error', describeUrl(req.url ?? '/'));
      if (!res.headersSent) res.writeHead(502);
      res.end('Response interception failed');
    });
  });
}
