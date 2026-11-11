import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { NodeStreamableHTTPServerTransport, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import { root } from './update.js';

const scriptFile = path.join(root, 'extension', 'comfy.user.js');

export async function userscript(baseUrl, metadataOnly = false) {
  const info = await stat(scriptFile);
  const version = new Date(info.mtimeMs).toISOString().match(/\d+/g).join('.');
  let source = await readFile(scriptFile, 'utf8');
  source = source.replace(/^(\/\/ @version\s+).*$/m, `$1${version}`)
    .replace(/^(\/\/ @updateURL\s+).*$/m, `$1${baseUrl}/extension/comfy.meta.js`)
    .replace(/^(\/\/ @downloadURL\s+).*$/m, `$1${baseUrl}/extension/comfy.user.js`);
  return metadataOnly ? source.slice(0, source.indexOf('// ==/UserScript==') + '// ==/UserScript=='.length) + '\n' : source;
}

export async function startHttpServer({ createMcpServer, port = Number(process.env.COMFY_MCP_PORT ?? 37861) }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid COMFY_MCP_PORT');
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  let baseUrl;
  const http = createServer(async (req, res) => {
    try {
      if (!validateHost(req, res)) return;
      const pathname = new URL(req.url, baseUrl).pathname;
      if (pathname === '/mcp') {
        if (!validateOrigin(req, res)) return;
        // Stateless MCP: independent clients share this process, not protocol sessions.
        const mcp = createMcpServer();
        const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.once('close', () => { void mcp.close(); });
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }
      if (pathname === '/extension/comfy.user.js' || pathname === '/extension/comfy.meta.js') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD' }).end();
          return;
        }
        const source = await userscript(baseUrl, pathname.endsWith('.meta.js'));
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : source);
        return;
      }
      res.writeHead(404).end('Not found');
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end('Internal server error');
    }
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${http.address().port}`;
  return { server: http, url: baseUrl, close: () => new Promise((resolve, reject) => {
    http.closeAllConnections();
    http.close(error => error ? reject(error) : resolve());
  }) };
}
