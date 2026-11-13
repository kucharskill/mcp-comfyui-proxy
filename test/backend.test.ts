import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Sessions } from '../src/sessions.ts';
import { startMcp } from '../src/mcp.ts';
import { backendHistory, SessionJobs } from '../src/backend.ts';
import { gzipSync } from 'node:zlib';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/`;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

test('backend_history reads external jobs without a frontend and reuses proxy cookies and Basic Auth', async t => {
  const now = Date.now(), day = 24 * 60 * 60 * 1000;
  const authorization = 'Basic ' + Buffer.from('test-user:test-password').toString('base64');
  const uuid = 'a6e21aad-53d6-44a5-a41e-dc07ab266f0f';
  const active = [{ id: 'external-running', status: 'in_progress', create_time: now - day * 3, workflow_id: uuid },
    { id: 'external-queued', status: 'pending', create_time: now - day * 2, priority: 3 }];
  const recent = [
    { id: 'done', status: 'completed', workflow_id: uuid, execution_start_time: now - 20_000, execution_end_time: now - 5000, outputs_count: 2,
      outputs: { secret: 'output-secret' }, workflow: { secret: 'graph-secret' } },
    { id: 'failed', status: 'failed', execution_end_time: now - 1000, outputs_count: 1,
      execution_error: { exception_type: 'ExampleError', exception_message: 'model missing', traceback: ['traceback-secret'], current_inputs: { secret: 'input-secret' } } },
    { id: 'long-render-finished-today', status: 'completed', create_time: now - day * 3, execution_start_time: now - day * 2, execution_end_time: now - 100 },
    { id: 'old', status: 'completed', execution_end_time: now - day * 2 },
    { id: '13-hours-old', status: 'completed', execution_end_time: now - 13 * 3_600_000, outputs_count: 100 },
    { id: 'undated', status: 'completed' },
  ];
  let requests = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    if (req.url === '/login') { res.setHeader('set-cookie', 'sid=cookie-secret; HttpOnly; Path=/'); res.end('ok'); return; }
    if (req.url?.startsWith('/view?')) {
      if (req.headers.authorization !== authorization || !req.headers.cookie?.includes('sid=cookie-secret')) { res.writeHead(401).end(); return; }
      res.end('file-bytes'); return;
    }
    if (!req.url?.startsWith('/api/jobs')) { res.writeHead(404).end(); return; }
    requests++;
    if (req.headers.authorization !== authorization || !req.headers.cookie?.includes('sid=cookie-secret')) { res.writeHead(401).end(); return; }
    if (req.url === '/api/jobs/done') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ outputs: { '1': {
        images: [{ filename: 'image ą.png', subfolder: 'folder & one', type: 'output', metadata: { secret: 'metadata-secret' } }],
        gifs: [{ filename: 'render #1.mp4', subfolder: 'movies', type: 'output', format: 'video/h264' }],
        text: ['text-secret'], animated: [true],
      } }, workflow: { secret: 'graph-secret' } })); return;
    }
    if (req.url === '/api/jobs/failed') { res.writeHead(404).end(); return; }
    const statuses = new URL(req.url, 'http://local').searchParams.get('status');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jobs: statuses === 'pending,in_progress' ? active : recent }));
  });
  const sessions = new Sessions(async () => {}, 1000, null);
  const app = await startMcp(0, sessions), client = new Client({ name: 'backend-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await close(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string; proxy_url: string };
  await fetch(session.proxy_url + 'login', { headers: { authorization } });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const reply = await client.callTool({ name: 'backend_history', arguments: { session_id: session.session_id } });
  assert(!reply.isError);
  assert((await client.callTool({ name: 'backend_status', arguments: { id: 'w1' } })).isError);
  const data = JSON.parse((reply.content as { text: string }[])[0].text).backends[0];
  assert.equal(data.ok, true); assert.equal(requests, 4);
  assert.deepEqual(data.active.map((job: { prompt_id: string }) => job.prompt_id), ['external-running', 'external-queued']);
  assert.equal(data.active[0].workflow_uuid, uuid);
  assert.equal(data.active[0].elapsed_seconds, null);
  assert.equal(data.active[1].workflow_uuid, null);
  assert.deepEqual(data.recent.map((job: { prompt_id: string }) => job.prompt_id), ['done', 'failed', 'long-render-finished-today']);
  assert.equal(data.recent[0].elapsed_seconds, 15);
  const files = data.recent[0].outputs;
  assert.equal(files.length, 2);
  assert.deepEqual(files.map((file: { filename: string }) => file.filename), ['image ą.png', 'render #1.mp4']);
  assert.equal(files[0].path, 'folder & one/image ą.png');
  assert.equal(files[0].type, 'output');
  assert.equal(files[1].path, 'movies/render #1.mp4');
  assert(files.every((file: object) => !('url' in file)));
  assert.equal(data.recent[1].error.exception_message, 'model missing');
  assert.equal(data.recent[1].outputs_error, 'BACKEND_HTTP_404');
  assert.equal(data.undated_history_count, 1);
  for (const secret of ['output-secret', 'graph-secret', 'traceback-secret', 'input-secret', 'cookie-secret', 'metadata-secret', 'text-secret', authorization]) assert(!JSON.stringify(data).includes(secret));
  assert.match(JSON.stringify(await sessions.status(session.session_id)), /"browser_connections":0/);
});

test('backend_inputs_list preserves root names and order, uses proxy auth and reports failures without extra requests', async t => {
  const authorization = 'Basic ' + Buffer.from('input-user:input-password').toString('base64');
  const files = ['newest ą.png [input]', 'older.mp4 [input]'];
  let mode = 'ok', requests = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    if (req.url === '/login') { res.setHeader('set-cookie', 'sid=input-secret; HttpOnly; Path=/'); res.end('ok'); return; }
    requests++;
    assert.equal(req.url, '/internal/files/input');
    if (req.headers.authorization !== authorization || !req.headers.cookie?.includes('sid=input-secret')) { res.writeHead(401).end(); return; }
    if (mode === 'missing') { res.writeHead(404).end(); return; }
    if (mode === 'login') { res.end('<html>login</html>'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(mode === 'empty' ? [] : mode === 'invalid' ? { files }
      : mode === 'nested' ? ['project/ref.png [input]']
      : mode === 'windows' ? ['project\\ref.png [input]'] : files));
  });
  const sessions = new Sessions(async () => {}, 1000, null);
  const app = await startMcp(0, sessions), client = new Client({ name: 'inputs-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await close(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string; proxy_url: string };
  await fetch(session.proxy_url + 'login', { headers: { authorization } });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const reply = await client.callTool({ name: 'backend_inputs_list', arguments: { session_id: session.session_id } });
  assert(!reply.isError);
  assert.deepEqual(JSON.parse((reply.content as { text: string }[])[0].text), {
    session_id: session.session_id, proxy_url: session.proxy_url, root_only: true, files,
  });
  assert.equal(requests, 1);
  mode = 'empty';
  const empty = await sessions.backendInputsList(session.session_id);
  assert.deepEqual(empty.files, []); assert.equal(empty.root_only, true);
  for (const [nextMode, filename] of [['nested', 'project/ref.png [input]'], ['windows', 'project\\ref.png [input]']]) {
    mode = nextMode;
    const nested = await sessions.backendInputsList(session.session_id);
    assert.equal(nested.root_only, false); assert.deepEqual(nested.files, [filename]);
  }
  for (const [nextMode, message] of [['missing', /BACKEND_HTTP_404/], ['login', /BACKEND_INVALID_INPUTS_RESPONSE/], ['invalid', /BACKEND_INVALID_INPUTS_RESPONSE/]] as const) {
    mode = nextMode;
    const error = await client.callTool({ name: 'backend_inputs_list', arguments: { session_id: session.session_id } });
    assert(error.isError); assert.match((error.content as { text: string }[])[0].text, message);
  }
  assert.equal(requests, 7);
  await assert.rejects(sessions.backendInputsList('unknown'), /SESSION_NOT_FOUND/);
  assert((await client.callTool({ name: 'backend_inputs_list', arguments: {} })).isError);
  assert.equal(requests, 7);
});

test('backend_workflow_list reads recursive metadata once through session auth without downloading graphs', async t => {
  const authorization = 'Basic ' + Buffer.from('workflow-user:workflow-secret').toString('base64');
  const files = [
    { path: 'project/scene ą.json', size: 120, modified: 1794480000000, created: 1794470000000 },
    { path: 'root.json', size: 200, modified: 1794490000000 },
    { path: 'notes.txt', size: 4, modified: 1794490000000 },
  ];
  let requests = 0, mode = 'ok';
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    if (req.url === '/login') { res.setHeader('set-cookie', 'sid=workflow-cookie; HttpOnly; Path=/'); res.end('ok'); return; }
    requests++;
    const url = new URL(req.url!, 'http://local');
    assert.equal(url.pathname, '/userdata');
    assert.deepEqual(Object.fromEntries(url.searchParams), { dir: 'workflows', recurse: 'true', full_info: 'true' });
    if (req.headers.authorization !== authorization || !req.headers.cookie?.includes('sid=workflow-cookie')) { res.writeHead(401).end(); return; }
    if (mode === 'missing') { res.writeHead(404).end(); return; }
    if (mode === 'login') { res.end('<html>login</html>'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(mode === 'empty' ? [] : mode === 'invalid' ? ['only-path.json'] : files));
  });
  const sessions = new Sessions(async () => {}, 1000, null), app = await startMcp(0, sessions);
  const client = new Client({ name: 'workflow-list-test', version: '1' });
  t.after(async () => { await client.close(); await app.close(); await close(upstream); });
  const session = await sessions.connect(await listen(upstream)) as { session_id: string; proxy_url: string };
  await fetch(session.proxy_url + 'login', { headers: { authorization } });
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const reply = await client.callTool({ name: 'backend_workflow_list', arguments: { session_id: session.session_id } });
  assert(!reply.isError);
  assert.deepEqual(JSON.parse((reply.content as { text: string }[])[0].text), {
    session_id: session.session_id, workflows: files.slice(0, 2).map(file => ({ ...file, path: 'workflows/' + file.path })),
  });
  assert.equal(requests, 1);
  assert.match(JSON.stringify(await sessions.status(session.session_id)), /"browser_connections":0/);
  mode = 'empty'; assert.deepEqual((await sessions.backendWorkflowList(session.session_id)).workflows, []);
  for (const [nextMode, error] of [['missing', /BACKEND_HTTP_404/], ['login', /BACKEND_INVALID_WORKFLOW_LIST/], ['invalid', /BACKEND_INVALID_WORKFLOW_LIST/]] as const) {
    mode = nextMode; await assert.rejects(sessions.backendWorkflowList(session.session_id), error);
  }
  await assert.rejects(sessions.backendWorkflowList('unknown'), /SESSION_NOT_FOUND/);
  assert.equal(requests, 5);
});

test('12h completion cutoff includes its exact boundary and backend failures remain explicit per session', async t => {
  const now = 1_800_000_000_000, cutoff = now - 43_200_000;
  let mode = 'ok';
  const upstream = createServer((req, res) => {
    if (req.url === '/') { res.end('backend'); return; }
    if (mode === 'missing') { res.writeHead(404).end('not supported'); return; }
    if (mode === 'login') { res.setHeader('content-type', 'text/html'); res.end('<html>login</html>'); return; }
    const active = req.url?.includes('pending');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jobs: active ? [] : [
      { id: 'boundary', status: 'completed', execution_end_time: cutoff },
      { id: 'older', status: 'completed', execution_end_time: cutoff - 1 },
      { id: 'recently-created-without-end', status: 'completed', create_time: now },
    ] }));
  });
  const url = await listen(upstream), sessions = new Sessions(async () => {}, 1000, null);
  t.after(async () => { await sessions.close(); await close(upstream); });
  assert.deepEqual((await backendHistory(url, now)).recent.map(job => job.prompt_id), ['boundary']);
  const session = await sessions.connect(url) as { session_id: string };
  mode = 'missing';
  const missing = await sessions.backendHistory();
  assert.equal(missing.backends[0].ok, false); assert.match(JSON.stringify(missing), /BACKEND_HTTP_404/);
  mode = 'login';
  assert.match(JSON.stringify(await sessions.backendHistory()), /BACKEND_INVALID_JOBS_RESPONSE/);
  await assert.rejects(sessions.backendStatus('unknown'), /SESSION_NOT_FOUND/);
});

test('proxy captures successful UI and MCP prompt responses, isolates sessions and caches finished job details', async t => {
  const now = Date.now(), detailRequests: string[] = [];
  let completed = false;
  const uuid = 'a6e21aad-53d6-44a5-a41e-dc07ab266f0f';
  const upstream = createServer(async (req, res) => {
    if (req.url === '/' || req.url === '/other/') { res.end('backend'); return; }
    if (req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (body === 'reject') { res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"prompt_id":"rejected"}'); return; }
      const result = body === 'malformed' ? 'not-json' : JSON.stringify({ prompt_id: body, number: 3, node_errors: {} });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Set-Cookie': 'sid=accepted; HttpOnly; Path=/' });
      res.end(gzipSync(result)); return;
    }
    const id = req.url?.split('/').at(-1)!;
    detailRequests.push(id);
    assert.equal(req.headers.cookie, 'sid=accepted');
    assert.equal(req.headers.authorization, 'Basic session-auth');
    if (id === 'gone') { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id, status: completed ? 'completed' : 'pending', workflow_id: uuid, create_time: now,
      ...(completed ? { execution_end_time: now, outputs_count: 1, outputs: { '3': { images: [{ filename: 'result.png', type: 'output' }] } } } : {}),
      workflow: { secret: 'must-not-be-retained' },
    }));
  });
  const sessions = new Sessions(async () => {}, 1000, null);
  t.after(async () => { await sessions.close(); await close(upstream); });
  const backendUrl = await listen(upstream);
  const a = await sessions.connect(backendUrl) as { session_id: string; proxy_url: string };
  const b = await sessions.connect(new URL('/other/', backendUrl).href) as { session_id: string };
  for (const [path, body] of [['prompt', 'ui-run'], ['api/prompt', 'mcp-run'], ['prompt', 'ui-run'], ['prompt', 'reject'], ['prompt', 'malformed'], ['prompt', 'gone']]) {
    const response = await fetch(a.proxy_url + path, { method: 'POST', headers: { authorization: 'Basic session-auth' }, body });
    assert.equal(response.headers.get('set-cookie'), null);
    const text = await response.text();
    if (body === 'ui-run') assert.equal(JSON.parse(text).prompt_id, 'ui-run');
  }
  const first = (await sessions.backendStatus(a.session_id)).backends[0];
  assert(first.ok && 'active' in first);
  assert.deepEqual(first.active.map(job => job.prompt_id).sort(), ['mcp-run', 'ui-run']);
  assert.equal(first.active[0].workflow_uuid, uuid);
  assert('unavailable' in first); assert.deepEqual(first.unavailable, [{ prompt_id: 'gone', error: 'BACKEND_HTTP_404' }]);
  assert.deepEqual(detailRequests.sort(), ['gone', 'mcp-run', 'ui-run']);
  const other = (await sessions.backendStatus(b.session_id)).backends[0];
  assert(other.ok && 'active' in other); assert.deepEqual(other.active, []);
  detailRequests.length = 0; completed = true;
  const done = (await sessions.backendStatus(a.session_id)).backends[0];
  assert(done.ok && 'recent' in done); assert.equal(done.recent.length, 2);
  assert.equal(done.recent[0].outputs[0].path, 'result.png');
  assert(!JSON.stringify(done).includes('must-not-be-retained'));
  detailRequests.length = 0;
  await sessions.backendStatus(a.session_id);
  assert.deepEqual(detailRequests, ['gone'], 'Finished jobs must not be fetched again');
});

test('session cache expires at 12h from completion, keeps old active jobs and reports undated jobs', async t => {
  const now = Date.now(), calls: string[] = [];
  const upstream = createServer((req, res) => {
    const id = req.url!.split('/').at(-1)!; calls.push(id);
    if (id === 'missing') { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id, status: id === 'active' ? 'in_progress' : 'completed',
      ...(id === 'done' ? { execution_end_time: now } : {}), outputs: {} }));
  });
  const url = await listen(upstream), ledger = new SessionJobs();
  t.after(() => close(upstream));
  ['done', 'active', 'undated', 'missing'].forEach(id => ledger.track(id));
  const initial = await ledger.status(url, now);
  assert.equal(initial.undated_history_count, 1);
  calls.length = 0;
  const boundary = await ledger.status(url, now + 43_200_000);
  assert.deepEqual(boundary.recent.map(job => job.prompt_id), ['done']);
  assert(!calls.includes('done'));
  const expired = await ledger.status(url, now + 43_260_000);
  assert.deepEqual(expired.recent, []);
  assert.deepEqual(expired.active.map(job => job.prompt_id), ['active']);
  calls.length = 0; await ledger.status(url, now + 43_260_010);
  assert.deepEqual(calls, ['active']);
});
