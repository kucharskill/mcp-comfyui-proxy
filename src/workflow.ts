import * as z from 'zod/v4';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';

export const workflowSchema = z.object({ nodes: z.array(z.object({ id: z.union([z.string(), z.number()]), type: z.string() }).loose()), links: z.array(z.unknown()) }).loose();
export const workflowResultSchema = z.object({ workflow_tab_id: z.string(), modified: z.boolean(), temporary: z.boolean(), workflow: workflowSchema }).loose();
export function summary(result: z.infer<typeof workflowResultSchema>) {
  const { workflow, ...rest } = result;
  return { ...rest, format: 'comfyui-workflow', nodes: workflow.nodes.length, links: workflow.links.length };
}
export async function readWorkflow(file: string) { return workflowSchema.parse(JSON.parse(await readFile(file, 'utf8'))); }
export async function writeWorkflow(file: string, workflow: unknown, overwrite: boolean) {
  const temp = `${file}.mcp-${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(workflow, null, 2) + '\n', { flag: 'wx' });
    if (overwrite) await rename(temp, file);
    else await copyFile(temp, file, constants.COPYFILE_EXCL);
  } finally { await unlink(temp).catch(() => {}); }
}
