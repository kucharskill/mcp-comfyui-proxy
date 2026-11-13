export const serverInfo = { name: 'comfyui-proxy', version: '0.2.0' };

export function configuredPort() {
  const port = Number(process.env.COMFY_MCP_PORT ?? 37861);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_MCP_PORT');
  return port;
}
