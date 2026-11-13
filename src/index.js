import { startMcp } from './mcp.js';
import { configuredPort } from './settings.js';

const app = await startMcp(configuredPort());
console.log(`ComfyUI MCP: ${app.url}`);
void app.closed.then(() => process.exit(0));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
