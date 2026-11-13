import * as z from 'zod/v4';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';

export const workflowSchema = z.object({ nodes: z.array(z.object({ id: z.union([z.string(), z.number()]), type: z.string() }).loose()), links: z.array(z.unknown()) }).loose();
export const workflowResultSchema = z.object({ id: z.string(), modified: z.boolean(), temporary: z.boolean(), workflow: workflowSchema }).loose();
const issueSchema = z.object({ type: z.string(), message: z.string(), details: z.string().optional() });
export const runResultSchema = z.discriminatedUnion('accepted', [
  z.object({ id: z.string(), accepted: z.literal(true), prompt_id: z.string().min(1) }),
  z.object({ id: z.string(), accepted: z.literal(false), http_status: z.number().nullable(), error: issueSchema,
    node_errors: z.record(z.string(), z.object({ class_type: z.string().optional(), errors: z.array(issueSchema) })) }),
]);
/** @param {z.infer<typeof workflowResultSchema>} result */
export function summary(result) {
  const { workflow, ...rest } = result;
  return { ...rest, format: 'comfyui-workflow', nodes: workflow.nodes.length, links: workflow.links.length };
}
/** @param {string} file */
export async function readWorkflow(file) {
  const text = await readFile(file, 'utf8');
  let graph;
  try { graph = JSON.parse(text); }
  catch { throw new Error('WORKFLOW_INVALID_JSON'); }
  const result = workflowSchema.safeParse(graph);
  if (!result.success) throw new Error('INVALID_WORKFLOW');
  return result.data;
}
/** @param {string} value */
export function workflowPath(value) {
  const normalized = value.replace(/\\/g, '/');
  if (!normalized.startsWith('workflows/') || !/\.json$/i.test(normalized) || /[\0:]/.test(normalized)
    || normalized.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('INVALID_WORKFLOW_PATH');
  return normalized;
}
/** @param {string} file @param {unknown} workflow @param {boolean} overwrite */
export async function writeWorkflow(file, workflow, overwrite) {
  const temp = `${file}.mcp-${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(workflow, null, 2) + '\n', { flag: 'wx' });
    if (overwrite) await rename(temp, file);
    else await copyFile(temp, file, constants.COPYFILE_EXCL);
  } finally { await unlink(temp).catch(() => {}); }
}
