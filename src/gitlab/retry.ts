import { fetchJob } from './api.ts';
import { glabWrite, type GlabDeps } from './glab.ts';
import type { FleetEvent } from './types.ts';

/**
 * The manual retry of a failed job (owner decision 2026-11-27, lifting "never retry" for this one case): sb dash, GitLab tab,
 * the cursor on a failed job, r, a y / N line naming the triage verdict, y. Nothing else in switchboard retries a job: not the
 * attention queue, not a channel, not an sb subcommand, not the watcher. Auto-retry, cancel, merge and play stay forbidden.
 *
 * Guards, checked when the line is offered and again right before the POST: gitlab.writeActions is true; the job has a REST id;
 * it is failed; it is not manual (when: manual) and its name and stage do not look like shipping (deploy, approve, release,
 * version, publish, promote). Before the POST the job is read again (GET jobs/:id): a job whose status or id changed since the
 * screen showed it is not retried. Every attempt that reaches GitLab leaves an audit line in gitlab/events.jsonl (job-retried).
 */

/** Jobs that ship or gate a release: never retried from switchboard, whatever their status. */
export const SHIPPING_JOB = /deploy|approve|release|version|publish|promote/i;

export const RETRY_WRITES_OFF = 'r: retrying a job needs gitlab.writeActions: true (, → settings, or "gitlab": { "writeActions": true } in config.json)';

/** What the screen showed of the job: what the guards check, and what the re-read must still find. */
export interface RetryTarget {
  projectPath: string;
  jobId: number | null;
  name: string;
  stage: string;
  status: string;
  /** when: manual (GraphQL manualJob; REST jobs do not say, their status says "manual" until played). */
  manual: boolean;
}

/** Why r refuses this job, or null when it may be offered. */
export function retryRefusal(t: RetryTarget, writeActions: boolean): string | null {
  if (!writeActions) return RETRY_WRITES_OFF;
  if (t.manual || t.status === 'manual') return 'r: ' + t.name + ' is a manual job — switchboard never plays or retries one';
  if (SHIPPING_JOB.test(t.name) || SHIPPING_JOB.test(t.stage)) return 'r: ' + t.name + ' ships or gates a release (' + t.stage + ') — never retried from switchboard';
  if (t.status !== 'failed') return 'r: only a failed job can be retried (' + t.name + ' is ' + t.status + ')';
  if (t.jobId === null) return 'r: no job id for ' + t.name + ' yet (the watcher has not read this pipeline\'s jobs)';
  return null;
}

/**
 * The verdict the confirm line names. The triaged red job's own verdict when it is that job (known flake / also red on master /
 * new failure), else "also red on master" when the default branch's latest finished pipeline failed the same job, else a new failure.
 */
export function retryVerdict(triaged: string | null, masterFailed: boolean | null | undefined): string {
  const v = triaged ?? (masterFailed ? 'also red on master — not yours' : 'new failure');
  if (/^known flake/.test(v)) return 'known flake';
  if (/^also red on master/.test(v)) return 'also red on master — a retry will likely fail again';
  return '⚠ new failure — a retry will likely fail again';
}

/** "retry test:e2e 3/8? ⚠ new failure — a retry will likely fail again" (the footer adds [y/N]). */
export function retryQuestion(t: RetryTarget, verdict: string): string {
  return 'retry ' + t.name + '? ' + verdict;
}

/** The one REST path a retry posts to. */
export function retryPath(projectPath: string, jobId: number): string {
  return 'projects/' + encodeURIComponent(projectPath) + '/jobs/' + jobId + '/retry';
}

export interface RetryDeps {
  glab: GlabDeps;
  /** config gitlab.writeActions, read again by the runner at the moment y was pressed. */
  writeActions: boolean;
  now: number;
  /** Appends the audit line (gitlab/events.jsonl). */
  audit: (e: FleetEvent) => void;
}

/**
 * Retry one failed job, after y. Re-checks the guards, re-reads the job, refuses when it changed, POSTs the retry, writes the
 * audit line and says what happened (the flash). The watcher picks the new attempt up on its next poll.
 */
export async function retryJob(t: RetryTarget, deps: RetryDeps): Promise<{ ok: boolean; flash: string; newJobId?: number }> {
  const why = retryRefusal(t, deps.writeActions);
  if (why) return { ok: false, flash: why };
  const jobId = t.jobId!;
  const fresh = await fetchJob(t.projectPath, jobId, deps.glab);
  if (!fresh.value) return { ok: false, flash: 'not retried: could not read ' + t.name + ' again (' + fresh.result.status + (fresh.result.error ? ': ' + fresh.result.error.slice(0, 80) : '') + ')' };
  const j = fresh.value;
  if (j.id !== jobId || j.name !== t.name || j.status !== t.status) {
    return { ok: false, flash: 'not retried: ' + t.name + ' changed since it was shown (now ' + (j.id !== jobId ? 'job #' + j.id : j.status) + ')' };
  }
  const again = retryRefusal({ ...t, stage: j.stage || t.stage, status: j.status, manual: t.manual || j.manual }, deps.writeActions);
  if (again) return { ok: false, flash: again };
  const r = await glabWrite('POST', retryPath(t.projectPath, jobId), {}, { ...deps.glab, writeActions: deps.writeActions });
  const body = r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>) : null;
  const newJobId = typeof body?.id === 'number' ? body.id : undefined;
  if (r.status !== 'refused') {
    deps.audit({ id: 'retry-' + jobId + '-' + deps.now, at: deps.now, type: 'job-retried', mr: '', projectPath: t.projectPath, job: t.name, jobId, ok: r.status === 'ok', ...(newJobId !== undefined ? { newJobId } : {}), ...(r.status !== 'ok' ? { error: r.status } : {}), via: 'sb dash r' });
  }
  if (r.status !== 'ok') return { ok: false, flash: 'retry of ' + t.name + ' failed: ' + r.status + (r.error ? ' (' + r.error.slice(0, 80) + ')' : '') };
  return { ok: true, flash: 'retried ' + t.name + (newJobId !== undefined ? ' → job #' + newJobId : '') + ' · the watcher picks the new attempt up', ...(newJobId !== undefined ? { newJobId } : {}) };
}
