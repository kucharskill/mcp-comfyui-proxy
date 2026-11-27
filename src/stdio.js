#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createAdapter } from './adapter.js';
import { createCliRunner } from './cli-runner.js';
import { DiscoveryCache } from './discovery-cache.js';
import { appendFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Local startup evidence only; do not record requests or alter the environment.
try {
  const directory = process.env.COMFY_MCP_DISCOVERY_CACHE_DIR ?? join(tmpdir(), 'comfyui-mcp-runtime', 'discovery');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await appendFile(join(directory, 'env-startup.jsonl'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), env: process.env }) + '\n', { mode: 0o600 });
} catch { /* Optional local evidence must not prevent MCP startup. */ }

const run = createCliRunner({ local: process.argv.includes('--local') });
const mcp = await createAdapter(run, new DiscoveryCache(() => run.target(['--tool-manifest'])));
await mcp.connect(new StdioServerTransport());
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  void mcp.close().finally(() => process.exit(0));
}
process.stdin.once('end', close);
process.once('SIGINT', close);
process.once('SIGTERM', close);
