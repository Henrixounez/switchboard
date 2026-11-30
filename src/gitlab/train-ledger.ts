/**
 * The merge-train departure ledger. GitLab's API lists active cars and merged ones, never a dropped one: a car that fails (or whose
 * MR is removed) simply disappears from both. So the watcher notes each car that was on a project's active train on one poll and is
 * gone on the next (beyond.json trainLeft, newest first, a week, 40 entries), and the train detail decides what each became when it
 * shows them: merged (it is in the merged list), restarted (its MR rides under a new car), else dropped. Pure; the poller writes.
 */
import type { TrainCarInfo, TrainLeft } from './types.ts';

export const TRAIN_LEFT_KEEP = 40;
export const TRAIN_LEFT_MAX_AGE = 7 * 24 * 3600_000;

/** The cars of `prev` that `next` no longer holds (same project, both reads good). */
export function trainDepartures(prev: TrainCarInfo[] | undefined, next: TrainCarInfo[], now: number): TrainLeft[] {
  const still = new Set(next.map((c) => c.carId));
  return (prev ?? []).filter((c) => !still.has(c.carId)).map((c) => ({ carId: c.carId, iid: c.iid, title: c.title, user: c.user, target: c.target, at: now, lastPipeline: c.pipelineStatus, pipelineId: c.pipelineId }));
}

/** The ledger with new departures first: one entry per car id, older than a week or beyond the cap dropped. */
export function mergeLeft(old: TrainLeft[] | undefined, add: TrainLeft[], now: number): TrainLeft[] {
  const seen = new Set<number>();
  const out: TrainLeft[] = [];
  for (const l of [...add, ...(old ?? [])]) {
    if (seen.has(l.carId) || now - l.at > TRAIN_LEFT_MAX_AGE) continue;
    seen.add(l.carId);
    out.push(l);
  }
  return out.slice(0, TRAIN_LEFT_KEEP);
}
