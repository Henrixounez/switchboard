import type { GlabDeps } from './glab.ts';
import type { Fetched } from './api.ts';
import { jobProgress, PROGRESS_MIN_SAMPLES } from './graph.ts';
import { latestAttempts } from './rules.ts';
import type { JobRun } from './parse.ts';
import type { CiStatus, Job } from './types.ts';
import { gitopsTarget, releaseProfile, type ReleaseProfile } from './release-profile.ts';
import {
  commitTitle, fetchCommitMr, fetchCommits, fetchCompare, fetchGitopsTag, fetchLatestDeployment, fetchTags, firstParentLine, mrIidOf, resolvePosition, semver, semverCmp,
  type CommitLite, type TagLite,
} from './release-read.ts';

export * from './release-profile.ts';
export * from './release-yaml.ts';
export * from './release-read.ts';

/**
 * The Release lane's data layer: where master, staging and production sit, what ships next, and the chain a manual gate
 * started. GET only. Nothing plays, retries or cancels a job: the lane shows, `o` opens the job page, `y` copies the command.
 */

/** Idle: at most one refresh every 5 minutes. A chain in flight: every minute. */
export const IDLE_REFRESH_MS = 5 * 60_000;
export const FLIGHT_REFRESH_MS = 60_000;
/** Commit lookups by API per refresh (a commit whose message carries no "See merge request" trailer and no "(!N)" suffix). */
export const DEFAULT_MAX_MR_READS = 6;
/** A list longer than this is cut: the lane is a glance, not a changelog. */
export const MAX_LANE_COMMITS = 100;

export interface ReleasePosition {
  /** Full sha, null until resolved. */
  sha: string | null;
  /** What the source said: a short sha or a tag (gitops), the deployment's ref (deployments). */
  ref: string | null;
  tag?: string;
  /** Deployment time (deployments only: a gitops file does not say when). */
  at?: number;
}
export interface LaneCommit { sha: string; title: string; mrIid?: number }
/** A commit of the release rail: the default branch's newest first-parent commits, with when it was committed. */
export interface RailCommit extends LaneCommit { at: number | null }
/** Commits the rail keeps (from the commits page the lane reads anyway: no extra call). */
export const RAIL_MAX = 15;

/** What a refresh read and derived, per project. Plain JSON: the caller may persist it. */
export interface ReleaseData {
  project: string;
  fetchedAt: number;
  /** false: the per-tick budget stopped the refresh, the next tick continues. */
  complete: boolean;
  /** Epoch ms before which no call is made (rate limit). */
  holdUntil: number | null;
  masterSha: string | null;
  staging: ReleasePosition | null;
  production: ReleasePosition | null;
  /** Commits on the default branch and not on staging, newest first. null: could not be worked out. */
  notOnStaging: LaneCommit[] | null;
  candidate: { tag: string | null; sha: string; notOnProduction: LaneCommit[] | null } | null;
  tags: TagLite[];
  /** commit sha -> MR iid (null: looked up, none). Only the shas currently listed are kept. */
  mrBySha: Record<string, number | null>;
  errors: string[];
  /** The release rail: the default branch's newest first-parent commits (RAIL_MAX), from the commits read. Absent in older caches. */
  rail?: RailCommit[];
}
export type ReleaseCache = Record<string, ReleaseData>;

export interface RefreshOpts {
  /** A release chain is running: refresh every minute instead of every 5. */
  inFlight?: boolean;
  /** Ignore the age (the user pressed a key). A rate-limit hold still applies. */
  force?: boolean;
  /** Calls this refresh may make: the caller's share of the per-tick budget. */
  maxReads?: number;
  maxMrReads?: number;
  profiles?: Record<string, ReleaseProfile | null>;
}
export interface RefreshResult {
  /** One label per GET made, so the caller counts them against its per-tick budget. */
  reads: string[];
  data: ReleaseData | null;
  skipped: 'no-profile' | 'fresh' | 'held' | null;
  budgetHit: boolean;
}

const emptyData = (project: string): ReleaseData => ({
  project, fetchedAt: 0, complete: false, holdUntil: null, masterSha: null, staging: null, production: null,
  notOnStaging: null, candidate: null, tags: [], mrBySha: {}, errors: [],
});

const lane = (c: CommitLite, mr: number | null | undefined): LaneCommit => (mr == null ? { sha: c.sha, title: commitTitle(c) } : { sha: c.sha, title: commitTitle(c), mrIid: mr });

/**
 * Refresh one project's release data into the cache (at most every 5 min idle, every minute while a chain is in flight)
 * and return the reads it made. Typical cost: lokki-caisse 4 (gitops x2, commits, tags), LokkiApp 3 (deployments x2, commits),
 * plus a deeper commit page or a compare only when a position is further back than the 30 newest commits, plus at most
 * maxMrReads commit lookups. The order is the order of importance: positions, then commits, then the rest; a budget that runs out
 * leaves the refresh incomplete and the next tick carries on.
 */
export async function refreshReleaseLane(project: string, glab: GlabDeps, now: number, cache: ReleaseCache, opts: RefreshOpts = {}): Promise<RefreshResult> {
  const deps: GlabDeps = { ...glab, now: () => now }; // a Retry-After is counted from the caller's clock
  const profile = releaseProfile(project, opts.profiles);
  if (!profile) return { reads: [], data: null, skipped: 'no-profile', budgetHit: false };
  const prev = cache[project] ?? null;
  if (prev?.holdUntil != null && prev.holdUntil > now) return { reads: [], data: prev, skipped: 'held', budgetHit: false };
  const every = opts.inFlight ? FLIGHT_REFRESH_MS : IDLE_REFRESH_MS;
  if (!opts.force && prev?.complete && now - prev.fetchedAt < every) return { reads: [], data: prev, skipped: 'fresh', budgetHit: false };

  const reads: string[] = [];
  const errors: string[] = [];
  const max = opts.maxReads ?? Infinity;
  let budgetHit = false;
  let hold: number | null = null;
  const d: ReleaseData = { ...(prev ?? emptyData(project)), holdUntil: null, errors: [] };

  /** Counts a read and says whether it may go ahead. */
  const spend = (label: string): boolean => {
    if (hold !== null) return false;
    if (reads.length >= max) { budgetHit = true; return false; }
    reads.push(label);
    return true;
  };
  const get = async <T>(label: string, fn: () => Promise<Fetched<T>>): Promise<{ ok: boolean; value: T | null }> => {
    if (!spend(label)) return { ok: false, value: null };
    const f = await fn();
    if (f.result.status !== 'ok') {
      errors.push(label + ': ' + f.result.status + (f.result.error ? ' (' + f.result.error.slice(0, 80) + ')' : ''));
      if (f.result.status === 'rate-limited') hold = f.result.holdUntil ?? now + 60_000;
      else if (f.result.holdUntil) hold = f.result.holdUntil;
      return { ok: false, value: null };
    }
    return { ok: true, value: f.value };
  };

  // 1. positions: the point of the lane
  const readPosition = async (side: 'staging' | 'production'): Promise<void> => {
    const t = profile[side];
    if (t.kind === 'gitops') {
      const g = gitopsTarget(profile, side);
      if (!g) { errors.push(side + ': gitops target without a project'); return; }
      const r = await get(side === 'staging' ? 'gitops:staging' : 'gitops:production', () => fetchGitopsTag(g.project, g.file, g.ref, g.key, deps));
      if (!r.ok) return;
      const old = d[side];
      d[side] = r.value === null ? null : { ref: r.value, sha: old?.ref === r.value ? old.sha : null };
    } else {
      const r = await get('deployments:' + side, () => fetchLatestDeployment(project, t.environment, deps));
      if (!r.ok) return;
      d[side] = r.value === null ? null : { sha: r.value.sha, ref: r.value.ref || null, at: r.value.createdAt ?? undefined, ...(/^v\d/.test(r.value.ref) ? { tag: r.value.ref } : {}) };
    }
  };
  await readPosition('staging');
  await readPosition('production');

  // 2. the default branch's newest commits (the head, and the free way to cut "not on staging")
  const commitsR = await get('commits', () => fetchCommits(project, profile.defaultBranch, deps));
  const commits = commitsR.value ?? [];
  if (commitsR.ok) d.masterSha = commits[0]?.sha ?? null;

  // 3. tags (the candidate is a tag; a position may be one)
  const needTags = profile.candidate === 'tag' || [d.staging, d.production].some((p) => p?.sha === null && p.ref && /^v\d/.test(p.ref));
  if (needTags) {
    const r = await get('tags', () => fetchTags(project, deps));
    if (r.ok && r.value) d.tags = r.value;
  }

  // 4. refs -> full shas, from what is already read
  for (const side of ['staging', 'production'] as const) {
    const p = d[side];
    if (!p) continue;
    if (p.sha === null && p.ref) {
      const r = await resolvePosition(p.ref, { projectPath: project, deps, tags: d.tags, commits, read: spend });
      p.sha = r.sha;
      if (r.tag) p.tag = r.tag;
    }
    if (p.sha && !p.tag) { const t = d.tags.find((x) => x.sha === p.sha); if (t) p.tag = t.name; }
  }

  // 5. what is between two commits: the list in hand, a deeper page, then compare as the last resort
  let deep: CommitLite[] | null = null;
  const between = async (head: string, base: string): Promise<CommitLite[] | null> => {
    if (head === base) return [];
    const a = firstParentLine(commits, head, base);
    if (a.found) return a.commits;
    if (deep === null) deep = (await get('commits:deep', () => fetchCommits(project, profile.defaultBranch, deps, 100))).value ?? [];
    const b = firstParentLine(deep, head, base);
    if (b.found) return b.commits;
    return (await get('compare:' + base.slice(0, 8) + '..' + head.slice(0, 8), () => fetchCompare(project, base, head, deps))).value;
  };
  let notOnStaging: CommitLite[] | null = null;
  let notOnProd: CommitLite[] | null = null;
  if (commitsR.ok && d.masterSha !== null && d.staging?.sha != null) notOnStaging = await between(d.masterSha, d.staging.sha);

  // 6. the production candidate
  let cand: { tag: string | null; sha: string } | null = null;
  const prod = d.production;
  if (profile.candidate === 'tag') {
    const pt = prod?.tag ?? null;
    if (pt && semver(pt)) {
      const best = d.tags.filter((t) => semver(t.name) && semverCmp(t.name, pt) > 0).sort((x, y) => semverCmp(y.name, x.name))[0];
      if (best) cand = { tag: best.name, sha: best.sha };
    }
  } else if (d.staging?.sha && prod?.sha && d.staging.sha !== prod.sha) {
    cand = { tag: null, sha: d.staging.sha };
  }
  if (commitsR.ok && cand && prod?.sha) notOnProd = await between(cand.sha, prod.sha);

  // 7. MR of each listed commit: trailer or title (no call), the cache, then a budgeted lookup
  const listed = [...(notOnStaging ?? []), ...(notOnProd ?? [])].slice(0, MAX_LANE_COMMITS * 2);
  const mr: Record<string, number | null> = {};
  let mrReads = 0;
  for (const c of listed) {
    if (c.sha in mr) continue;
    const free = mrIidOf(c);
    if (free !== null) { mr[c.sha] = free; continue; }
    if (c.sha in d.mrBySha) { mr[c.sha] = d.mrBySha[c.sha]; continue; }
    if (mrReads >= (opts.maxMrReads ?? DEFAULT_MAX_MR_READS)) continue;
    mrReads++;
    const r = await get('mr:' + c.sha.slice(0, 8), () => fetchCommitMr(project, c.sha, deps, profile.defaultBranch));
    if (r.ok) mr[c.sha] = r.value?.iid ?? null;
    else if (budgetHit || hold !== null) break;
  }
  // a list that could not be worked out because a read failed or the budget ran out keeps its previous value; one that has no basis (no staging position) is unknown
  const incomplete = budgetHit || hold !== null || errors.length > 0;
  const prevCand = prev?.candidate && cand && prev.candidate.sha === cand.sha ? prev.candidate.notOnProduction : null;
  d.mrBySha = { ...(incomplete ? d.mrBySha : {}), ...mr };
  d.notOnStaging = notOnStaging !== null ? notOnStaging.slice(0, MAX_LANE_COMMITS).map((c) => lane(c, mr[c.sha])) : incomplete ? prev?.notOnStaging ?? null : null;
  d.candidate = cand ? { ...cand, notOnProduction: notOnProd !== null ? notOnProd.slice(0, MAX_LANE_COMMITS).map((c) => lane(c, mr[c.sha])) : incomplete ? prevCand : null } : null;

  // the rail: the head's first-parent line from the page in hand; an MR from the message / title, else what step 7 or the cache knows
  if (commitsR.ok && d.masterSha) {
    d.rail = firstParentLine(commits, d.masterSha).commits.slice(0, RAIL_MAX).map((c) => {
      const iid = mrIidOf(c) ?? mr[c.sha] ?? d.mrBySha[c.sha] ?? null;
      return { sha: c.sha, title: commitTitle(c), at: c.at, ...(iid !== null ? { mrIid: iid } : {}) };
    });
  }

  d.errors = errors;
  d.holdUntil = hold;
  d.complete = !budgetHit && hold === null; // a rate-limited refresh is retried as soon as the hold ends
  d.fetchedAt = now;
  cache[project] = d;
  return { reads, data: d, skipped: null, budgetHit };
}

// ---------------------------------------------------------------------------------------------------------------------

export interface LaneGate { job: string; status: CiStatus }
export interface ChainJob {
  pipeline: 'master' | 'tag';
  job: string;
  status: CiStatus;
  startedAt: number | null;
  /** Seconds the finished (failed) job ran. */
  duration?: number;
  /** Seconds since it started (running only). */
  elapsed: number | null;
  /** Median seconds of its green runs (jobHistory); null under PROGRESS_MIN_SAMPLES runs. */
  median: number | null;
  /** Seconds to go: median minus elapsed for a running job (never below 0), the whole median for one still waiting. null without a median. */
  etaSecs: number | null;
  webUrl: string | null;
}
export interface ReleaseLane {
  project: string;
  fetchedAt: number | null;
  /** The refresh stopped on its budget: some figures are older. */
  complete: boolean;
  errors: string[];
  /** The default branch moved since the lists were worked out: refresh. */
  stale: boolean;
  master: { sha: string | null; pipelineStatus: CiStatus | null; gate: LaneGate | null };
  staging: { sha: string | null; tag?: string; at?: number };
  production: { sha: string | null; tag?: string; at?: number };
  notOnStaging: LaneCommit[];
  notOnStagingKnown: boolean;
  candidate: { tag: string | null; sha: string; notOnProduction: LaneCommit[]; known: boolean; gate: LaneGate | null } | null;
  chainInFlight: ChainJob[];
  /**
   * A chain that finished red more than FLIGHT_FRESH_MS ago on a version that is not the one deployed: no longer "in flight",
   * still a failed release. null: none (a failure that was retried green, or a deployed tag, is not one).
   */
  failedRelease?: FailedRelease | null;
}
export interface FailedRelease {
  pipeline: 'master' | 'tag';
  /** The tag the pipeline ships (null on master). */
  version: string | null;
  /** Latest-attempt failed jobs, oldest failure first. */
  jobs: string[];
  /** When the last of them ended. */
  at: number | null;
}
/** A finished chain stays in "in flight" (its failure is news) for this long. */
export const FLIGHT_FRESH_MS = 30 * 60_000;

export interface PipelineInput {
  status: CiStatus;
  jobs: Job[];
  /** The ref (a tag pipeline: the version) and the commit it ships: when production / staging already sit there, a failed attempt was retried green. */
  ref?: string;
  sha?: string;
}
export interface LaneInputs {
  project: string;
  data: ReleaseData | null;
  /** The default branch's latest pipeline with its jobs (REST, retried attempts allowed). */
  master?: PipelineInput | null;
  /** The head sha of that pipeline or of the branch, fresher than data.masterSha. */
  masterSha?: string | null;
  /** The latest tag pipeline (the production candidate's), when there is one. */
  tag?: PipelineInput | null;
  /** beyond.json jobHistory: recent green runs, for the ETA. */
  jobHistory?: JobRun[] | null;
  now: number;
  profiles?: Record<string, ReleaseProfile | null>;
}

const APPROVED: ReadonlySet<CiStatus> = new Set(['success', 'running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled']);
const TERMINAL: ReadonlySet<CiStatus> = new Set(['success', 'failed', 'canceled', 'skipped']);
const ACTIVE: ReadonlySet<CiStatus> = new Set(['running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled', 'canceling']);

/** The latest attempt of a named job. */
const latest = (jobs: Job[], name: string): Job | null => latestAttempts(jobs).find((j) => j.name === name) ?? jobs.find((j) => j.name === name) ?? null;
const gateOf = (jobs: Job[] | undefined, name: string | undefined): LaneGate | null => {
  const j = jobs && name ? latest(jobs, name) : null;
  return j ? { job: j.name, status: j.status } : null;
};

function medianOf(xs: number[]): number | null {
  if (xs.length < PROGRESS_MIN_SAMPLES) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * The jobs of a pipeline that run because a gate was approved, and are not done: running or waiting, or failed for good.
 * No gate named (the stage is not gated), or the gate approved: the chain runs. The gate still manual: nothing is in flight,
 * the pipeline is blocked, which is healthy.
 */
function chainOf(which: 'master' | 'tag', p: PipelineInput | null | undefined, gateName: string | undefined, history: JobRun[] | null | undefined, now: number, deployed = false): { chain: ChainJob[]; failedRelease: FailedRelease | null } {
  const none = { chain: [] as ChainJob[], failedRelease: null };
  if (!p) return none;
  if (gateName) {
    const g = latest(p.jobs, gateName);
    if (!g || !APPROVED.has(g.status)) return none;
  }
  const out: ChainJob[] = [];
  // REST lists every attempt of a job: only the newest of a name counts (a failed attempt that was retried is not a failure)
  const jobs = latestAttempts(p.jobs);
  // a finished pipeline is in flight only for FLIGHT_FRESH_MS: after that a failure is a failed release, not a running one
  const endedAt = TERMINAL.has(p.status) ? jobs.reduce<number | null>((m, j) => (j.finishedAt !== null && (m === null || j.finishedAt > m) ? j.finishedAt : m), null) : null;
  const stale = endedAt !== null && now - endedAt > FLIGHT_FRESH_MS;
  const old: Job[] = [];
  for (const j of jobs) {
    if (j.name === gateName) continue;
    const running = ACTIVE.has(j.status);
    const waiting = j.status === 'created' && !TERMINAL.has(p.status);
    const failed = j.status === 'failed' && !j.allowFailure;
    if (!running && !failed && !(waiting && !j.allowFailure)) continue;
    // the version is already deployed: the failed attempt was retried and the retry went through
    if (failed && deployed) continue;
    if (failed && stale) { old.push(j); continue; }
    const prog = jobProgress(j, history, now);
    const med = prog.median ?? medianOf((history ?? []).filter((r) => r.name === j.name && Number.isFinite(r.duration) && r.duration > 0).map((r) => r.duration));
    out.push({
      pipeline: which, job: j.name, status: j.status, startedAt: j.startedAt,
      ...(failed && j.duration !== null ? { duration: j.duration } : {}),
      elapsed: prog.elapsed, median: med,
      etaSecs: med === null || failed ? null : j.status === 'running' ? Math.max(0, med - (prog.elapsed ?? 0)) : med,
      webUrl: j.webUrl,
    });
  }
  const lastEnd = old.reduce<number | null>((m, j) => (j.finishedAt !== null && (m === null || j.finishedAt > m) ? j.finishedAt : m), null);
  const failedRelease: FailedRelease | null = old.length
    ? { pipeline: which, version: which === 'tag' ? p.ref ?? null : null, jobs: old.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0)).map((j) => j.name), at: lastEnd }
    : null;
  return { chain: out.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)), failedRelease };
}

/** The pure lane model, from the cached reads plus the live pipelines. null: the project has no release profile. */
export function buildReleaseLane(i: LaneInputs): ReleaseLane | null {
  const profile = releaseProfile(i.project, i.profiles);
  if (!profile) return null;
  const d = i.data;
  const masterSha = i.masterSha ?? d?.masterSha ?? null;
  const masterGateName = profile.stagingGate ?? (profile.productionGateOn === 'master' ? profile.productionGate : undefined);
  const pos = (p: ReleasePosition | null | undefined) => ({ sha: p?.sha ?? null, ...(p?.tag ? { tag: p.tag } : {}), ...(p?.at !== undefined ? { at: p.at } : {}) });
  // a tag whose version production already runs, a master whose commit staging already runs: it went through, whatever failed on the way
  const tagDeployed = !!i.tag && ((!!i.tag.ref && d?.production?.tag === i.tag.ref) || (!!i.tag.sha && d?.production?.sha === i.tag.sha));
  const masterDeployed = !!i.master?.sha && d?.staging?.sha === i.master.sha;
  const mChain = chainOf('master', i.master, profile.stagingGate, i.jobHistory, i.now, masterDeployed);
  const tChain = chainOf('tag', i.tag, profile.productionGateOn === 'tag' ? profile.productionGate : undefined, i.jobHistory, i.now, tagDeployed);
  const prodGate = profile.productionGateOn === 'tag' ? gateOf(i.tag?.jobs, profile.productionGate) : gateOf(i.master?.jobs, profile.productionGate);
  return {
    project: i.project,
    fetchedAt: d?.fetchedAt ?? null,
    complete: d?.complete ?? false,
    errors: d?.errors ?? [],
    stale: d !== null && d.masterSha !== masterSha,
    master: { sha: masterSha, pipelineStatus: i.master?.status ?? null, gate: gateOf(i.master?.jobs, masterGateName) },
    staging: pos(d?.staging),
    production: pos(d?.production),
    notOnStaging: d?.notOnStaging ?? [],
    notOnStagingKnown: d?.notOnStaging != null,
    candidate: d?.candidate ? { tag: d.candidate.tag, sha: d.candidate.sha, notOnProduction: d.candidate.notOnProduction ?? [], known: d.candidate.notOnProduction != null, gate: prodGate } : null,
    chainInFlight: [...mChain.chain, ...tChain.chain],
    failedRelease: tChain.failedRelease ?? mChain.failedRelease,
  };
}
