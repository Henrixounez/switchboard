/**
 * The release lane's pipeline as stage columns (owner request 2026-11-30: the default-branch line's detail gets the same columns the
 * MR detail has). Pure: which pipeline the lane shows, that pipeline as the Pipeline the graph code (glgraph.ts) draws, and what the
 * reducer needs of its job cells (log pane refs, urls, the failed jobs r may offer to retry). No call of its own: the jobs are the
 * REST jobs the release watcher already read for its master / tag pipeline (PipeSnap.jobs), the needs the one GraphQL read the
 * watcher makes per such pipeline (needs/<pipeline id>.json).
 */
import { markSuperseded } from '../gitlab/rules.ts';
import type { PipeSnap } from '../gitlab/release-watch.ts';
import type { ReleaseLane } from '../gitlab/release.ts';
import type { RetryTarget } from '../gitlab/retry.ts';
import type { Job, Pipeline, PipelineNeeds, Stage } from '../gitlab/types.ts';
import type { GraphInput } from './glgraph.ts';
import type { JobRef } from './gltab.ts';
import { masterVerdict } from './rail.ts';
import type { MasterRun } from '../gitlab/release-watch.ts';

/** The slice of a LaneView this file reads (lane.ts passes the whole view). */
export interface LanePipeSource {
  project: string;
  lane: ReleaseLane;
  master: PipeSnap | null;
  tag: PipeSnap | null;
  /** needs/<pipeline id>.json of the master and tag pipelines the watcher read, by pipeline id. */
  needs?: Record<number, PipelineNeeds>;
  runs?: MasterRun[];
}

/** The pipeline the lane draws as columns. inFlight: a release chain runs on it (or ended red lately). */
export interface LanePipe { side: 'master' | 'tag'; snap: PipeSnap; pipeline: Pipeline; inFlight: boolean }

const stageStatus = (jobs: Job[]): Stage['status'] => {
  const live = jobs.filter((j) => !j.retried);
  if (live.some((j) => j.status === 'failed' && !j.allowFailure)) return 'failed';
  if (live.some((j) => j.status === 'running')) return 'running';
  return live.every((j) => j.status === 'success' || j.status === 'skipped') ? 'success' : 'pending';
};

/**
 * A watcher pipeline read as the Pipeline the columns draw: the jobs grouped by stage. REST does not list stages: they come in the
 * order their first job was created (ids grow stage by stage), or in the order of the cached needs when those are held. null when
 * the jobs were not read yet.
 */
export function snapPipeline(snap: PipeSnap, needs?: PipelineNeeds | null): Pipeline | null {
  if (!snap.jobs?.length) return null;
  const jobs = markSuperseded(snap.jobs); // every attempt stays: the live ones draw, the superseded ones are the retry history
  const by = new Map<string, Job[]>();
  for (const j of [...jobs].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) by.set(j.stage, [...(by.get(j.stage) ?? []), j]);
  let stages: Stage[] = [...by].map(([name, js]) => ({ name, status: stageStatus(js), jobs: js }));
  if (needs && needs.pipelineId === snap.id && needs.stages.length) {
    const at = (s: Stage) => { const i = needs.stages.indexOf(s.name); return i < 0 ? Infinity : i; };
    stages = stages.map((s, i) => ({ s, i })).sort((a, b) => at(a.s) - at(b.s) || a.i - b.i).map((x) => x.s);
  }
  const live = jobs.filter((j) => !j.retried);
  const started = live.flatMap((j) => (j.startedAt !== null ? [j.startedAt] : []));
  const ended = live.flatMap((j) => (j.finishedAt !== null ? [j.finishedAt] : []));
  const active = !['success', 'failed', 'canceled', 'skipped', 'manual'].includes(snap.status);
  return {
    id: snap.id, iid: snap.iid, status: snap.status, sha: snap.sha, createdAt: snap.createdAt,
    startedAt: started.length ? Math.min(...started) : snap.createdAt, finishedAt: active || !ended.length ? null : Math.max(...ended),
    duration: null, queuedDuration: null, stages, downstream: [],
  };
}

/**
 * The pipeline that matters for a lane: the one a release chain runs on (a running chain before a failed one; on both sides the
 * tag, production being the last step), else the failed release's pipeline, else the latest default-branch pipeline. A side whose
 * jobs were not read yet falls back to the other. null when no pipeline of the lane has its jobs.
 */
export function lanePipeline(v: LanePipeSource): LanePipe | null {
  const chain = v.lane.chainInFlight;
  const live = chain.filter((j) => j.status !== 'failed');
  const pick = (xs: typeof chain) => (xs.some((j) => j.pipeline === 'tag') ? 'tag' : 'master') as 'master' | 'tag';
  const want: 'master' | 'tag' = live.length ? pick(live) : chain.length ? pick(chain) : v.lane.failedRelease ? v.lane.failedRelease.pipeline : 'master';
  const inFlight = chain.length > 0 || !!v.lane.failedRelease;
  for (const side of [want, want === 'master' ? 'tag' : 'master'] as const) {
    const snap = side === 'master' ? v.master : v.tag;
    const pipeline = snap ? snapPipeline(snap, v.needs?.[snap.id]) : null;
    if (snap && pipeline) return { side, snap, pipeline, inFlight: inFlight && side === want };
  }
  return null;
}

/** What the columns draw for a lane. The shard keys of UiState.glOpen start with "lane:<project>". */
export const laneGraphKey = (project: string): string => 'lane:' + project;
export function laneGraphInput(v: LanePipeSource, lp: LanePipe): GraphInput {
  return { key: laneGraphKey(v.project), projectPath: v.project, pipeline: lp.pipeline, needs: v.needs?.[lp.snap.id] ?? null };
}

/** The job cells' log refs ("job:<name>"), urls and the failed jobs r may offer to retry (its guards stay in retry.ts and retry-key.ts). */
export function laneGraphRefs(v: LanePipeSource, lp: LanePipe): { jobs: Record<string, JobRef>; urls: Record<string, string>; retry: Record<string, { target: RetryTarget; verdict: string }>; live: Job[] } {
  const jobs: Record<string, JobRef> = {};
  const urls: Record<string, string> = {};
  const retry: Record<string, { target: RetryTarget; verdict: string }> = {};
  const all = lp.pipeline.stages.flatMap((s) => s.jobs);
  const live = all.filter((j) => !j.retried);
  for (const j of live) {
    const key = 'job:' + j.name;
    const tries = all.filter((x) => x.name === j.name).length;
    jobs[key] = { id: j.id, projectPath: v.project, name: j.name, status: j.status, ...(tries > 1 ? { attempt: 'attempt ' + tries } : {}) };
    if (j.webUrl) urls[key] = j.webUrl;
    if (j.status === 'failed') {
      retry[key] = {
        target: { projectPath: v.project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual },
        verdict: lp.side === 'master' ? masterVerdict(j.name, v.runs, lp.snap.id) : 'new failure',
      };
    }
  }
  return { jobs, urls, retry, live };
}
