import * as z from 'zod/v4';
import path from 'node:path';
import { readFile, writeFile, stat, rename, copyFile, unlink } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID, createHash } from 'node:crypto';

const absolute = z.string().refine(p => path.isAbsolute(p), 'Use an absolute local path');
const tab = { workflow_tab_id: z.string().min(1).describe('Exact ID from workflow_tabs. Never infer the target from active browser focus.') };
const token = { expected_token: z.string().min(1).describe('snapshot_token returned by the most recent read/replace of this tab.') };
const graphSchema = z.object({ nodes: z.array(z.object({ id: z.union([z.string(), z.number()]), type: z.string() }).loose()), links: z.array(z.unknown()) }).loose();

function summary(result) {
  const { workflow, user, ...rest } = result;
  return { ...rest, format: 'comfyui-workflow', nodes: workflow.nodes.length, links: workflow.links.length,
    sha256: createHash('sha256').update(JSON.stringify(workflow)).digest('hex') };
}

async function commitFile(temp, destination, overwrite) {
  try {
    if (overwrite) await rename(temp, destination);
    else { await copyFile(temp, destination, 1); await unlink(temp); }
  } catch (error) { await unlink(temp).catch(() => {}); throw error; }
}
async function writeGraph(file, graph, overwrite) {
  const temp = `${file}.mcp-${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(graph, null, 2) + '\n', { flag: 'wx' });
  await commitFile(temp, file, overwrite);
}
function relativeMedia(value, allowEmpty = false) {
  if (typeof value !== 'string' || (!value && !allowEmpty) || value.includes('\\') || value.startsWith('/') || value.split('/').includes('..') || value.includes('\0')) {
    throw Error('Use a relative media name/subfolder without .. or backslashes');
  }
  return value;
}
function mediaParams(args) {
  return new URLSearchParams({ filename: relativeMedia(args.filename), type: args.type, subfolder: relativeMedia(args.subfolder ?? '', true) });
}
async function apiRequest(context, route, options = {}) {
  const url = new URL(route, context.api_url);
  if (url.origin !== new URL(context.api_url).origin) throw Error('Asset endpoint must stay on the selected backend');
  const response = await fetch(url, { ...options, headers: { ...(context.user ? { 'Comfy-User': context.user } : {}), ...options.headers }, signal: AbortSignal.timeout(120000) });
  return response;
}
async function checkedJson(response) {
  if (!response.ok) throw Object.assign(new Error(`Backend HTTP ${response.status}: ${(await response.text()).slice(0, 700)}`), { code: 'BACKEND_HTTP_ERROR' });
  return response.json();
}

export function registerBrowserTools(server, bridge) {
  function tool(name, description, inputSchema, handler, readOnly = false) {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly } }, async args => {
      try {
        const result = await handler(args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const result = { ok: false, code: error.code ?? 'BRIDGE_ERROR', error: error.message };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }
  tool('workflow_tabs', 'List connected ComfyUI workflow tabs across browser pages/windows. IDs are opaque, unique per open tab and expire on page reload. No fallback target.', z.object({}), async () => ({ tabs: bridge.list() }), true);
  tool('workflow_read', 'Activate exactly this ComfyUI tab, then read its current standard Workflow JSON, including unsaved edits. No workflow HTTP read/save. Optionally export to a local file and return only a compact summary/token.',
    z.object({ ...tab, file: absolute.optional(), overwrite: z.boolean().default(false) }), async args => {
      const result = await bridge.request(args.workflow_tab_id, 'read');
      if (args.file) { await writeGraph(args.file, result.workflow, args.overwrite); return { ...summary(result), file: args.file }; }
      const { user, ...publicResult } = result;
      return publicResult;
    }, true);
  tool('workflow_replace', 'Activate target and replace its graph using standard Workflow JSON. Requires an unchanged snapshot_token; marks graph modified and preserves tab identity and undo. Does not save or generate. Supply either workflow JSON or an absolute local file.',
    z.object({ ...tab, ...token, file: absolute.optional(), workflow: graphSchema.optional() }).refine(a => !!a.file !== !!a.workflow, 'Supply exactly one of file or workflow'), async args => {
      const graph = args.file ? JSON.parse(await readFile(args.file, 'utf8')) : args.workflow;
      graphSchema.parse(graph);
      return summary(await bridge.request(args.workflow_tab_id, 'replace', { expected_token: args.expected_token, workflow: graph }));
    });
  tool('workflow_save', 'Activate target and explicitly save its current graph to its existing backend workflow filename. Requires current snapshot_token. Does not generate; never opens a save dialog. Temporary unnamed workflows return UNSAVED_WORKFLOW.',
    z.object({ ...tab, ...token }), async args => summary(await bridge.request(args.workflow_tab_id, 'save', { expected_token: args.expected_token })));

  tool('asset_list', 'List media on the backend discovered from this tab. Uses Assets API if enabled; otherwise loader-node inventories for inputs or execution history for outputs. Reports completeness; never assumes a full directory listing.',
    z.object({ ...tab, type: z.enum(['input', 'output']).default('input'), limit: z.number().int().min(1).max(200).default(50) }), async args => {
      const context = await bridge.request(args.workflow_tab_id, 'context');
      const features = await checkedJson(await apiRequest(context, 'features'));
      if (features.assets) {
        const result = await checkedJson(await apiRequest(context, `assets?include_tags=${args.type}&limit=${args.limit}`));
        return { workflow_tab_id: args.workflow_tab_id, backend_url: context.backend_url, source: 'assets-api', ...result };
      }
      const entries = new Map();
      if (args.type === 'input') {
        for (const [node, field] of [['LoadImage', 'image'], ['LoadAudio', 'audio'], ['LoadVideo', 'file']]) {
          const catalog = await checkedJson(await apiRequest(context, `object_info/${node}`));
          const input = catalog[node]?.input?.required?.[field];
          const choices = Array.isArray(input?.[0]) ? input[0] : input?.[1]?.options ?? [];
          for (const filename of choices) if (typeof filename === 'string') entries.set(filename, { filename, type: 'input' });
        }
      } else {
        const history = await checkedJson(await apiRequest(context, `history?max_items=${args.limit}`));
        for (const [promptId, job] of Object.entries(history)) for (const output of Object.values(job.outputs ?? {})) {
          for (const key of ['images', 'gifs', 'audio', 'video', '3d']) for (const item of output[key] ?? []) {
            if (item?.filename && item.type !== 'temp') entries.set(JSON.stringify(item), { ...item, prompt_id: promptId });
          }
        }
      }
      return { workflow_tab_id: args.workflow_tab_id, backend_url: context.backend_url, source: args.type === 'input' ? 'loader-node-catalogs' : 'execution-history',
        complete: false, reason: 'Assets API disabled. This lists known media, not every file on the server.', assets: [...entries.values()].slice(0, args.limit) };
    }, true);
  tool('asset_upload', 'Upload a local media file by HTTP to the backend discovered from this workflow tab. Images/audio/video use the ComfyUI multipart upload endpoint. No graph edit or generation.',
    z.object({ ...tab, file: absolute, type: z.enum(['input', 'temp']).default('input'), subfolder: z.string().default(''), overwrite: z.boolean().default(false) }), async args => {
      relativeMedia(args.subfolder, true);
      const context = await bridge.request(args.workflow_tab_id, 'context');
      const features = await checkedJson(await apiRequest(context, 'features'));
      const info = await stat(args.file);
      if (!info.isFile() || info.size > (features.max_upload_size ?? 104857600)) throw Error('File is not regular or exceeds backend max_upload_size');
      const form = new FormData();
      form.append('image', new Blob([await readFile(args.file)]), path.basename(args.file));
      form.append('type', args.type); form.append('subfolder', args.subfolder); form.append('overwrite', String(args.overwrite));
      bridge.requireTab(args.workflow_tab_id);
      const asset = await checkedJson(await apiRequest(context, 'upload/image', { method: 'POST', body: form }));
      return { workflow_tab_id: args.workflow_tab_id, backend_url: context.backend_url, asset };
    });
  tool('asset_download', 'Download a named media asset by HTTP from this tab backend to an absolute local file, including videos. Streams bytes through a temporary file, commits after success. Never takes an arbitrary URL.',
    z.object({ ...tab, filename: z.string().min(1), subfolder: z.string().default(''), type: z.enum(['input', 'output', 'temp']).default('output'), file: absolute, overwrite: z.boolean().default(false) }), async args => {
      const query = mediaParams(args);
      const context = await bridge.request(args.workflow_tab_id, 'context');
      if (!args.overwrite) {
        try { await stat(args.file); throw Object.assign(Error('Destination exists; use overwrite explicitly'), { code: 'EEXIST' }); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      const response = await apiRequest(context, `view?${query}`);
      if (!response.ok) { await checkedJson(response); }
      const temp = `${args.file}.mcp-${randomUUID()}.tmp`;
      try {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temp, { flags: 'wx' }));
        bridge.requireTab(args.workflow_tab_id);
        await commitFile(temp, args.file, args.overwrite);
      } catch (e) { await unlink(temp).catch(() => {}); throw e; }
      return { workflow_tab_id: args.workflow_tab_id, backend_url: context.backend_url, file: args.file, bytes: (await stat(args.file)).size, content_type: response.headers.get('content-type') };
    });
}
