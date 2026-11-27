import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { fileURLToPath } from 'node:url';
import { createAdapter } from '../../src/adapter.js';
import { createCliRunner } from '../../src/cli-runner.js';
import { DiscoveryCache } from '../../src/discovery-cache.js';

const run = createCliRunner({ command: process.execPath, args: [fileURLToPath(new URL('./discovery-cli.mjs', import.meta.url))] });
const adapter = await createAdapter(run, new DiscoveryCache(() => run.target(['--tool-manifest'])));
await adapter.connect(new StdioServerTransport());
process.stdin.once('end', () => { void adapter.close().finally(() => process.exit(0)); });
