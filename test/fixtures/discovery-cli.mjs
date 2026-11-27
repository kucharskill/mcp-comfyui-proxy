import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const state = JSON.parse(await readFile(process.env.DISCOVERY_FIXTURE_STATE, 'utf8'));
const args = process.argv.slice(2);
await appendFile(process.env.DISCOVERY_FIXTURE_LOG, JSON.stringify({ command: args[0] }) + '\n');
const cli = { name: 'fixture-cli', version: state.version ?? '1' };
if (args[0] === '--tool-manifest') {
  await delay(state.discoveryDelay ?? 0);
  const publicResult = state.publicResult ?? {
    tools: [{ name: state.tool ?? 'example', description: 'Fixture tool', inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true }, _meta: { fixture: 'catalog metadata' } }],
  };
  console.log(JSON.stringify({
    ...publicResult, publicResult,
    serverInfo: cli, capabilities: { tools: { listChanged: true } }, protocolVersion: 1,
  }));
} else {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const params = JSON.parse(input);
  await delay(params.sleepMs ?? 0);
  console.log(JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify({ input: params, callId: process.env.CODEX_TOOL_CALL_ID, custom: process.env.FIXTURE_SECRET }) }],
    _meta: { 'comfyui/discovery': { cli, runtime: { pid: state.pid ?? 1 }, listChanged: state.notify ?? false } },
  }));
}
