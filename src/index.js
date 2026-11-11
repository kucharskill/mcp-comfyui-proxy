import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { readFile, realpath, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { root, status, update, comfy } from './update.js';
import { registerBrowserTools } from './browser-tools.js';

const absolutePath = z.string().min(1).refine((value) => path.isAbsolute(value), 'Use an absolute file path');
const file = absolutePath.describe('Absolute workflow JSON path.');
const catalog = {
  input: absolutePath.optional().describe('Saved object_info JSON path for offline catalog checks (CLI --input).'),
  host: z.string().optional().describe('ComfyUI API host for catalog reads (CLI --host).'),
  port: z.number().int().min(1).max(65535).optional().describe('ComfyUI API port (CLI --port).'),
};
export function catalogArgs(args, withWhere = true) {
  return [...(withWhere ? ['--where', 'local'] : []), ...Object.entries(catalog).flatMap(([key]) =>
    args[key] === undefined ? [] : [`--${key}`, String(args[key])])];
}

export async function readKnowledge({ library, file: relative, section, max_chars = 12000 }) {
  const base = await realpath(path.join(root, 'vendor', library));
  const target = await realpath(path.resolve(base, relative));
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).includes('.git')) {
    throw new Error('The requested file must stay inside the selected knowledge library');
  }
  let text = await readFile(target, 'utf8');
  if (section) {
    const lines = text.split(/\r?\n/);
    const headings = lines.map((line, index) => ({ index, title: /^#{1,6}\s/.test(line) ? line.replace(/^#+\s*/, '').trim() : null }));
    const exact = headings.filter((heading) => heading.title === section);
    const candidates = exact.length ? exact : headings.filter((heading) => heading.title?.startsWith(section));
    if (candidates.length !== 1) throw new Error(`Section missing or ambiguous: ${section}. Report the library/instruction discrepancy; do not guess.`);
    const start = candidates[0].index;
    const level = lines[start].match(/^#+/)[0].length;
    let end = start + 1;
    while (end < lines.length && !new RegExp(`^#{1,${level}}\\s`).test(lines[end])) end++;
    text = lines.slice(start, end).join('\n');
  }
  return { library, file: relative, section: section ?? null, text: text.slice(0, max_chars),
    truncated: text.length > max_chars, total_chars: text.length };
}

export async function installSkill(agent) {
  const source = path.join(root, 'skills', 'comfyui', 'SKILL.md');
  const destination = path.join(os.homedir(), agent === 'codex' ? '.codex' : '.claude', 'skills', 'comfyui', 'SKILL.md');
  const content = await readFile(source, 'utf8');
  try {
    const existing = await readFile(destination, 'utf8');
    if (existing !== content) throw new Error(`A different skill already exists at ${destination}; it was not overwritten`);
    return { installed: true, unchanged: true, path: destination };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination, 1); // COPYFILE_EXCL: never overwrite another skill.
  return { installed: true, path: destination };
}

export function cliResult(result) {
  let envelope;
  try { envelope = JSON.parse(result.stdout); }
  catch { envelope = { stdout: result.stdout }; }
  return { ...envelope, exit_code: result.code, ...(result.stderr ? { stderr: result.stderr } : {}) };
}

// These registrations are the only public command/help/schema definitions.
export function createServer({ browserBridge } = {}) {
  const server = new McpServer({ name: 'comfyui-local', version: '0.1.0' });
  function tool(name, description, inputSchema, handler, readOnly = false) {
    server.registerTool(name, {
      description, inputSchema,
      annotations: { readOnlyHint: readOnly },
    }, async (args) => {
      try {
        const result = await handler(args);
        const isError = result?.ok === false || (result?.exit_code !== undefined && result.exit_code !== 0);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
          ...(isError ? { isError: true } : {}) };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: error.message,
          action: 'Report in chat. Stop dependent work. Integration repair requires a separate user request.' }) }] };
      }
    });
  }
  tool('status', 'Detect uvx using standard executable discovery; show last knowledge update and CLI refresh dates. Does not update.', z.object({}), status, true);
  tool('update', 'Explicitly update selected Git knowledge libraries and local npm dependencies. CLI updates itself through uvx on first daily use. Return per-command results and append log.json. No automatic repair or rollback.', z.object({}), update);
  tool('install_skill', 'Install our small routing skill for Codex or Claude. Does not install vendor skills or configure MCP. Refuses to overwrite a different skill.',
    z.object({ agent: z.enum(['codex', 'claude']) }), ({ agent }) => installSkill(agent));
  tool('knowledge_read', 'Read one file or exact Markdown section from a downloaded library. Start with the routing skill; do not load every library.',
    z.object({ library: z.enum(['agent-kit', 'artokun', 'openclaw', 'vavo', 'comfy-cli']),
      file: z.string().min(1).describe('Path relative to this library.'),
      section: z.string().optional().describe('Exact Markdown heading text or its unique prefix, without #.'),
      max_chars: z.number().int().min(100).max(24000).default(12000) }), readKnowledge, true);
  tool('comfy_version', 'comfy --version through uvx. First daily use refreshes comfy-cli@latest, subsequent calls reuse the isolated cache.',
    z.object({}), async () => cliResult(await comfy(['--version'])), true);
  tool('workflow_ls_nodes', 'comfy --json workflow ls-nodes FILE. Compact node inventory, no graph mutation.',
    z.object({ file }), async (a) => cliResult(await comfy(['--json', 'workflow', 'ls-nodes', a.file])), true);
  tool('workflow_slots', 'comfy --json workflow slots FILE. Discover addressable widget parameters without dumping the graph.',
    z.object({ file, ...catalog }), async (a) => cliResult(await comfy(['--json', 'workflow', 'slots', a.file, ...catalogArgs(a, false)])), true);
  tool('workflow_validate', 'comfy --json workflow validate --workflow FILE. Validate without queueing; --input uses an offline object_info catalog.',
    z.object({ file, ...catalog }), async (a) => cliResult(await comfy(['--json', 'workflow', 'validate', '--workflow', a.file, ...catalogArgs(a)])), true);
  tool('workflow_apply', 'comfy --json workflow apply FILE --ops - --ack summary. Atomically edit a local UI-format graph using typed ops or a recipe. Does not refresh Desktop or execute a render.',
    z.object({ file, ops: z.union([z.array(z.record(z.string(), z.unknown())).min(1), z.record(z.string(), z.unknown())]),
      params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}), ...catalog }),
    async (a) => cliResult(await comfy(['--json', 'workflow', 'apply', a.file, '--ops', '-', '--ack', 'summary',
      ...Object.entries(a.params).flatMap(([key, value]) => ['--param', `${key}=${value}`]), ...catalogArgs(a)], { input: JSON.stringify(a.ops) })));
  tool('workflow_capture', 'comfy --json workflow capture FILE --name NAME --out OUT. Capture a reusable recipe; params map node.widget addresses to business parameter names.',
    z.object({ file, name: z.string().min(1), out: absolutePath, params: z.record(z.string(), z.string()).default({}), ...catalog }),
    async (a) => cliResult(await comfy(['--json', 'workflow', 'capture', a.file, '--name', a.name, '--out', a.out,
      ...Object.entries(a.params).flatMap(([key, value]) => ['--param', `${key}=${value}`]), ...catalogArgs(a)])));
  if (browserBridge) registerBrowserTools(server, browserBridge);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const initial = await status();
  process.stderr.write(`ComfyUI MCP: last knowledge update ${initial.last_update ?? 'never'}; uvx=${initial.tools.uvx}\n`);
  const { startHttpServer } = await import('./http.js');
  const http = await startHttpServer({ createMcpServer: createServer });
  console.log(`MCP: ${http.url}/mcp\nUserscript: ${http.url}/extension/comfy.user.js`);
}
