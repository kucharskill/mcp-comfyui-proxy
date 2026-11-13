#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createToolServer } from './tools.ts';
import { configuredPort } from './settings.ts';
import { HttpBackend } from './daemon.ts';

const backend = new HttpBackend(configuredPort());
const mcp = createToolServer(async (name, args, signal) => {
  try {
    const client = await backend.getClient();
    return await client.callTool({ name, arguments: args }, { signal, timeout: 180_000 });
  } catch (error) {
    // Never retry an operation whose outcome may be unknown (upload, run, save...).
    return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'HTTP_REQUEST_FAILED' }] };
  }
});
await mcp.connect(new StdioServerTransport());
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  void mcp.close().then(() => backend.close()).finally(() => process.exit(0));
}
process.stdin.once('end', close);
process.once('SIGINT', close);
process.once('SIGTERM', close);
