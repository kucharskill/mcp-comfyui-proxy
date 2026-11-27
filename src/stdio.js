#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createAdapter } from './adapter.js';
import { createCliRunner } from './cli-runner.js';
import { DiscoveryCache } from './discovery-cache.js';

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
