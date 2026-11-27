#!/usr/bin/env node
import { configuredPort, serverInfo, protocolVersion } from './settings.js';

// Use the real SDK for both manifest generation and argument validation, offline.
/** @template T @param {(client: import('@modelcontextprotocol/client').Client, discovery: () => unknown) => Promise<T>} action @returns {Promise<T>} */
async function withTools(action) {
  const [{ Client, InMemoryTransport }, { createToolServer }, { HttpBackend }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('./tools.js'), import('./daemon.js'),
  ]);
  let backend;
  let listChanged = false;
  const mcp = createToolServer(async (name, args, signal) => {
    backend ??= new HttpBackend(configuredPort());
    const client = await backend.getClient();
    client.setNotificationHandler('notifications/tools/list_changed', () => { listChanged = true; });
    return client.callTool({ name, arguments: args }, { signal, timeout: 180_000 });
  });
  const client = new Client(serverInfo);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  let discoveryResult;
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => {
    if (message.result && Array.isArray(message.result.tools)) discoveryResult = message.result;
    return send(message, options);
  };
  try {
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
    const result = await action(client, () => discoveryResult);
    return { ...result, _meta: { ...result._meta, 'comfyui/discovery': { cli: serverInfo, runtime: backend?.identity, listChanged } } };
  } finally {
    await Promise.allSettled([client.close(), mcp.close(), backend?.close()]);
  }
}

const args = process.argv.slice(2);
const usage = 'Usage: comfyui-mcp [mcp [--local] | --tool-manifest | --execute-tool NAME | --version | --help]';
try {
  if (!args.length || args[0] === 'mcp' || args[0] === '--local') {
    await import('./stdio.js');
  } else if (args[0] === '--tool-manifest' && args.length === 1) {
    console.log(JSON.stringify(await withTools(async (client, discovery) => {
      await client.listTools();
      // The SDK's neutral client view consumes resultType; keep the actual discovery result.
      const publicResult = discovery();
      return { ...publicResult, publicResult, serverInfo: client.getServerVersion(), capabilities: client.getServerCapabilities(), protocolVersion };
    })));
  } else if (args[0] === '--execute-tool' && args.length === 2) {
    let result;
    try {
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      let parameters;
      try { parameters = JSON.parse(input); }
      catch { throw new Error('CLI_INVALID_ARGUMENTS_JSON'); }
      result = await withTools(client => client.callTool({ name: args[1], arguments: parameters }, { timeout: 180_000 }));
    } catch (error) {
      // The operation may have reached HTTP. Report it once; never retry it here.
      result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'CLI_REQUEST_FAILED' }] };
    }
    console.log(JSON.stringify(result));
  } else if (args[0] === '--version' && args.length === 1) {
    console.log(serverInfo.version);
  } else if (['--help', '-h'].includes(args[0]) && args.length === 1) {
    console.log(usage);
  } else {
    throw new Error(usage);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'CLI_FAILED');
  process.exitCode = 1;
}
