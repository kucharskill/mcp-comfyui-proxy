import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createWorkflowValidator } from '../extension/validation.js';

test('native loader discovers schema relocated into a hashed uuid chunk and retries an incomplete inventory', async t => {
  const parent = fileURLToPath(new URL('../.tmp/', import.meta.url));
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'frontend-modules-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const saved = new Map(['location', 'LiteGraph'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const performanceMethod = Object.getOwnPropertyDescriptor(performance, 'getEntriesByType');
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
    if (performanceMethod) Object.defineProperty(performance, 'getEntriesByType', performanceMethod);
    else delete performance.getEntriesByType;
  });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(pathToFileURL(directory + '/')) });
  Object.defineProperty(globalThis, 'LiteGraph', { configurable: true, value: { registered_node_types: {} } });
  const modules = {
    'missingModelScan-hash.js': 'export function scanAllModelCandidates() { return []; }',
    'missingMediaScan-hash.js': 'export function scanAllMediaCandidates() { return []; }',
    'uuid-hash.js': 'async function validateComfyWorkflow(data) { return data; } export {validateComfyWorkflow as n};',
    'litegraph-hash.js': 'export class SubgraphNode {}',
    'unrelated-hash.js': 'throw new Error("Unrelated modules must not execute");',
  };
  for (const [name, code] of Object.entries(modules)) await writeFile(join(directory, name), code);
  let entries = Object.keys(modules).filter(name => !name.startsWith('uuid-')).map(name => ({ name: pathToFileURL(join(directory, name)).href }));
  Object.defineProperty(performance, 'getEntriesByType', { configurable: true, value: () => entries });
  let refreshes = 0;
  class Graph { nodes = []; subgraphs = new Map(); configure() { return false; } clear() {} }
  const rootGraph = new Graph(), data = { nodes: [], links: [] };
  const validate = createWorkflowValidator({ rootGraph, reloadNodeDefs: async () => { refreshes++; return true; } });
  await assert.rejects(validate(data), /FRONTEND_VALIDATION_UNSUPPORTED/);
  assert.equal(refreshes, 0);
  entries.push({ name: pathToFileURL(join(directory, 'uuid-hash.js')).href });
  assert.equal((await validate(data)).valid, true);
  assert.equal(refreshes, 1);
  assert.deepEqual(rootGraph.nodes, []); assert.deepEqual(data, { nodes: [], links: [] });
});

test('frontend validation refreshes before configuring a detached graph and never repairs or changes its input', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LiteGraph');
  Object.defineProperty(globalThis, 'LiteGraph', { configurable: true, value: { registered_node_types: { Image: {}, Model: {}, Source: {}, Sink: {} } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'LiteGraph', previous); else Reflect.deleteProperty(globalThis, 'LiteGraph'); });
  const events = [], catalog = new Set();
  class Graph {
    nodes = []; subgraphs = new Map();
    configure(data) { events.push('configure'); assert.notEqual(data.id, 'original-id'); this.nodes = structuredClone(data.nodes); return false; }
    clear() { events.push('clear'); this.nodes = []; }
  }
  const rootGraph = new Graph(); rootGraph.nodes = [{ id: 99, type: 'Source', unchanged: true }];
  const app = { rootGraph, reloadNodeDefs: async () => { events.push('refresh'); catalog.add('uploaded.png'); } };
  const native = {
    validateComfyWorkflow: async (data, error) => {
      events.push('schema');
      if (!Array.isArray(data.nodes)) { error('Invalid node array'); return null; }
      return data;
    },
    scanAllModelCandidates: (graph) => graph.nodes.filter(node => node.type === 'Model').map(node => ({ nodeId: node.id, name: 'model.safetensors', widgetName: 'model', isMissing: true })),
    scanAllMediaCandidates: (graph) => graph.nodes.filter(node => node.type === 'Image').map(node => ({ nodeId: node.id, name: node.file, widgetName: 'image', isMissing: catalog.has(node.file) ? false : node.file === 'pending.png' ? undefined : true })),
    verifyMediaCandidates: async () => { events.push('verify'); },
  };
  const validate = createWorkflowValidator(app, async () => native);
  const input = { id: 'original-id', nodes: [{ id: 1, type: 'Image', file: 'uploaded.png' }], links: [] };
  const original = structuredClone(input);
  assert.equal((await validate(input)).valid, true);
  assert.deepEqual(events, ['schema', 'refresh', 'configure', 'clear']);
  assert.deepEqual(input, original); assert.deepEqual(rootGraph.nodes, [{ id: 99, type: 'Source', unchanged: true }]);
  events.length = 0;
  const invalidSchema = await validate({ nodes: 'broken', links: [] });
  assert.equal(invalidSchema.errors[0].code, 'WORKFLOW_SCHEMA'); assert.deepEqual(events, ['schema']);
  const missing = await validate({ nodes: [{ id: 1, type: 'Image', file: 'missing.png' }, { id: 2, type: 'Model' }], links: [] });
  assert.equal(missing.valid, false);
  assert.deepEqual(missing.errors.map((issue) => issue.code), ['MODEL_MISSING', 'REFERENCE_MISSING']);
  const pending = await validate({ nodes: [{ id: 1, type: 'Image', file: 'pending.png' }], links: [] });
  assert.equal(pending.errors[0].code, 'RESOURCE_UNVERIFIED'); assert.equal(events.at(-1), 'clear');
  const muted = await validate({ nodes: [{ id: 1, type: 'Model', mode: 4 }], links: [] });
  assert(muted.valid);
  const many = await validate({ nodes: Array.from({ length: 55 }, (_, id) => ({ id, type: 'Model' })), links: [] });
  assert.equal(many.error_count, 55); assert.equal(many.errors.length, 50);
  const links = { nodes: [{ id: 1, type: 'Source', outputs: [{ links: [7] }] }, { id: 2, type: 'Sink', inputs: [{ link: null }] }], links: [[7, 1, 0, 2, 0, 'IMAGE']] };
  const oldLinks = structuredClone(links);
  assert.equal((await validate(links)).errors[0].code, 'INVALID_LINK'); assert.deepEqual(links, oldLinks);
  assert.equal((await validate({ nodes: [{ id: 1, type: 'Unknown' }], links: [] })).errors[0].code, 'MISSING_NODE');
});

test('subgraph interfaces are valid endpoints and detached node factories are restored on success and failure', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LiteGraph');
  const existing = function Existing() {}, registry = { Image: {}, definition: existing };
  Object.defineProperty(globalThis, 'LiteGraph', { configurable: true, value: { registered_node_types: registry } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'LiteGraph', previous); else Reflect.deleteProperty(globalThis, 'LiteGraph'); });
  let throws = false, cleared = 0;
  class Graph {
    nodes = []; subgraphs = new Map([['definition', {}]]);
    configure() { assert.notEqual(registry.definition, existing); new registry.definition(); if (throws) throw new Error('Configure failed'); return false; }
    clear() { cleared++; }
  }
  class SubgraphNode { constructor(graph, definition, data) { assert.ok(graph instanceof Graph); assert.equal(definition, graph.subgraphs.get('definition')); assert.deepEqual(data, {}); } }
  const native = { validateComfyWorkflow: async (data) => data, SubgraphNode,
    scanAllModelCandidates: () => [], scanAllMediaCandidates: () => [] };
  const validate = createWorkflowValidator({ rootGraph: new Graph(), reloadNodeDefs: async () => true }, async () => native);
  const graph = { nodes: [], links: [], definitions: { subgraphs: [{ id: 'definition', inputNode: { id: -10 }, outputNode: { id: -20 },
    inputs: [{ linkIds: [1] }], outputs: [{ linkIds: [2] }], nodes: [{ id: 3, type: 'Image', inputs: [{ link: 1 }], outputs: [{ links: [2] }] }],
    links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 0 }, { id: 2, origin_id: 3, origin_slot: 0, target_id: -20, target_slot: 0 }] }] } };
  assert.equal((await validate(graph)).valid, true); assert.equal(registry.definition, existing);
  throws = true; await assert.rejects(validate(graph), /Configure failed/);
  assert.equal(registry.definition, existing); assert.equal(cleared, 2);
});

test('frontend validator fails closed on refresh/verification failures and clears temporary graphs', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LiteGraph');
  Object.defineProperty(globalThis, 'LiteGraph', { configurable: true, value: { registered_node_types: { Image: {} } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'LiteGraph', previous); else Reflect.deleteProperty(globalThis, 'LiteGraph'); });
  let cleared = 0, configured = 0;
  class Graph {
    nodes = [{ id: 1, type: 'Image' }]; subgraphs = new Map();
    configure() { configured++; return false; }
    clear() { cleared++; }
  }
  const native = { validateComfyWorkflow: async (data) => data,
    scanAllModelCandidates: () => [], scanAllMediaCandidates: () => [{ nodeId: 1, name: 'pending.png', isMissing: undefined }],
    verifyMediaCandidates: async () => { throw new Error('Verification failed'); },
  };
  const graph = { nodes: [{ id: 1, type: 'Image' }], links: [] };
  const app = { rootGraph: new Graph(), reloadNodeDefs: async () => false };
  await assert.rejects(createWorkflowValidator(app, async () => native)(graph), /CATALOG_REFRESH_FAILED/);
  assert.equal(configured, 0);
  await assert.rejects(createWorkflowValidator({ ...app, reloadNodeDefs: async () => true }, async () => native)(graph), /Verification failed/);
  assert.equal(configured, 1); assert.equal(cleared, 1);
});
