import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { withFileLock } from '../state/lock.ts';
import { forgetJsonMemo, gitlabDir, readJsonMemo } from './cache.ts';
import { isBranchHealthPipeline, type Deployment, type JobRun, type ProofReport } from './parse.ts';
import type { PipelineRef, Todo, TrainDone, TrainLeft } from './types.ts';

/** Lot 3 caches, all under gitlab/: what the watcher read beyond the fleet, and the alert bookkeeping. */

const locked = <T>(file: string, fn: (cur: T | null) => T): T => {
  let out!: T;
  withFileLock(file + '.lock', () => {
    out = fn(readJson<T>(file));
    writeJsonAtomic(file, out);
    forgetJsonMemo(file);
  });
  return out;
};

export interface ManualJob { id: number | null; name: string; stage: string; allowFailure: boolean }

/** One project's reads beyond its MRs, each with its own age. */
export interface BeyondEntry {
  /** pipelines: the branch's own (no scheduled / child ones), newest first; schedule: the newest scheduled pipeline, shown apart when red. */
  master?: { fetchedAt: number; ref: string; pipelines: PipelineRef[]; schedule?: PipelineRef | null };
  manual?: { fetchedAt: number; pipelineId: number; pipelineIid: number | null; jobs: ManualJob[] };
  deploys?: { fetchedAt: number; list: Deployment[] };
  /** runs: green runs only (every median reads them); other: the failed / canceled runs of the same read (the job grid). */
  jobHistory?: { fetchedAt: number; runs: JobRun[]; other?: JobRun[] };
  /** secs: the merged cars' ride times (the ETA sample); done: those cars (the train history), newest first; left: cars that left the active train (a ledger, see trainview.ts), newest first. */
  trainDurations?: { fetchedAt: number; secs: number[]; done?: TrainDone[] };
  trainLeft?: TrainLeft[];
  /** Names of the jobs that failed (retried attempts and allowed failures left out) in the latest finished pipeline of `ref`: the "also red on master" job signal. */
  masterJobs?: { fetchedAt: number; pipelineId: number; ref: string; failed: string[] };
}
export function beyondFile(): string { return join(gitlabDir(), 'beyond.json'); }
/** Shared between callers while the file is unchanged (see readJsonMemo): read it, never change it. */
export function readBeyond(): Record<string, BeyondEntry> {
  return readJsonMemo(beyondFile(), () => {
    const all = readJson<Record<string, BeyondEntry>>(beyondFile()) ?? {};
    // a branch's health is its own pipelines' only, whoever wrote the cache (a scheduled run is kept apart, see fetchMasterPipelines)
    for (const e of Object.values(all)) if (e?.master && Array.isArray(e.master.pipelines)) e.master.pipelines = e.master.pipelines.filter(isBranchHealthPipeline);
    return all;
  });
}
export function patchBeyond(projectPath: string, patch: Partial<BeyondEntry>): void {
  locked<Record<string, BeyondEntry>>(beyondFile(), (cur) => ({ ...(cur ?? {}), [projectPath]: { ...(cur?.[projectPath] ?? {}), ...patch } }));
}

export interface TodosCache { fetchedAt: number; todos: Todo[] }
export function todosFile(): string { return join(gitlabDir(), 'todos.json'); }
export function readTodos(): TodosCache | null { return readJson<TodosCache>(todosFile()); }
export function writeTodos(c: TodosCache): void { writeJsonAtomic(todosFile(), c); }

export interface ProofCache { fetchedAt: number; pipelineId: number; jobId: number; report: ProofReport }
export function proofFile(pipelineId: number): string { return join(gitlabDir(), 'proof', pipelineId + '.json'); }
export function readProof(pipelineId: number): ProofCache | null { return readJson<ProofCache>(proofFile(pipelineId)); }
export function writeProof(c: ProofCache): void { writeJsonAtomic(proofFile(c.pipelineId), c); }

/** An MR GitLab reported merged, until master's top commit carries its title (then confirmed, and the phase shows merged). */
export interface MergedEntry {
  iid: number;
  projectPath: string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  url: string;
  mergedAt: number | null;
  seenAt: number;
  confirmed: boolean;
  checks: number;
  /** false: the MR left the fleet but its state was not read yet (merged or closed). Absent = known merged. */
  stateKnown?: boolean;
  /** The commit GitLab says landed on the target branch (merge_commit_sha, else squash_commit_sha); null = none reported; absent = not read yet. */
  commitSha?: string | null;
}

/** An unconfirmed merge still inside its window: the watcher stays up (and polls) until it is settled. */
export function pendingMerge(now: number, windowMs = 30 * 60_000): boolean {
  return Object.values(readMerged()).some((v) => !v.confirmed && now - v.seenAt < windowMs && v.checks < 30);
}
export function mergedFile(): string { return join(gitlabDir(), 'merged.json'); }
/** Shared between callers while the file is unchanged (see readJsonMemo): read it, never change it. */
export function readMerged(): Record<string, MergedEntry> { return readJsonMemo(mergedFile(), () => readJson<Record<string, MergedEntry>>(mergedFile()) ?? {}); }
export function updateMerged(fn: (m: Record<string, MergedEntry>) => void): void {
  locked<Record<string, MergedEntry>>(mergedFile(), (cur) => {
    const m = { ...(cur ?? {}) };
    fn(m);
    return m;
  });
}

/** A car GitLab dropped from the train while the MR stayed open: the row offers the merge command again. */
export interface DroppedEntry { carId: number; at: number; sha: string; iid: number }
export function droppedFile(): string { return join(gitlabDir(), 'dropped.json'); }
export function readDropped(): Record<string, DroppedEntry> { return readJson<Record<string, DroppedEntry>>(droppedFile()) ?? {}; }
export function updateDropped(fn: (m: Record<string, DroppedEntry>) => void): void {
  locked<Record<string, DroppedEntry>>(droppedFile(), (cur) => {
    const m = { ...(cur ?? {}) };
    fn(m);
    return m;
  });
}

/** until: epoch ms; sig: the MR state signature when snoozed ("until it changes"). Either one holding keeps it snoozed. */
export interface Snooze { until: number | null; sig: string | null; at: number }
export function snoozeFile(): string { return join(gitlabDir(), 'snooze.json'); }
export function readSnoozes(): Record<string, Snooze> { return readJson<Record<string, Snooze>>(snoozeFile()) ?? {}; }
export function setSnooze(mrKey: string, s: Snooze | null): void {
  locked<Record<string, Snooze>>(snoozeFile(), (cur) => {
    const m = { ...(cur ?? {}) };
    if (s) m[mrKey] = s;
    else delete m[mrKey];
    return m;
  });
}

/** Keys of one-shot nudges already sent (free-time cue per car, stale MR per day, ...), with when; pruned after a week. */
export function onceFile(): string { return join(gitlabDir(), 'once.json'); }
export function readOnce(): Record<string, number> { return readJson<Record<string, number>>(onceFile()) ?? {}; }
/** True when the key was not taken yet (and takes it). */
export function takeOnce(key: string, now: number): boolean {
  if (key in readOnce()) return false; // the common case, every watcher pass: no lock, no write
  let fresh = false;
  locked<Record<string, number>>(onceFile(), (cur) => {
    const m: Record<string, number> = {};
    for (const [k, v] of Object.entries(cur ?? {})) if (now - v < 7 * 86_400_000) m[k] = v;
    if (!(key in m)) {
      m[key] = now;
      fresh = true;
    }
    return m;
  });
  return fresh;
}

export function lot3CursorFile(): string { return join(gitlabDir(), 'alerts3-cursor.json'); }
export function readLot3Cursor(): { id: string; at: number } | null { return readJson<{ id: string; at: number }>(lot3CursorFile()); }
export function writeLot3Cursor(c: { id: string; at: number }): void { writeJsonAtomic(lot3CursorFile(), c); }
