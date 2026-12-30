import type { BranchHead, CiStatus, Downstream, FailedCase, Fleet, Job, Mr, MrState, Pipeline, PipelineRef, Stage, TestReport, Todo, TrainCar, TrainCarInfo, TrainDone } from './types.ts';
import type { Thread } from './cache.ts';
import { sanitize } from './sanitize.ts';

// Total parsers: any shape in, a degraded value out, never a throw. GitLab adds and renames fields across versions.

const STATUSES = new Set<CiStatus>(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'canceling', 'success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled']);

export function ciStatus(v: unknown): CiStatus {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  return STATUSES.has(s as CiStatus) ? (s as CiStatus) : 'unknown';
}

const obj = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const nodes = (v: unknown): unknown[] => arr(obj(v)?.nodes);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const bool = (v: unknown): boolean => v === true;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** GraphQL ids are strings ("219") or global ids ("gid://gitlab/Ci::Pipeline/3119784005"). */
function intOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = /(?:^|\/)(\d+)$/.exec(v);
  return m ? Number(m[1]) : null;
}
function time(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}
const names = (v: unknown, key: string): string[] => nodes(v).map((n) => str(obj(n)?.[key])).filter(Boolean);

/** "https://gitlab.com" from a web url; "" when it is not one. */
function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return ''; }
}

function gqlJob(n: unknown, stage: string, origin: string): Job | null {
  const j = obj(n);
  if (!j) return null;
  return {
    id: intOf(j.id),
    name: str(j.name),
    stage,
    status: ciStatus(j.status),
    startedAt: time(j.startedAt),
    finishedAt: time(j.finishedAt),
    queuedDuration: num(j.queuedDuration),
    duration: num(j.duration),
    retried: bool(j.retried),
    allowFailure: bool(j.allowFailure),
    manual: bool(j.manualJob),
    failureReason: null,
    // webPath is "/group/project/-/jobs/N": GraphQL gives the path only, the MR's own url gives the instance
    webUrl: origin && /^\/[^\s]+$/.test(str(j.webPath)) ? origin + str(j.webPath) : null,
  };
}

function gqlPipeline(v: unknown, origin: string): Pipeline | null {
  const p = obj(v);
  if (!p) return null;
  const stages: Stage[] = [];
  for (const sn of nodes(p.stages)) {
    const s = obj(sn);
    if (!s) continue;
    const name = str(s.name);
    stages.push({ name, status: ciStatus(s.status), jobs: nodes(s.jobs).map((j) => gqlJob(j, name, origin)).filter((j): j is Job => j !== null) });
  }
  const downstream: Downstream[] = [];
  for (const dn of nodes(p.downstream)) {
    const d = obj(dn);
    if (d) downstream.push({ iid: intOf(d.iid), status: ciStatus(d.status), projectPath: str(obj(d.project)?.fullPath), id: intOf(d.id) });
  }
  return {
    id: intOf(p.id),
    iid: intOf(p.iid),
    status: ciStatus(p.status),
    sha: str(p.sha),
    createdAt: time(p.createdAt),
    startedAt: time(p.startedAt),
    finishedAt: time(p.finishedAt),
    duration: num(p.duration),
    queuedDuration: num(p.queuedDuration),
    stages,
    downstream,
    eventType: str(p.mergeRequestEventType).toLowerCase() || null,
  };
}

function gqlMr(v: unknown): Mr | null {
  const m = obj(v);
  const iid = intOf(m?.iid);
  const projectPath = str(obj(m?.project)?.fullPath);
  if (!m || iid === null || !projectPath) return null;
  const resolvable = num(m.resolvableDiscussionsCount) ?? 0;
  const resolved = num(m.resolvedDiscussionsCount) ?? 0;
  return {
    key: projectPath + '!' + iid,
    iid,
    projectPath,
    title: str(m.title),
    webUrl: str(m.webUrl),
    draft: bool(m.draft),
    cloudSession: namedSession(str(m.description)),
    sourceBranch: str(m.sourceBranch),
    targetBranch: str(m.targetBranch),
    diffHeadSha: str(m.diffHeadSha),
    mergeStatus: str(m.detailedMergeStatus).toLowerCase() || 'unknown',
    conflicts: bool(m.conflicts),
    shouldBeRebased: bool(m.shouldBeRebased),
    approved: bool(m.approved),
    approvedBy: names(m.approvedBy, 'username'),
    approvalsRequired: num(m.approvalsRequired),
    approvalsLeft: num(m.approvalsLeft),
    discussions: { user: num(m.userDiscussionsCount) ?? 0, resolvable, resolved, unresolved: Math.max(0, resolvable - resolved) },
    updatedAt: time(m.updatedAt),
    reviewers: names(m.reviewers, 'username'),
    labels: names(m.labels, 'title'),
    pipeline: gqlPipeline(m.headPipeline, originOf(str(m.webUrl))),
  };
}

/** Only the line its creator writes: a url quoted in the text ("follow-up of …") names nothing. The description is not kept. */
export function namedSession(description: string): string | null {
  return /^Session cloud ?: https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)\s*$/m.exec(description)?.[1] ?? null;
}

/** The fleet GraphQL answer -> Fleet; null when it carries no currentUser or any errors[] (a half answer is never trusted: a missing MR would read as merged). */
export function parseFleet(body: unknown, fetchedAt: number): Fleet | null {
  if (graphqlErrors(body).length) return null;
  const user = obj(obj(obj(body)?.data)?.currentUser);
  if (!user) return null;
  const mrs = nodes(user.authoredMergeRequests).map(gqlMr).filter((m): m is Mr => m !== null);
  return { username: str(user.username), fetchedAt, mrs };
}

/** GraphQL error messages, when the answer carries some. */
export function graphqlErrors(body: unknown): string[] {
  return arr(obj(body)?.errors).map((e) => str(obj(e)?.message) || 'error');
}

/** REST /pipelines/:id/jobs -> Job[]. */
export function parseJobs(body: unknown): Job[] {
  const out: Job[] = [];
  for (const v of arr(body)) {
    const j = obj(v);
    if (!j) continue;
    out.push({
      id: intOf(j.id),
      name: str(j.name),
      stage: str(j.stage),
      status: ciStatus(j.status),
      startedAt: time(j.started_at),
      finishedAt: time(j.finished_at),
      queuedDuration: num(j.queued_duration),
      duration: num(j.duration),
      retried: bool(j.retried),
      allowFailure: bool(j.allow_failure),
      manual: str(j.when) === 'manual',
      failureReason: str(j.failure_reason) || null,
      webUrl: str(j.web_url) || null,
      ...(num(j.coverage) !== null ? { coverage: num(j.coverage) } : {}),
    });
  }
  return out;
}

const CASE_OUTPUT_CAP = 4_000;

/** REST /pipelines/:id/test_report -> counts plus the failing cases only. */
export function parseTestReport(body: unknown): TestReport {
  const r = obj(body);
  const suites: TestReport['suites'] = [];
  const failedCases: FailedCase[] = [];
  for (const sv of arr(r?.test_suites)) {
    const s = obj(sv);
    if (!s) continue;
    const suite = str(s.name);
    suites.push({ name: suite, total: num(s.total_count) ?? 0, failed: num(s.failed_count) ?? 0, errors: num(s.error_count) ?? 0 });
    for (const cv of arr(s.test_cases)) {
      const c = obj(cv);
      if (!c || (c.status !== 'failed' && c.status !== 'error')) continue;
      const raw = str(c.system_output) || str(c.stack_trace);
      failedCases.push({ suite, name: str(c.name), classname: str(c.classname), status: c.status, output: raw ? raw.slice(0, CASE_OUTPUT_CAP) : null });
    }
  }
  return { total: num(r?.total_count) ?? 0, failed: num(r?.failed_count) ?? 0, errors: num(r?.error_count) ?? 0, suites, failedCases };
}

// Runner housekeeping sections that run after the script: the failure is in the section before them.
const AFTER_SCRIPT = new Set(['upload_artifacts_on_failure', 'upload_artifacts_on_success', 'archive_cache', 'archive_cache_on_failure', 'cleanup_file_variables', 'after_script']);

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(token=)[^\s&"']+/gi, '$1[REDACTED]'],
  [/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/(private-token:\s*)\S+/gi, '$1[REDACTED]'],
  [/glpat-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g, '[REDACTED]'],
];

export function redactSecrets(s: string): string {
  let out = s;
  for (const [re, by] of SECRET_PATTERNS) out = out.replace(re, by);
  return out;
}

export interface TraceTail {
  text: string;
  sections: string[];
  failingSection: string | null;
  truncated: boolean;
  /** The tail of the failing section alone (what ran last before the runner's housekeeping), when markers were found. */
  sectionText?: string | null;
}

function cleanTrace(src: string): string[] {
  const cleaned = src.replace(/section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]\r\n]*\])?\r?(?:\x1b\[0K)?/g, '');
  // "\r" rewrites are resolved per line first; then every escape and control goes (a log is untrusted terminal input)
  const lines = cleaned.split('\n').map((l) => {
    const parts = l.split('\r').filter((p) => p !== '');
    return sanitize(parts.length ? parts[parts.length - 1] : '');
  });
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

/** The raw text between the last start marker of a section and its end marker (or the end of the log). */
function sectionSlice(src: string, name: string): string | null {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const starts = [...src.matchAll(new RegExp('section_start:\\d+:' + esc + '(?![A-Za-z0-9_.-])', 'g'))];
  const last = starts[starts.length - 1];
  const endRe = new RegExp('section_end:\\d+:' + esc + '(?![A-Za-z0-9_.-])', 'g');
  endRe.lastIndex = last?.index ?? 0;
  const end = endRe.exec(src);
  // a tail read often starts inside the section: no start marker, only its end
  if (!last || last.index === undefined) return end ? src.slice(0, end.index) : null;
  return src.slice(last.index, end ? end.index : src.length);
}

/**
 * A raw job log -> its last lines, readable. GitLab writes "section_start:<ts>:<name>[opts]\r\x1b[0K" markers inline,
 * often several on one line, and "\r" progress rewrites: both are removed before the line count is taken.
 */
export function traceTail(raw: string, opts: { maxLines?: number; maxBytes?: number }): TraceTail {
  const maxLines = opts.maxLines ?? 200;
  const maxBytes = opts.maxBytes ?? 32_000;
  const src = typeof raw === 'string' ? raw : '';
  const sections: string[] = [];
  for (const m of src.matchAll(/section_(?:start|end):\d+:([A-Za-z0-9_.-]+)/g)) if (!sections.includes(m[1])) sections.push(m[1]);
  const lines = cleanTrace(src);
  const kept = lines.slice(-maxLines);
  let text = redactSecrets(kept.join('\n'));
  let truncated = kept.length < lines.length;
  if (text.length > maxBytes) {
    text = text.slice(text.length - maxBytes);
    truncated = true;
  }
  const failingSection = [...sections].reverse().find((s) => !AFTER_SCRIPT.has(s)) ?? null;
  const slice = failingSection ? sectionSlice(src, failingSection) : null;
  let sectionText: string | null = null;
  if (slice !== null) {
    sectionText = redactSecrets(cleanTrace(slice).slice(-maxLines).join('\n'));
    if (sectionText.length > maxBytes) sectionText = sectionText.slice(sectionText.length - maxBytes);
  }
  return { text, sections, failingSection, truncated, sectionText };
}

const INACTIVE_CAR = new Set(['merged', 'skip_merged']);

/** REST /merge_trains -> MR iid to its car. Position counts active cars per target branch, oldest (lowest id) first. */
export function parseTrains(body: unknown): Map<number, TrainCar> {
  const cars: Array<{ iid: number; id: number; target: string; status: string; pipeline: Record<string, any> | null; createdAt: number | null }> = [];
  for (const v of arr(body)) {
    const c = obj(v);
    const iid = intOf(obj(c?.merge_request)?.iid);
    const id = intOf(c?.id);
    if (!c || iid === null || id === null || INACTIVE_CAR.has(str(c.status))) continue;
    cars.push({ iid, id, target: str(c.target_branch), status: str(c.status), pipeline: obj(c.pipeline), createdAt: time(c.created_at) });
  }
  cars.sort((a, b) => a.id - b.id);
  const rank = new Map<string, number>();
  const out = new Map<number, TrainCar>();
  for (const c of cars) {
    const position = (rank.get(c.target) ?? 0) + 1;
    rank.set(c.target, position);
    out.set(c.iid, { position, carId: c.id, status: c.status, pipelineId: intOf(c.pipeline?.id), pipelineStatus: ciStatus(c.pipeline?.status), createdAt: c.createdAt });
  }
  return out;
}

/** REST /merge_trains -> every active car, in train order (oldest first) per target branch, for the train diagram. */
export function parseTrainCars(body: unknown): TrainCarInfo[] {
  const out: TrainCarInfo[] = [];
  for (const v of arr(body)) {
    const c = obj(v);
    const mr = obj(c?.merge_request);
    const iid = intOf(mr?.iid);
    const id = intOf(c?.id);
    if (!c || iid === null || id === null || INACTIVE_CAR.has(str(c.status))) continue;
    const p = obj(c.pipeline);
    out.push({ carId: id, iid, title: sanitize(str(mr?.title)).replace(/\s+/g, ' ').trim().slice(0, 200), user: str(obj(c.user)?.username), target: str(c.target_branch), status: str(c.status), pipelineId: intOf(p?.id), pipelineStatus: ciStatus(p?.status), startedAt: time(p?.created_at) ?? time(c.created_at), createdAt: time(c.created_at), url: str(mr?.web_url) || null });
  }
  return out.sort((a, b) => a.carId - b.carId);
}

export function parseTodos(body: unknown): Todo[] {
  const out: Todo[] = [];
  for (const v of arr(body)) {
    const t = obj(v);
    const id = intOf(t?.id);
    if (!t || id === null) continue;
    out.push({
      id,
      action: str(t.action_name),
      targetType: str(t.target_type),
      targetIid: intOf(obj(t.target)?.iid),
      projectPath: str(obj(t.project)?.path_with_namespace),
      title: str(obj(t.target)?.title),
      url: str(t.target_url),
      state: str(t.state),
      createdAt: time(t.created_at),
      author: str(obj(t.author)?.username),
      targetAuthor: str(obj(obj(t.target)?.author)?.username),
      body: (str(t.body) || str(obj(t.target)?.description)).slice(0, 600),
    });
  }
  return out;
}

export function parseMasterPipelines(body: unknown): PipelineRef[] {
  const out: PipelineRef[] = [];
  for (const v of arr(body)) {
    const p = obj(v);
    const id = intOf(p?.id);
    if (!p || id === null) continue;
    out.push({ id, iid: intOf(p.iid), status: ciStatus(p.status), sha: str(p.sha), ref: str(p.ref), createdAt: time(p.created_at), webUrl: str(p.web_url), ...(typeof p.source === 'string' && p.source ? { source: p.source } : {}) });
  }
  return out;
}

/**
 * Sources whose pipeline does not say whether the branch is healthy: a scheduled job (LokkiApp's hourly "La Purge", 2 jobs, runs on
 * master's head and passes while the real master pipeline of that same commit failed), a child or downstream pipeline, an on-demand
 * scan or a policy run. Verified on gitlab.com 2026-11-27: REST /projects/:id/pipelines?ref=master carries "source".
 */
const NOT_BRANCH_HEALTH = new Set(['schedule', 'parent_pipeline', 'pipeline', 'ondemand_dast_scan', 'ondemand_dast_validation', 'security_orchestration_policy', 'container_registry_push', 'duo_workflow']);

/** A pipeline that says whether its branch is healthy (push, web, merge train, api…). A pipeline with no source (old cache) counts. */
export function isBranchHealthPipeline(p: PipelineRef): boolean {
  return !p.source || !NOT_BRANCH_HEALTH.has(p.source);
}

/** Newest first in, newest first out: the branch's own pipelines (at most `keep`), and the newest scheduled one apart. */
export function splitBranchPipelines(list: PipelineRef[], keep = 5): { pipelines: PipelineRef[]; schedule: PipelineRef | null } {
  return { pipelines: list.filter(isBranchHealthPipeline).slice(0, keep), schedule: list.find((p) => p.source === 'schedule') ?? null };
}

/** GraphQL durations query (aliases "mr" and "r0".."rN" for the refs, in order) -> seconds of recent green pipelines. */
export function parseDurations(body: unknown, refs: string[]): { mr: number[]; byRef: Record<string, number[]> } | null {
  const p = obj(obj(obj(body)?.data)?.project);
  if (!p) return null;
  const durs = (v: unknown) => nodes(v).map((n) => num(obj(n)?.duration)).filter((d): d is number => d !== null && d > 0);
  const byRef: Record<string, number[]> = {};
  refs.forEach((r, i) => { byRef[r] = durs(p['r' + i]); });
  return { mr: durs(p.mr), byRef };
}

/** REST /merge_requests/:iid/discussions -> the unresolved resolvable threads, first note each. Bodies are untrusted text. */
export function parseThreads(body: unknown): Thread[] {
  const out: Thread[] = [];
  for (const v of arr(body)) {
    const d = obj(v);
    const notes = arr(d?.notes).map(obj).filter((n): n is Record<string, any> => n !== null);
    const first = notes[0];
    if (!d || !first || first.system === true || first.resolvable !== true || first.resolved === true) continue;
    const pos = obj(first.position);
    out.push({
      id: str(d.id),
      author: str(obj(first.author)?.username),
      body: str(first.body),
      path: str(pos?.new_path) || str(pos?.old_path) || null,
      line: num(pos?.new_line) ?? num(pos?.old_line),
      replies: Math.max(0, notes.length - 1),
    });
  }
  return out;
}

/** REST /merge_requests/:iid -> its state ("opened", "merged", "closed", "locked"). */
export function parseMrState(body: unknown): MrState | null {
  const m = obj(body);
  if (!m || typeof m.state !== 'string') return null;
  return { state: m.state, mergedAt: time(m.merged_at), mergeCommitSha: str(m.merge_commit_sha) || null, squashCommitSha: str(m.squash_commit_sha) || null };
}

/** REST /repository/commits/:sha/refs?type=branch -> the names of the branches that contain the commit. */
export function parseCommitBranches(body: unknown): string[] {
  return arr(body).map(obj).filter((r): r is Record<string, any> => !!r && r.type === 'branch').map((r) => str(r.name)).filter(Boolean);
}


/* ---------- lot 3 ---------- */

/** REST /merge_trains?scope=complete -> seconds each merged car took from joining to merging (the train ETA sample). */
export function parseTrainDurations(body: unknown): number[] {
  return arr(body).map(obj).filter((c): c is Record<string, any> => !!c && c.status === 'merged')
    .map((c) => num(c.duration)).filter((d): d is number => d !== null && d > 0);
}

/** REST /merge_trains?scope=complete -> the merged cars (newest first as GitLab sends them), for the train history. */
export function parseTrainDone(body: unknown): TrainDone[] {
  const out: TrainDone[] = [];
  for (const v of arr(body)) {
    const c = obj(v);
    const mr = obj(c?.merge_request);
    const iid = intOf(mr?.iid);
    const secs = num(c?.duration);
    if (!c || c.status !== 'merged' || iid === null || secs === null || secs <= 0) continue;
    out.push({ iid, title: sanitize(str(mr?.title)).replace(/\s+/g, ' ').trim().slice(0, 120), user: str(obj(c.user)?.username), target: str(c.target_branch), secs, mergedAt: time(c.merged_at) ?? time(c.updated_at), pipelineId: intOf(obj(c.pipeline)?.id) });
  }
  return out.sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0));
}

/** REST /repository/branches/:branch -> its head commit. */
export function parseBranchHead(body: unknown, at: number): BranchHead | null {
  const c = obj(obj(body)?.commit);
  const sha = str(c?.id);
  return sha ? { sha, title: str(c?.title), at } : null;
}

export interface Deployment { id: number; environment: string; status: string; ref: string; sha: string; createdAt: number | null }

/** REST /deployments (newest first) -> deployments. The environments list carries no last deployment: this is where it is. */
export function parseDeployments(body: unknown): Deployment[] {
  const out: Deployment[] = [];
  for (const v of arr(body)) {
    const d = obj(v);
    const id = intOf(d?.id);
    const env = str(obj(d?.environment)?.name);
    if (!d || id === null || !env) continue;
    out.push({ id, environment: env, status: str(d.status), ref: str(d.ref), sha: str(d.sha), createdAt: time(d.created_at) });
  }
  return out;
}

/**
 * One run of a job. status absent = success (caches written before failed runs were kept). coverage: the % the job reported;
 * ref: the pipeline's ref ("master", "refs/merge-requests/219/merge"); at: when the job was created.
 */
export interface JobRun { name: string; duration: number; pipelineId: number | null; status?: CiStatus; coverage?: number | null; ref?: string; at?: number | null }

/** REST /projects/:id/jobs?scope[]=success&scope[]=failed… -> name, seconds, status, coverage and ref of each run (the duration history and the job grid). */
export function parseJobHistory(body: unknown): JobRun[] {
  const out: JobRun[] = [];
  for (const v of arr(body)) {
    const j = obj(v);
    const d = num(j?.duration);
    if (!j || d === null || d <= 0 || !str(j.name)) continue;
    const status = ciStatus(j.status);
    const run: JobRun = { name: str(j.name), duration: d, pipelineId: intOf(obj(j.pipeline)?.id) };
    if (status !== 'success' && status !== 'unknown') run.status = status;
    if (num(j.coverage) !== null) run.coverage = num(j.coverage);
    if (str(j.ref)) run.ref = str(j.ref);
    if (time(j.created_at) !== null) run.at = time(j.created_at);
    out.push(run);
  }
  return out;
}

/** Green runs (what every median reads) apart from the failed / canceled ones (the job grid only). */
export function splitJobHistory(all: JobRun[]): { runs: JobRun[]; other: JobRun[] } {
  const runs: JobRun[] = [];
  const other: JobRun[] = [];
  for (const r of all) (r.status === undefined || r.status === 'success' ? runs : other).push(r);
  return { runs, other };
}

export interface ProofReport { noProof: string | null; units: Array<{ unit: string; reuse: boolean; reason: string }> }

/**
 * The proof job's text artifact: "REUSE  <unit>  <reason>" / "RUN    <unit>  <reason>" lines, or one
 * "NO PROOF (<why>): every job runs." line when it fails closed. Untrusted CI text: sanitized.
 */
export function parseProofText(text: unknown): ProofReport {
  const units: ProofReport['units'] = [];
  let noProof: string | null = null;
  for (const raw of (typeof text === 'string' ? text : '').split('\n')) {
    const line = sanitize(raw).trim();
    const np = /^NO PROOF\s*(?:\((.*)\))?/.exec(line);
    if (np) {
      noProof = np[1] || 'no reason given';
      continue;
    }
    const m = /^(REUSE|RUN)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) units.push({ unit: m[2], reuse: m[1] === 'REUSE', reason: m[3].trim() });
  }
  return { noProof, units };
}
