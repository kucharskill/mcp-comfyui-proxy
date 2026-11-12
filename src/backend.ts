import * as z from 'zod/v4';
import { workflowPath } from './workflow.js';

const jobSchema = z.object({
  id: z.string(), status: z.string(), workflow_id: z.string().nullish(), priority: z.number().nullish(),
  create_time: z.number().nullish(), execution_start_time: z.number().nullish(), execution_end_time: z.number().nullish(),
  outputs_count: z.number().optional(),
  execution_error: z.object({ exception_type: z.string().optional(), exception_message: z.string().optional(),
    node_id: z.union([z.string(), z.number()]).optional(), node_type: z.string().optional() }).nullish(),
});
const jobsSchema = z.object({ jobs: z.array(jobSchema) });
type Job = z.infer<typeof jobSchema>;
const fileSchema = z.object({ filename: z.string().min(1), subfolder: z.string().default(''), type: z.enum(['input', 'output', 'temp']).default('output') });

export async function readJson(url: URL, invalidResponse = 'BACKEND_INVALID_JOBS_RESPONSE', options: RequestInit = {}) {
  let response: Response;
  try { response = await fetch(url, { ...options, redirect: 'manual', signal: options.signal ?? AbortSignal.timeout(30_000) }); }
  catch { throw new Error('BACKEND_UNREACHABLE'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`BACKEND_HTTP_${response.status}`); }
  try { return await response.json() as unknown; }
  catch { throw new Error(invalidResponse); }
}

export async function backendInputsList(proxyUrl: string) {
  const result = z.array(z.string()).safeParse(await readJson(
    new URL('internal/files/input', proxyUrl), 'BACKEND_INVALID_INPUTS_RESPONSE'));
  if (!result.success) throw new Error('BACKEND_INVALID_INPUTS_RESPONSE');
  return { root_only: result.data.every(file => !/[\\/]/.test(file)), files: result.data };
}

export async function backendWorkflowList(proxyUrl: string) {
  const url = new URL('userdata', proxyUrl);
  url.search = new URLSearchParams({ dir: 'workflows', recurse: 'true', full_info: 'true' }).toString();
  const result = z.array(z.object({ path: z.string(), size: z.number().nonnegative(), modified: z.number(), created: z.number().optional() })).safeParse(
    await readJson(url, 'BACKEND_INVALID_WORKFLOW_LIST'));
  if (!result.success) throw new Error('BACKEND_INVALID_WORKFLOW_LIST');
  return { workflows: result.data.filter(file => /\.json$/i.test(file.path)).map(file => ({ ...file, path: workflowPath('workflows/' + file.path) })) };
}

async function jobs(proxyUrl: string, statuses: string) {
  const url = new URL('api/jobs', proxyUrl);
  url.searchParams.set('status', statuses);
  url.searchParams.set('sort_by', 'created_at');
  url.searchParams.set('sort_order', 'desc');
  const result = jobsSchema.safeParse(await readJson(url));
  if (!result.success) throw new Error('BACKEND_INVALID_JOBS_RESPONSE');
  return result.data.jobs;
}

async function outputs(proxyUrl: string, job: Job) {
  if (!job.outputs_count) return { outputs: [] };
  try {
    const detail = z.object({ outputs: z.record(z.string(), z.unknown()) }).safeParse(
      await readJson(new URL(`api/jobs/${encodeURIComponent(job.id)}`, proxyUrl)));
    if (!detail.success) throw new Error('BACKEND_INVALID_JOB_OUTPUTS');
    const files: (z.infer<typeof fileSchema> & { path: string })[] = [];
    for (const node of Object.values(detail.data.outputs)) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
      for (const items of Object.values(node)) {
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          const file = fileSchema.safeParse(item);
          if (!file.success) continue;
          files.push({ ...file.data, path: [file.data.subfolder, file.data.filename].filter(Boolean).join('/') });
        }
      }
    }
    return { outputs: files };
  } catch (error) {
    return { outputs: [], outputs_error: error instanceof Error ? error.message : 'BACKEND_OUTPUTS_FAILED' };
  }
}

function summary(job: Job, now: number) {
  return {
    prompt_id: job.id, workflow_uuid: job.workflow_id ?? null, status: job.status, priority: job.priority ?? null,
    create_time: job.create_time ?? null, execution_start_time: job.execution_start_time ?? null,
    execution_end_time: job.execution_end_time ?? null,
    elapsed_seconds: job.execution_start_time == null ? null : Math.max(0, ((job.execution_end_time ?? now) - job.execution_start_time) / 1000),
    error: job.execution_error ? { ...job.execution_error, exception_message: job.execution_error.exception_message?.slice(0, 1000) } : null,
  };
}

export async function backendStatus(proxyUrl: string, now = Date.now()) {
  const [active, history] = await Promise.all([
    jobs(proxyUrl, 'pending,in_progress'), jobs(proxyUrl, 'completed,failed,cancelled'),
  ]);
  const cutoff = now - 12 * 60 * 60 * 1000;
  const recent = history.filter(job => (job.execution_end_time ?? -Infinity) >= cutoff);
  const results = [];
  // The list endpoint has only one preview. Fetch full file metadata in small batches.
  for (let i = 0; i < recent.length; i += 8) {
    results.push(...await Promise.all(recent.slice(i, i + 8).map(async job => ({
      ...summary(job, now), ...await outputs(proxyUrl, job),
    }))));
  }
  return {
    checked_at: new Date(now).toISOString(), history_since: new Date(cutoff).toISOString(),
    active: active.map(job => summary(job, now)),
    recent: results,
    undated_history_count: history.filter(job => job.execution_end_time == null).length,
  };
}
