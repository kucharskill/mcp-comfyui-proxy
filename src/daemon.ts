import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serverInfo } from './settings.ts';

export const daemonLogPath = (port: number) => join(tmpdir(), 'comfyui-mcp-runtime', `http-${port}.log`);

async function health(port: number): Promise<number | undefined> {
  let response: Response;
  try { response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }); }
  catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') return undefined;
    throw new Error('HTTP_SERVER_UNRESPONSIVE');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.name !== serverInfo.name || data.version !== serverInfo.version || !Number.isInteger(data.pid)) {
    throw new Error('HTTP_SERVER_INCOMPATIBLE');
  }
  return data.pid;
}

async function ensureHttp(port: number) {
  const running = await health(port);
  if (running !== undefined) return running;
  const logPath = daemonLogPath(port);
  await mkdir(dirname(logPath), { recursive: true });
  const log = await open(logPath, 'a');
  const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
  try {
    const child = spawn(process.execPath, [entry], {
      cwd: dirname(entry), env: { ...process.env, COMFY_MCP_PORT: String(port) },
      detached: true, windowsHide: true, stdio: ['ignore', log.fd, log.fd],
    });
    await once(child, 'spawn');
    child.unref();
  } finally { await log.close(); }
  // Concurrent launchers may race. The listening socket selects one HTTP process.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ready = await health(port);
    if (ready !== undefined) return ready;
    await delay(100);
  }
  throw new Error(`HTTP_START_FAILED: ${logPath}`);
}

export class HttpBackend {
  private connection?: { pid: number; client: Promise<Client> };
  private starting?: Promise<Client>;
  private port: number;
  constructor(port: number) { this.port = port; }
  private async connect() {
    const pid = await ensureHttp(this.port);
    if (this.connection?.pid === pid) return this.connection.client;
    await this.closeConnection();
    const client = new Client(serverInfo);
    const promise = client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${this.port}/mcp`)), { timeout: 10_000 })
      .then(() => client).catch(async error => { await client.close(); if (this.connection === connection) this.connection = undefined; throw error; });
    const connection = { pid, client: promise };
    this.connection = connection;
    client.onclose = () => { if (this.connection === connection) this.connection = undefined; };
    return promise;
  }
  async getClient() {
    if (!this.starting) this.starting = this.connect().finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async closeConnection() {
    const connection = this.connection;
    this.connection = undefined;
    if (connection) await connection.client.then(client => client.close(), () => {});
  }
  async close() { await this.starting?.catch(() => {}); await this.closeConnection(); }
}
