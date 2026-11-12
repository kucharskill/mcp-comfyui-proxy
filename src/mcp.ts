import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import { Sessions } from './sessions.js';
import path from 'node:path';
import { workflowSchema, workflowResultSchema, summary, readWorkflow, writeWorkflow } from './workflow.js';

export function createMcp(sessions: Sessions) {
  const mcp = new McpServer({ name: 'comfyui-proxy', version: '0.2.0' });
  const result = async (action: () => unknown) => {
    try { return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : 'REQUEST_FAILED' }] }; }
  };
  mcp.registerTool('connect', { description: 'Probe an HTTP(S) backend, create an isolated local proxy and open the default browser. Replaces an existing session for the same URL.', inputSchema: z.object({ url: z.string().url() }) }, ({ url }) => result(() => sessions.connect(url)));
  mcp.registerTool('status', { description: 'List sessions or inspect one session, including reverse_proxy_log_path for diagnostics. Never returns credentials.', inputSchema: z.object({ session_id: z.string().optional() }) }, ({ session_id }) => result(() => sessions.status(session_id)));
  mcp.registerTool('disconnect', { description: 'Close a local proxy and forget its session, without stopping the backend.', inputSchema: z.object({ session_id: z.string().min(1) }) }, ({ session_id }) => result(() => sessions.disconnect(session_id)));
  const target = { session_id: z.string().min(1), workflow_tab_id: z.string().min(1).describe('Exact ID returned by status. No fallback to another tab.') };
  const file = z.string().refine(value => path.isAbsolute(value), 'Use an absolute local file path');
  mcp.registerTool('workflow_read', { description: 'Activate the exact tab and read its current standard ComfyUI Workflow JSON including unsaved edits. Optional file export returns a compact summary. Does not save to backend or generate.', inputSchema: z.object({ ...target, file: file.optional(), overwrite: z.boolean().default(false) }) }, args => result(async () => {
    const data = workflowResultSchema.parse(await sessions.workflowRequest(args.session_id, args.workflow_tab_id, 'read'));
    if (!args.file) return data;
    await writeWorkflow(args.file, data.workflow, args.overwrite);
    return { ...summary(data), file: args.file };
  }));
  mcp.registerTool('workflow_replace', { description: 'Activate the exact tab and replace its current graph with standard Workflow JSON from a local file or JSON argument. Marks modified; does not save or generate. No snapshot token; overwrites current edits.', inputSchema: z.object({ ...target, file: file.optional(), workflow: workflowSchema.optional() }).refine(args => Boolean(args.file) !== Boolean(args.workflow), 'Supply exactly one of file or workflow') }, args => result(async () => {
    const workflow = args.file ? await readWorkflow(args.file) : args.workflow;
    return summary(workflowResultSchema.parse(await sessions.workflowRequest(args.session_id, args.workflow_tab_id, 'replace', workflow)));
  }));
  return mcp;
}

export async function startMcp(port = 37861, sessions = new Sessions()) {
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const server = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    const mcp = createMcp(sessions);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void mcp.close(); });
    try { await mcp.connect(transport); await transport.handleRequest(req, res); }
    catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP_LISTEN_FAILED');
  return { url: `http://127.0.0.1:${address.port}/mcp`, close: async () => {
    await sessions.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
