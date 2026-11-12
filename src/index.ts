import { startMcp } from './mcp.js';

const port = Number(process.env.COMFY_MCP_PORT ?? 37861);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('INVALID_MCP_PORT');
const app = await startMcp(port);
console.log(`ComfyUI MCP: ${app.url}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
