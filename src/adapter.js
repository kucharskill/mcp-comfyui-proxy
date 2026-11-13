import { Server } from '@modelcontextprotocol/server';
import { serverInfo } from './settings.js';

/** @param {(args: string[], input?: unknown, signal?: AbortSignal) => Promise<unknown>} runCli */
export async function createAdapter(runCli) {
  const mcp = new Server(serverInfo, { capabilities: { tools: { listChanged: true } } });
  let previous;
  const refresh = async (signal) => {
    const manifest = await runCli(['--tool-manifest'], undefined, signal);
    const current = JSON.stringify(manifest);
    if (previous !== undefined && previous !== current) await mcp.sendToolListChanged();
    previous = current;
    return manifest;
  };
  await refresh();
  mcp.setRequestHandler('tools/list', (_request, context) => refresh(context.mcpReq.signal));
  mcp.setRequestHandler('tools/call', async (request, context) => {
    try {
      return await runCli(['--execute-tool', request.params.name], request.params.arguments ?? {}, context.mcpReq.signal);
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'CLI_REQUEST_FAILED' }] };
    }
  });
  return mcp;
}
