import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const portPreferencesFile = join(tmpdir(), 'comfyui-mcp', 'proxy-ports.json');
const key = (url: URL) => `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;

export class PortPreferences {
  private ports?: Record<string, number>;
  private file: string | null;
  constructor(file: string | null = portPreferencesFile) { this.file = file; }
  private async load() {
    if (this.ports) return this.ports;
    let ports: unknown;
    try { ports = this.file ? JSON.parse(await readFile(this.file, 'utf8')) : {}; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; ports = {}; }
    if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new Error('INVALID_PORT_PREFERENCES');
    this.ports = ports as Record<string, number>;
    return this.ports;
  }
  async get(url: URL) {
    const port = (await this.load())[key(url)];
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
  }
  async remember(url: URL, port: number) {
    if (await this.get(url)) return;
    const ports = await this.load();
    ports[key(url)] = port;
    if (this.file) {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify(ports, null, 2) + '\n');
    }
  }
}
