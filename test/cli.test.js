import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdapter } from '../src/adapter.js';
import { createCliRunner } from '../src/cli-runner.js';
import { packageInfo } from '../src/settings.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const execute = promisify(execFile);

test('CLI manifest, invalid JSON, unknown tools and invalid arguments never start HTTP', async () => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const prior = process.env.COMFY_MCP_PORT;
  process.env.COMFY_MCP_PORT = String(port);
  try {
    const run = createCliRunner({ local: true });
    assert.equal((await run(['--tool-manifest'])).tools.length, 16);
    const invalid = await run(['--execute-tool', 'backend_upload'], { session_id: 'missing', file: 'relative.png' });
    assert(invalid.isError);
    const unknown = await run(['--execute-tool', 'does_not_exist'], {});
    assert(unknown.isError);
    const malformed = execute(process.execPath, [cliPath, '--execute-tool', 'status']);
    malformed.child.stdin.end('{broken');
    const malformedResult = JSON.parse((await malformed).stdout);
    assert.equal(malformedResult.isError, true);
    assert.equal(malformedResult.content[0].text, 'CLI_INVALID_ARGUMENTS_JSON');
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
    const { stdout } = await execute(process.execPath, [cliPath, '--version']);
    assert.equal(stdout.trim(), packageInfo.version);
  } finally {
    if (prior === undefined) delete process.env.COMFY_MCP_PORT; else process.env.COMFY_MCP_PORT = prior;
  }
});

test('one adapter follows changing CLI manifests and execution without restarting or retrying failed calls', async t => {
  let revision = 1;
  const calls = [];
  const run = async (args, input, signal) => {
    calls.push({ args, input, signal });
    if (args[0] === '--tool-manifest') return { tools: [{ name: `operation_${revision}`, description: `revision ${revision}`, inputSchema: { type: 'object' } }] };
    if (input.fail) throw new Error('OUTCOME_UNKNOWN');
    return { content: [{ type: 'text', text: JSON.stringify({ revision, input }) }] };
  };
  const adapter = await createAdapter(run);
  const client = new Client({ name: 'adapter-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  let changed = 0;
  client.setNotificationHandler('notifications/tools/list_changed', () => { changed++; });
  t.after(async () => { await client.close(); await adapter.close(); });
  await Promise.all([adapter.connect(a), client.connect(b)]);
  assert.equal((await client.listTools()).tools[0].name, 'operation_1');
  revision = 2;
  assert.equal((await client.listTools()).tools[0].name, 'operation_2');
  assert.equal(changed, 1);
  const reply = await client.callTool({ name: 'operation_2', arguments: { value: 'new code' } });
  assert.deepEqual(JSON.parse(reply.content[0].text), { revision: 2, input: { value: 'new code' } });
  assert.equal(calls.filter(call => call.args[0] === '--tool-manifest').length, 2);
  const failed = await client.callTool({ name: 'operation_2', arguments: { fail: true } });
  assert(failed.isError); assert.equal(failed.content[0].text, 'OUTCOME_UNKNOWN');
  assert.equal(calls.filter(call => call.args[0] === '--execute-tool').length, 2);
  assert(calls.at(-1).signal instanceof AbortSignal);
});

test('published-mode runner invokes npx latest each time, forwards JSON via stdin and reports malformed or failed subprocesses', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-cli runner '));
  const originalPath = process.env.PATH;
  const stub = join(dir, 'npx-stub.cjs'), recorded = join(dir, 'requests.jsonl');
  await writeFile(stub, `const fs=require('node:fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
    fs.appendFileSync(${JSON.stringify(recorded)},JSON.stringify({args:process.argv.slice(2),input})+'\\n');
    const mode=process.argv.at(-1);
    if(mode==='failure'){console.error('fixture failed');process.exitCode=3;}
    else if(mode==='malformed')console.log('not json');
    else console.log(JSON.stringify({received:input?JSON.parse(input):null}));
  });`);
  const windows = process.platform === 'win32';
  await writeFile(join(dir, windows ? 'npx.cmd' : 'npx'), windows
    ? `@"${process.execPath}" "${stub}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${stub.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = dir + (windows ? ';' : ':') + originalPath;
  t.after(async () => { process.env.PATH = originalPath; await rm(dir, { recursive: true, force: true }); });
  const run = createCliRunner();
  const parameters = { name: 'spaces "quotes" & symbols', file: 'C:\\folder name\\file.json' };
  assert.deepEqual(await run(['--execute-tool', 'example'], parameters), { received: parameters });
  assert.deepEqual(await run(['--tool-manifest']), { received: null });
  const requests = (await readFile(recorded, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(requests[0].args, ['-y', '--prefer-online', `${packageInfo.name}@latest`, '--execute-tool', 'example']);
  assert.equal(requests[0].input, JSON.stringify(parameters));
  assert.deepEqual(requests[1].args, ['-y', '--prefer-online', `${packageInfo.name}@latest`, '--tool-manifest']);
  await assert.rejects(run(['failure']), /CLI_FAILED \(3\).*fixture failed/);
  await assert.rejects(run(['malformed']), /CLI_INVALID_RESPONSE/);
});
