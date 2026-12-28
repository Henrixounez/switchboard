import type { Deployment, JobRun, ProofReport } from './parse.ts';
import { strWidth } from '../dash/text.ts';
import { fmtDuration, median, shardBase, type CiLine, type KnownFlake } from './session.ts';
import type { CiStatus, Job, Mr, Pipeline, PipelineRef, Todo } from './types.ts';
import type { Snooze } from './lot3-cache.ts';

/** Lot 3 rules: pure, every input handed in. Project-specific values come from the projects.<path>.gitlab block. */

/* ---------- time windows ---------- */

/** Is this instant inside [start, end) UTC hours? The window may wrap midnight (22 -> 3). */
export function inUtcWindow(at: number, w: { start: number; end: number } | null | undefined): boolean {
  if (!w || !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start === w.end) return false;
  const h = new Date(at).getUTCHours() + new Date(at).getUTCMinutes() / 60;
  return w.start < w.end ? h >= w.start && h < w.end : h >= w.start || h < w.end;
}

const minutesOf = (hhmm: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Quiet hours in local time ("22:00"-"08:00", end exclusive, may wrap midnight). */
export function inQuietHours(at: number, q: { start: string; end: string } | null | undefined, tzOffsetMin: number = new Date(at).getTimezoneOffset()): boolean {
  if (!q) return false;
  const s = minutesOf(q.start);
  const e = minutesOf(q.end);
  if (s === null || e === null || s === e) return false;
  const local = (((Math.floor(at / 60_000) - tzOffsetMin) % 1440) + 1440) % 1440;
  return s < e ? local >= s && local < e : local >= s || local < e;
}

const hhmmUtc = (at: number) => new Date(at).toISOString().slice(11, 16);

/** The row's night warning: a push (or the head pipeline) inside the project's night window, in the last 12 hours. */
export function nightPushText(at: number | null, w: { start: number; end: number } | null | undefined, now: number): string | null {
  if (at === null || !w || now - at > 12 * 3600_000 || at > now + 60_000) return null;
  if (!inUtcWindow(at, w)) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return '🌙 pushed ' + hhmmUtc(at) + ' UTC, inside ' + pad(w.start) + ':00-' + pad(w.end) + ':00 UTC: date-sensitive specs may fail and no proof is reused';
}

/* ---------- train ---------- */

/**
 * Seconds left on the train: the median merged car's ride minus this car's time on the train so far; 0 once the car has
 * ridden longer than the median (it is late). Null without history or without the car's start time (nothing to subtract).
 */
export function trainEtaSeconds(car: { createdAt?: number | null }, samples: number[] | null | undefined, now: number): number | null {
  const med = median(samples ?? []);
  if (med === null || !car.createdAt) return null;
  const elapsed = Math.max(0, (now - car.createdAt) / 1000);
  return Math.max(0, med - elapsed);
}

export function trainText(m: Mr, samples: number[] | null | undefined, now: number): string | null {
  const t = m.train;
  if (!t) return null;
  const eta = trainEtaSeconds(t, samples, now);
  // "idle" with no pipeline is a car queued behind another, not a failure
  const car = t.pipelineId === null ? 'queued' : t.pipelineStatus === 'unknown' ? t.status : t.pipelineStatus;
  return '🚆 train #' + t.position + ' · car ' + car + (eta !== null ? ' · ~' + fmtDuration(eta) : '');
}

/** The project's merge command for this MR, from its argv template ("{iid}", "{sha}"); null when none is configured. */
export function mergeCommandArgv(template: string[] | null | undefined, iid: number, sha: string): string[] | null {
  if (!template?.length || !sha) return null;
  return template.map((a) => a.replaceAll('{iid}', String(iid)).replaceAll('{sha}', sha));
}

/** Master moved while the MR rides the train: the train re-tests on the new master by itself. */
export function masterMovedBanner(m: Mr, headSha: string | null | undefined): string | null {
  if (!m.train || !m.trainBaseSha || !headSha || headSha === m.trainBaseSha) return null;
  return m.targetBranch + ' moved, on train: do NOT rebase';
}

/** Merged for real: GitLab says merged AND the target branch's top commit carries the MR title (the squash subject). */
export function mergeConfirmed(state: string | null, mrTitle: string, topTitle: string | null | undefined): boolean {
  return state === 'merged' && !!topTitle && topTitle.trim() === mrTitle.trim();
}

/* ---------- pipelines ---------- */

/**
 * A pipeline blocked on a manual job (deploy approval), everything before it green: healthy, paused. Measured like ✋: one
 * column wide, else the plain "‖".
 */
export const PAUSE = strWidth('⏸') === 1 ? '⏸' : '‖';

const GLYPH: Partial<Record<CiStatus, string>> = { success: '✓', manual: PAUSE, failed: '✗', canceled: '⊘', skipped: '·', running: '▶', pending: '…', created: '…', waiting_for_resource: '…', preparing: '…' };

/** Last pipelines of the default branch, newest first. A pipeline that waits on manual jobs (deploy approvals) is healthy: ⏸, tone ok. */
export function masterHealth(pipes: PipelineRef[]): { glyphs: string; tone: 'ok' | 'bad' | 'wait'; manual: boolean } {
  const last = pipes.slice(0, 5);
  const glyphs = last.map((p) => GLYPH[p.status] ?? '?').join(' ');
  const head = last[0]?.status;
  const tone = head === 'failed' ? 'bad' : head === 'success' || head === 'manual' ? 'ok' : 'wait';
  return { glyphs, tone, manual: last.some((p) => p.status === 'manual') };
}

/** The newest default-branch pipeline that reached a verdict (green, red, or ended on manual steps): a running or canceled one says nothing. Input is newest first. */
export function latestFinishedMaster(pipes: PipelineRef[]): PipelineRef | null {
  return pipes.find((p) => p.status === 'success' || p.status === 'failed' || p.status === 'manual') ?? null;
}

/**
 * REST lists every attempt of a job (include_retried) as its own entry with no "retried" flag: the newest id of a name is the one
 * that counts. Entries keep their order; a job without an id (GraphQL) is never superseded.
 */
export function latestAttempts(jobs: Job[]): Job[] {
  const newest = new Map<string, number>();
  for (const j of jobs) if (j.id !== null) newest.set(j.name, Math.max(newest.get(j.name) ?? -Infinity, j.id));
  return jobs.filter((j) => !j.retried && (j.id === null || newest.get(j.name) === j.id));
}

/**
 * Every attempt kept, the superseded ones flagged retried (REST gives no flag, see above): the newest id of a name stays live, the
 * older ones become the history a retried job's cell shows. A job without an id is never flagged.
 */
export function markSuperseded(jobs: Job[]): Job[] {
  const newest = new Map<string, number>();
  for (const j of jobs) if (j.id !== null) newest.set(j.name, Math.max(newest.get(j.name) ?? -Infinity, j.id));
  return jobs.map((j) => (!j.retried && j.id !== null && newest.get(j.name) !== j.id ? { ...j, retried: true } : j));
}

/** Names of the jobs that failed for good: a superseded attempt did not, and a failure the pipeline allows did not turn it red. */
export function failedJobNames(jobs: Job[]): string[] {
  return [...new Set(latestAttempts(jobs).filter((j) => j.status === 'failed' && !j.allowFailure).map((j) => j.name))].sort();
}

/** Green after a retry: the pipeline passed and a job of it has an earlier failed attempt (REST lists attempts under one name). */
export function greenAfterRetry(p: Pipeline | null, attempts: Job[] | null): string[] {
  if (!p || p.status !== 'success') return [];
  const all = attempts && attempts.length ? attempts : p.stages.flatMap((s) => s.jobs);
  const byName = new Map<string, Job[]>();
  for (const j of all) byName.set(j.name, [...(byName.get(j.name) ?? []), j]);
  const out: string[] = [];
  for (const [name, list] of byName) {
    if (list.length < 2 && !list.some((j) => j.retried)) continue;
    if (list.some((j) => j.status === 'failed') && list.some((j) => j.status === 'success')) out.push(name);
  }
  return out.sort();
}

const isShard = (name: string) => /\s\d+\/\d+$/.test(name);

/** Per shard group of the current pipeline: slowest and fastest finished shard against the group's median history. */
export function shardSpread(p: Pipeline | null, history: JobRun[] | null | undefined): CiLine[] {
  if (!p) return [];
  const groups = new Map<string, Job[]>();
  for (const j of p.stages.flatMap((s) => s.jobs)) {
    if (j.retried || !isShard(j.name) || j.status !== 'success' || !j.duration) continue;
    const b = shardBase(j.name);
    groups.set(b, [...(groups.get(b) ?? []), j]);
  }
  const out: CiLine[] = [];
  for (const [base, jobs] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (jobs.length < 2) continue;
    const sorted = [...jobs].sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
    const slow = sorted[0];
    const fast = sorted[sorted.length - 1];
    const med = median((history ?? []).filter((r) => shardBase(r.name) === base).map((r) => r.duration));
    const slowMed = median((history ?? []).filter((r) => r.name === slow.name).map((r) => r.duration));
    const over = slowMed !== null && slow.duration! > slowMed * 1.5;
    out.push({
      text: 'shards ' + base + ': slowest ' + slow.name.slice(base.length).trim() + ' ' + fmtDuration(slow.duration!) + (slowMed !== null ? ' (its median ' + fmtDuration(slowMed) + ')' : '')
        + ' · fastest ' + fast.name.slice(base.length).trim() + ' ' + fmtDuration(fast.duration!) + (med !== null ? ' · group median ' + fmtDuration(med) : ''),
      tone: over ? 'wait' : undefined,
      dim: !over,
    });
  }
  return out;
}

/* ---------- proof ---------- */

export function proofLines(r: ProofReport | null): { line: string | null; details: CiLine[] } {
  if (!r) return { line: null, details: [] };
  if (r.noProof) return { line: '⚠ NO PROOF', details: [{ text: 'NO PROOF (' + r.noProof + '): every job runs', tone: 'wait' }] };
  if (!r.units.length) return { line: null, details: [] };
  const reused = r.units.filter((u) => u.reuse).map((u) => u.unit);
  const run = r.units.filter((u) => !u.reuse).map((u) => u.unit);
  return {
    line: null,
    details: [
      { text: 'proof: ' + reused.length + ' reused, ' + run.length + ' re-run', tone: 'ok' },
      ...(reused.length ? [{ text: '  reused: ' + reused.join(', '), dim: true }] : []),
      ...(run.length ? [{ text: '  re-run: ' + run.join(', '), dim: true }] : []),
    ],
  };
}

/** Days until the proof token expires, when inside the warning window (or past it); null otherwise. */
export function proofTokenDays(expires: string | null | undefined, warnDays: number, now: number): number | null {
  if (!expires) return null;
  const end = Date.parse(expires + 'T00:00:00Z');
  if (!Number.isFinite(end)) return null;
  const days = Math.ceil((end - now) / 86_400_000);
  return days <= warnDays ? days : null;
}

/* ---------- flakes ---------- */

/** known-flakes entries past their deadline (end of that UTC day). Such an entry licenses no retry. */
export function overdueFlakes(flakes: KnownFlake[], now: number): KnownFlake[] {
  return flakes.filter((f) => {
    const end = f.deadline ? Date.parse(f.deadline + 'T23:59:59Z') : NaN;
    return Number.isFinite(end) && now > end;
  });
}

/* ---------- todos ---------- */

export const REVIEW_ACTIONS = new Set(['review_requested', 'directly_addressed']);

/** Pending todos asking the user to look at a merge request. */
export function reviewRequests(todos: Todo[]): Todo[] {
  return todos.filter((t) => t.state === 'pending' && t.targetType === 'MergeRequest' && REVIEW_ACTIONS.has(t.action));
}

/** One todo per merge request (the first listed): GitLab files a second one when the same review is asked again or by name. */
export function onePerMr(todos: Todo[]): Todo[] {
  const seen = new Set<string>();
  return todos.filter((t) => {
    const key = t.projectPath + '!' + String(t.targetIid ?? t.id);
    return !seen.has(key) && !!seen.add(key);
  });
}

/**
 * Milliseconds between two instants, Saturdays and Sundays (local time) left out when `weekdaysOnly`: a review requested on
 * Friday evening has not waited the weekend. Pure but for the local time zone (tzOffsetMin injects it).
 */
export function workingMs(from: number, to: number, weekdaysOnly: boolean, tzOffsetMin?: number): number {
  if (!(to > from)) return 0;
  if (!weekdaysOnly) return to - from;
  const DAY = 86_400_000;
  let total = 0;
  let t = from;
  while (t < to) {
    const off = (tzOffsetMin ?? new Date(t).getTimezoneOffset()) * 60_000;
    const local = t - off;
    const dayEnd = Math.floor(local / DAY) * DAY + DAY + off; // next local midnight
    const end = Math.min(to, dayEnd);
    const wd = new Date(local).getUTCDay();
    if (wd !== 0 && wd !== 6) total += end - t;
    t = end;
  }
  return total;
}

/** "5h", "2d". */
export function waitedText(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h < 48 ? Math.max(1, h) + 'h' : Math.floor(h / 24) + 'd';
}

/** A GitLab project or group access-token bot ("project_75951082_bot_e2cf…") or a "*-bot" account. */
export function isBotAuthor(name: string): boolean {
  return /^(project|group)_\d+_bot/.test(name) || /(^|[_.-])bot$/i.test(name);
}

/** Review requests (pending todos asking you to review an MR) that have waited at least `hours`, longest wait first; MRs written by a bot are left out. Pure. */
export function reviewNudges(todos: Todo[], hours: number, weekdaysOnly: boolean, now: number, tzOffsetMin?: number): Array<{ todo: Todo; waitedMs: number }> {
  if (!(hours > 0)) return [];
  const seen = new Set<string>();
  const out: Array<{ todo: Todo; waitedMs: number }> = [];
  for (const t of reviewRequests(todos)) {
    if (!t.createdAt) continue;
    if (isBotAuthor(t.targetAuthor || t.author || '')) continue;
    const key = t.projectPath + '!' + String(t.targetIid ?? t.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const waitedMs = workingMs(t.createdAt, now, weekdaysOnly, tzOffsetMin);
    if (waitedMs >= hours * 3_600_000) out.push({ todo: t, waitedMs });
  }
  return out.sort((a, b) => b.waitedMs - a.waitedMs);
}

/**
 * The todo lists the header, the GitLab tab and the recap show. `reviews` are the review requests addressed to the user, whoever wrote
 * the merge request and whatever `gitlab.todos` says: the very set the review nudges use (reviewRequests over the whole cache, one per merge request), so the
 * header's "reviews N", the "Reviews for me" group and the nudges always agree. `others` are the remaining todos `gitlab.todos` lets through.
 */
export function todoGroups(all: Todo[], mode: 'own' | 'all' | 'off', username: string): { reviews: Todo[]; others: Todo[] } {
  const reviews = reviewRequests(all);
  const ids = new Set(reviews.map((t) => t.id));
  return { reviews: onePerMr(reviews), others: visibleTodos(all, mode, username).filter((t) => !ids.has(t.id)) };
}

/** Which todos the user sees besides their review requests (todoGroups): 'own' = those on merge requests they wrote (an unknown user or target author matches nothing), 'all', or 'off'. */
export function visibleTodos(todos: Todo[], mode: 'own' | 'all' | 'off', username: string): Todo[] {
  if (mode === 'off') return [];
  if (mode === 'all') return todos;
  return username ? todos.filter((t) => t.targetAuthor === username) : [];
}

/** Todos that were not there before. A first observation (no previous list) is silent. */
export function newTodos(prev: Todo[] | null, next: Todo[]): Todo[] {
  if (!prev) return [];
  const seen = new Set(prev.map((t) => t.id));
  return next.filter((t) => !seen.has(t.id) && t.state === 'pending');
}

/* ---------- own MRs ---------- */

export function staleMrs(mrs: Mr[], days: number, now: number): Array<{ mr: Mr; days: number }> {
  if (!(days > 0)) return [];
  return mrs.filter((m) => m.updatedAt !== null && now - m.updatedAt > days * 86_400_000)
    .map((mr) => ({ mr, days: Math.floor((now - mr.updatedAt!) / 86_400_000) }));
}

/** The last deployment of each environment (input newest first). */
export function lastDeploys(list: Deployment[], only?: string[] | null): Deployment[] {
  const out = new Map<string, Deployment>();
  for (const d of list) if (!out.has(d.environment) && (!only?.length || only.includes(d.environment))) out.set(d.environment, d);
  const ordered = only?.length ? only.map((e) => out.get(e)).filter((d): d is Deployment => !!d) : [...out.values()];
  return ordered.slice(0, only?.length ? only.length : 4);
}

/* ---------- snooze ---------- */

/** What "until it changes" compares: pipeline, merge status, conflicts, threads, draft and train car. */
export function stateSig(m: Mr): string {
  return [m.pipeline?.id ?? '-', m.pipeline?.status ?? '-', m.settledMergeStatus ?? m.mergeStatus, m.conflicts ? 'c' : '', m.discussions.unresolved, m.draft ? 'd' : '', m.train ? m.train.carId + ':' + m.train.pipelineStatus : '-'].join('|');
}

export function isSnoozed(s: Snooze | null | undefined, m: Mr | null, now: number): boolean {
  if (!s) return false;
  if (s.until !== null && now < s.until) return true;
  return s.sig !== null && !!m && stateSig(m) === s.sig;
}
