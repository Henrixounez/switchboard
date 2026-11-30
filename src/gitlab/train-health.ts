/**
 * The merge train's health flags, pure: a car that rides much longer than the project's median merged car (SLOW), and the same job
 * dropping car after car (JAM). The watcher (lot3-alerts.ts) notifies once per car / per jam episode; the train detail, the TRAINS list
 * line and the MR's TRAIN line draw the same facts (src/dash/trainview.ts). Data: beyond.json trainDurations (the median), trainLeft
 * (the departure ledger, which records the failing job's name going forward) and the merged cars. Nothing here calls GitLab.
 */
import type { Job, TrainCarInfo, TrainDone, TrainLeft } from './types.ts';

/** How long after it left a car is judged dropped rather than merged-but-not-read-yet (the merged cars are read this often). */
export const MERGE_READ_LAG_MS = 20 * 60_000;
/** A jam older than this with no car dropped since is over (a train nobody uses for a day is not jammed). */
export const JAM_MAX_AGE_MS = 24 * 3600_000;

const fmt = (secs: number): string => {
  const m = Math.round(secs / 60);
  return m >= 60 ? Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') : Math.max(1, m) + 'm';
};

/** The median ride of the merged cars, in seconds; null under 5 samples (the same floor as the train detail's stats). */
export function trainMedian(samples: readonly number[] | null | undefined): number | null {
  const s = (samples ?? []).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (s.length < 5) return null;
  const mid = (s.length - 1) / 2;
  return (s[Math.floor(mid)] + s[Math.ceil(mid)]) / 2;
}

/** Seconds a car's pipeline has run (null: no pipeline yet). */
export const carElapsed = (car: Pick<TrainCarInfo, 'pipelineId' | 'startedAt'>, now: number): number | null => (car.pipelineId !== null && car.startedAt !== null ? Math.max(0, (now - car.startedAt) / 1000) : null);

export interface SlowCar { elapsed: number; median: number; text: string }

/** "slow: 31m vs ~14m" when a car has ridden more than `factor` times the median car time; null otherwise (no median, no start). */
export function slowCar(elapsedSecs: number | null, median: number | null | undefined, factor: number): SlowCar | null {
  if (elapsedSecs === null || !median || median <= 0 || !(elapsedSecs > factor * median)) return null;
  return { elapsed: elapsedSecs, median, text: 'slow: ' + fmt(elapsedSecs) + ' vs ~' + fmt(median) };
}

/** A car still riding (its pipeline not over) that is slow against the median, else null. */
export function slowOfCar(car: Pick<TrainCarInfo, 'pipelineId' | 'startedAt' | 'pipelineStatus'>, median: number | null | undefined, factor: number, now: number): SlowCar | null {
  if (car.pipelineStatus === 'success' || car.pipelineStatus === 'failed' || car.pipelineStatus === 'canceled') return null;
  return slowCar(carElapsed(car, now), median, factor);
}

/** The page of a jam's last failing job: the job's own url, else its id under the project, else the pipeline of the car; null when none is known. */
export function jamJobUrl(j: Pick<TrainJam, 'failed' | 'last'>, projectUrl: string | null): string | null {
  if (j.failed.url) return j.failed.url;
  if (!projectUrl) return null;
  if (j.failed.id !== null) return projectUrl + '/-/jobs/' + j.failed.id;
  return j.last.pipelineId !== null ? projectUrl + '/-/pipelines/' + j.last.pipelineId : null;
}

/** "https://gitlab.com/g/p" from any of its MR pages. */
export const projectUrlOf = (mrUrl: string | null | undefined): string | null => (mrUrl ? mrUrl.replace(/\/-\/merge_requests\/\d+.*$/, '') : null);

/** The first failure of a car's pipeline (retried attempts and allowed failures left out; the earliest to finish, the cause of the drop). Null: none. */
export function failedJobOf(jobs: readonly Job[] | null | undefined): NonNullable<TrainLeft['failedJob']> | null {
  const bad = (jobs ?? []).filter((j) => j.status === 'failed' && !j.allowFailure && !j.retried);
  if (!bad.length) return null;
  bad.sort((a, b) => (a.finishedAt ?? Infinity) - (b.finishedAt ?? Infinity));
  return { name: bad[0].name, id: bad[0].id, url: bad[0].webUrl };
}

/** "test:e2e 3/6" and "test:e2e 5/6" are one job: the shard's base name. */
export const jobBase = (name: string): string => /^(.*\S)\s+\d+\/\d+$/.exec(name)?.[1] ?? name;

export interface TrainJam {
  /** The job (shards as their base name) that dropped the cars. */
  job: string;
  /** How many cars: the run of drops in a row, or how many of the last five. */
  count: number;
  rule: 'row' | 'window';
  /** The oldest and the newest drop that count. */
  since: number;
  lastAt: number;
  /** The newest drop of that job and the job that failed on it (its id / url open it). */
  last: TrainLeft;
  failed: NonNullable<TrainLeft['failedJob']>;
  /** Stable while the jam lasts (a car merging ends it): the watcher notifies once per key. */
  episode: string;
}

/**
 * The jam of a project's train, from its departure ledger. A drop is a car that left, did not merge (the merged list does not hold it,
 * its last pipeline was not green), no longer rides, and had a failing job (recorded in the ledger, else read from `jobsOf`). Only the
 * drops after the last merge count: a car merging clears the jam. Jammed when the newest `jamCount` drops are the same job, or when
 * `jamCount + 1` of the last five are. Null when none or when the newest drop is older than JAM_MAX_AGE_MS.
 */
export function trainJam(o: { left: readonly TrainLeft[]; merged: readonly TrainDone[]; riding: ReadonlySet<number>; jamCount: number; now: number; jobsOf?: (pipelineId: number) => readonly Job[] | null | undefined }): TrainJam | null {
  const { left, merged, riding, jamCount, now } = o;
  const mergedHere = (l: TrainLeft) => merged.some((m) => m.iid === l.iid && (m.mergedAt ?? 0) >= l.at - MERGE_READ_LAG_MS);
  let lastMerge = merged.reduce((a, m) => Math.max(a, m.mergedAt ?? 0), 0);
  const drops: Array<{ l: TrainLeft; job: string; f: NonNullable<TrainLeft['failedJob']> }> = [];
  for (const l of [...left].sort((a, b) => b.at - a.at)) {
    if (riding.has(l.iid)) continue;
    if (mergedHere(l) || l.lastPipeline === 'success') { lastMerge = Math.max(lastMerge, l.at); continue; }
    const f = l.failedJob !== undefined ? l.failedJob : l.pipelineId !== null ? failedJobOf(o.jobsOf?.(l.pipelineId)) : null;
    if (f) drops.push({ l, job: jobBase(f.name), f });
  }
  const live = drops.filter((d) => d.l.at > lastMerge);
  if (!live.length || now - live[0].l.at > JAM_MAX_AGE_MS) return null;
  const make = (job: string, count: number, rule: TrainJam['rule'], among: typeof live): TrainJam => {
    const mine = among.filter((d) => d.job === job);
    return { job, count, rule, since: mine[mine.length - 1].l.at, lastAt: mine[0].l.at, last: mine[0].l, failed: mine[0].f, episode: job + '@' + lastMerge };
  };
  let run = 1;
  while (run < live.length && live[run].job === live[0].job) run++;
  if (run >= jamCount) return make(live[0].job, run, 'row', live.slice(0, run));
  const recent = live.slice(0, 5);
  const tally = new Map<string, number>();
  for (const d of recent) tally.set(d.job, (tally.get(d.job) ?? 0) + 1);
  let best: string | null = null;
  for (const d of recent) if ((tally.get(d.job) ?? 0) >= jamCount + 1 && (best === null || (tally.get(d.job) ?? 0) > (tally.get(best) ?? 0))) best = d.job;
  return best ? make(best, tally.get(best)!, 'window', recent) : null;
}

/** "JAM: test:e2e dropped 3 cars". */
export const jamText = (j: Pick<TrainJam, 'job' | 'count'>): string => 'JAM: ' + j.job + ' dropped ' + j.count + ' car' + (j.count === 1 ? '' : 's');

/** The ledger with each unattributed departure's failing job filled from the jobs held (`settle` also marks a car whose fresh jobs show none: null). Returns the same array when nothing changed. */
export function fillFailedJobs(left: TrainLeft[], jobsOf: (pipelineId: number) => { jobs: readonly Job[]; fetchedAt: number } | null | undefined, settle: boolean): TrainLeft[] {
  let changed = false;
  const out = left.map((l) => {
    if (l.failedJob !== undefined || l.pipelineId === null || l.lastPipeline === 'success') return l;
    const held = jobsOf(l.pipelineId);
    const found = failedJobOf(held?.jobs);
    if (found) { changed = true; return { ...l, failedJob: found }; }
    if (settle && held && held.fetchedAt >= l.at) { changed = true; return { ...l, failedJob: null }; }
    return l;
  });
  return changed ? out : left;
}
