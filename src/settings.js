import { readFileSync } from 'node:fs';

export const packageInfo = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const serverInfo = { name: 'comfyui-proxy', version: packageInfo.version };
// Compatibility of the CLI/HTTP contract, independent of npm release versions.
export const protocolVersion = 1;

export function configuredPort() {
  const port = Number(process.env.COMFY_MCP_PORT ?? 37861);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_MCP_PORT');
  return port;
}
