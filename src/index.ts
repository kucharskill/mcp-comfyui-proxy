import { startMcp } from './mcp.js';
import { configuredPort } from './settings.js';

const app = await startMcp(configuredPort());
console.log(`ComfyUI MCP: ${app.url}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
