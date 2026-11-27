import { createServer } from 'node:http';
import { NodeStreamableHTTPServerTransport, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import { Sessions } from './sessions.js';
import { workflowResultSchema, runResultSchema, summary, readWorkflow, writeWorkflow } from './workflow.js';
import { createToolServer } from './tools.js';
import { serverInfo, protocolVersion } from './settings.js';

/** @param {Sessions} sessions @param {(delta?: number) => void} [activity] */
export function createMcp(sessions, activity = () => {}) {
  const result = async (action) => {
    try {
      const data = await action();
      return { ...(data && typeof data === 'object' && ('error' in data || 'accepted' in data && data.accepted === false) ? { isError: true } : {}),
        content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'REQUEST_FAILED' }] }; }
  };
  /** @type {import('./tools.js').ToolHandlers} */
  const handlers = {
    connect: ({ url }) => result(() => sessions.connect(url)),
    status: ({ session_id }) => result(() => sessions.status(session_id)),
    backend_status: ({ session_id }) => result(() => sessions.backendStatus(session_id)),
    backend_history: ({ session_id }) => result(() => sessions.backendHistory(session_id)),
    backend_node_info: ({ session_id, ...args }) => result(() => sessions.backendNodeInfo(session_id, args)),
    backend_inputs_list: ({ session_id }) => result(() => sessions.backendInputsList(session_id)),
    backend_workflow_list: args => result(() => sessions.backendWorkflowList(args.session_id)),
    backend_upload: args => result(() => sessions.backendUpload(args.session_id, args.file, args.name)),
    backend_download: args => result(() => sessions.backendDownload(args.session_id, args.path, args.file, args.type)),
    disconnect: ({ session_id }) => result(() => sessions.disconnect(session_id)),
    workflow_open: args => result(() => sessions.workflowOpen(args.session_id, args.path)),
    workflow_new: args => result(() => sessions.workflowNew(args.session_id)),
    workflow_save: args => result(() => sessions.workflowRequest(args.id, 'save', undefined, args.name)),
    run: args => result(async () =>
      runResultSchema.parse(await sessions.workflowRequest(args.id, 'run'))),
    workflow_download: args => result(async () => {
      const data = workflowResultSchema.parse(await sessions.workflowRequest(args.id, 'read'));
      await writeWorkflow(args.file, data.workflow, args.overwrite);
      return { ...summary(data), file: args.file };
    }),
    workflow_upload: args => result(async () => {
      const workflow = await readWorkflow(args.file);
      const data = await sessions.workflowRequest(args.id, 'replace', workflow);
      if (data && typeof data === 'object' && 'error' in data) return data;
      return summary(workflowResultSchema.parse(data));
    }),
  };
  return createToolServer(async (name, args) => {
    activity(1);
    try { return await handlers[name](args); }
    finally { activity(-1); }
  });
}

/** @param {number} [port] @param {Sessions} [sessions] @param {number} [idleMs] @param {number} [discoveryMs] */
export async function startMcp(port = 37861, sessions = new Sessions(), idleMs = 30 * 60 * 1000, discoveryMs = Math.min(idleMs, 60_000)) {
  let timer;
  let closing;
  let finish;
  let active = 0;
  const closed = new Promise(resolve => { finish = resolve; });
  const arm = (ms) => {
    if (closing) return;
    clearTimeout(timer);
    if (active) return;
    timer = setTimeout(() => { void close().catch(error => console.error('Idle shutdown failed:', error)); }, ms);
    timer.unref();
  };
  const activity = (delta = 0) => { active += delta; arm(idleMs); };
  sessions.onActivity = activity;
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const server = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...serverInfo, protocol_version: protocolVersion, pid: process.pid }));
      return;
    }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    const mcp = createMcp(sessions, activity);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void mcp.close(); });
    try { await mcp.connect(transport); await transport.handleRequest(req, res); }
    catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP_LISTEN_FAILED');
  function close() {
    return closing ??= (async () => {
      clearTimeout(timer);
      await sessions.close();
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      finish();
    })();
  }
  arm(discoveryMs);
  return { url: `http://127.0.0.1:${address.port}/mcp`, close, closed };
}
