import spawn from 'cross-spawn';
import which from 'which';
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../', import.meta.url));

// No shell commands: the executable and its arguments remain separate.
export async function run(command, args, { cwd = root, input, timeout = 180000 } = {}) {
  const executable = await which(command);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, windowsHide: true, shell: false,
      env: { ...process.env, DO_NOT_TRACK: '1', COMFY_NO_TELEMETRY: '1', UV_NO_PROGRESS: '1', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', size = 0;
    let failure;
    const timer = setTimeout(() => { failure = new Error(`${command}: timeout after ${timeout}ms`); child.kill(); }, timeout);
    const collect = (stream) => (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        failure ??= new Error(`${command}: output exceeded 2 MiB; request a smaller result`);
        child.kill();
        return;
      }
      if (stream === 'stdout') stdout += chunk; else stderr += chunk;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve({ command, args, code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export async function readLog() {
  try { return JSON.parse(await readFile(path.join(root, 'log.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function status() {
  const tools = {};
  for (const name of ['uv', 'git', 'comfy']) tools[name] = Boolean(await which(name, { nothrow: true }));
  const log = await readLog();
  const last = log.at(-1);
  return {
    tools, root,
    last_update: last?.date ?? null,
    last_update_ok: last?.ok ?? null,
    cli_fallback: tools.uv ? 'uv tool run --from comfy-cli comfy' : null,
    note: 'No automatic updates. Use update explicitly. Live Desktop synchronization is not implemented.',
  };
}

export async function comfy(args, options) {
  if (await which('comfy', { nothrow: true })) return run('comfy', args, options);
  // uv discovers its managed tool; no installation-specific path is assumed.
  return run('uv', ['tool', 'run', '--offline', '--from', 'comfy-cli', 'comfy', ...args], options);
}

let updating = false;
export async function update() {
  if (updating) throw new Error('Update is already running in this MCP process');
  updating = true;
  const results = [];
  const step = async (label, action) => {
    try {
      const result = await action();
      results.push({ label, ok: result.code === 0, code: result.code,
        stdout: result.stdout.slice(-3000), stderr: result.stderr.slice(-3000) });
    } catch (error) { results.push({ label, ok: false, error: error.message }); }
  };
  const repository = async (name, url) => {
    const destination = path.join(root, 'vendor', name);
    await mkdir(path.dirname(destination), { recursive: true });
    let exists = true;
    try { await access(destination); } catch { exists = false; }
    if (!exists) return run('git', ['clone', '--depth', '1', url, destination]);
    const remote = await run('git', ['remote', 'get-url', 'origin'], { cwd: destination });
    if (remote.code !== 0 || remote.stdout !== url) throw new Error(`Unexpected repository at ${destination}`);
    return run('git', ['pull', '--ff-only'], { cwd: destination });
  };
  try {
    await step('comfy-cli (uv)', () => run('uv', ['tool', 'install', '--upgrade', 'comfy-cli'], { timeout: 600000 }));
    await step('agent-kit', () => repository('agent-kit', 'https://github.com/SlavaSexton/ComfyUI-Agent-Kit.git'));
    await step('artokun', () => repository('artokun', 'https://github.com/artokun/comfyui-mcp.git'));
    await step('openclaw', () => repository('openclaw', 'https://github.com/HuangYuChuh/ComfyUI_Skills_OpenClaw.git'));
    await step('vavo', () => repository('vavo', 'https://github.com/vavo/comfyui-codex.git'));
    await step('comfy-cli knowledge', () => repository('comfy-cli', 'https://github.com/Comfy-Org/comfy-cli.git'));
    await step('Node dependencies', () => run('npm', ['update', '--ignore-scripts', '--no-audit', '--no-fund']));
    const entry = { date: new Date().toISOString(), ok: results.every((item) => item.ok), results };
    const log = await readLog();
    log.push(entry);
    await writeFile(path.join(root, 'log.json'), `${JSON.stringify(log, null, 2)}\n`);
    return entry;
  } finally { updating = false; }
}
