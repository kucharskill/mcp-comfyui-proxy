import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import { Sessions } from './sessions.js';
import path from 'node:path';
import { workflowResultSchema, runResultSchema, summary, readWorkflow, writeWorkflow } from './workflow.js';

export function createMcp(sessions: Sessions) {
  const mcp = new McpServer({ name: 'comfyui-proxy', version: '0.2.0' });
  const sessionId = z.string().min(1).describe('Backend connection ID returned by connect. Selects the backend and its stored authentication (cookies/Authorization). Not a workflow ID.');
  const file = z.string().refine(value => path.isAbsolute(value), 'Use an absolute local file path');
  const result = async (action: () => unknown) => {
    try {
      const data = await action();
      return { ...(data && typeof data === 'object' && ('error' in data || 'accepted' in data && data.accepted === false) ? { isError: true } : {}),
        content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
    }
    catch (error) { return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : 'REQUEST_FAILED' }] }; }
  };
  mcp.registerTool('connect', { description: 'Probe an HTTP(S) backend, create an isolated local proxy and open the default browser. Replaces an existing session for the same URL.', inputSchema: z.object({ url: z.string().url() }) }, ({ url }) => result(() => sessions.connect(url)));
  mcp.registerTool('status', { description: 'List sessions or inspect one session, including workflows_opened (open editor tabs, also unsaved) and reverse_proxy_log_path for diagnostics. For saved backend files use backend_workflow_list. Never returns credentials.', inputSchema: z.object({ session_id: sessionId.optional() }) }, ({ session_id }) => result(() => sessions.status(session_id)));
  mcp.registerTool('backend_status', { description: 'Read backend jobs on demand, including runs outside MCP and closed workflows. Returns every active job regardless of age and jobs finished in the last 12 hours. Outputs include path and type for backend_download, without URLs or file contents. Native job states and workflow UUIDs, no full graphs. Does not activate editor tabs. Omit session_id for all connected backends.', inputSchema: z.strictObject({ session_id: sessionId.optional() }) }, ({ session_id }) => result(() => sessions.backendStatus(session_id)));
  mcp.registerTool('backend_inputs_list', { description: 'List input files exposed by one backend through its authenticated proxy. Returns proxy_url and the original backend strings in their original order, including any [input] annotation. root_only is false if any returned path contains a forward slash or backslash, otherwise true. No recursive requests, saved-workflow scan or extra metadata requests. For backend_download, use the returned path without its trailing [input] annotation; type defaults to input. Does not require an open browser tab.', inputSchema: z.strictObject({ session_id: sessionId }) }, ({ session_id }) => result(() => sessions.backendInputsList(session_id)));
  mcp.registerTool('backend_workflow_list', { description: 'List saved workflow JSON files recursively through the backend session proxy. One userdata metadata request; no graph downloads and no browser page required. Returns session_id and workflows with path (including workflows/ prefix), size in bytes, modified and optional created timestamps in Unix milliseconds. Pass path directly to workflow_open. Does not include unsaved editor tabs; see status.workflows_opened for those.', inputSchema: z.strictObject({ session_id: sessionId }) }, args => result(() => sessions.backendWorkflowList(args.session_id)));
  mcp.registerTool('backend_upload', { description: 'Upload a local file to the backend input root using this session authentication. Optional name defaults to the local filename and must not contain a folder. Subfolders are not supported. Uses native backend collision handling without overwrite or custom hashes. Returns actual path and type for the graph or backend_download, plus bytes; no URL or file contents. Does not modify a workflow, save or run it. No automatic retries.', inputSchema: z.strictObject({ session_id: sessionId, file, name: z.string().min(1).optional() }) }, args => result(() => sessions.backendUpload(args.session_id, args.file, args.name)));
  mcp.registerTool('backend_download', { description: 'Download a backend file to an absolute local file using this session authentication. path is relative to the input/output/temp directory; use actual path from backend_upload or outputs in backend_status, or an input list entry without its trailing [input] annotation. type defaults to input. Streams file bytes to disk; returns a compact summary, no contents or URL. Refuses to overwrite an existing local file and removes temporary data after failure. Does not activate editor tabs.', inputSchema: z.strictObject({ session_id: sessionId, path: z.string().min(1), type: z.enum(['input', 'output', 'temp']).default('input'), file }) }, args => result(() => sessions.backendDownload(args.session_id, args.path, args.file, args.type)));
  mcp.registerTool('disconnect', { description: 'Close a local proxy and forget its session, without stopping the backend.', inputSchema: z.object({ session_id: sessionId }) }, ({ session_id }) => result(() => sessions.disconnect(session_id)));
  const target = { id: z.string().min(1).describe('Short ID (e.g. w3) from status.workflows_opened. Use the returned ID; if unavailable, call status again. Session routing is automatic.') };
  mcp.registerTool('workflow_open', { description: 'Open and activate a saved workflow in the last focused connected page of the backend session (same selection as workflow_new). path is the exact path from backend_workflow_list, including workflows/ prefix. If already open anywhere in this session, returns tool error WORKFLOW_ALREADY_OPEN with session_id and existing id, without changing tabs or unsaved edits. Otherwise returns the new id, session_id, name, path, modified and temporary. Updates status.workflows_opened automatically; no graph contents. No automatic retries after timeout: check status first.', inputSchema: z.strictObject({ session_id: sessionId, path: z.string().min(1) }) }, args => result(() => sessions.workflowOpen(args.session_id, args.path)));
  mcp.registerTool('workflow_new', { description: 'Create and activate a new blank unsaved workflow in the last focused connected browser page of this backend session. Focus order comes only from window focus events; if none were received, uses the first connected page. Returns the new short id, name, path (null), modified and temporary, without graph contents. Updates status automatically. No automatic retries after timeout: inspect status first.', inputSchema: z.strictObject({ session_id: sessionId }) }, args => result(() => sessions.workflowNew(args.session_id)));
  mcp.registerTool('workflow_save', { description: 'Activate the exact workflow tab and save its current graph to backend storage. Without name, saves at its existing path; a temporary workflow returns NAME_REQUIRED without a dialog. Optional name is a new path relative to workflows/, e.g. project/scene.json (.json is added if missing). New-name conflicts return NAME_EXISTS without overwriting. Saving an existing workflow under a different name may create a new tab; always use the returned id. Returns id/name/path/modified/temporary/saved, no graph contents. Does not run. After timeout inspect status before retrying.', inputSchema: z.strictObject({ ...target, name: z.string().min(1).optional() }) }, args => result(() => sessions.workflowRequest(args.id, 'save', undefined, args.name)));
  mcp.registerTool('run', { description: 'Activate the exact workflow tab and submit its current graph once through the frontend API. Does not save or wait for rendering. Returns accepted and prompt_id, or validation errors. Check backend_status for execution and outputs. After a timeout or disconnect the outcome may be unknown; check backend_status before retrying.', inputSchema: z.strictObject(target) }, args => result(async () =>
    runResultSchema.parse(await sessions.workflowRequest(args.id, 'run'))));
  mcp.registerTool('workflow_download', { description: 'Activate the exact tab and write its current standard ComfyUI Workflow JSON, including unsaved edits, to an absolute local file. Returns a compact summary. Does not save to backend or generate.', inputSchema: z.strictObject({ ...target, file, overwrite: z.boolean().default(false) }) }, args => result(async () => {
    const data = workflowResultSchema.parse(await sessions.workflowRequest(args.id, 'read'));
    await writeWorkflow(args.file, data.workflow, args.overwrite);
    return { ...summary(data), file: args.file };
  }));
  mcp.registerTool('workflow_upload', { description: 'Parse standard Workflow JSON from an absolute local file, then refresh the target page node catalog and validate the candidate in a detached frontend graph (schema, links, missing nodes/models/media). Validation errors return a compact issue list without activating or replacing the target tab. Only after validation succeeds, activate the exact tab and replace its graph. Frontend checks are preliminary; run still performs backend validation. Does not save or generate. No snapshot token; overwrites current edits.', inputSchema: z.strictObject({ ...target, file }) }, args => result(async () => {
    const workflow = await readWorkflow(args.file);
    const data = await sessions.workflowRequest(args.id, 'replace', workflow);
    if (data && typeof data === 'object' && 'error' in data) return data;
    return summary(workflowResultSchema.parse(data));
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
