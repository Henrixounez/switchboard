import { existsSync } from 'node:fs';
import { cloudMr, namedMrs } from '../cloud/sessions.ts';
import type { Config } from '../config.ts';
import type { Session } from '../state/model.ts';
import { readGitFs, readHeadSha, type GitFs } from '../project/gitfs.ts';
import { readRecord } from '../state/store.ts';
import { readTailLines } from '../dash/peek.ts';
import {
  readDurations, readFleetCache, readHistory, readJobs, readMasterHistory, readReport, readThreads, readVerdicts, traceLogFile,
  type DurationsEntry, type Thread,
} from './cache.ts';
import { gitlabProjects, projectFor, readKnownFlakes, type GitlabProject } from './projects.ts';
import { ciView, failureSignature, mrFor, projectPathOf, type CiView, type Verdict } from './session.ts';
import type { Fleet, Mr, TestReport } from './types.ts';
import { loadLot3Context, rowExtras, type Lot3Context } from './lot3.ts';
import { readProof } from './lot3-cache.ts';

/** What one session's row knows about its merge request. */
export interface CiEntry {
  view: CiView;
  mr: Mr;
  /** Main checkout of the project, where copied commands run. */
  root: string | null;
  /** Plain-text log tail of the red job, when the watcher saved one. */
  logPath: string | null;
  /** Lot 3: the project's merge command for this MR (copied when the train dropped its car), when configured. */
  mergeCmd?: string | null;
  /** Lot 3: "until 17:40" / "until it changes" while the MR's alerts are snoozed. */
  snoozed?: string | null;
}

/** Everything shared by all rows of one refresh, read once. */
export interface CiContext {
  fleet: Fleet | null;
  projects: GitlabProject[];
  durations: Record<string, DurationsEntry>;
  signatures: Array<{ mr: Mr; sig: string | null }>;
  now: number;
  lot3?: Lot3Context;
}

export function loadCiContext(cfg: Pick<Config, 'projects'>, now: number, deps: { gitFs?: (cwd: string) => GitFs | null } = {}): CiContext {
  const fleet = readFleetCache()?.fleet ?? null;
  const signatures = (fleet?.mrs ?? []).map((mr) => ({ mr, sig: failureSignature(mr, mr.pipeline?.id != null ? readReport(mr.pipeline.id)?.report ?? null : null) }));
  return { fleet, projects: fleet ? gitlabProjects(cfg, deps.gitFs) : [], durations: fleet ? readDurations() : {}, signatures, now, lot3: fleet ? loadLot3Context() : undefined };
}

function verdictsOf(pipelineId: number): Map<number, Verdict> | null {
  const v = readVerdicts(pipelineId);
  if (!v) return null;
  const m = new Map<number, Verdict>();
  for (const [id, x] of Object.entries(v.jobs)) {
    if (x.kind === 'infra' || x.kind === 'retry-once' || x.kind === 'fix' || x.kind === 'unknown') m.set(Number(id), { kind: x.kind, retry: x.retry, text: x.text, source: 'classifier' });
  }
  return m;
}

export interface SessionGit { projectPath: string | null; branch: string | null; headSha: string | null; mainRoot: string | null }

export function sessionGit(cwd: string, deps: { gitFs?: (cwd: string) => GitFs | null; headSha?: (cwd: string) => string | null } = {}): SessionGit | null {
  const g = (deps.gitFs ?? readGitFs)(cwd);
  if (!g) return null;
  return { projectPath: projectPathOf(g.originUrl), branch: g.branch, headSha: (deps.headSha ?? readHeadSha)(cwd), mainRoot: g.mainRoot };
}

/** Failed jobs of the latest finished pipeline of the MR's target branch, when the watcher read that branch (else null: unknown). */
function masterJobsOf(ctx: CiContext, mr: Mr): string[] | null {
  const mj = ctx.lot3?.beyond[mr.projectPath]?.masterJobs;
  return mj && mj.ref === (mr.targetBranch || 'master') ? mj.failed : null;
}

/** A cloud session has no checkout: its repository and branch stand in for one, once they name a single open MR. */
function cloudGit(id: string, c: NonNullable<Session['cloud']>, fleet: Fleet): SessionGit | null {
  const mr = namedMrs(id, fleet.mrs)[0] ?? cloudMr(c, fleet.mrs);
  return mr ? { projectPath: mr.projectPath, branch: mr.sourceBranch, headSha: mr.diffHeadSha, mainRoot: null } : null;
}

/** The CI view of one session, or null when its branch has no open MR in the fleet cache. */
export function ciEntryFor(s: { id: string; cwd: string; cloud?: Session['cloud'] }, ctx: CiContext, deps: { git?: SessionGit | null; pushedAt?: number | null } = {}): CiEntry | null {
  if (!ctx.fleet) return null;
  const git = deps.git !== undefined ? deps.git : s.cloud ? cloudGit(s.id, s.cloud, ctx.fleet) : sessionGit(s.cwd);
  const mr = mrFor(ctx.fleet, git?.projectPath ?? null, git?.branch ?? null);
  if (!mr || !git) return null;
  const pid = mr.pipeline?.id ?? null;
  const proj = projectFor(ctx.projects, mr.projectPath);
  const pushedAt = deps.pushedAt !== undefined ? deps.pushedAt : readRecord(s.id)?.phaseData?.pushedAt ?? null;
  const reportOf = (id: number): TestReport | null => readReport(id)?.report ?? null;
  const masterIds = readMasterHistory()[mr.projectPath]?.pipelineIds ?? [];
  const view = ciView({
    mr,
    now: ctx.now,
    headSha: git.headSha,
    pushedAt,
    durations: ctx.durations[mr.projectPath] ?? null,
    jobs: pid !== null ? readJobs(pid)?.jobs ?? null : null,
    report: pid !== null ? reportOf(pid) : null,
    verdicts: pid !== null ? verdictsOf(pid) : null,
    masterReports: masterIds.map(reportOf).filter((r): r is TestReport => r !== null),
    masterFailedJobs: masterJobsOf(ctx, mr),
    knownFlakes: readKnownFlakes(proj),
    signatures: ctx.signatures,
    history: readHistory(mr.key)?.pipelines ?? null,
    project: { coverageJob: proj?.cfg.coverageJob ?? null, ciFailures: proj?.cfg.ciFailures?.command ?? null, repoRoot: proj?.root ?? git.mainRoot },
  });
  const jid = view.red?.jobId ?? null;
  const logPath = jid !== null && existsSync(traceLogFile(jid)) ? traceLogFile(jid) : null;
  const l3 = ctx.lot3;
  if (!l3) return { view, mr, root: proj?.root ?? git.mainRoot, logPath };
  const x = rowExtras({
    mr, now: ctx.now, pushedAt, project: proj?.cfg ?? null, heads: ctx.fleet.heads, beyond: l3.beyond[mr.projectPath] ?? null,
    attempts: pid !== null ? readJobs(pid)?.jobs ?? null : null, dropped: l3.dropped[mr.key] ?? null, snooze: l3.snoozes[mr.key] ?? null,
    proof: pid !== null ? readProof(pid) : null,
  });
  const order = { none: 0, ok: 1, wait: 2, bad: 3 } as const;
  const tone = x.tone && order[x.tone] > order[view.tone] ? x.tone : view.tone;
  const merged = { ...view, tone, line: x.bits.length ? view.line + ' · ' + x.bits.join(' · ') : view.line, details: [...view.details, ...x.details] };
  return { view: merged, mr, root: proj?.root ?? git.mainRoot, logPath, mergeCmd: x.mergeCmd, snoozed: x.snoozed };
}

/** Every session's CI entry for one refresh. Never throws: a row without CI is better than no dashboard. */
export function ciEntries(sessions: Array<{ id: string; cwd: string; cloud?: Session['cloud'] }>, cfg: Pick<Config, 'projects'>, now: number): Map<string, CiEntry> {
  const out = new Map<string, CiEntry>();
  let ctx: CiContext;
  try {
    ctx = loadCiContext(cfg, now);
  } catch {
    return out;
  }
  if (!ctx.fleet) return out;
  for (const s of sessions) {
    try {
      const e = ciEntryFor(s, ctx);
      if (e) out.set(s.id, e);
    } catch {
      /* this row shows no CI */
    }
  }
  return out;
}

/** The last lines of the red job's saved log, for the peek panel. */
export function logTail(e: CiEntry | null, n = 8): string[] {
  if (!e?.logPath) return [];
  return readTailLines(e.logPath, 16_000).slice(-n);
}

export function threadsOf(e: CiEntry): Thread[] {
  return readThreads(e.mr.key)?.threads ?? [];
}
