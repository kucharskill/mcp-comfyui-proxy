import { Server } from '@modelcontextprotocol/server';
import { serverInfo } from './settings.js';
import { validateCatalog } from './discovery-cache.js';

/** @param {(args: string[], input?: unknown, signal?: AbortSignal) => Promise<unknown>} runCli */
export async function createAdapter(runCli, cache) {
  const mcp = new Server(serverInfo, { capabilities: { tools: { listChanged: true } } });
  let previous;
  const refresh = async (signal) => {
    const load = async () => validateCatalog(await runCli(['--tool-manifest'], undefined, signal));
    const catalog = cache ? await cache.get(load, signal) : await load();
    const manifest = catalog.publicResult ?? catalog;
    const current = JSON.stringify(manifest.tools);
    if (previous !== undefined && previous !== current) await mcp.sendToolListChanged();
    previous = current;
    return manifest;
  };
  let runtimeIdentity;
  const unsubscribe = runCli.onCatalog?.(async info => {
    const stored = await cache?.read();
    const changed = info.listChanged || (stored?.serverInfo && JSON.stringify(stored.serverInfo) !== JSON.stringify(info.cli))
      || (runtimeIdentity && JSON.stringify(runtimeIdentity) !== JSON.stringify(info.runtime));
    runtimeIdentity = info.runtime;
    if (changed) {
      await cache?.clear();
      await mcp.sendToolListChanged();
    }
  });
  const close = mcp.close.bind(mcp);
  mcp.close = async () => { unsubscribe?.(); await close(); };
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
