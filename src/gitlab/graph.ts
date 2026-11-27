import type { JobRun } from './parse.ts';
import { median } from './session.ts';

/** Pure helpers for the pipeline graph: what a job waits for and what waits for it, and how far a running job is. */

export interface DepJob {
  name: string;
  stage: string;
  /** The names the job declares with needs:. Empty or absent = none declared. */
  needs?: string[] | null;
  /** GitLab's resolved previousStageJobsOrNeeds (see needs.ts), used when no needs are declared. Absent = apply the previous-stage rule here. */
  after?: string[] | null;
}

/**
 * The jobs a job waits for. needs: when declared (the DAG); else GitLab's own resolved answer when we hold it (after);
 * else every job of the nearest earlier stage that has jobs. Names that are not jobs of this pipeline (an optional need
 * that did not run) are dropped. `stages` is the pipeline's stage order; without it the order of first appearance in `jobs`.
 */
export function directDeps(jobs: DepJob[], stages?: string[]): Map<string, string[]> {
  const known = new Set(jobs.map((j) => j.name));
  const order = stages?.length ? stages : [...new Set(jobs.map((j) => j.stage))];
  const byStage = new Map<string, string[]>();
  for (const j of jobs) byStage.set(j.stage, [...(byStage.get(j.stage) ?? []), j.name]);
  const out = new Map<string, string[]>();
  for (const j of jobs) {
    let deps: string[];
    if (j.needs && j.needs.length) deps = j.needs;
    else if (j.after) deps = j.after;
    else {
      deps = [];
      for (let i = order.indexOf(j.stage) - 1; i >= 0; i--) {
        const prev = byStage.get(order[i]);
        if (prev?.length) {
          deps = prev;
          break;
        }
      }
    }
    out.set(j.name, [...new Set(deps)].filter((d) => known.has(d) && d !== j.name));
  }
  return out;
}

/**
 * Everything upstream (ancestors) and downstream (descendants) of the selected job, transitively. Shards ("test:e2e 1/6")
 * are separate jobs and work by their real names. The selected job is in neither set; an unknown name gives two empty sets.
 */
export function dependencyClosure(jobs: DepJob[], selectedName: string, stages?: string[]): { ancestors: Set<string>; descendants: Set<string> } {
  const deps = directDeps(jobs, stages);
  const children = new Map<string, string[]>();
  for (const [name, ds] of deps) for (const d of ds) children.set(d, [...(children.get(d) ?? []), name]);
  const walk = (edges: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>();
    const todo = [...(edges.get(selectedName) ?? [])];
    while (todo.length) {
      const n = todo.pop()!;
      if (n === selectedName || seen.has(n)) continue;
      seen.add(n);
      todo.push(...(edges.get(n) ?? []));
    }
    return seen;
  };
  if (!deps.has(selectedName)) return { ancestors: new Set(), descendants: new Set() };
  return { ancestors: walk(deps), descendants: walk(children) };
}

/** History needs this many runs of the job before a progress figure is shown: fewer is noise (the same rule as the ETA). */
export const PROGRESS_MIN_SAMPLES = 5;

export interface JobProgress {
  /** 0..99 (never 100 while the job runs); null when there is no honest figure. */
  pct: number | null;
  /** Running past the median of its green runs. */
  overrun: boolean;
  /** Seconds since it started. */
  elapsed: number | null;
  /** Median seconds of its green runs; null under PROGRESS_MIN_SAMPLES. */
  median: number | null;
}

/**
 * How far a running job is: elapsed against the median of its own green runs (JobRun history, beyond.json jobHistory).
 * Only a running job with a start time and at least PROGRESS_MIN_SAMPLES runs gets a figure.
 */
export function jobProgress(job: { name: string; status: string; startedAt: number | null }, history: JobRun[] | null | undefined, now: number): JobProgress {
  const none: JobProgress = { pct: null, overrun: false, elapsed: null, median: null };
  if (job.status !== 'running' || job.startedAt === null) return none;
  const elapsed = Math.max(0, (now - job.startedAt) / 1000);
  const runs = (history ?? []).filter((r) => r.name === job.name && Number.isFinite(r.duration) && r.duration > 0).map((r) => r.duration);
  const med = runs.length >= PROGRESS_MIN_SAMPLES ? median(runs) : null;
  if (med === null) return { ...none, elapsed };
  return { pct: Math.min(99, Math.floor((elapsed / med) * 100)), overrun: elapsed > med, elapsed, median: med };
}
