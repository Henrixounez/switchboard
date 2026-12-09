import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { withFileLock } from '../state/lock.ts';
import { fetchMasterPipelines, fetchPipelineJobs, type Fetched } from './api.ts';
import { fetchConcurrency, mapLimit } from './pool.ts';
import { gitlabDir } from './cache.ts';
import { glabRest, type ApiResult, type GlabDeps } from './glab.ts';
import type { BeyondEntry } from './lot3-cache.ts';
import { parseMasterPipelines, type JobRun } from './parse.ts';
import { buildReleaseLane, FLIGHT_REFRESH_MS, IDLE_REFRESH_MS, refreshReleaseLane, releaseProfile, type ReleaseCache, type ReleaseLane, type ReleaseProfile, type TagLite } from './release.ts';
import type { CiStatus, FleetEvent, Job, PipelineRef } from './types.ts';

/**
 * The watcher's side of the Release lane (lots 2 and 4): for each pinned project with a release profile, the latest
 * default-branch pipeline and the latest tag pipeline with their jobs (the gates, the chain a gate started), and the lane's
 * own reads (refreshReleaseLane). GET only, inside a per-tick read budget, 5 minutes apart when idle and 1 minute while a
 * chain runs. A deploy job that turned green, or a chain job that failed, becomes one event (release-deployed /
 * release-job-failed) that the lot 3 alert path posts. Nothing here plays, retries or cancels a job.
 */

/** GETs the release step may make per watcher tick, all pinned projects together (the fleet's own reads are separate). */
export const RELEASE_READS_PER_TICK = 10;
/** One project's share at most, so a second pinned project is not starved while the first warms up. */
export const RELEASE_READS_PER_PROJECT = 7;
/** A deploy or a failure older than this when first seen is history, not news: no alert. */
export const ANNOUNCE_WINDOW_MS = 30 * 60_000;

export interface PipeSnap {
  id: number;
  iid: number | null;
  status: CiStatus;
  sha: string;
  ref: string;
  webUrl: string;
  createdAt: number | null;
  /** When the pipeline list that gave this status was read. */
  listedAt: number;
  /** REST jobs (retried attempts included); null until read. */
  jobs: Job[] | null;
  jobsAt: number;
  /** The pipeline status the jobs were read under: a change reads them again. */
  jobsStatus: CiStatus | null;
}
/** One default-branch pipeline as the watcher last read its jobs: the job grid's column and the rail's ci cell. */
export interface MasterRun {
  id: number;
  iid: number | null;
  sha: string;
  status: CiStatus;
  createdAt: number | null;
  /** Seconds from the first job start to the last job end, gate and chain left out (created / manual jobs never ran); null before any finished. */
  ciSecs: number | null;
  /** The newest attempt of each job: name, status, seconds, coverage. */
  jobs: Array<{ n: string; s: CiStatus; d: number | null; c?: number }>;
}
/** Default-branch pipelines kept per project for the job grid. */
export const MASTER_RUNS_MAX = 24;

/** Pure: a pipeline's run record from its jobs (latest attempts). */
export function masterRunOf(p: Pick<PipeSnap, 'id' | 'iid' | 'sha' | 'status' | 'createdAt'>, jobs: Job[]): MasterRun {
  const latest = latestJobs(jobs);
  // CI only: a played gate (approve:…) starts the release chain, whose jobs are not the pipeline's CI time
  const gates = latest.filter((j) => /^approve\b/.test(j.name) && j.finishedAt !== null).map((j) => j.finishedAt!);
  const gateAt = gates.length ? Math.min(...gates) : Infinity;
  const ran = latest.filter((j) => j.startedAt !== null && j.finishedAt !== null && j.status !== 'manual' && j.startedAt < gateAt && !/^approve\b/.test(j.name));
  const ciSecs = ran.length ? Math.round((Math.max(...ran.map((j) => j.finishedAt!)) - Math.min(...ran.map((j) => j.startedAt!))) / 1000) : null;
  return { id: p.id, iid: p.iid, sha: p.sha, status: p.status, createdAt: p.createdAt, ciSecs, jobs: latest.map((j) => ({ n: j.name, s: j.status, d: j.duration, ...(typeof j.coverage === 'number' ? { c: j.coverage } : {}) })) };
}

/** Keep a run (replacing an older read of the same pipeline), newest pipeline first, MASTER_RUNS_MAX at most. */
export function keepRun(runs: MasterRun[] | undefined, r: MasterRun): MasterRun[] {
  return [r, ...(runs ?? []).filter((x) => x.id !== r.id)].sort((a, b) => b.id - a.id).slice(0, MASTER_RUNS_MAX);
}

export interface WatchEntry {
  master?: PipeSnap | null;
  tag?: PipeSnap | null;
  tagListedAt?: number;
  /** "deployed:<pipeline id>" / "failed:<job id>" -> when it was announced (kept 7 days). */
  announced?: Record<string, number>;
  /** The default branch's pipelines whose jobs this step read (no extra call), newest first: the job grid and the rail. */
  runs?: MasterRun[];
}
export interface ReleaseState {
  lanes: ReleaseCache;
  watch: Record<string, WatchEntry>;
  /** A lane is incomplete or a chain is in flight: the watcher polls at its active cadence and stays up. */
  busy?: boolean;
  busyAt?: number;
}

export function releaseFile(): string { return join(gitlabDir(), 'release.json'); }
export function readReleaseState(): ReleaseState {
  const s = readJson<ReleaseState>(releaseFile());
  return { lanes: s?.lanes ?? {}, watch: s?.watch ?? {}, ...(s?.busy ? { busy: true, busyAt: s.busyAt } : {}) };
}
export function writeReleaseState(s: ReleaseState): void {
  withFileLock(releaseFile() + '.lock', () => writeJsonAtomic(releaseFile(), s));
}

/** The watcher should keep its active cadence: a chain runs or a lane is still being filled (busy for at most 30 minutes). */
export function releaseBusy(now: number, s: ReleaseState = readReleaseState()): boolean {
  return !!s.busy && now - (s.busyAt ?? 0) < 30 * 60_000;
}

const ACTIVE: ReadonlySet<CiStatus> = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'canceling']);
const APPROVED: ReadonlySet<CiStatus> = new Set(['success', 'running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled']);
const stop = (r: ApiResult) => r.status === 'auth' || r.status === 'rate-limited';

/** The newest pipeline of any tag: the production candidate's (lokki-caisse) or the release that runs (LokkiApp). */
export async function fetchTagPipeline(projectPath: string, deps: GlabDeps) {
  const result = await glabRest('projects/' + encodeURIComponent(projectPath) + '/pipelines?scope=tags&per_page=1', deps);
  return { result, value: result.status === 'ok' ? parseMasterPipelines(result.body) : null };
}

/** The newest attempt of each job name. */
export function latestJobs(jobs: Job[] | null | undefined): Job[] {
  const by = new Map<string, Job>();
  for (const j of jobs ?? []) {
    const o = by.get(j.name);
    if (!o || (o.retried && !j.retried) || (o.retried === j.retried && (j.id ?? 0) > (o.id ?? 0))) by.set(j.name, j);
  }
  return [...by.values()];
}
export const jobNamed = (jobs: Job[] | null | undefined, name: string | undefined): Job | null => (name ? latestJobs(jobs).find((j) => j.name === name) ?? null : null);

/** The gate of a pipeline side: approve:staging on master (lokki-caisse), approve:production on the tag (lokki-caisse), release on master (LokkiApp, production). */
export function gateName(profile: ReleaseProfile, side: 'master' | 'tag', purpose: 'chain' | 'production' = 'chain'): string | undefined {
  if (purpose === 'production') return profile.productionGateOn === side ? profile.productionGate : undefined;
  return side === 'master' ? profile.stagingGate : profile.productionGateOn === 'tag' ? profile.productionGate : undefined;
}

/** Deploy jobs of a side: deploy:…staging on master, deploy:…prod / production on a tag. */
export function deployJobs(jobs: Job[] | null | undefined, side: 'master' | 'tag'): Job[] {
  const re = side === 'master' ? /^deploy:.*staging$/ : /^deploy:.*(prod|production)$/;
  return latestJobs(jobs).filter((j) => re.test(j.name) && !j.allowFailure);
}

const RELEASE_JOB = /^(deploy|promote|release)\b|:(staging|prod|production)$/;

/**
 * Pure: the events one fresh read of a pipeline makes against the previous one. "deployed" once every deploy job of the side
 * is green (staging only for a gated project: an ungated staging deploys on every merge), "failed" once per chain job that
 * failed (a gated pipeline: any job after an approved gate; an ungated one: its release jobs only). Nothing on the very first
 * read of a project, nor for what finished before ANNOUNCE_WINDOW_MS.
 */
export function chainEvents(i: { project: string; profile: ReleaseProfile; side: 'master' | 'tag'; prev: PipeSnap | null | undefined; next: PipeSnap; announced: Record<string, number>; firstRead: boolean; now: number; version: string }): FleetEvent[] {
  const { next, now } = i;
  if (i.firstRead || !next.jobs) return [];
  const out: FleetEvent[] = [];
  const recent = (j: Job) => j.finishedAt !== null && now - j.finishedAt <= ANNOUNCE_WINDOW_MS;
  const env = i.side === 'master' ? 'staging' : 'production';
  const gate = gateName(i.profile, i.side);
  const g = jobNamed(next.jobs, gate);
  const deploys = deployJobs(next.jobs, i.side);
  const wantDeploy = i.side === 'tag' || !!i.profile.stagingGate;
  const dk = 'deployed:' + next.id;
  if (wantDeploy && deploys.length && deploys.every((j) => j.status === 'success') && !(dk in i.announced)) {
    const prevDeploys = i.prev?.id === next.id ? deployJobs(i.prev.jobs, i.side) : null;
    const wasPending = prevDeploys !== null && prevDeploys.length > 0 && prevDeploys.some((j) => j.status !== 'success');
    if (wasPending || deploys.some(recent)) {
      const last = [...deploys].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
      out.push({ id: 'rel-' + next.id + '-deployed', at: now, type: 'release-deployed', mr: '', projectPath: i.project, env, version: i.version, pipelineId: next.id, sha: next.sha, job: last.name, url: last.webUrl ?? next.webUrl });
    }
    i.announced[dk] = now;
  }
  const chainOn = gate ? !!g && APPROVED.has(g.status) : true;
  if (chainOn) {
    for (const j of latestJobs(next.jobs)) {
      if (j.status !== 'failed' || j.allowFailure || j.name === gate || j.id === null) continue;
      if (!gate && !RELEASE_JOB.test(j.name)) continue;
      const fk = 'failed:' + j.id;
      if (fk in i.announced) continue;
      i.announced[fk] = now;
      if (!recent(j)) continue;
      out.push({ id: 'rel-' + j.id + '-failed', at: now, type: 'release-job-failed', mr: '', projectPath: i.project, env, version: i.version, pipelineId: next.id, job: j.name, jobId: j.id, failureReason: j.failureReason, url: j.webUrl ?? next.webUrl });
    }
  }
  return out;
}

const snapOf = (p: PipelineRef, listedAt: number, prev: PipeSnap | null | undefined): PipeSnap => {
  const same = prev?.id === p.id;
  return { id: p.id, iid: p.iid, status: p.status, sha: p.sha, ref: p.ref, webUrl: p.webUrl, createdAt: p.createdAt, listedAt, jobs: same ? prev!.jobs : null, jobsAt: same ? prev!.jobsAt : 0, jobsStatus: same ? prev!.jobsStatus : null };
};
const needJobs = (s: PipeSnap, now: number) => !s.jobs || s.jobsStatus !== s.status || (ACTIVE.has(s.status) && now - s.jobsAt >= FLIGHT_REFRESH_MS);

/** The lane as the dashboard draws it, from the state the watcher saved. */
export function laneFrom(project: string, s: ReleaseState, beyond: BeyondEntry | null | undefined, now: number, profiles?: Record<string, ReleaseProfile | null>): ReleaseLane | null {
  const w = s.watch[project] ?? {};
  const top = beyond?.master?.pipelines[0] ?? null;
  // the fresher of the two reads of the default branch's head pipeline: the watcher's own, or lot 3's list
  const m = w.master && (!top || top.id === w.master.id || w.master.listedAt >= (beyond?.master?.fetchedAt ?? 0)) ? w.master : null;
  return buildReleaseLane({
    project, data: s.lanes[project] ?? null, now, profiles,
    master: m ? { status: top?.id === m.id && (beyond?.master?.fetchedAt ?? 0) > m.listedAt ? top.status : m.status, jobs: m.jobs ?? [], sha: m.sha } : top ? { status: top.status, jobs: [] } : null,
    masterSha: m?.sha ?? top?.sha ?? null,
    tag: w.tag ? { status: w.tag.status, jobs: w.tag.jobs ?? [], ref: w.tag.ref, sha: w.tag.sha } : null,
    jobHistory: beyond?.jobHistory?.runs ?? null,
  });
}

/** The version a pipeline delivers: its tag, else a tag on its commit, else "master <sha>". */
export function versionOf(side: 'master' | 'tag', p: PipeSnap, tags: TagLite[]): string {
  if (side === 'tag') return p.ref;
  return tags.find((t) => t.sha === p.sha)?.name ?? p.ref + ' ' + p.sha.slice(0, 8);
}

export interface ReleaseTickResult { reads: string[]; events: FleetEvent[]; stopped: ApiResult | null }

/**
 * One watcher tick of the release step. `beyond` is lot 3's cache (the default branch's pipelines and the job history).
 * Projects whose lane is oldest go first. Saves the state and returns the reads made, the events, the first auth / rate-limit answer.
 */
export async function releaseTick(o: { glab: GlabDeps; now: number; pinned: string[]; beyond: Record<string, BeyondEntry>; maxReads?: number; profiles?: Record<string, ReleaseProfile | null> }): Promise<ReleaseTickResult> {
  const { glab, now } = o;
  const st = readReleaseState();
  const reads: string[] = [];
  const events: FleetEvent[] = [];
  let left = o.maxReads ?? RELEASE_READS_PER_TICK;
  let stopped: ApiResult | null = null;
  let busy = false;
  let flight = false;
  const list = o.pinned.filter((p) => releaseProfile(p, o.profiles)).sort((a, b) => (st.lanes[a]?.fetchedAt ?? 0) - (st.lanes[b]?.fetchedAt ?? 0));
  for (const pp of list) {
    if (stopped) break;
    const profile = releaseProfile(pp, o.profiles)!;
    const firstRead = !(pp in st.watch);
    const w: WatchEntry = (st.watch[pp] ??= {});
    const announced = (w.announced ??= {});
    for (const [k, at] of Object.entries(announced)) if (now - at > 7 * 86_400_000) delete announced[k];
    const before = laneFrom(pp, st, o.beyond[pp], now, o.profiles);
    const inFlight = !!before?.chainInFlight.some((j) => j.status !== 'failed');
    let share = Math.min(left, RELEASE_READS_PER_PROJECT);
    const spend = (label: string): boolean => {
      if (share <= 0) return false;
      share--;
      left--;
      reads.push(pp + ' ' + label);
      return true;
    };
    const tags = st.lanes[pp]?.tags ?? [];
    const readJobs = async (side: 'master' | 'tag', next: PipeSnap, prev: PipeSnap | null | undefined): Promise<void> => {
      if (needJobs(next, now) && spend(side + '-jobs')) {
        const r = await fetchPipelineJobs(pp, next.id, glab);
        if (r.value) {
          next.jobs = r.value; next.jobsAt = now; next.jobsStatus = next.status;
          if (side === 'master') w.runs = keepRun(w.runs, masterRunOf(next, r.value));
        }
        else if (stop(r.result)) { stopped = r.result; return; }
      }
      events.push(...chainEvents({ project: pp, profile, side, prev, next, announced, firstRead, now, version: versionOf(side, next, tags) }));
    };

    if (share >= 4 && fetchConcurrency() > 1) {
      // The default branch's chain (list, jobs) and the tag's chain (list, jobs) do not depend on each other, and the four reads fit in this
      // project's share: read them side by side, then apply in the order of the sequential run below (read labels, state, events).
      // (A smaller share, or a concurrency of 1, keeps the sequential path below, where each read spends from the share in turn.)
      const lot3 = o.beyond[pp]?.master;
      const doMasterList = inFlight && now - Math.max(w.master?.listedAt ?? 0, lot3?.fetchedAt ?? 0) >= FLIGHT_REFRESH_MS;
      const tagFlight = !!before?.chainInFlight.some((j) => j.pipeline === 'tag' && j.status !== 'failed');
      const doTag = now - (w.tagListedAt ?? 0) >= (tagFlight || inFlight ? FLIGHT_REFRESH_MS : IDLE_REFRESH_MS);
      let halted = false;
      const readMaster = async () => {
        const list = doMasterList ? await fetchMasterPipelines(pp, glab, profile.defaultBranch) : null;
        const listStop = list && !list.value && stop(list.result) ? list.result : null;
        if (listStop) { halted = true; return { list, top: null, jobs: null, stop: listStop }; }
        let top: PipeSnap | null = list?.value?.[0] ? snapOf(list.value[0], now, w.master) : null;
        if (!top && lot3?.ref === profile.defaultBranch && lot3.pipelines[0]) {
          const p = lot3.pipelines[0];
          top = w.master && w.master.id === p.id && w.master.listedAt > lot3.fetchedAt ? { ...w.master } : snapOf(p, lot3.fetchedAt, w.master);
        }
        const jobs = top && needJobs(top, now) ? await fetchPipelineJobs(pp, top.id, glab) : null;
        const jobsStop = jobs && !jobs.value && stop(jobs.result) ? jobs.result : null;
        if (jobsStop) halted = true;
        return { list, top, jobs, stop: jobsStop };
      };
      const readTag = async () => {
        if (!doTag) return null;
        const list = await fetchTagPipeline(pp, glab);
        const t = list.value?.[0] ? snapOf(list.value[0], now, w.tag) : null;
        const jobs = t && needJobs(t, now) && !halted ? await fetchPipelineJobs(pp, t.id, glab) : null;
        return { list, t, jobs };
      };
      let m = null as unknown as Awaited<ReturnType<typeof readMaster>>;
      let tg = null as Awaited<ReturnType<typeof readTag>>;
      await mapLimit([0, 1], fetchConcurrency(), async (i) => { if (i === 0) m = await readMaster(); else tg = await readTag(); }, () => halted);
      const settle = (side: 'master' | 'tag', next: PipeSnap, prev: PipeSnap | null | undefined, r: Fetched<Job[]> | null): void => {
        if (r) spend(side + '-jobs');
        if (r?.value) {
          next.jobs = r.value; next.jobsAt = now; next.jobsStatus = next.status;
          if (side === 'master') w.runs = keepRun(w.runs, masterRunOf(next, r.value));
        } else if (r && stop(r.result)) { stopped = r.result; return; }
        events.push(...chainEvents({ project: pp, profile, side, prev, next, announced, firstRead, now, version: versionOf(side, next, tags) }));
      };
      if (doMasterList) spend('master-pipelines');
      if (m.stop && !m.top) { stopped = m.stop; break; }
      if (m.top) {
        settle('master', m.top, w.master, m.jobs);
        w.master = m.top;
      }
      if (stopped) break;
      if (doTag && tg) {
        spend('tag-pipeline');
        if (tg.list.value) {
          w.tagListedAt = now;
          if (tg.t) settle('tag', tg.t, w.tag, tg.jobs);
          w.tag = tg.t;
        } else if (stop(tg.list.result)) { stopped = tg.list.result; break; }
      }
      if (stopped) break;
    } else {
      // 1. the default branch's head pipeline: lot 3 lists it every 5 minutes; while a chain runs, every minute here
      const lot3 = o.beyond[pp]?.master;
      let top: PipeSnap | null = null;
      if (inFlight && now - Math.max(w.master?.listedAt ?? 0, lot3?.fetchedAt ?? 0) >= FLIGHT_REFRESH_MS && spend('master-pipelines')) {
        const r = await fetchMasterPipelines(pp, glab, profile.defaultBranch);
        if (r.value?.[0]) top = snapOf(r.value[0], now, w.master);
        else if (!r.value && stop(r.result)) { stopped = r.result; break; }
      }
      if (!top && lot3?.ref === profile.defaultBranch && lot3.pipelines[0]) {
        const p = lot3.pipelines[0];
        top = w.master && w.master.id === p.id && w.master.listedAt > lot3.fetchedAt ? { ...w.master } : snapOf(p, lot3.fetchedAt, w.master);
      }
      if (top) {
        await readJobs('master', top, w.master);
        w.master = top;
      }
      if (stopped) break;

      // 2. the newest tag pipeline: every refresh, every minute while its chain runs
      const tagFlight = !!before?.chainInFlight.some((j) => j.pipeline === 'tag' && j.status !== 'failed');
      if (now - (w.tagListedAt ?? 0) >= (tagFlight || inFlight ? FLIGHT_REFRESH_MS : IDLE_REFRESH_MS) && spend('tag-pipeline')) {
        const r = await fetchTagPipeline(pp, glab);
        if (r.value) {
          w.tagListedAt = now;
          const t = r.value[0] ? snapOf(r.value[0], now, w.tag) : null;
          if (t) await readJobs('tag', t, w.tag);
          w.tag = t;
        } else if (stop(r.result)) { stopped = r.result; break; }
      }
      if (stopped) break;

    }

    // 3. the lane: positions, what is not on staging / production, their MRs
    // no read left for it this tick: leave its lane's age alone, so it goes first next tick
    if (share <= 0) { busy = true; continue; }
    const rr = await refreshReleaseLane(pp, glab, now, st.lanes, { inFlight, maxReads: share, profiles: o.profiles });
    for (const r of rr.reads) { reads.push(pp + ' ' + r); left--; }
    const after = laneFrom(pp, st, o.beyond[pp], now, o.profiles);
    if (rr.data && !rr.data.complete) busy = true;
    if (after?.chainInFlight.some((j) => j.status !== 'failed')) flight = true;
  }
  // a chain in flight keeps the watcher busy for as long as it runs; an unfinished lane for at most 30 minutes
  if (flight) { st.busy = true; st.busyAt = now; }
  else if (busy) { st.busyAt = st.busy && st.busyAt ? st.busyAt : now; st.busy = true; }
  else { delete st.busy; delete st.busyAt; }
  writeReleaseState(st);
  return { reads, events, stopped };
}

export type { JobRun };
