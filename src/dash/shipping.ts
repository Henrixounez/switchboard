/**
 * The derived SHIPPING state (display layer, never a hook state): a session whose turn is over (done or idle) but whose work is still
 * on its way out. It owns at least one merge request in flight: an open one with a pipeline running or pending, a green one waiting
 * for approval or the merge, one on the merge train, or a merged one whose master pipeline still runs. A merged MR that waits only
 * on a manual gate (approve:staging / production) does not count: that can wait days, the ship track shows it. A red pipeline on an
 * owned open MR is not shipping (it needs you: the attention queue has it), nor is an MR with conflicts or changes requested. A done
 * session with a background task (the watcher an agent leaves on its pipeline) and an owned open MR counts before the fleet cache
 * knows the pipeline. Pure: the caller hands in the caches it already read.
 */
import { linkKey, openUrgency, type RowLink } from '../gitlab/links.ts';
import type { MergedEntry } from '../gitlab/lot3-cache.ts';
import { blockerText, isActive } from '../gitlab/session.ts';
import type { Mr, Pipeline, PipelineRef } from '../gitlab/types.ts';
import type { SessionState } from '../state/model.ts';

/** In flight, from the least to the most advanced. */
export type ShipStage = 'ci' | 'review' | 'train' | 'master';
const RANK: Record<ShipStage, number> = { ci: 1, review: 2, train: 3, master: 4 };

export interface Shipping {
  stage: ShipStage;
  /** The most advanced MR in flight. */
  key: string;
  iid: number;
  /** "⇡ CI 7/12", "⇡ review", "⇡ train 2", "⇡ master", each with " · bg watcher" when a background task runs. */
  label: string;
  /** The label without the job progress ("⇡ CI · bg watcher"): what the record keeps, since only a change of stage is recorded. */
  short: string;
  /** "!235 CI running 7/12 · bg watcher armed". */
  detail: string;
  /** A background task (the agent's watcher) is armed. */
  bg: boolean;
}

export const SHIP_GLYPH = '⇡';

export interface ShippingInput {
  /** The state the dashboard shows (Session.state) or the hook's (HookRecord.state). */
  state: SessionState;
  /** Session.reason?.kind: a done session with a background task shows as working with reason "background". */
  reasonKind?: string | null;
  workers: number;
  backgroundTasks: number;
  links: RowLink[];
  /** Open MRs of the fleet by linkKey. */
  fleet: ReadonlyMap<string, Mr>;
  /** merged.json by linkKey. */
  merged: ReadonlyMap<string, MergedEntry>;
  /** A project's default-branch pipelines, newest first. */
  master: (project: string) => PipelineRef[] | null | undefined;
  now: number;
}

export const indexFleet = (fleet: readonly Mr[]): Map<string, Mr> => new Map(fleet.map((m) => [linkKey(m.projectPath, m.iid), m] as const));
export const indexMerged = (merged: Record<string, MergedEntry>): Map<string, MergedEntry> => new Map(Object.values(merged).map((m) => [linkKey(m.projectPath, m.iid), m] as const));

/** Is the turn over? Done or idle; a done session with only a background task shows as working (effectiveState) and still counts. Subagents running: no. */
export function turnOver(i: Pick<ShippingInput, 'state' | 'reasonKind' | 'workers' | 'backgroundTasks'>): boolean {
  if (i.workers > 0) return false;
  if (i.state === 'done' || i.state === 'idle') return true;
  return i.state === 'working' && i.reasonKind === 'background' && i.backgroundTasks > 0;
}

const FINISHED = new Set(['success', 'failed', 'canceled']);

/** Pure: finished / total jobs of a pipeline (the latest attempt of each, skipped and unplayed manual ones left out); null when the pipeline lists none. */
export function jobProgress(p: Pipeline | null | undefined): { done: number; total: number } | null {
  if (!p) return null;
  const jobs = p.stages.flatMap((s) => s.jobs).filter((j) => !j.retried && j.status !== 'skipped' && j.status !== 'manual');
  return jobs.length ? { done: jobs.filter((j) => FINISHED.has(j.status)).length, total: jobs.length } : null;
}

/** A ledger link of an MR GitLab no longer lists nor merged.json knows, this recent and made by the session itself, may be an MR the fleet has not seen yet. */
const FRESH_LINK_MS = 6 * 3600_000;

interface Candidate { stage: ShipStage; key: string; iid: number; text: string; progress: string; word: string }

/** One MR's contribution: its stage in flight, 'red' when its pipeline needs you, null when it is not in flight. */
function candidate(l: RowLink, i: ShippingInput): Candidate | 'red' | null {
  const bg = i.backgroundTasks > 0;
  const base = { key: l.key, iid: l.iid };
  const mr = i.fleet.get(l.key);
  if (mr) {
    if (openUrgency(mr).urgency === 'red') return 'red';
    if (mr.conflicts || mr.mergeStatus === 'conflict' || blockerText(mr) === 'changes requested') return null;
    if (mr.train) return { ...base, stage: 'train', text: 'on the merge train #' + mr.train.position, progress: 'train ' + mr.train.position, word: 'train ' + mr.train.position };
    const p = mr.pipeline;
    if (p && isActive(p.status)) {
      const pr = jobProgress(p);
      const run = p.status === 'running' || p.status === 'canceling';
      return { ...base, stage: 'ci', text: 'CI ' + (run ? 'running' : 'pending') + (pr ? ' ' + pr.done + '/' + pr.total : ''), progress: 'CI' + (pr ? ' ' + pr.done + '/' + pr.total : ''), word: 'CI' };
    }
    if (p?.status === 'success' && !mr.draft) return { ...base, stage: 'review', text: 'green, ' + (mr.approved ? 'approved, waiting to merge' : 'waiting for approval'), progress: 'review', word: 'review' };
    // the agent's watcher is armed but the fleet cache has no pipeline for the MR yet
    if (!p && bg) return { ...base, stage: 'ci', text: 'CI starting', progress: 'CI', word: 'CI' };
    return null;
  }
  const m = i.merged.get(l.key);
  if (m && l.urgency === 'merged') {
    const sha = m.commitSha ?? null;
    const mp = sha ? i.master(l.projectPath)?.find((x) => x.sha === sha) ?? null : null;
    return mp && isActive(mp.status) ? { ...base, stage: 'master', text: 'merged, master pipeline running', progress: 'master', word: 'master' } : null;
  }
  if (!m && bg && l.state === 'not in the fleet' && (l.source === 'created' || l.source === 'pushed') && i.now - l.at < FRESH_LINK_MS) {
    return { ...base, stage: 'ci', text: 'CI starting', progress: 'CI', word: 'CI' };
  }
  return null;
}

/** Pure: the session's shipping state, or null (not eligible, nothing in flight, or a red pipeline on one of its MRs). */
export function shippingOf(i: ShippingInput): Shipping | null {
  if (!turnOver(i) || !i.links.length) return null;
  const found: Candidate[] = [];
  for (const l of i.links) {
    const c = candidate(l, i);
    if (c === 'red') return null;
    if (c) found.push(c);
  }
  if (!found.length) return null;
  const best = found.reduce((a, b) => (RANK[b.stage] > RANK[a.stage] ? b : a));
  const bg = i.backgroundTasks > 0;
  const more = found.length - 1;
  return {
    stage: best.stage,
    key: best.key,
    iid: best.iid,
    label: SHIP_GLYPH + ' ' + best.progress + (bg ? ' · bg watcher' : ''),
    short: SHIP_GLYPH + ' ' + best.word + (bg ? ' · bg watcher' : ''),
    detail: '!' + best.iid + ' ' + best.text + (more > 0 ? ' (+' + more + ' more MR' + (more === 1 ? '' : 's') + ')' : '') + (bg ? ' · bg watcher armed' : ''),
    bg,
  };
}
