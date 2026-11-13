import * as z from 'zod/v4';
import { readJson, retryableBackendRead } from './backend.js';
import type { PromiseCache } from './cache-promise.js';
import { retryPromise } from './retry-promise.js';

const nodeSchema = z.object({
  input: z.record(z.string(), z.unknown()), output: z.array(z.unknown()),
  display_name: z.string().nullish(), category: z.string().nullish(), description: z.string().nullish(),
  search_aliases: z.array(z.string()).nullish(),
}).passthrough();
const catalogSchema = z.record(z.string(), nodeSchema);

export const nodeInfoArgs = z.strictObject({
  node_type: z.string().trim().min(1).max(300).refine(name => name !== '.' && name !== '..', 'Use a node type from search results').optional()
    .describe('Exact backend class name from a workflow node.type or a search result. Returns its native definition, including input_order and input choice lists such as available models. Reads the dedicated object_info endpoint on the first lookup; later lookups use this session cache.'),
  query: z.string().trim().max(200).optional()
    .describe('Search words in class name, display name, category, description and aliases. Case-insensitive; all words must match. Omit to browse node types. Cannot be combined with node_type.'),
  offset: z.number().int().nonnegative().default(0).describe('Search offset; use next_offset from the previous search result.'),
  limit: z.number().int().min(1).max(100).default(30).describe('Maximum search results, default 30. Exact node definitions are returned in full.'),
}).refine(args => !args.node_type || args.query === undefined && args.offset === 0 && args.limit === 30,
  'node_type cannot be combined with query or search pagination');
export type NodeInfoArgs = z.output<typeof nodeInfoArgs>;

export async function backendNodeInfo(proxyUrl: string, args: NodeInfoArgs, cache: PromiseCache) {
  const path = args.node_type ? `object_info/${encodeURIComponent(args.node_type)}` : 'object_info';
  const url = new URL(path, proxyUrl);
  let catalog: z.infer<typeof catalogSchema>;
  try {
    catalog = await cache.cachePromise({ group: 'nodes', key: url.href }, async () => {
      const raw = await retryPromise({ retries: 2, minTimeout: 250, maxTimeout: 1000,
        shouldRetry: ({ error }) => retryableBackendRead(error) }, () => readJson(url, 'BACKEND_INVALID_NODE_INFO'));
      const result = catalogSchema.safeParse(raw);
      if (!result.success) throw new Error('BACKEND_INVALID_NODE_INFO');
      if (args.node_type && !Object.hasOwn(result.data, args.node_type)) throw new Error('NODE_TYPE_NOT_FOUND');
      return result.data;
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'NODE_TYPE_NOT_FOUND') return { error: error.message, node_type: args.node_type };
    throw error;
  }
  if (args.node_type) {
    return { node_type: args.node_type, definition: catalog[args.node_type] };
  }
  const words = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const matches = Object.entries(catalog).filter(([type, node]) => {
    const text = [type, node.display_name, node.category, node.description, ...(node.search_aliases ?? [])].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const end = args.offset + args.limit;
  return { query: args.query ?? '', total: matches.length, offset: args.offset, next_offset: end < matches.length ? end : null,
    nodes: matches.slice(args.offset, end).map(([node_type, node]) => ({ node_type,
      display_name: node.display_name ?? node_type, category: node.category ?? '', description: (node.description ?? '').slice(0, 300),
    })) };
}
