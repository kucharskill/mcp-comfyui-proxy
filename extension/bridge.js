import { createWorkflowValidator } from './validation.js';

console.log('[ComfyUI MCP] Injected script loaded');

(async function () {
  if (window.top !== window.self) return;
  window.__comfyMcpBridge?.dispose();
  const clone = value => JSON.parse(JSON.stringify(value));
  const fail = code => { throw Object.assign(new Error(code), { code }); };
  const heartbeatInterval = 5000, heartbeatTimeout = 10_000;
  let app, api, workflows, socket, stopped = false, suspended = false, reconnectTimer, heartbeatTimer, replyTimer;
  let unsubscribe, unwatchActions, attempts = 0, lastInventory = '', syncing = false, queue = Promise.resolve();
  let banner, backendUrl = '', connected = false;
  const ids = new WeakMap(), tabs = new Map();
  window.__comfyMcpBridge = {
    status: () => ({ connected: connected && socket?.readyState === WebSocket.OPEN, workflow_tab_ids: [...tabs.keys()] }),
    dispose() {
      stopped = true; clearTimeout(reconnectTimer); clearHeartbeat(); connected = false; unsubscribe?.(); unwatchActions?.();
      api?.removeEventListener('graphChanged', scheduleSync);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      window.removeEventListener('focus', focus);
      socket?.close(1000, 'Bridge disposed'); tabs.clear();
      banner?.remove();
    },
  };
  function clearHeartbeat() { clearTimeout(heartbeatTimer); clearTimeout(replyTimer); }
  function updateBanner(isConnected, url) {
    connected = isConnected;
    if (url) backendUrl = url;
    if (!backendUrl) return;
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'comfy-mcp-banner';
      const root = banner.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
        :host { position:fixed; top:6px; left:50%; transform:translateX(-50%); z-index:2147483646;
          max-width:calc(100vw - 24px); pointer-events:none; }
        .banner { display:flex; align-items:center; gap:10px; padding:4px 10px; border:1px solid #377451;
          border-radius:6px; background:rgba(20,39,28,.96); color:#a7edbf; box-shadow:0 2px 8px #0003;
          font:11px/18px system-ui,sans-serif; white-space:nowrap; }
        .status { font-weight:600; display:flex; align-items:center; gap:6px; }
        .status::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor; }
        .url { min-width:0; overflow:hidden; text-overflow:ellipsis; color:#c5d3ca; }
        :host([data-connected="false"]) .banner { border-color:#b45858; background:rgba(55,23,23,.96); color:#ffaaaa; }
        :host([data-connected="false"]) .url { color:#e1c4c4; }
      </style><div class="banner" role="status"><span class="status"></span><span class="url"></span></div>`;
      document.body.append(banner);
    }
    banner.dataset.connected = String(isConnected);
    banner.shadowRoot.querySelector('.status').textContent = isConnected ? 'MCP Connect' : 'MCP Disconnect';
    banner.shadowRoot.querySelector('.url').textContent = `Real URL: ${backendUrl}`;
  }
  // Only startup waits; the inventory is maintained through ComfyUI state events.
  for (let n = 0; n < 300 && !stopped; n++) {
    app = window.comfyAPI?.app?.app; api = window.comfyAPI?.api?.api;
    workflows = app?.extensionManager?.workflow;
    if (workflows?.openWorkflows && app.isGraphReady) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (stopped || !workflows?.openWorkflows || !app?.isGraphReady) return;
  if (typeof workflows.$subscribe !== 'function' || typeof workflows.$onAction !== 'function' ||
      typeof app.rootGraph?.serialize !== 'function' || typeof app.loadGraphData !== 'function' || typeof api?.addEventListener !== 'function') {
    console.warn('[ComfyUI MCP] Unsupported editor API; workflow bridge inactive'); return;
  }
  const validateWorkflow = createWorkflowValidator(app);

  function sync() {
    if (stopped) return;
    const open = workflows.openWorkflows;
    for (const [id, wf] of tabs) if (!open.includes(wf)) { tabs.delete(id); ids.delete(wf); }
    for (const wf of open) if (!ids.has(wf)) { const id = crypto.randomUUID(); ids.set(wf, id); tabs.set(id, wf); }
    const inventory = [...tabs].map(([id, wf]) => ({ workflow_tab_id: id, name: wf.filename ?? '',
      active: workflows.activeWorkflow === wf, modified: Boolean(wf.isModified), temporary: Boolean(wf.isTemporary),
      path: wf.isTemporary ? null : wf.path ?? null,
      workflow_uuid: (workflows.activeWorkflow === wf ? app.rootGraph.id : wf.activeState?.id) ?? null }));
    const encoded = JSON.stringify({ type: 'tabs', tabs: inventory });
    if (socket?.readyState === WebSocket.OPEN && encoded !== lastInventory) { socket.send(encoded); lastInventory = encoded; }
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
    if (!wf || !workflows.openWorkflows.includes(wf)) fail('TAB_CLOSED');
    return wf;
  }
  function ready(wf) {
    sync();
    requireTab(ids.get(wf));
    if (workflows.activeWorkflow !== wf) fail('TARGET_CHANGED');
    if (app.configuringGraph || app.pendingGraphLoads?.size || wf.changeTracker?.changeCount > 0) fail('EDITOR_BUSY');
  }
  async function activate(id) {
    const wf = requireTab(id);
    if (workflows.activeWorkflow !== wf) {
      if (app.configuringGraph || app.pendingGraphLoads?.size) fail('EDITOR_BUSY');
      workflows.activeWorkflow?.changeTracker?.captureCanvasState();
      await wf.load(); requireTab(id);
      const baseline = clone(wf.changeTracker.initialState), dirty = wf.isModified;
      const loaded = await app.loadGraphData(clone(wf.activeState), true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
      if (loaded === false || loaded === undefined) fail('ACTIVATION_FAILED');
      ready(wf);
      const rendered = clone(app.rootGraph.serialize());
      wf.changeTracker.initialState = dirty ? baseline : clone(rendered);
      wf.changeTracker.activeState = rendered; wf.isModified = dirty;
    }
    ready(wf); wf.changeTracker.captureCanvasState(); return wf;
  }
  function snapshot(id, wf) {
    return { workflow_tab_id: id, modified: Boolean(wf.isModified), temporary: Boolean(wf.isTemporary), workflow: clone(app.rootGraph.serialize()) };
  }
  function metadata(wf) {
    sync();
    return { workflow_tab_id: ids.get(wf), name: wf.filename ?? '', path: wf.isTemporary ? null : wf.path ?? null,
      modified: Boolean(wf.isModified), temporary: Boolean(wf.isTemporary) };
  }
  async function createWorkflow() {
    if (typeof workflows.createNewTemporary !== 'function' || !window.comfyAPI?.defaultGraph?.blankGraph) fail('NEW_UNSUPPORTED');
    if (app.configuringGraph || app.pendingGraphLoads?.size || workflows.isBusy) fail('EDITOR_BUSY');
    workflows.activeWorkflow?.changeTracker?.captureCanvasState();
    const graph = { ...clone(window.comfyAPI.defaultGraph.blankGraph), id: crypto.randomUUID() };
    const wf = workflows.createNewTemporary(undefined, graph);
    const loaded = await app.loadGraphData(graph, true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
    if (loaded === false || loaded === undefined) fail('LOAD_FAILED');
    const opened = workflows.openWorkflows.find(item => item.path === wf.path);
    if (!opened) fail('TAB_CLOSED');
    ready(opened);
    return metadata(opened);
  }
  async function openWorkflow(path) {
    if (typeof path !== 'string' || !path.startsWith('workflows/') || !/\.json$/i.test(path) ||
      /[\\\0:]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) fail('INVALID_WORKFLOW_PATH');
    const existing = workflows.openWorkflows.find(wf => !wf.isTemporary && wf.path === path);
    if (existing) return { ...metadata(existing), error: 'WORKFLOW_ALREADY_OPEN' };
    if (typeof workflows.syncWorkflows !== 'function' || typeof workflows.getWorkflowByPath !== 'function') fail('OPEN_UNSUPPORTED');
    if (app.configuringGraph || app.pendingGraphLoads?.size || workflows.isBusy) fail('EDITOR_BUSY');
    await workflows.syncWorkflows();
    const wf = workflows.getWorkflowByPath(path);
    if (!wf || wf.isTemporary) fail('WORKFLOW_NOT_FOUND');
    workflows.activeWorkflow?.changeTracker?.captureCanvasState();
    try { await wf.load(); }
    catch (error) { if (/\b404\b/.test(error.message)) fail('WORKFLOW_NOT_FOUND'); fail('OPEN_FAILED'); }
    const loaded = await app.loadGraphData(clone(wf.activeState), true, true, wf, { skipAssetScans: true, silentAssetErrors: true, deferWarnings: true });
    if (loaded === false || loaded === undefined) fail('LOAD_FAILED');
    const opened = workflows.openWorkflows.find(item => item.path === path);
    if (!opened) fail('TAB_CLOSED');
    ready(opened);
    return metadata(opened);
  }
  async function save(wf, name) {
    if (typeof workflows.saveWorkflow !== 'function' || typeof wf.changeTracker?.prepareForSave !== 'function') fail('SAVE_UNSUPPORTED');
    if (name === undefined && wf.isTemporary) fail('NAME_REQUIRED');
    let target = wf;
    if (name !== undefined) {
      const normalized = name.replace(/\\/g, '/');
      if (!normalized || normalized.startsWith('/') || /[\0:]/.test(normalized) || normalized.split('/').some(part => !part || part === '.' || part === '..')) fail('INVALID_WORKFLOW_NAME');
      const path = 'workflows/' + (/\.json$/i.test(normalized) ? normalized : normalized + '.json');
      if (path !== wf.path || wf.isTemporary) {
        if (typeof api.getUserData !== 'function' || typeof workflows.getWorkflowByPath !== 'function' ||
          typeof workflows.renameWorkflow !== 'function' || typeof workflows.saveAs !== 'function') fail('SAVE_UNSUPPORTED');
        const existing = workflows.getWorkflowByPath(path);
        if (existing && existing !== wf) fail('NAME_EXISTS');
        const response = await api.getUserData(path);
        await response.body?.cancel();
        if (response.status === 200 || response.status === 409) fail('NAME_EXISTS');
        if (response.status !== 404) fail('SAVE_CHECK_FAILED');
        wf.changeTracker.prepareForSave();
        if (wf.isTemporary) await workflows.renameWorkflow(wf, path);
        else {
          target = workflows.saveAs(wf, path);
          const loaded = await app.loadGraphData(clone(JSON.parse(target.content)), true, true, target, { skipAssetScans: true, silentAssetErrors: true });
          if (loaded === false || loaded === undefined) fail('LOAD_FAILED');
          target = workflows.openWorkflows.find(item => item.path === target.path);
          if (!target) fail('TAB_CLOSED');
        }
      }
    }
    ready(target);
    target.changeTracker.prepareForSave();
    try { await workflows.saveWorkflow(target); }
    catch (error) { if (/\b409\b/.test(error.message)) fail('NAME_EXISTS'); fail('SAVE_FAILED'); }
    ready(target);
    return { ...metadata(target), saved: true };
  }
  async function operate(message) {
    if (message.method === 'new') return createWorkflow();
    if (message.method === 'open') return openWorkflow(message.path);
    if (!['read', 'replace', 'run', 'save'].includes(message.method)) fail('UNKNOWN_METHOD');
    let validation;
    if (message.method === 'replace') {
      requireTab(message.workflow_tab_id);
      validation = await validateWorkflow(message.workflow);
      requireTab(message.workflow_tab_id);
      if (!validation.valid) return { workflow_tab_id: message.workflow_tab_id, error: 'WORKFLOW_VALIDATION_FAILED', validation };
    }
    const wf = await activate(message.workflow_tab_id);
    if (message.method === 'read') return snapshot(message.workflow_tab_id, wf);
    if (message.method === 'run') return run(message.workflow_tab_id, wf);
    if (message.method === 'save') return save(wf, message.name);
    const before = clone(app.rootGraph.serialize()), tracker = wf.changeTracker;
    const baseline = clone(tracker.initialState), oldUndo = [...tracker.undoQueue], oldRedo = [...tracker.redoQueue], oldDirty = wf.isModified;
    try {
      const loaded = await app.loadGraphData(clone(message.workflow), true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
      if (loaded === false || loaded === undefined) fail('LOAD_FAILED');
      ready(wf);
      const current = wf.changeTracker;
      current.initialState = baseline; current.activeState = clone(app.rootGraph.serialize());
      current.undoQueue = [...oldUndo, before]; current.redoQueue = []; current.updateModified(before);
      sync(); return { ...snapshot(message.workflow_tab_id, wf), replaced: true, saved: false, validation };
    } catch (error) {
      if (workflows.activeWorkflow === wf && workflows.openWorkflows.includes(wf)) {
        const restored = await app.loadGraphData(before, true, true, wf, { skipAssetScans: true, silentAssetErrors: true });
        if (restored === false || restored === undefined) fail('ROLLBACK_FAILED');
        const current = wf.changeTracker;
        current.initialState = baseline; current.activeState = clone(app.rootGraph.serialize());
        current.undoQueue = oldUndo; current.redoQueue = oldRedo; wf.isModified = oldDirty;
      }
      throw error;
    }
  }
  function rejected(id, response, status = null) {
    const issue = value => ({ type: String(value?.type ?? 'SUBMISSION_REJECTED'),
      message: String(value?.message ?? value ?? 'Submission rejected').slice(0, 1000),
      ...(typeof value?.details === 'string' ? { details: value.details.slice(0, 1000) } : {}) });
    return { workflow_tab_id: id, accepted: false, http_status: status, error: issue(response?.error),
      node_errors: Object.fromEntries(Object.entries(response?.node_errors ?? {}).map(([node, data]) => [node, {
        class_type: data.class_type, errors: (Array.isArray(data.errors) ? data.errors : []).map(issue),
      }])) };
  }
  async function run(id, wf) {
    if (typeof app.graphToPrompt !== 'function' || typeof api.queuePrompt !== 'function') fail('RUN_UNSUPPORTED');
    let prompt;
    try { prompt = await app.graphToPrompt(app.rootGraph); }
    catch (error) { return rejected(id, { error: { type: 'PROMPT_BUILD_FAILED', message: error.message } }); }
    ready(wf);
    try {
      const reply = await api.queuePrompt(0, prompt);
      sync();
      return typeof reply.prompt_id === 'string' && reply.prompt_id ?
        { workflow_tab_id: id, accepted: true, prompt_id: reply.prompt_id } : rejected(id, reply);
    } catch (error) {
      if (!error.response) fail('RUN_OUTCOME_UNKNOWN');
      return rejected(id, error.response, error.status ?? null);
    }
  }
  function connect() {
    if (stopped || suspended) return;
    clearTimeout(reconnectTimer); clearHeartbeat(); updateBanner(false);
    lastInventory = '';
    const url = new URL('/_comfy_mcp/ws', location.origin); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = socket = new WebSocket(url);
    let ended = false, welcomed = false, pingId;
    function lost(reason) {
      if (connection !== socket || ended) return;
      ended = true; clearHeartbeat(); updateBanner(false);
      connection.close();
      if (!stopped && !suspended) {
        console.warn('[ComfyUI MCP] Workflow bridge disconnected:', reason);
        reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15_000));
      }
    }
    function ping() {
      if (stopped || suspended || ended || connection !== socket) return;
      if (connection.readyState !== WebSocket.OPEN) { lost('Socket not open'); return; }
      pingId = crypto.randomUUID();
      replyTimer = setTimeout(() => lost('Heartbeat timeout'), heartbeatTimeout);
      connection.send(JSON.stringify({ type: 'ping', id: pingId }));
    }
    replyTimer = setTimeout(() => lost('Handshake timeout'), heartbeatTimeout);
    connection.addEventListener('message', event => {
      let message; try { message = JSON.parse(event.data); } catch { return; }
      if (stopped || suspended || ended || connection !== socket) return;
      if (message.type === 'welcome' && !welcomed) {
        welcomed = true; clearTimeout(replyTimer);
        updateBanner(false, message.backend_url);
        sync(); ping();
      } else if (message.type === 'pong' && pingId && message.id === pingId) {
        clearTimeout(replyTimer); pingId = undefined;
        if (!connected) console.log('[ComfyUI MCP] Workflow bridge connected');
        updateBanner(true); attempts = 0;
        heartbeatTimer = setTimeout(ping, heartbeatInterval);
      } else if (message.type === 'request') {
        queue = queue.catch(() => {}).then(async () => {
          if (stopped || ended || connection !== socket || connection.readyState !== WebSocket.OPEN) return;
          let response;
          try { response = { ok: true, result: await operate(message) }; }
          catch (error) { response = { ok: false, error: { code: error.code ?? 'BROWSER_ERROR' } }; }
          if (!ended && connection === socket && connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'result', request_id: message.request_id, ...response }));
        });
      }
    });
    connection.addEventListener('close', () => lost('Socket closed'));
    connection.addEventListener('error', () => lost('Socket error'));
  }
  function pause() { suspended = true; clearTimeout(reconnectTimer); clearHeartbeat(); updateBanner(false); socket?.close(1000, 'Page suspended'); }
  function focus() { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'focus' })); }
  function resume() { if (suspended) { suspended = false; connect(); } }
  window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
  window.addEventListener('focus', focus);
  sync(); connect();
})();
