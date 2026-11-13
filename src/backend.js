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
/** @typedef {z.infer<typeof jobSchema>} Job */

const fileSchema = z.object({ filename: z.string().min(1), subfolder: z.string().default(''), type: z.enum(['input', 'output', 'temp']).default('output') });

/** @param {URL} url @param {string} [invalidResponse] @param {RequestInit} [options] @returns {Promise<unknown>} */
export async function readJson(url, invalidResponse = 'BACKEND_INVALID_JOBS_RESPONSE', options = {}) {
  let response;
  try { response = await fetch(url, { ...options, redirect: 'manual', signal: options.signal ?? AbortSignal.timeout(30_000) }); }
  catch (cause) { throw new Error('BACKEND_UNREACHABLE', { cause }); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`BACKEND_HTTP_${response.status}`); }
  try { return await response.json(); }
  catch { throw new Error(invalidResponse); }
}

/** @param {Error} error */
export function retryableBackendRead(error) {
  if (/^BACKEND_HTTP_(408|429|500|502|503|504)$/.test(error.message)) return true;
  return error.message === 'BACKEND_UNREACHABLE' && !(error.cause instanceof Error && error.cause.name === 'AbortError');
}

/** @param {string} proxyUrl */
export async function backendInputsList(proxyUrl) {
  const result = z.array(z.string()).safeParse(await readJson(
    new URL('internal/files/input', proxyUrl), 'BACKEND_INVALID_INPUTS_RESPONSE'));
  if (!result.success) throw new Error('BACKEND_INVALID_INPUTS_RESPONSE');
  return { root_only: result.data.every(file => !/[\\/]/.test(file)), files: result.data };
}

/** @param {string} proxyUrl */
export async function backendWorkflowList(proxyUrl) {
  const url = new URL('userdata', proxyUrl);
  url.search = new URLSearchParams({ dir: 'workflows', recurse: 'true', full_info: 'true' }).toString();
  const result = z.array(z.object({ path: z.string(), size: z.number().nonnegative(), modified: z.number(), created: z.number().optional() })).safeParse(
    await readJson(url, 'BACKEND_INVALID_WORKFLOW_LIST'));
  if (!result.success) throw new Error('BACKEND_INVALID_WORKFLOW_LIST');
  return { workflows: result.data.filter(file => /\.json$/i.test(file.path)).map(file => ({ ...file, path: workflowPath('workflows/' + file.path) })) };
}

/** @param {string} proxyUrl @param {string} statuses */
async function jobs(proxyUrl, statuses) {
  const url = new URL('api/jobs', proxyUrl);
  url.searchParams.set('status', statuses);
  url.searchParams.set('sort_by', 'created_at');
  url.searchParams.set('sort_order', 'desc');
  const result = jobsSchema.safeParse(await readJson(url));
  if (!result.success) throw new Error('BACKEND_INVALID_JOBS_RESPONSE');
  return result.data.jobs;
}

/** @param {string} proxyUrl @param {Job} job */
async function outputs(proxyUrl, job) {
  if (!job.outputs_count) return { outputs: [] };
  try {
    const detail = z.object({ outputs: z.record(z.string(), z.unknown()) }).safeParse(
      await readJson(new URL(`api/jobs/${encodeURIComponent(job.id)}`, proxyUrl)));
    if (!detail.success) throw new Error('BACKEND_INVALID_JOB_OUTPUTS');
    return { outputs: outputFiles(detail.data.outputs) };
  } catch (error) {
    return { outputs: [], outputs_error: error instanceof Error ? error.message : 'BACKEND_OUTPUTS_FAILED' };
  }
}

/** @param {Record<string, unknown>} outputs */
function outputFiles(outputs) {
  const files = [];
  for (const node of Object.values(outputs)) {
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
  return files;
}

/** @param {Job} job @param {number} now */
function summary(job, now) {
  return {
    prompt_id: job.id, workflow_uuid: job.workflow_id ?? null, status: job.status, priority: job.priority ?? null,
    create_time: job.create_time ?? null, execution_start_time: job.execution_start_time ?? null,
    execution_end_time: job.execution_end_time ?? null,
    elapsed_seconds: job.execution_start_time == null ? null : Math.max(0, ((job.execution_end_time ?? now) - job.execution_start_time) / 1000),
    error: job.execution_error ? { ...job.execution_error, exception_message: job.execution_error.exception_message?.slice(0, 1000) } : null,
  };
}

/** @param {string} proxyUrl @param {number} [now] */
export async function backendHistory(proxyUrl, now = Date.now()) {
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

const historyWindow = 12 * 60 * 60 * 1000;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const detailSchema = jobSchema.extend({ outputs: z.record(z.string(), z.unknown()).default({}) });

// Only IDs accepted through this proxy belong to the session. No graph bodies are retained.
export class SessionJobs {
  /** @private @type {Map<string, {acceptedAt: number, finished?: {job: Job, outputs: ReturnType<typeof outputFiles>}}>} */
  entries = new Map();
  /** @param {string} id */
  track(id) {
    if (!this.entries.has(id)) this.entries.set(id, { acceptedAt: Date.now() });
  }
  /** @param {string} proxyUrl @param {number} [now] */
  async status(proxyUrl, now = Date.now()) {
    const cutoff = now - historyWindow;
    const active = [];
    const recent = [];
    const unavailable = [];
    let undated = 0;
    const entries = [...this.entries];
    for (let i = 0; i < entries.length; i += 8) {
      await Promise.all(entries.slice(i, i + 8).map(async ([id, entry]) => {
        if (entry.finished && (entry.finished.job.execution_end_time ?? entry.acceptedAt) < cutoff) {
          this.entries.delete(id); return;
        }
        let data = entry.finished;
        if (!data) {
          let raw;
          try { raw = await readJson(new URL(`api/jobs/${encodeURIComponent(id)}`, proxyUrl)); }
          catch (error) {
            if (!(error instanceof Error) || error.message !== 'BACKEND_HTTP_404') throw error;
            if (entry.acceptedAt < cutoff) this.entries.delete(id);
            else unavailable.push({ prompt_id: id, error: error.message });
            return;
          }
          const detail = detailSchema.safeParse(raw);
          if (!detail.success || detail.data.id !== id) throw new Error('BACKEND_INVALID_JOBS_RESPONSE');
          const { outputs, ...job } = detail.data;
          data = { job, outputs: outputFiles(outputs) };
          if (terminal.has(job.status)) entry.finished = data;
        }
        if (!terminal.has(data.job.status)) active.push(summary(data.job, now));
        else if (data.job.execution_end_time == null) undated++;
        else if (data.job.execution_end_time >= cutoff) recent.push({ ...summary(data.job, now), outputs: data.outputs });
        else this.entries.delete(id);
      }));
    }
    active.sort((a, b) => (b.create_time ?? 0) - (a.create_time ?? 0));
    recent.sort((a, b) => b.execution_end_time - a.execution_end_time);
    return { checked_at: new Date(now).toISOString(), history_since: new Date(cutoff).toISOString(),
      active, recent, undated_history_count: undated, unavailable };
  }
}
