import { glabRest, type ApiResult, type GlabDeps } from '../gitlab/glab.ts';
import { claimTraceRead } from '../gitlab/trace-follow.ts';
import type { Job } from '../gitlab/types.ts';
import { DONE, collapseShards, shardOf, type GlTabData } from './gltab.ts';
import { laneGraphKey, lanePipeline } from './lanegraph.ts';
import { parseTestProgress, type TestProgress } from './testprogress.ts';

/**
 * Test counts ("▰▰▱▱ 164/217") for every running test job of the pipeline the GitLab tab shows, not only the one the log pane has
 * loaded. Pure scheduler (ShardCounter: clock, fetch and redraw injected, like LogReader) plus the one read it makes (fetchTestCount).
 *
 * CALL COST. One GET projects/:id/jobs/:id/trace per dashboard tick at most, and only while the GitLab tab shows an MR. Each running
 * test job is read at most once every SHARD_READ_MS (20 s), least recently read first, never two reads in flight. A running job's
 * trace ignores Range and answers the WHOLE log (the Playwright header "Running N tests" sits near its start anyway), so a read
 * is MBs: N running shards cost about N log-sizes per 20 s, spread one per tick. Only running jobs are read: a count is drawn
 * only on a running job's cell (progressCell; a finished one shows ✓/✗ and its duration, and the folded shard cell shows done/total
 * from the job statuses, not from counts), so a job that just finished gets no last read. Reads go
 * through glabRest (GET only) and the per-job throttle of trace-follow.ts (claimTraceRead), shared with the log pane, so a job the
 * pane follows is not read twice; a rate-limited answer (or any Retry-After / spent RateLimit budget) holds every read until
 * holdUntil. PERMANENT: never cancel, retry, play, merge or any other GitLab write from here.
 */

/** A running test job is read again no sooner than this. */
export const SHARD_READ_MS = 20_000;
/** Jobs whose last count stays cached (least recently read goes first). */
export const SHARD_CACHE_MAX = 200;
/** How long every read waits after a rate-limited answer that named no time. */
export const SHARD_HOLD_MS = 60_000;

const TEST_NAME = /test|e2e|spec|playwright|vitest|jest/i;
/** Whether a job looks like it runs tests: its name says so, or it is a shard ("x 2/4"). */
export function isTestJob(name: string): boolean {
  return TEST_NAME.test(name) || shardOf(name) !== null;
}

export interface CountJob { jobId: number; projectPath: string; running: boolean }

/**
 * The test jobs of the pipeline the GitLab tab shows (an MR's head pipeline, then the child pipelines the watcher read; for a pinned
 * project's default-branch line, the pipeline its columns draw: the release in flight, else the latest master one), running or done:
 * the counter reads the running ones only. Empty off the GitLab tab or with nothing selected.
 *
 * `open` (UiState.glOpen) narrows it to the jobs whose cell is DRAWN: a shard's member jobs only show when its group is expanded
 * ("<owner key> shard:<base><sfx>"), a folded group draws done/total from the job statuses and no count, so reading its logs
 * (one glab call and a download each, every 20 s) was wasted. A job that is not part of a group is always drawn. Omitted: no
 * narrowing (every test job of the pipeline).
 */
export function shownTestJobs(d: GlTabData | null, tab: string, glSel: string | null, open?: readonly string[]): CountJob[] {
  if (!d || tab !== 'gitlab' || !glSel) return [];
  const laneId = /^(?:master|project):(.+)$/.exec(glSel)?.[1];
  const lane = laneId ? d.lanes?.[laneId] : undefined;
  const lp = lane ? lanePipeline(lane) : null;
  if (lane && lp) {
    return lp.pipeline.stages.flatMap((s) => drawn(s.jobs, laneGraphKey(lane.project), '', open)).filter((j) => typeof j.id === 'number' && isTestJob(j.name) && (j.status === 'running' || DONE.has(j.status)))
      .map((j) => ({ jobId: j.id as number, projectPath: lane.project, running: j.status === 'running' }));
  }
  const m = d.mrs.find((x) => 'mr:' + x.mr.key === glSel);
  const p = m?.mr.pipeline;
  if (!m || !p) return [];
  const out: CountJob[] = [];
  const add = (stageJobs: Job[][], projectPath: string, sfx: string) => {
    for (const j of stageJobs.flatMap((js) => drawn(js, m.mr.key, sfx, open))) {
      if (typeof j.id !== 'number' || !isTestJob(j.name)) continue;
      if (j.status === 'running' || DONE.has(j.status)) out.push({ jobId: j.id, projectPath, running: j.status === 'running' });
    }
  };
  add(p.stages.map((s) => s.jobs), m.mr.projectPath, '');
  // a child pipeline's jobs are drawn as stages of their own (childStages): its cells carry "@<pipeline id>"
  for (const c of p.downstream) if (typeof c.id === 'number' && m.childJobs?.[c.id]) add([m.childJobs[c.id]], c.projectPath, '@' + c.id);
  return out;
}

/** One stage's attempts that are not retried, minus the members of a shard group that is folded (see shownTestJobs). */
function drawn(stage: Job[], ownerKey: string, sfx: string, open: readonly string[] | undefined): Job[] {
  const live = stage.filter((j) => !j.retried);
  if (!open) return live;
  return collapseShards(live).flatMap((x) => ('base' in x ? (open.includes(ownerKey + ' shard:' + x.base + sfx) ? x.jobs : []) : [x]));
}

export interface TestCountResult {
  /** Refused by the per-job throttle (the log pane or this counter read it less than TRACE_FOLLOW_MIN_MS ago): nothing was sent. */
  throttled: boolean;
  retryInMs: number;
  /** The answer without its body (null when throttled). */
  result: ApiResult | null;
  /** parseTestProgress over the whole log; null when the read failed or the log shows no count. */
  value: TestProgress | null;
}

/** A whole raw log -> the lines parseTestProgress reads: "\r" rewrites resolved to their last part (it strips colours and markers itself). */
export function countLines(raw: string): string[] {
  return raw.split('\n').map((l) => {
    if (!l.includes('\r')) return l;
    const parts = l.split('\r').filter((x) => x !== '');
    return parts.length ? parts[parts.length - 1] : '';
  });
}

/** One read of a job's whole log for its test count. GET, no Range (the header is at the start), throttled per job with the log pane. */
export async function fetchTestCount(projectPath: string, jobId: number, deps: GlabDeps): Promise<TestCountResult> {
  const wait = claimTraceRead(jobId, (deps.now ?? Date.now)());
  if (wait > 0) return { throttled: true, retryInMs: wait, result: null, value: null };
  const result = await glabRest('projects/' + encodeURIComponent(projectPath) + '/jobs/' + jobId + '/trace', deps, 'GET');
  const out = { ...result, body: null };
  if (result.status !== 'ok') return { throttled: false, retryInMs: 0, result: out, value: null };
  const text = typeof result.body === 'string' ? result.body : result.body == null ? '' : JSON.stringify(result.body);
  return { throttled: false, retryInMs: 0, result: out, value: parseTestProgress(countLines(text)) };
}

export type CountFetch = (job: CountJob) => Promise<TestCountResult>;

interface Entry {
  tp: TestProgress | null;
  /** When the last read was sent (rewound after a throttled answer, so the next one waits out the throttle only). */
  readAt: number;
}

/** Schedules the count reads (see the call-cost note above). Never awaits; `changed` asks for a redraw when a count moved. */
export class ShardCounter {
  private cache = new Map<number, Entry>();
  private inflight = false;
  private holdUntil = 0;
  /** Count reads sent since the start (the dashboard's read accounting). */
  reads = 0;
  private deps: { now: () => number; fetch: CountFetch; changed: () => void };

  constructor(deps: { now: () => number; fetch: CountFetch; changed: () => void }) { this.deps = deps; }

  /** The last count read for a job, or null (never read, or its log shows none). */
  progress(jobId: number): TestProgress | null { return this.cache.get(jobId)?.tp ?? null; }

  get size(): number { return this.cache.size; }

  /**
   * One scheduling step, on every dashboard tick, with the shown pipeline's test jobs (shownTestJobs). Sends at most one read:
   * the due job read longest ago (never read first). `budget.reads`, when given, is counted like the gitlab code's per-tick budget.
   * Returns whether a read was sent.
   */
  pump(jobs: readonly CountJob[], budget?: { reads: number }): boolean {
    const now = this.deps.now();
    if (this.inflight || now < this.holdUntil) return false;
    let pick: CountJob | null = null;
    let pickAt = Infinity;
    for (const j of jobs) {
      const e = this.cache.get(j.jobId);
      if (!j.running || (e && now - e.readAt < SHARD_READ_MS)) continue; // a finished job's cell shows ✓/✗: never read
      const at = e ? e.readAt : -Infinity;
      if (at < pickAt) { pick = j; pickAt = at; }
    }
    if (!pick) return false;
    const job = pick;
    const prev = this.cache.get(job.jobId);
    const entry: Entry = { tp: prev?.tp ?? null, readAt: now };
    this.cache.delete(job.jobId);
    this.cache.set(job.jobId, entry); // most recently read last
    for (const k of this.cache.keys()) { if (this.cache.size <= SHARD_CACHE_MAX) break; this.cache.delete(k); }
    this.inflight = true;
    this.reads++;
    if (budget) budget.reads++;
    const settle = (r: TestCountResult | null) => {
      this.inflight = false;
      if (!r) return;
      if (r.throttled) {
        // someone read it a moment ago: try again once the throttle lets us
        entry.readAt = this.deps.now() - SHARD_READ_MS + r.retryInMs;
        return;
      }
      const res = r.result;
      if (res && (res.status === 'rate-limited' || (res.holdUntil !== null && res.holdUntil > this.deps.now()))) {
        this.holdUntil = Math.max(this.holdUntil, res.holdUntil ?? this.deps.now() + SHARD_HOLD_MS);
      }
      if (!r.value || !res || res.status !== 'ok') return; // a failed read keeps the last count
      const old = entry.tp;
      entry.tp = r.value;
      if (!old || old.done !== r.value.done || old.total !== r.value.total || old.failed !== r.value.failed) this.deps.changed();
    };
    this.deps.fetch(job).then(settle, () => settle(null));
    return true;
  }
}
