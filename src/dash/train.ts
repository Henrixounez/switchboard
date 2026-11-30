/**
 * The merge train's history statistics: the median ride of the merged cars and its spread (the train detail, the MR's TRAIN block and the
 * list entry all read them; trainview.ts draws). Data: beyond.json trainDurations, which the watcher reads for the projects with cars.
 */
import type { TrainCarInfo } from '../gitlab/types.ts';

function quantile(sorted: number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** Median car time and its spread (half the interquartile range), from the merged cars' durations; null under 5 samples. */
export function trainStats(samples: number[] | null | undefined): { median: number; spread: number; n: number } | null {
  const s = (samples ?? []).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (s.length < 5) return null;
  return { median: quantile(s, 0.5), spread: (quantile(s, 0.75) - quantile(s, 0.25)) / 2, n: s.length };
}

const isRunning = (c: TrainCarInfo) => c.pipelineId !== null && c.pipelineStatus === 'running';

/**
 * The dim hint of an MR whose car rides behind a running one: "↻ if !301 drops" (the cars it would restart behind: GitLab restarts every
 * car behind a dropped one). Up to two cars ahead are named, then "+n". Null for the car at the head or with none running ahead of it.
 */
export function restartHint(cars: readonly TrainCarInfo[], iid: number): string | null {
  const me = cars.find((c) => c.iid === iid);
  if (!me) return null;
  const ahead = cars.filter((c) => c.target === me.target && c.carId < me.carId && isRunning(c)).sort((a, b) => a.carId - b.carId);
  if (!ahead.length) return null;
  return '↻ if ' + ahead.slice(0, 2).map((c) => '!' + c.iid).join(', ') + (ahead.length > 2 ? ' +' + (ahead.length - 2) : '') + ' drops';
}
