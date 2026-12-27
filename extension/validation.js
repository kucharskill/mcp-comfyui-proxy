const copy = value => JSON.parse(JSON.stringify(value));
const fail = code => { throw Object.assign(new Error(code), { code }); };
let functions;

async function nativeFunctions() {
  if (!functions) functions = (async () => {
    // Reuse exports from the running frontend, without pinning its hashed filenames.
    const urls = [...new Set(performance.getEntriesByType('resource').map(entry => entry.name))]
      .filter(value => { const url = new URL(value); return url.origin === location.origin && /\/(api|app|missingModelScan|missingMediaScan|workflowSchema|treeUtil|uuid|litegraph)-[^/]+\.js$/.test(url.pathname); });
    const found = Object.create(null);
    for (const url of urls) {
      const module = await import(url);
      for (const value of Object.values(module)) if (typeof value === 'function') found[value.name] ??= value;
    }
    for (const name of ['validateComfyWorkflow', 'scanAllModelCandidates', 'scanAllMediaCandidates']) {
      if (!found[name]) fail('FRONTEND_VALIDATION_UNSUPPORTED');
    }
    return found;
  })().catch(error => { functions = undefined; throw error; });
  return functions;
}

function topology(data, issue) {
  const definitions = data.definitions?.subgraphs ?? [];
  const subgraphIds = new Set(definitions.map(graph => graph.id));
  for (const graph of [data, ...definitions]) {
    const nodes = new Map();
    for (const node of graph.nodes ?? []) {
      const id = String(node.id);
      if (nodes.has(id)) issue('DUPLICATE_NODE_ID', 'Duplicate node ID', id);
      nodes.set(id, node);
      if (!(node.type in globalThis.LiteGraph.registered_node_types) && !subgraphIds.has(node.type)) {
        issue('MISSING_NODE', node.type, id);
      }
    }
    // Subgraph interfaces are link endpoints, but are not ordinary serialized nodes.
    if (graph.inputNode) nodes.set(String(graph.inputNode.id), { outputs: graph.inputs?.map(slot => ({ links: slot.linkIds })) });
    if (graph.outputNode) nodes.set(String(graph.outputNode.id), { inputs: graph.outputs?.map(slot => ({ link: slot.linkIds?.[0] })) });
    const linkIds = new Set();
    for (const row of graph.links ?? []) {
      const [id, from, output, to, input] = Array.isArray(row) ? row : [row.id, row.origin_id, row.origin_slot, row.target_id, row.target_slot];
      const source = nodes.get(String(from)), target = nodes.get(String(to));
      if (linkIds.has(String(id))) issue('DUPLICATE_LINK_ID', 'Duplicate link ID: ' + id);
      linkIds.add(String(id));
      if (!source || !target) { issue('INVALID_LINK', 'Link references a missing node: ' + id); continue; }
      if (!Number.isInteger(output) || output < 0 || !Number.isInteger(input) || input < 0 ||
        source.outputs && (!source.outputs[output] || !source.outputs[output].links?.some(value => String(value) === String(id))) ||
        target.inputs && (!target.inputs[input] || String(target.inputs[input].link) !== String(id))) {
        issue('INVALID_LINK', 'Inconsistent link or slot: ' + id);
      }
    }
    for (const node of nodes.values()) {
      for (const input of node.inputs ?? []) if (input.link != null && !linkIds.has(String(input.link))) issue('INVALID_LINK', 'Input references a missing link', String(node.id));
      for (const output of node.outputs ?? []) for (const id of output.links ?? []) if (!linkIds.has(String(id))) issue('INVALID_LINK', 'Output references a missing link', String(node.id));
    }
  }
}

function configureDetached(graph, data, native) {
  const candidate = copy(data), registry = globalThis.LiteGraph.registered_node_types, previous = new Map();
  // LiteGraph keeps some runtime stores by graph UUID. Never share the live graph's UUID.
  candidate.id = crypto.randomUUID();
  try {
    for (const definition of candidate.definitions?.subgraphs ?? []) {
      if (!native.SubgraphNode) fail('FRONTEND_VALIDATION_UNSUPPORTED');
      if (previous.has(definition.id)) continue;
      previous.set(definition.id, Object.getOwnPropertyDescriptor(registry, definition.id));
      Object.defineProperty(registry, definition.id, { configurable: true, writable: true, enumerable: true,
        value: function () { return new native.SubgraphNode(graph, graph.subgraphs.get(definition.id), {}); } });
    }
    return graph.configure(candidate);
  } finally {
    // Configuration is synchronous; restore factories before any asynchronous checks.
    for (const [id, descriptor] of previous) {
      if (descriptor) Object.defineProperty(registry, id, descriptor);
      else delete registry[id];
    }
  }
}

function activeCandidate(root, candidate) {
  let graph = root;
  for (const id of String(candidate.sourceExecutionId ?? candidate.nodeId).split(':')) {
    const node = graph?.nodes.find(node => String(node.id) === id);
    if (!node) fail('RESOURCE_SCOPE_UNVERIFIED');
    if (node.mode === 2 || node.mode === 4) return false;
    graph = node.subgraph;
  }
  return true;
}

// The returned function only receives the candidate JSON; frontend context is captured here.
export function createWorkflowValidator(app, loadFunctions = nativeFunctions) {
  return async function validateWorkflow(data) {
    const errors = [];
    let errorCount = 0;
    const issue = (code, message, node_id, field) => {
      errorCount++;
      if (errors.length < 50) errors.push({ code, message: String(message).slice(0, 1000),
        ...(node_id == null ? {} : { node_id: String(node_id) }), ...(field == null ? {} : { field }) });
    };
    const result = () => ({ valid: errorCount === 0, validator: 'frontend', error_count: errorCount, errors });
    const native = await loadFunctions();
    const parsed = await native.validateComfyWorkflow(copy(data), message => issue('WORKFLOW_SCHEMA', message));
    if (!parsed || errorCount) { if (!errorCount) issue('WORKFLOW_SCHEMA', 'Invalid Workflow JSON'); return result(); }
    if (typeof app.reloadNodeDefs !== 'function') fail('FRONTEND_VALIDATION_UNSUPPORTED');
    try { if (await app.reloadNodeDefs() === false) fail('CATALOG_REFRESH_FAILED'); }
    catch { fail('CATALOG_REFRESH_FAILED'); }
    topology(data, issue);
    if (errorCount) return result();
    const graph = new app.rootGraph.constructor();
    try {
      if (configureDetached(graph, data, native)) { issue('GRAPH_CONFIGURATION', 'Frontend could not configure the candidate graph'); return result(); }
      const nodes = [...graph.nodes, ...[...graph.subgraphs.values()].flatMap(subgraph => subgraph.nodes)];
      const usesAssetWidget = (type, name) => nodes.some(node => node.type === type && node.widgets?.some(widget => widget.name === name && widget.type === 'asset'));
      const models = native.scanAllModelCandidates(graph, usesAssetWidget).filter(candidate => activeCandidate(graph, candidate));
      const media = native.scanAllMediaCandidates(graph).filter(candidate => activeCandidate(graph, candidate));
      if (models.some(candidate => candidate.isMissing === undefined)) {
        if (!native.verifyAssetSupportedCandidates) fail('FRONTEND_VALIDATION_UNSUPPORTED');
        await native.verifyAssetSupportedCandidates(models);
      }
      if (media.some(candidate => candidate.isMissing === undefined)) {
        if (!native.verifyMediaCandidates) fail('FRONTEND_VALIDATION_UNSUPPORTED');
        await native.verifyMediaCandidates(media);
      }
      for (const [candidates, code] of [[models, 'MODEL_MISSING'], [media, 'REFERENCE_MISSING']]) for (const candidate of candidates) {
        if (candidate.isMissing === true) issue(code, candidate.name, candidate.nodeId, candidate.widgetName);
        else if (candidate.isMissing !== false) issue('RESOURCE_UNVERIFIED', candidate.name, candidate.nodeId, candidate.widgetName);
      }
    } finally { graph.clear(); }
    return result();
  };
}
