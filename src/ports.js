import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const portPreferencesFile = join(tmpdir(), 'comfyui-mcp', 'proxy-ports.json');
/** @param {URL} url */
const key = (url) => `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;

export class PortPreferences {
  /** @private @type {Record<string, number> | undefined} */
  ports;
  file;
  /** @param {string | null} [file] */
  constructor(file = portPreferencesFile) { this.file = file; }
  async load() {
    if (this.ports) return this.ports;
    let ports;
    try { ports = this.file ? JSON.parse(await readFile(this.file, 'utf8')) : {}; }
    catch (error) { if ((error).code !== 'ENOENT') throw error; ports = {}; }
    if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new Error('INVALID_PORT_PREFERENCES');
    this.ports = ports;
    return this.ports;
  }
  /** @param {URL} url */
  async get(url) {
    const port = (await this.load())[key(url)];
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
  }
  /** @param {URL} url @param {number} port */
  async remember(url, port) {
    if (await this.get(url)) return;
    const ports = await this.load();
    ports[key(url)] = port;
    if (this.file) {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify(ports, null, 2) + '\n');
    }
  }
}
