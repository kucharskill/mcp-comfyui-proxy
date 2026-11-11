import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/index.js';
import { startHttpServer } from '../src/http.js';
import { root, cliNeedsRefresh } from '../src/update.js';

let client, directory, http;
before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'comfyui-mcp-test-'));
  client = new Client({ name: 'comfyui-test', version: '1.0.0' });
  http = await startHttpServer({ createMcpServer: createServer, port: 0 });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`)));
});
after(async () => {
  await client?.close();
  await http?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.find((item) => item.type === 'text').text;
  let value;
  try { value = JSON.parse(text); } catch { value = { error: text }; }
  return { ...result, value };
}

test('MCP discovers tools, reports state and rejects invalid arguments', async () => {
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'workflow_apply' && tool.inputSchema));
  const state = await call('status');
  assert.equal(state.value.tools.uvx, true);
  const invalid = await call('workflow_ls_nodes', { file: 'relative.json' });
  assert.equal(invalid.isError, true);
});

test('userscript distribution uses file timestamp, matching metadata and page detection', async () => {
  const response = await fetch(`${http.url}/extension/comfy.user.js`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const source = await response.text();
  const metadata = await (await fetch(`${http.url}/extension/comfy.meta.js`)).text();
  assert.ok(source.startsWith(metadata.trim()));
  const { mtimeMs } = await stat(path.join(root, 'extension', 'comfy.user.js'));
  const version = source.match(/^\/\/ @version\s+(.+)$/m)[1];
  assert.equal(version, new Date(mtimeMs).toISOString().match(/\d+/g).join('.'));
  assert.ok(source.includes(`${http.url}/extension/comfy.meta.js`));
  assert.ok(source.includes(`${http.url}/extension/comfy.user.js`));
  assert.equal(await (await fetch(`${http.url}/extension/comfy.user.js`)).text(), source);
  const messages = [];
  const console = { log: (...args) => messages.push(args) };
  const document = { getElementById: () => null, title: 'Other page' };
  assert.equal(vm.runInNewContext(source, { window: {}, document, console }), false);
  assert.equal(messages.length, 0);
  vm.runInNewContext(source, { window: { comfyAPI: { app: { app: {} } } }, console });
  assert.equal(messages.length, 1);
  vm.runInNewContext(source, { window: {}, document: { getElementById: () => ({}), title: 'ComfyUI' }, console });
  assert.equal(messages.length, 2);
});

test('independent HTTP clients can use MCP concurrently', async () => {
  const second = new Client({ name: 'second-client', version: '1.0.0' });
  try {
    await second.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`)));
    const [a, b] = await Promise.all([client.listTools(), second.listTools()]);
    assert.deepEqual(a.tools.map(t => t.name), b.tools.map(t => t.name));
    const blocked = await fetch(`${http.url}/mcp`, { method: 'POST', headers: { Origin: 'https://example.com' } });
    assert.equal(blocked.status, 403);
  } finally { await second.close(); }
});

test('CLI refresh is due only without a successful refresh on the current day', () => {
  const now = new Date(2026, 10, 11, 12);
  const entry = { type: 'cli_refresh', ok: true, date: new Date(2026, 10, 11, 8).toISOString() };
  assert.equal(cliNeedsRefresh([], now), true);
  assert.equal(cliNeedsRefresh([entry], now), false);
  assert.equal(cliNeedsRefresh([entry], new Date(2026, 10, 12, 1)), true);
  assert.equal(cliNeedsRefresh([{ ...entry, ok: false }], now), true);
  assert.equal(cliNeedsRefresh([{ ...entry, type: 'update' }], now), true);
});

test('knowledge reads are bounded, section-aware and cannot leave the library', async () => {
  const section = await call('knowledge_read', { library: 'openclaw', file: 'SKILL.md', section: 'Core Concepts', max_chars: 1000 });
  assert.ok(section.value.text.startsWith('## Core Concepts'));
  assert.ok(section.value.text.length <= 1000);
  const escaped = await call('knowledge_read', { library: 'openclaw', file: '../../package.json' });
  assert.equal(escaped.isError, true);
  const missing = await call('knowledge_read', { library: 'openclaw', file: 'SKILL.md', section: 'No such section' });
  assert.equal(missing.isError, true);
  assert.match(missing.value.error, /missing or ambiguous/);
});

test('real comfy CLI applies a batch offline and leaves the file unchanged on rejection', async () => {
  const file = path.join(directory, 'graph with spaces.json');
  const input = path.join(directory, 'object_info.json');
  const graph = { nodes: [], links: [], groups: [], last_node_id: 0, last_link_id: 0, version: 0.4 };
  const catalog = {
    EmptyLatentImage: {
      input: { required: { width: ['INT', { default: 512, min: 64, max: 4096 }], height: ['INT', { default: 512 }], batch_size: ['INT', { default: 1 }] } },
      input_order: { required: ['width', 'height', 'batch_size'] },
      output: ['LATENT'], output_name: ['LATENT'], category: 'latent', python_module: 'nodes',
    },
    SaveLatent: {
      input: { required: { samples: 'LATENT', filename_prefix: ['STRING', { default: 'latents/test' }] } },
      input_order: { required: ['samples', 'filename_prefix'] },
      output: [], output_name: [], output_node: true, category: 'latent', python_module: 'nodes',
    },
  };
  await writeFile(file, JSON.stringify(graph));
  await writeFile(input, JSON.stringify(catalog));
  const applied = await call('workflow_apply', { file, input, ops: [
    { op: 'add_node', class_type: 'EmptyLatentImage', as: 'latent' },
    { op: 'set_widget', node: 'latent', widget: 'width', value: 768 },
    { op: 'add_node', class_type: 'SaveLatent', as: 'save' },
    { op: 'connect', from: 'latent.LATENT', to: 'save.samples' },
  ] });
  assert.notEqual(applied.isError, true, JSON.stringify(applied.value));
  const actual = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(actual.nodes.length, 2);
  assert.equal(actual.nodes[0].widgets_values[0], 768);
  const inventory = await call('workflow_ls_nodes', { file });
  assert.notEqual(inventory.isError, true, JSON.stringify(inventory.value));
  const slots = await call('workflow_slots', { file, input });
  assert.notEqual(slots.isError, true, JSON.stringify(slots.value));
  const validation = await call('workflow_validate', { file, input });
  assert.notEqual(validation.isError, true, JSON.stringify(validation.value));
  assert.equal(validation.value.data.valid, true);
  const out = path.join(directory, 'latent.recipe.json');
  const captured = await call('workflow_capture', { file, input, out, name: 'latent-test',
    params: { [`${actual.nodes[0].id}.width`]: 'width' } });
  assert.notEqual(captured.isError, true, JSON.stringify(captured.value));
  const fresh = path.join(directory, 'fresh.json');
  await writeFile(fresh, JSON.stringify(graph));
  const reused = await call('workflow_apply', { file: fresh, input,
    ops: JSON.parse(await readFile(out, 'utf8')), params: { width: 1024 } });
  assert.notEqual(reused.isError, true, JSON.stringify(reused.value));
  const rebuilt = JSON.parse(await readFile(fresh, 'utf8'));
  assert.equal(rebuilt.nodes.find((node) => node.type === 'EmptyLatentImage').widgets_values[0], 1024);
  const before = await readFile(file, 'utf8');
  const rejected = await call('workflow_apply', { file, input, ops: [
    { op: 'add_node', class_type: 'EmptyLatentImage', as: 'another' },
    { op: 'set_widget', node: 'another', widget: 'does_not_exist', value: 42 },
  ] });
  assert.equal(rejected.isError, true);
  assert.equal(await readFile(file, 'utf8'), before);
});
