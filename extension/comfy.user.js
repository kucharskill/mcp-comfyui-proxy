// ==UserScript==
// @name         ComfyUI MCP
// @namespace    comfyui-mcp-local
// @version      0.0.0
// @description  Most pomiędzy zakładkami workflow ComfyUI a lokalnym MCP.
// @match        http://*/*
// @match        https://*/*
// @updateURL    http://127.0.0.1:37861/extension/comfy.meta.js
// @downloadURL  http://127.0.0.1:37861/extension/comfy.user.js
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(async function () {
  'use strict';

  const isComfyUI = Boolean(window.comfyAPI?.app?.app ||
    (document.getElementById('vue-app') && /ComfyUI/i.test(document.title)));
  if (!isComfyUI) return false;

  window.__comfyMcpBridge?.dispose();
  const uuid = () => typeof crypto.randomUUID === 'function' ? crypto.randomUUID() :
    [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
  const clone = value => JSON.parse(JSON.stringify(value));
  const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  function fail(code, message) { throw Object.assign(new Error(message), { code }); }
  let stopped = false, suspended = false, socket, reconnectTimer, attempts = 0, queue = Promise.resolve();
  let unsubscribe, unwatchActions, syncing = false, lastInventory = '';
  let app, api, workflows, versions = {};
  const ids = new WeakMap(), tabs = new Map(), snapshots = new Map();
  const diagnostics = { connected: false, protocol: 1, script_version: '__COMFY_MCP_VERSION__', last_error: null };
  window.__comfyMcpBridge = {
    status: () => ({ ...diagnostics, tabs: [...tabs.keys()] }),
    async probeCookies({ https = false } = {}) {
      if (typeof gmEval !== 'function') throw Error('Reload ComfyUI with userscript 1.1.0 to enable the GM proxy.');
      const cookieUrl = new URL(location.href);
      if (https) cookieUrl.protocol = 'https:';
      return gmEval(`
        if (!GM_proxy.cookie?.list) return { available: false };
        return new Promise((resolve, reject) => {
          GM_proxy.cookie.list({ url: ${JSON.stringify(cookieUrl.href)} }, (cookies, error) => {
            if (error) return reject(new Error(error));
            resolve({ available: true, cookies: cookies.map(c => ({
              name: c.name, httpOnly: !!c.httpOnly, secure: !!c.secure,
              value_present: typeof c.value === 'string' && c.value.length > 0
            })) });
          });
        });
      `);
    },
    dispose() {
      stopped = true; clearTimeout(reconnectTimer); unsubscribe?.(); unwatchActions?.();
      api?.removeEventListener('graphChanged', scheduleSync);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      socket?.close(1000, 'Script disposed'); snapshots.clear();
    }
  };

  // Startup wait only; tab monitoring below is event driven.
  for (let n = 0; n < 300 && !stopped; n++) {
    app = window.comfyAPI?.app?.app; api = window.comfyAPI?.api?.api;
    workflows = app?.extensionManager?.workflow;
    if (workflows?.openWorkflows && app.isGraphReady) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (stopped) return;
  if (!workflows?.openWorkflows || !app.isGraphReady) {
    diagnostics.last_error = 'ComfyUI did not become ready within 30 seconds.';
    console.error('[ComfyUI MCP]', diagnostics.last_error); return;
  }
  function context() {
    const pageUrl = new URL(location.href); pageUrl.search = ''; pageUrl.hash = '';
    return { page_url: pageUrl.href, api_url: new URL(api.apiURL('/'), location.href).href,
      backend_url: new URL(api.fileURL('/'), location.href).href, user: api.user || null, ...versions };
  }
  function sync() {
    if (stopped) return;
    const open = workflows.openWorkflows;
    for (const [id, wf] of tabs) if (!open.includes(wf)) {
      tabs.delete(id); ids.delete(wf);
      for (const [token, s] of snapshots) if (s.id === id) snapshots.delete(token);
    }
    for (const wf of open) if (!ids.has(wf)) { const id = uuid(); ids.set(wf, id); tabs.set(id, wf); }
    const ctx = context();
    const inventory = [...tabs].map(([id, wf]) => ({ workflow_tab_id: id, name: wf.filename,
      active: (workflows.activeWorkflow === wf), modified: wf.isModified, temporary: wf.isTemporary, ...ctx }));
    const encoded = JSON.stringify({ type: 'tabs', tabs: inventory });
    if (socket?.readyState === WebSocket.OPEN && diagnostics.connected && encoded !== lastInventory) {
      socket.send(encoded); lastInventory = encoded;
    }
  }
  function scheduleSync() {
    if (syncing || stopped) return;
    syncing = true; queueMicrotask(() => { syncing = false; sync(); });
  }
  unsubscribe = workflows.$subscribe(scheduleSync, { detached: true, flush: 'post' });
  unwatchActions = workflows.$onAction(({ after, onError }) => { after(scheduleSync); onError(scheduleSync); }, true);
  api.addEventListener('graphChanged', scheduleSync);
  function requireTab(id) {
    sync(); const wf = tabs.get(id);
    if (!wf || !workflows.openWorkflows.includes(wf)) fail('TAB_CLOSED', 'Requested workflow tab is no longer open.');
    return wf;
  }
  function ready(wf) {
    requireTab(ids.get(wf));
    if (!(workflows.activeWorkflow === wf)) fail('TARGET_CHANGED', 'Active workflow changed during the operation.');
    if (app.configuringGraph || app.pendingGraphLoads?.size || wf.changeTracker?.changeCount > 0) fail('EDITOR_BUSY', 'Editor is loading or a user edit is still in progress.');
  }
  async function activate(id) {
    const wf = requireTab(id);
    if (!(workflows.activeWorkflow === wf)) {
      if (app.configuringGraph || app.pendingGraphLoads?.size) fail('EDITOR_BUSY', 'Wait for the current graph load to finish.');
      workflows.activeWorkflow?.changeTracker?.captureCanvasState();
      await wf.load(); requireTab(id);
      const baseline = clone(wf.changeTracker.initialState), dirty = wf.isModified;
      const result = await app.loadGraphData(clone(wf.activeState), true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
      if (result === false || result === undefined) fail('ACTIVATION_FAILED', 'ComfyUI did not activate the requested workflow.');
      ready(wf);
      const rendered = app.rootGraph.serialize();
      wf.changeTracker.initialState = dirty ? baseline : clone(rendered);
      wf.changeTracker.activeState = clone(rendered); wf.isModified = dirty;
    }
    ready(wf); wf.changeTracker.captureCanvasState(); return wf;
  }
  function snapshot(id, wf) {
    const workflow = clone(app.rootGraph.serialize()), token = uuid();
    snapshots.set(token, { id, path: wf.path, state: canonical(workflow) });
    while (snapshots.size > 100) snapshots.delete(snapshots.keys().next().value);
    return { workflow_tab_id: id, snapshot_token: token, modified: wf.isModified, temporary: wf.isTemporary, workflow, ...context() };
  }
  function assertSnapshot(id, token) {
    const saved = snapshots.get(token);
    if (!saved || saved.id !== id || saved.path !== requireTab(id).path || saved.state !== canonical(app.rootGraph.serialize()))
      fail('STALE_STATE', 'Workflow changed or snapshot expired. Read this tab again before writing.');
  }
  function validateGraph(graph) {
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.links)) fail('INVALID_WORKFLOW', 'Expected standard ComfyUI Workflow JSON with nodes and links arrays.');
    const nodeIds = new Set();
    const definitions = graph.definitions?.subgraphs ?? [];
    if (!Array.isArray(definitions)) fail('INVALID_WORKFLOW', 'Subgraph definitions must be an array.');
    const subgraphIds = new Set(definitions.map(g => g.id));
    function checkTypes(nodes) {
      for (const n of nodes ?? []) if (window.LiteGraph?.registered_node_types &&
        !(n.type in window.LiteGraph.registered_node_types) && !subgraphIds.has(n.type))
        fail('MISSING_NODE', `Node type is unavailable in this frontend: ${n.type}`);
    }
    for (const n of graph.nodes) {
      if (!n || !['string', 'number'].includes(typeof n.id) || typeof n.type !== 'string' || nodeIds.has(String(n.id))) fail('INVALID_WORKFLOW', 'Nodes need unique IDs and a type.');
      nodeIds.add(String(n.id));
    }
    checkTypes(graph.nodes);
    for (const definition of definitions) checkTypes(definition.nodes);
    for (const l of graph.links) {
      const from = Array.isArray(l) ? l[1] : l.origin_id, to = Array.isArray(l) ? l[3] : l.target_id;
      if (!nodeIds.has(String(from)) || !nodeIds.has(String(to))) fail('INVALID_WORKFLOW', 'A link references a missing node.');
    }
  }
  async function operate(message) {
    const { workflow_tab_id: id, method, args = {} } = message;
    if (!['read', 'replace', 'save', 'context'].includes(method)) fail('UNKNOWN_METHOD', 'Unsupported browser operation.');
    const wf = await activate(id);
    if (method === 'context') return { workflow_tab_id: id, ...context() };
    if (method === 'read') return snapshot(id, wf);
    assertSnapshot(id, args.expected_token);
    if (method === 'save') {
      if (wf.isTemporary) fail('UNSAVED_WORKFLOW', 'Give this workflow a saved filename in ComfyUI first. This operation never opens a save dialog.');
      wf.changeTracker.prepareForSave(); await workflows.saveWorkflow(wf);
      ready(wf); sync(); return { ...snapshot(id, wf), saved: true };
    }
    validateGraph(args.workflow);
    const before = clone(app.rootGraph.serialize()), tracker = wf.changeTracker;
    const baseline = clone(tracker.initialState), oldUndo = [...tracker.undoQueue], oldRedo = [...tracker.redoQueue], oldDirty = wf.isModified;
    try {
      const result = await app.loadGraphData(clone(args.workflow), true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
      if (result === false || result === undefined) fail('LOAD_FAILED', 'ComfyUI rejected the graph.');
      ready(wf);
      const current = wf.changeTracker;
      current.initialState = baseline; current.activeState = clone(app.rootGraph.serialize());
      current.undoQueue = [...oldUndo, before]; current.redoQueue = []; current.updateModified(before);
      sync(); return { ...snapshot(id, wf), replaced: true, saved: false };
    } catch (error) {
      // Never restore into a different tab if the user navigated during loading.
      if ((workflows.activeWorkflow === wf) && workflows.openWorkflows.includes(wf)) {
        const rollback = await app.loadGraphData(before, true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
        if (rollback === false || rollback === undefined) fail('ROLLBACK_FAILED', 'Graph load and restoration failed. Stop and inspect the editor.');
        const t = wf.changeTracker;
        t.initialState = baseline; t.activeState = clone(app.rootGraph.serialize());
        t.undoQueue = oldUndo; t.redoQueue = oldRedo; wf.isModified = oldDirty;
      }
      throw error;
    }
  }
  function connect() {
    if (stopped || suspended) return;
    lastInventory = ''; socket = new WebSocket('__COMFY_MCP_WS_URL__');
    const connection = socket;
    connection.addEventListener('open', () => connection.send(JSON.stringify({ type: 'hello', protocol: 1, token: '__COMFY_MCP_TOKEN__' })));
    connection.addEventListener('message', event => {
      let message; try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'welcome') {
        attempts = 0; diagnostics.connected = true; diagnostics.last_error = null; sync();
        console.log('[ComfyUI MCP] WebSocket connected; workflow tabs registered.');
      } else if (message.type === 'request') {
        queue = queue.catch(() => {}).then(async () => {
          if (connection !== socket || connection.readyState !== WebSocket.OPEN) return;
          let response;
          try { response = { ok: true, result: await operate(message) }; }
          catch (error) { response = { ok: false, error: { code: error.code ?? 'BROWSER_ERROR', message: error.message } }; }
          if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'result', request_id: message.request_id, ...response }));
        });
      }
    });
    connection.addEventListener('close', () => {
      if (connection !== socket) return;
      diagnostics.connected = false;
      if (!stopped && !suspended) reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
    });
    connection.addEventListener('error', () => { diagnostics.last_error = 'WebSocket connection failed.'; });
  }
  function pause() { suspended = true; clearTimeout(reconnectTimer); socket?.close(1000, 'Page suspended'); }
  function resume() { if (suspended) { suspended = false; connect(); } }
  window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
  sync(); connect();
  api.getSystemStats().then(stats => {
    versions = { backend_version: stats.system?.comfyui_version ?? null,
      frontend_version: stats.system?.comfy_package_versions?.find(p => p.name === 'comfyui-frontend-package')?.installed ?? null };
    scheduleSync();
  }).catch(() => {});
})();
