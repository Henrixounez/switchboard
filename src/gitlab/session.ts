import type { CiStatus, FailedCase, Fleet, Job, Mr, Pipeline, PipelineRef, TestReport } from './types.ts';
import { sanitize } from './sanitize.ts';

/**
 * Lot 2: what a session row, the peek panel, the menu bar and "sb list" show about the session's merge request.
 * Pure: every input comes from the caches the watcher fills; nothing here reads a file or spawns glab.
 */

export type CiTone = 'ok' | 'bad' | 'wait' | 'none';

/** "group/sub/project" from an origin url (scp-like, ssh:// or https://); null when it is not a forge path. */
export function projectPathOf(url: string | null | undefined): string | null {
  if (!url) return null;
  let path: string;
  const scp = /^[\w.-]+@[^:/]+:(?!\/)(.+)$/.exec(url);
  if (scp) path = scp[1];
  else {
    try {
      path = new URL(url).pathname;
    } catch {
      return null;
    }
  }
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return path.includes('/') ? path : null;
}

/** The open MR of a checkout: same project (GitLab paths are case-insensitive) and same source branch. */
export function mrFor(fleet: Fleet | null, projectPath: string | null, branch: string | null): Mr | null {
  if (!fleet || !projectPath || !branch) return null;
  const pp = projectPath.toLowerCase();
  const hits = fleet.mrs.filter((m) => m.projectPath.toLowerCase() === pp && m.sourceBranch === branch);
  return hits.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null;
}

const ACTIVE: ReadonlySet<CiStatus> = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'canceling']);
const DONE: ReadonlySet<CiStatus> = new Set(['success', 'failed', 'canceled']);
const MOVING: ReadonlySet<CiStatus> = new Set(['waiting_for_resource', 'preparing', 'pending', 'running']);

export const isActive = (s: CiStatus): boolean => ACTIVE.has(s);

/** Jobs that will run or ran: the latest attempt of each, without the skipped ones and the manual ones nobody played. */
function countable(jobs: Job[]): Job[] {
  return jobs.filter((j) => !j.retried && j.status !== 'skipped' && j.status !== 'manual');
}

/** "test 7/12 · e2e 3/6": the stages under way (at most two), then the downstream pipelines. */
export function progressText(p: Pipeline): string {
  const parts: string[] = [];
  for (const s of p.stages) {
    const jobs = countable(s.jobs);
    if (jobs.length === 0) continue;
    const done = jobs.filter((j) => DONE.has(j.status)).length;
    const moving = jobs.some((j) => MOVING.has(j.status));
    if (done < jobs.length && (moving || done > 0)) parts.push(s.name + ' ' + done + '/' + jobs.length);
  }
  let out = parts.slice(0, 2).join(' · ');
  if (!out) {
    const all = countable(p.stages.flatMap((s) => s.jobs));
    if (all.length) out = 'jobs ' + all.filter((j) => DONE.has(j.status)).length + '/' + all.length;
  }
  if (p.downstream.length) {
    const d = p.downstream.filter((x) => !ACTIVE.has(x.status)).length;
    out += (out ? ' · ' : '') + 'child ' + d + '/' + p.downstream.length;
  }
  return out;
}

export function median(xs: number[]): number | null {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
}

/** Durations of recent green pipelines: the MR pipelines' when there are enough, else the target branch's. */
export interface Durations { mr: number[]; byRef: Record<string, number[]> }

export function etaSeconds(p: Pipeline, durations: Durations | null, targetBranch: string, now: number): { median: number; remaining: number } | null {
  if (!durations || !ACTIVE.has(p.status)) return null;
  const sample = durations.mr.length >= 3 ? durations.mr : durations.byRef[targetBranch] ?? [];
  const med = median(sample);
  if (med === null) return null;
  const started = p.startedAt ?? p.createdAt;
  const elapsed = started ? Math.max(0, (now - started) / 1000) : 0;
  return { median: med, remaining: med - elapsed };
}

export function etaText(e: { median: number; remaining: number } | null): string | null {
  if (!e) return null;
  if (e.remaining >= 60) return '~' + fmtDuration(e.remaining) + ' left';
  if (e.remaining >= 0) return '<1m left';
  return '+' + fmtDuration(-e.remaining) + ' over median ' + fmtDuration(e.median);
}

/** Pending jobs that waited more than a minute for a runner; the pipeline itself when it is still queued. */
export function queueText(p: Pipeline, now: number, thresholdS = 60): string | null {
  const waiting = countable(p.stages.flatMap((s) => s.jobs)).filter((j) => j.status === 'pending' && (j.queuedDuration ?? 0) > thresholdS);
  if (waiting.length) return 'runner wait ' + fmtDuration(Math.max(...waiting.map((j) => j.queuedDuration ?? 0))) + ' (' + waiting.length + ' pending)';
  const anyStarted = p.stages.some((s) => s.jobs.some((j) => j.startedAt !== null));
  const queued = p.queuedDuration ?? (p.createdAt && !anyStarted ? (now - p.createdAt) / 1000 : 0);
  if ((p.status === 'pending' || p.status === 'created') && !anyStarted && queued > thresholdS) return 'queued ' + fmtDuration(queued);
  return null;
}

/**
 * A merged-result or train pipeline runs a merge commit, so its sha never equals the branch head: only a detached
 * pipeline's sha is comparable. Local HEAD against the MR head says whether the last commit was pushed at all.
 */
export function shaWarning(mr: Mr, headSha: string | null): string | null {
  if (!headSha) return null;
  const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
  if (mr.diffHeadSha && !same(headSha, mr.diffHeadSha)) return 'HEAD ' + headSha.slice(0, 8) + ' is not the MR head ' + mr.diffHeadSha.slice(0, 8);
  const p = mr.pipeline;
  const detached = !p?.eventType || p.eventType === 'detached';
  if (p && p.sha && detached && !same(headSha, p.sha)) return 'pipeline on ' + p.sha.slice(0, 8) + ', HEAD ' + headSha.slice(0, 8);
  return null;
}

/** How long after a push the row says it waits for GitLab to create the pipeline (usually ~20 s). */
export const PUSH_WAIT_MS = 3 * 60_000;

export function waitingForPipeline(mr: Mr | null, pushedAt: number | null | undefined, now: number): number | null {
  if (!pushedAt || now - pushedAt > PUSH_WAIT_MS || now < pushedAt) return null;
  const created = mr?.pipeline?.createdAt ?? null;
  if (created !== null && created >= pushedAt - 5_000) return null; // the new pipeline is there
  return now - pushedAt;
}

/* ---------- merge request ---------- */

const TRANSIENT = new Set(['checking', 'unchecked', 'preparing', 'approvals_syncing', 'unknown']);

/** detailedMergeStatus (lowercased by the parser) to one blocker phrase; null = nothing blocks. Unknown values are shown verbatim. */
export const BLOCKERS: Record<string, string | null> = {
  mergeable: null,
  unknown: null,
  checking: 'checking mergeability',
  unchecked: 'checking mergeability',
  preparing: 'checking mergeability',
  approvals_syncing: 'checking approvals',
  ci_must_pass: 'pipeline must pass',
  ci_still_running: 'pipeline still running',
  conflict: 'conflicts',
  discussions_not_resolved: 'unresolved threads',
  draft_status: 'draft',
  not_approved: 'needs approval',
  requested_changes: 'changes requested',
  // fast-forward projects: the branch is behind. Never a rebase hint here: on a merge train the train rebases.
  need_rebase: 'behind target',
  not_open: 'not open',
  blocked_status: 'blocked by another MR',
  merge_request_blocked: 'blocked by another MR',
  external_status_checks: 'external status checks pending',
  status_checks_must_pass: 'status checks must pass',
  jira_association_missing: 'no Jira issue linked',
  locked_paths: 'locked paths',
  locked_lfs_files: 'locked LFS files',
  merge_time: 'merge time not reached',
  security_policy_violations: 'security policy violation',
  security_policy_pipeline_check: 'security policy pipeline must pass',
  policies_denied: 'security policy violation',
  title_regex: 'title does not match the required pattern',
  commits_status: 'commit status checks failing',
  broken_status: 'cannot merge (broken status)',
};

export function blockerText(mr: Mr): string | null {
  const raw = mr.mergeStatus;
  const st = TRANSIENT.has(raw) && mr.settledMergeStatus ? mr.settledMergeStatus : raw;
  if (st in BLOCKERS) return BLOCKERS[st];
  return st.replace(/_/g, ' ');
}

export function approvalsText(mr: Mr): string | null {
  if ((mr.approvalsLeft ?? 0) > 0) return 'needs ' + mr.approvalsLeft + ' approval' + (mr.approvalsLeft === 1 ? '' : 's');
  if (mr.approvedBy.length) return 'approved by ' + mr.approvedBy.join(', ');
  return null;
}

export function threadsText(mr: Mr): string | null {
  const n = mr.discussions.unresolved;
  return n > 0 ? n + ' unresolved thread' + (n === 1 ? '' : 's') : null;
}

/** "conflicts" only on a real conflict; "behind" alone is informational and never asks for a rebase. */
export function branchText(mr: Mr): string | null {
  if (mr.conflicts || mr.mergeStatus === 'conflict') return 'conflicts';
  if (mr.shouldBeRebased) return 'behind ' + mr.targetBranch;
  return null;
}

/* ---------- red ---------- */

/** Failing jobs that count (latest attempt, not allowed to fail), first to finish first. */
export function failedJobs(p: Pipeline | null): Job[] {
  if (!p) return [];
  return p.stages.flatMap((s) => s.jobs).filter((j) => !j.retried && j.status === 'failed' && !j.allowFailure)
    .sort((a, b) => (a.finishedAt ?? Infinity) - (b.finishedAt ?? Infinity));
}

/** "test:e2e 3/6" -> "test:e2e": a shard reports under its base name. */
export const shardBase = (name: string): string => name.replace(/\s+\d+\/\d+$/, '');

/**
 * The failing cases that answer for a job: its own suite, its base name (a shard), or the base's ":coverage" merge job
 * (blob-reporter shards write no report of their own). Same matching as the project's ci-failures.mjs.
 */
export function casesForJob(report: TestReport | null, jobName: string): FailedCase[] {
  if (!report) return [];
  const base = shardBase(jobName);
  const names = new Set([jobName, base, base + ':coverage']);
  return report.failedCases.filter((c) => names.has(c.suite));
}

export type VerdictKind = 'infra' | 'retry-once' | 'fix' | 'unknown';
export interface Verdict { kind: VerdictKind; retry: boolean; text: string; source: 'classifier' | 'heuristic' }

const INFRA_REASONS = new Set(['runner_system_failure', 'stuck_or_timeout_failure', 'api_failure']);

/** Without a project classifier: GitLab's failure_reason alone. Anything not known to be infra never offers a retry. */
export function heuristicVerdict(failureReason: string | null | undefined): Verdict {
  const r = failureReason ?? '';
  if (INFRA_REASONS.has(r)) return { kind: 'infra', retry: true, text: 'infra (' + r + '): retry once', source: 'heuristic' };
  if (r === 'script_failure') return { kind: 'fix', retry: false, text: 'fix (script_failure): do not retry', source: 'heuristic' };
  return { kind: 'unknown', retry: false, text: r ? 'unknown (' + r + ')' : 'unknown (no failure reason yet)', source: 'heuristic' };
}

/**
 * ci-failures.mjs output -> verdict per job id. Its job header is "=== <name> (id=<id>, stage=...)" and its verdict line
 * starts with "FIX, DO NOT RETRY", "INFRA (" or "RETRY ONCE". An infra job that already died after a hand retry is infra
 * with no retry.
 */
export function parseClassifierOutput(out: string): Map<number, Verdict> {
  const res = new Map<number, Verdict>();
  let job: number | null = null;
  for (const line of out.split('\n')) {
    const h = /^=== .+ \(id=(\d+), stage=/.exec(line);
    if (h) {
      job = Number(h[1]);
      continue;
    }
    if (job === null || res.has(job)) continue;
    const t = line.trim();
    if (t.startsWith('FIX, DO NOT RETRY')) res.set(job, { kind: 'fix', retry: false, text: t, source: 'classifier' });
    else if (t.startsWith('INFRA (')) res.set(job, { kind: 'infra', retry: !/AGAIN AFTER A HAND RETRY|do not retry again/i.test(t), text: t, source: 'classifier' });
    else if (t.startsWith('RETRY ONCE')) res.set(job, { kind: 'retry-once', retry: true, text: t, source: 'classifier' });
  }
  return res;
}

/** POSIX single quotes when needed, so a copied command pastes as one argument per value. */
export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Retry is offered only on a verdict that allows it (infra or retry-once), never on "fix". */
export function retryCommand(v: Verdict | null, jobId: number | null, projectPath: string): string | null {
  if (!v || !v.retry || (v.kind !== 'infra' && v.kind !== 'retry-once') || jobId === null) return null;
  return 'glab ci retry ' + jobId + ' -R ' + shellQuote(projectPath);
}

/** The configured classifier argv with {pipeline} and {job} filled in (appended when the argv names neither). */
export function classifierArgv(command: string[], pipelineId: number, jobId: number | null): string[] {
  const has = command.some((a) => a.includes('{pipeline}') || a.includes('{job}'));
  if (has) {
    return command.flatMap((a) => (a.includes('{job}') && jobId === null ? [] : [a.replace('{pipeline}', String(pipelineId)).replace('{job}', String(jobId))]));
  }
  return [...command, String(pipelineId), ...(jobId !== null ? ['--job', String(jobId)] : [])];
}

export function commandLine(argv: string[], cwd: string | null): string {
  const cmd = argv.map(shellQuote).join(' ');
  return cwd ? 'cd ' + shellQuote(cwd) + ' && ' + cmd : cmd;
}

/** A known-flakes.json entry: spec is a substring of the case's file or classname, case a regex tested on its name. */
export interface KnownFlake { spec: string; case: string; deadline?: string }

export function knownFlakeOf(flakes: KnownFlake[], c: Pick<FailedCase, 'classname' | 'name'> & { file?: string | null }, now: number): 'known' | 'overdue' | null {
  for (const f of flakes) {
    if (!f || typeof f.spec !== 'string' || typeof f.case !== 'string') continue;
    if (!((c.classname ?? '').includes(f.spec) || (c.file ?? '').includes(f.spec))) continue;
    let re: RegExp;
    try {
      re = new RegExp(f.case);
    } catch {
      continue;
    }
    if (!re.test(c.name)) continue;
    const end = f.deadline ? Date.parse(f.deadline + 'T23:59:59Z') : NaN;
    return Number.isFinite(end) && now > end ? 'overdue' : 'known';
  }
  return null;
}

const caseKey = (c: Pick<FailedCase, 'classname' | 'name'>) => c.classname + '\0' + c.name;

/** How many cached master reports have this case failing. */
export function masterFailCount(c: Pick<FailedCase, 'classname' | 'name'>, masterReports: TestReport[]): number {
  const k = caseKey(c);
  return masterReports.filter((r) => r.failedCases.some((x) => caseKey(x) === k)).length;
}

/** "job + first failing case" of an MR's red pipeline; null when it is not red or has no failing case to compare. */
export function failureSignature(mr: Mr, report: TestReport | null): string | null {
  const j = failedJobs(mr.pipeline)[0];
  if (!j) return null;
  const c = casesForJob(report, j.name)[0];
  return c ? shardBase(j.name) + '\0' + caseKey(c) : null;
}

/** Other MRs failing the same way: same job (shard base) and the same first failing case. */
export function alsoOn(mr: Mr, sig: string | null, others: Array<{ mr: Mr; sig: string | null }>): number[] {
  if (!sig) return [];
  return others.filter((o) => o.mr.key !== mr.key && o.mr.projectPath === mr.projectPath && o.sig === sig).map((o) => o.mr.iid).sort((a, b) => a - b);
}

/**
 * After a shard's retry turned green, its ":coverage" merge job stays red from the first attempt until it is rerun.
 * attempts: every attempt of the pipeline's jobs (REST include_retried), or the fleet's jobs when that is all there is.
 */
export function coverageReminder(attempts: Job[], template: string | null | undefined): { shard: string; coverage: string; coverageJobId: number | null } | null {
  if (!template) return null;
  const latest = new Map<string, Job>();
  for (const j of attempts) {
    const cur = latest.get(j.name);
    if (!j.retried && (!cur || cur.retried || (j.id ?? 0) > (cur.id ?? 0))) latest.set(j.name, j);
    else if (!cur) latest.set(j.name, j);
  }
  for (const j of latest.values()) {
    if (!/\s+\d+\/\d+$/.test(j.name) || j.status !== 'success') continue;
    const retriedRed = attempts.some((a) => a.name === j.name && a !== j && a.status === 'failed');
    if (!retriedRed) continue;
    const covName = template.replace('{base}', shardBase(j.name));
    const cov = latest.get(covName);
    if (!cov) continue;
    const stale = cov.status === 'failed' || (cov.status === 'success' && (cov.finishedAt ?? 0) < (j.finishedAt ?? 0));
    if (stale) return { shard: j.name, coverage: covName, coverageJobId: cov.status === 'failed' ? cov.id : cov.id };
  }
  return null;
}

/* ---------- assembled view ---------- */

export interface RedInfo {
  pipelineId: number | null;
  job: string;
  jobId: number | null;
  stage: string;
  failureReason: string | null;
  verdict: Verdict;
  cases: Array<FailedCase & { masterFails: number; known: 'known' | 'overdue' | null }>;
  alsoOn: number[];
  retryCmd: string | null;
  classifierCmd: string | null;
  more: number;
  /** The same job name failed in the latest finished default-branch pipeline: true / false; null or absent = the default branch's jobs were not read. */
  masterJob?: boolean | null;
}

export interface CiLine { text: string; dim?: boolean; tone?: CiTone }

export interface CiView {
  mrKey: string;
  iid: number;
  url: string;
  label: string;
  tone: CiTone;
  /** One line for a row, the menu bar and "sb list". */
  line: string;
  /** The peek panel's lines. */
  details: CiLine[];
  red: RedInfo | null;
  waitingMs: number | null;
  coverage: { shard: string; coverage: string; coverageJobId: number | null; command: string | null } | null;
}

export interface CiInputs {
  mr: Mr;
  now: number;
  headSha: string | null;
  pushedAt: number | null;
  durations: Durations | null;
  /** REST attempts of the head pipeline (include_retried), when cached. */
  jobs: Job[] | null;
  report: TestReport | null;
  /** Classifier verdicts by job id. */
  verdicts: Map<number, Verdict> | null;
  masterReports: TestReport[];
  /** Names of the jobs failed in the latest finished default-branch pipeline; null/absent = not read (never read as "none failed"). */
  masterFailedJobs?: string[] | null;
  knownFlakes: KnownFlake[];
  /** Every MR of the fleet with its failure signature (this one included is fine). */
  signatures: Array<{ mr: Mr; sig: string | null }>;
  history: PipelineRef[] | null;
  project: { coverageJob?: string | null; ciFailures?: string[] | null; repoRoot?: string | null };
}

export function ciView(i: CiInputs): CiView {
  const { mr, now } = i;
  const p = mr.pipeline;
  const label = '!' + mr.iid;
  const details: CiLine[] = [];
  const bits: string[] = [];
  let tone: CiTone = 'none';

  const waitingMs = waitingForPipeline(mr, i.pushedAt, now);
  const fails = failedJobs(p);
  let red: RedInfo | null = null;

  if (waitingMs !== null) {
    bits.push('⏳ pushed ' + fmtDuration(waitingMs / 1000) + ' ago, waiting for pipeline');
    details.push({ text: 'pushed ' + fmtDuration(waitingMs / 1000) + ' ago: waiting for GitLab to create the pipeline', tone: 'wait' });
    tone = 'wait';
  } else if (!p) {
    bits.push('no pipeline');
  }

  if (p && waitingMs === null) {
    const prog = progressText(p);
    if (ACTIVE.has(p.status)) {
      const eta = etaText(etaSeconds(p, i.durations, mr.targetBranch, now));
      bits.push('▶ ' + (prog || p.status) + (eta ? ' · ' + eta : ''));
      details.push({ text: 'pipeline ' + (p.id ?? '?') + ' ' + p.status + (prog ? ': ' + prog : '') + (eta ? ' · ' + eta : ''), tone: 'wait' });
      const q = queueText(p, now);
      if (q) {
        bits.push(q);
        details.push({ text: q, tone: 'wait' });
      }
      tone = 'wait';
    } else if (p.status === 'success') {
      bits.push('✓ pipeline');
      details.push({ text: 'pipeline ' + (p.id ?? '?') + ' passed' + (p.duration ? ' in ' + fmtDuration(p.duration) : ''), tone: 'ok' });
      tone = 'ok';
    } else {
      details.push({ text: 'pipeline ' + (p.id ?? '?') + ' ' + p.status, tone: p.status === 'failed' ? 'bad' : 'none' });
      if (!fails.length) bits.push(p.status === 'failed' ? '✗ pipeline' : p.status);
    }
    const downFailed = p.downstream.filter((d) => d.status === 'failed');
    if (downFailed.length) details.push({ text: downFailed.length + ' child pipeline(s) failed: ' + downFailed.map((d) => d.projectPath + (d.iid ? ' #' + d.iid : '')).join(', '), tone: 'bad' });
  }

  // right after a push the red pipeline is the superseded one: no brief or retry may act on it
  if (p && fails.length && waitingMs === null) {
    const j = fails[0];
    const rest = i.jobs?.filter((x) => x.name === j.name && x.status === 'failed').sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
    const jobId = j.id ?? rest?.id ?? null;
    const failureReason = j.failureReason ?? rest?.failureReason ?? null;
    const verdict = (jobId !== null ? i.verdicts?.get(jobId) : undefined) ?? heuristicVerdict(failureReason);
    const cases = casesForJob(i.report, j.name).map((c) => ({ ...c, masterFails: masterFailCount(c, i.masterReports), known: knownFlakeOf(i.knownFlakes, c, now) }));
    const sig = failureSignature(mr, i.report);
    const also = alsoOn(mr, sig, i.signatures);
    const argv = i.project.ciFailures?.length && p.id !== null ? classifierArgv(i.project.ciFailures, p.id, jobId) : null;
    red = {
      pipelineId: p.id,
      job: j.name,
      jobId,
      stage: j.stage,
      failureReason,
      verdict,
      cases: cases.slice(0, 10),
      alsoOn: also,
      retryCmd: retryCommand(verdict, jobId, mr.projectPath),
      classifierCmd: argv ? commandLine(argv, i.project.repoRoot ?? null) : null,
      more: Math.max(0, fails.length - 1),
      masterJob: i.masterFailedJobs ? i.masterFailedJobs.includes(j.name) : null,
    };
    tone = 'bad';
    // the red job leads the row even while the rest of the pipeline still runs
    bits.unshift('✗ ' + j.name + (red.more ? ' +' + red.more : '') + ' · ' + verdict.kind + (also.length ? ' · also on ' + also.map((n) => '!' + n).join(' ') : ''));
    details.push({ text: 'failed: ' + j.name + ' (stage ' + j.stage + (failureReason ? ', ' + failureReason : '') + ')' + (red.more ? ' and ' + red.more + ' more job(s)' : ''), tone: 'bad' });
    details.push({ text: 'verdict: ' + verdict.text + (verdict.source === 'heuristic' ? ' [from failure_reason]' : ' [ci-failures]'), tone: verdict.kind === 'fix' ? 'bad' : 'wait' });
    for (const c of red.cases.slice(0, 5)) {
      const flake = [c.known === 'known' ? 'known flake' : c.known === 'overdue' ? 'known flake PAST DEADLINE' : null, c.masterFails ? 'failed on master ' + c.masterFails + 'x' : null].filter(Boolean).join(', ');
      details.push({ text: '  ✘ ' + (c.classname ? c.classname + ' › ' : '') + c.name + (flake ? '  [' + flake + ']' : ''), tone: 'bad' });
    }
    if (cases.length > 5) details.push({ text: '  … ' + (cases.length - 5) + ' more failing tests' });
    if (!cases.length) details.push({ text: '  (no failing test in the saved report: read the log tail)', dim: true });
    if (also.length) details.push({ text: 'same failure on ' + also.map((n) => '!' + n).join(', '), tone: 'wait' });
    if (red.retryCmd) details.push({ text: 'r copies: ' + red.retryCmd, dim: true });
    if (red.classifierCmd) details.push({ text: 'c copies: ' + red.classifierCmd, dim: true });
  }

  let coverage: CiView['coverage'] = null;
  if (p) {
    const cr = coverageReminder(i.jobs ?? p.stages.flatMap((s) => s.jobs), i.project.coverageJob);
    if (cr) {
      coverage = { ...cr, command: cr.coverageJobId !== null ? 'glab ci retry ' + cr.coverageJobId + ' -R ' + shellQuote(mr.projectPath) : null };
      bits.push('rerun ' + cr.coverage);
      details.push({ text: cr.shard + ' is green after its retry: rerun ' + cr.coverage + ' (it merges the shards and stays red otherwise)' + (coverage.command ? ' · r copies: ' + coverage.command : ''), tone: 'wait' });
      if (tone !== 'bad') tone = 'wait';
    }
  }

  const sha = waitingMs === null ? shaWarning(mr, i.headSha) : null;
  if (sha) {
    bits.push('⚠ ' + sha);
    details.push({ text: '⚠ ' + sha, tone: 'wait' });
  }

  const br = branchText(mr);
  const blocker = blockerText(mr);
  const appr = approvalsText(mr);
  const thr = threadsText(mr);
  if (br === 'conflicts') {
    bits.push('⚔ conflicts');
    tone = 'bad';
  }
  // the pipeline line already says the pipeline is running or red: a blocker that only repeats it is noise in the row
  const pipelineBlocker = blocker === 'pipeline must pass' || blocker === 'pipeline still running';
  if (blocker && blocker !== 'conflicts' && !(pipelineBlocker && p && (ACTIVE.has(p.status) || fails.length))) bits.push(blocker);
  if (thr) bits.push('💬' + mr.discussions.unresolved);
  details.push({ text: [blocker ? 'blocked: ' + blocker : 'mergeable', appr, thr, br].filter(Boolean).join(' · '), tone: blocker ? 'wait' : 'ok' });
  if (thr) details.push({ text: 'm copies the unresolved review comments for the session', dim: true });
  if (red) details.push({ text: 's copies a failure brief for the session and focuses its tab', dim: true });

  if (i.history?.length) {
    details.push({ text: 'pipelines of ' + label + ':' });
    for (const h of i.history.slice(0, 5)) {
      const superseded = h.id !== p?.id;
      details.push({ text: '  ' + (superseded ? '· ' : '▸ ') + h.id + ' ' + h.status + ' ' + h.sha.slice(0, 8) + (h.createdAt ? ' ' + new Date(h.createdAt).toISOString().slice(5, 16).replace('T', ' ') : '') + (superseded ? ' (superseded)' : ''), dim: superseded });
    }
  }

  // job, stage and test names come from CI: no escape sequence of theirs may reach the terminal
  const clean = (s: string) => sanitize(s).replace(/\n/g, ' ');
  return { mrKey: mr.key, iid: mr.iid, url: mr.webUrl, label, tone, line: clean(label + ' ' + bits.join(' · ')), details: details.map((d) => ({ ...d, text: clean(d.text) })), red, waitingMs, coverage };
}
