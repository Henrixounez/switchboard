import type { TraceFollowResult } from '../gitlab/trace-follow.ts';
import { treeCursor, type DashCtx, type UiState } from './keys.ts';
import { LOG_FOLLOW_MS, type LogData } from './logpane.ts';
import { stripSgr } from './text.ts';
import { parseTestProgress, type TestProgress } from './testprogress.ts';

/**
 * Auto-show of the job-log pane and the reads behind it, free of I/O and of timers: the caller passes the clock and the
 * fetch, and draws again when told. The dashboard (run.ts) owns the real clock, the real fetchTraceFollow and one timer.
 */

/** How a job's log says it ended. */
export interface LogEnd { status: 'success' | 'failed'; at: number }

/** The runner's closing line, only when it is the last thing in the log: "Job succeeded", "ERROR: Job failed: ...". */
export function logEnding(lines: readonly string[]): LogEnd['status'] | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = stripSgr(lines[i]).trim();
    if (!s) continue;
    return s === 'Job succeeded' ? 'success' : /^ERROR: Job failed\b/.test(s) ? 'failed' : null;
  }
  return null;
}

/** The cursor has to rest this long on a job before its log opens by itself: scrolling through jobs fetches nothing. */
export const AUTO_REST_MS = 600;
/** Finished jobs whose log stays in memory (least recently shown goes first), so going back to one costs nothing. */
export const LOG_CACHE_MAX = 20;

/** Where the cursor is and since when. */
export interface Rest { key: string | null; since: number }

/**
 * One step of auto-show, run on every draw. When the cursor (in the detail, on a job with a known id) has rested
 * AUTO_REST_MS on a job the pane does not show, the pane opens on it without the keys: ↑↓←→ keep moving the cursor.
 * `wakeMs` is when to run it again (the rest is not over yet), or null. Nothing opens while the cursor is on the MR list, while
 * the pane has the keys (or its search prompt is open), after V, or on a job whose pane was closed and the cursor has not left.
 * A pane auto-show opened closes when the cursor is back on the list, so it never sits under another MR.
 */
export function autoLogStep(ui: UiState, ctx: DashCtx, rest: Rest, now: number): { ui: UiState; rest: Rest; wakeMs: number | null } {
  const lg = ui.tab === 'gitlab' ? ui.glLog ?? null : null;
  const cur = ui.tab === 'gitlab' && ui.focus === 'detail' && !ui.menu && !ui.picker && !ui.settings && !ui.prompt ? treeCursor(ui, ctx) : null;
  const ref = cur ? ctx.tree?.jobs?.[cur] : undefined;
  const key = cur && ref && ref.id !== null && !ctx.tree!.shards.includes(cur) ? cur : null;
  let out = ui;
  if (!key) {
    // back on the list (or off any job): the pane auto-show opened goes; one the user opened with v stays until they close it
    if (lg?.auto && ui.focus !== 'detail') out = { ...out, glLog: null };
    return { ui: out, rest: { key: null, since: now }, wakeMs: null };
  }
  const next: Rest = rest.key === key ? rest : { key, since: now };
  if (ui.glLogDismissed && ui.glLogDismissed !== key) out = { ...out, glLogDismissed: null };
  if (ui.glAutoOff || ui.glLogDismissed === key) return { ui: out, rest: next, wakeMs: null };
  if (lg && (lg.focus || lg.search?.editing)) return { ui: out, rest: next, wakeMs: null };
  if (lg && lg.key === key) return { ui: out, rest: next, wakeMs: null };
  const left = AUTO_REST_MS - (now - next.since);
  if (left > 0) return { ui: out, rest: next, wakeMs: left };
  const job = ref!;
  return {
    ui: { ...out, glLog: { key, jobId: job.id as number, projectPath: job.projectPath, label: job.name, follow: job.status === 'running', top: null, focus: false, search: null, auto: true } },
    rest: next,
    wakeMs: null,
  };
}

export interface LogJob { jobId: number; projectPath: string }
export type TraceFetch = (job: LogJob, sinceBytes: number | undefined) => Promise<TraceFollowResult>;

interface Entry {
  data: LogData;
  /** When the last read was sent (rewound after a throttled answer so the next one waits out the throttle). 0: never sent. */
  sentAt: number;
  inflight: boolean;
  /** Whether the job was running or pending when that read was sent: a job that finished since gets one last read. */
  live: boolean;
  /** parseTestProgress of `lines`, kept while that same array is the one cached (a draw runs every second, the log has 1000 lines). */
  tp?: { lines: readonly string[]; value: TestProgress | null };
}

const LOADING: LogData = { lines: [], totalBytes: 0, truncated: false, fetchedAt: null, error: null, loading: true };

/**
 * The reads of the job the pane shows. One read when a job is first shown, then every LOG_FOLLOW_MS only while the job runs or
 * waits (and one last time once it finished); a finished job is read once and kept (LOG_CACHE_MAX jobs, LRU). A read that comes
 * back for a job that is no longer the one shown is dropped. fetchTraceFollow throttles per job too: a throttled answer reschedules.
 */
export class LogReader {
  private cache = new Map<number, Entry>();
  private shown: number | null = null;

  private deps: { now: () => number; fetch: TraceFetch; changed: () => void };

  constructor(deps: { now: () => number; fetch: TraceFetch; changed: () => void }) { this.deps = deps; }

  /** What the pane shows for a job (null before the first pump). */
  data(jobId: number): LogData | null { return this.cache.get(jobId)?.data ?? null; }

  /** Test-count progress of a job whose log is cached (null before the first read, or when the log shows none). Parsed once per read that changed the lines. */
  progress(jobId: number): TestProgress | null {
    const e = this.cache.get(jobId);
    if (!e) return null;
    if (e.data.tests) return e.data.tests;
    if (!e.tp || e.tp.lines !== e.data.lines) e.tp = { lines: e.data.lines, value: parseTestProgress(e.data.lines) };
    return e.tp.value;
  }

  /** The end of a job whose cached log is closed, with when that was read; null while it runs or was never read. */
  ended(jobId: number): LogEnd | null {
    const d = this.cache.get(jobId)?.data;
    const status = d && d.fetchedAt !== null ? logEnding(d.lines) : null;
    return status ? { status, at: d!.fetchedAt! } : null;
  }

  get size(): number { return this.cache.size; }

  /** No pane: nothing is shown, so an answer still on its way is dropped. */
  release(): void { this.shown = null; }

  /** Run on every draw while a pane is open. `live`: the job runs or has not started. Never awaits. */
  pump(job: LogJob, live: boolean): void {
    const now = this.deps.now();
    const id = job.jobId;
    if (this.shown !== id) {
      this.shown = id;
      const old = this.cache.get(id);
      if (old && !old.inflight && old.data.error) this.cache.delete(id); // coming back to a failed read: try again
    }
    let st = this.cache.get(id);
    if (st) { this.cache.delete(id); this.cache.set(id, st); } // most recently shown last
    else {
      st = { data: LOADING, sentAt: 0, inflight: false, live };
      this.cache.set(id, st);
      for (const k of this.cache.keys()) { if (this.cache.size <= LOG_CACHE_MAX) break; if (k !== id) this.cache.delete(k); }
    }
    if (st.inflight) return;
    const never = st.data.fetchedAt === null;
    const due = st.sentAt === 0 || (now - st.sentAt >= LOG_FOLLOW_MS && (never || live || st.live));
    if (!due) return;
    const entry = st;
    entry.inflight = true;
    entry.sentAt = now;
    entry.live = live;
    const since = entry.data.fetchedAt !== null && !entry.data.error ? entry.data.totalBytes : undefined;
    const alive = (): boolean => this.cache.get(id) === entry;
    const stale = (): boolean => {
      if (this.shown === id) return false;
      this.cache.delete(id); // the pane moved on: nothing shows this answer, and a later visit reads it afresh
      return true;
    };
    this.deps.fetch(job, since).then((r) => {
      if (!alive()) return;
      entry.inflight = false;
      if (stale()) return;
      if (r.throttled) { entry.sentAt = this.deps.now() - LOG_FOLLOW_MS + r.retryInMs; return; }
      const at = this.deps.now();
      if (!r.value) entry.data = { ...entry.data, loading: false, fetchedAt: at, error: 'log read failed' + (r.result?.httpStatus ? ' (HTTP ' + r.result.httpStatus + ')' : '') };
      else if (r.value.changed || since === undefined) entry.data = { lines: r.value.lines, totalBytes: r.value.totalBytes, truncated: r.value.truncated, tests: r.value.tests, fetchedAt: at, error: null, loading: false };
      else entry.data = { ...entry.data, fetchedAt: at, error: null, loading: false };
      this.deps.changed();
    }, (err: Error) => {
      if (!alive()) return;
      entry.inflight = false;
      if (stale()) return;
      entry.data = { ...entry.data, loading: false, error: 'log read failed: ' + err.message };
      this.deps.changed();
    });
  }
}
