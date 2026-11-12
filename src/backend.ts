import * as z from 'zod/v4';

const jobSchema = z.object({
  id: z.string(), status: z.string(), workflow_id: z.string().nullish(), priority: z.number().nullish(),
  create_time: z.number().nullish(), execution_start_time: z.number().nullish(), execution_end_time: z.number().nullish(),
  execution_error: z.object({ exception_type: z.string().optional(), exception_message: z.string().optional(),
    node_id: z.union([z.string(), z.number()]).optional(), node_type: z.string().optional() }).nullish(),
});
const jobsSchema = z.object({ jobs: z.array(jobSchema) });
type Job = z.infer<typeof jobSchema>;

async function jobs(proxyUrl: string, statuses: string) {
  const url = new URL('api/jobs', proxyUrl);
  url.searchParams.set('status', statuses);
  url.searchParams.set('sort_by', 'created_at');
  url.searchParams.set('sort_order', 'desc');
  let response: Response;
  try { response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }); }
  catch { throw new Error('BACKEND_UNREACHABLE'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`BACKEND_HTTP_${response.status}`); }
  try { return jobsSchema.parse(await response.json()).jobs; }
  catch { throw new Error('BACKEND_INVALID_JOBS_RESPONSE'); }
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
  const cutoff = now - 24 * 60 * 60 * 1000;
  const time = (job: Job) => job.execution_end_time ?? job.execution_start_time ?? job.create_time;
  return {
    checked_at: new Date(now).toISOString(), history_since: new Date(cutoff).toISOString(),
    active: active.map(job => summary(job, now)),
    recent: history.filter(job => (time(job) ?? -Infinity) >= cutoff).map(job => summary(job, now)),
    undated_history_count: history.filter(job => time(job) == null).length,
  };
}
