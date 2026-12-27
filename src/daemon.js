import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serverInfo, protocolVersion } from './settings.js';

/** @param {number} port */
export const daemonLogPath = (port) => join(tmpdir(), 'comfyui-mcp-runtime', `http-${port}.log`);

/** @param {number} port @returns {Promise<{name: string, version: string, protocol_version: number, pid: number} | undefined>} */
async function health(port) {
  let response;
  try { response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }); }
  catch (error) {
    if (error?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNREFUSED') return undefined;
    throw new Error('HTTP_SERVER_UNRESPONSIVE');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.name !== serverInfo.name || data.protocol_version !== protocolVersion || !Number.isInteger(data.pid)) {
    throw new Error('HTTP_SERVER_INCOMPATIBLE');
  }
  return data;
}

/** @param {number} port */
async function ensureHttp(port) {
  const running = await health(port);
  if (running !== undefined) return running;
  const logPath = daemonLogPath(port);
  await mkdir(dirname(logPath), { recursive: true });
  const log = await open(logPath, 'a');
  const entry = fileURLToPath(new URL('./index.js', import.meta.url));
  try {
    const child = spawn(process.execPath, [entry], {
      cwd: dirname(logPath), env: { ...process.env, COMFY_MCP_PORT: String(port) },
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
  /** @private @type {{pid: number, client: Promise<Client>} | undefined} */
  connection;
  /** @private @type {Promise<Client> | undefined} */
  starting;
  port;
  /** @param {number} port */
  constructor(port) { this.port = port; }
  async connect() {
    const info = await ensureHttp(this.port);
    this.identity = { name: info.name, version: info.version, pid: info.pid, protocol_version: info.protocol_version };
    const pid = info.pid;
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
  async closeConnection() {
    const connection = this.connection;
    this.connection = undefined;
    if (connection) await connection.client.then(client => client.close(), () => {});
  }
  async close() { await this.starting?.catch(() => {}); await this.closeConnection(); }
}
