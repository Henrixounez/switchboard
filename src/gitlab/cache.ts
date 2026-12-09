import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { withFileLock } from '../state/lock.ts';
import type { TraceTail } from './parse.ts';
import type { FailedCase, Fleet, FleetEvent, Job, PipelineNeeds, PipelineRef, TestReport } from './types.ts';
import type { ApiStatus } from './glab.ts';

export function gitlabDir(): string { return join(stateDir(), 'gitlab'); }
export function fleetFile(): string { return join(gitlabDir(), 'fleet.json'); }
export function gitlabEventsFile(): string { return join(gitlabDir(), 'events.jsonl'); }
export function focusFile(): string { return join(gitlabDir(), 'focus.json'); }
export function jobsFile(pipelineId: number): string { return join(gitlabDir(), 'jobs', pipelineId + '.json'); }
export function reportFile(pipelineId: number): string { return join(gitlabDir(), 'reports', pipelineId + '.json'); }
export function traceFile(jobId: number): string { return join(gitlabDir(), 'trace', jobId + '.json'); }
export function needsFile(pipelineId: number): string { return join(gitlabDir(), 'needs', pipelineId + '.json'); }

/**
 * The poller's whole state, persisted so a restarted watcher keeps the cadence and, above all, the auth backoff.
 * fleet is the last good fleet: kept through errors (stale-while-revalidate).
 */
export interface FleetCache {
  fetchedAt: number;
  status: 'ok' | ApiStatus;
  fleet: Fleet | null;
  error?: string;
  /** Epoch ms of the last attempt, successful or not. */
  attemptedAt: number;
  /** No fleet call before this. */
  nextAt: number;
  /** No call of any kind before this (auth backoff, Retry-After, spent rate limit). */
  holdUntil: number | null;
  consecutiveErrors: number;
  /** Projects whose merge_trains endpoint refused (403/404), skipped until the epoch ms. */
  trainsSkip?: Record<string, number>;
}

const jsonMemo = new Map<string, { sig: string; value: unknown }>();
/** A file younger than this may still be rewritten inside the same mtime tick with the same size: not trusted as unchanged. */
const MEMO_SETTLE_MS = 25;

/**
 * parse() of a cache file, run again only when the file changed (inode, size or mtime: the writers rename a new file over it).
 * The dashboard reads these files several times per refresh; the value is shared between callers, so none may mutate it.
 * A missing file clears the memo and gives parse()'s own answer. stat comes before the read: a write in between only costs one more read.
 */
export function readJsonMemo<T>(path: string, parse: () => T): T {
  let st;
  try { st = statSync(path); } catch { jsonMemo.delete(path); return parse(); }
  const sig = st.ino + ':' + st.size + ':' + st.mtimeMs;
  const hit = jsonMemo.get(path);
  if (hit && hit.sig === sig) return hit.value as T;
  const value = parse();
  if (Date.now() - st.mtimeMs > MEMO_SETTLE_MS) jsonMemo.set(path, { sig, value });
  else jsonMemo.delete(path);
  return value;
}
/** A write by this process: the next read parses again whatever the stat says. */
export function forgetJsonMemo(path: string): void { jsonMemo.delete(path); }

export function readFleetCache(): FleetCache | null { return readJsonMemo(fleetFile(), () => readJson<FleetCache>(fleetFile())); }
export function writeFleetCache(c: FleetCache): void { writeJsonAtomic(fleetFile(), c); forgetJsonMemo(fleetFile()); }

export interface FleetView {
  fleet: Fleet | null;
  status: 'pending' | 'fresh' | 'stale' | 'auth-error' | 'rate-limited' | 'error';
  fetchedAt: number | null;
  stale: boolean;
  error?: string;
}

/** What to show from the cache alone. Stale data is still shown; the status says why it is not fresh. */
export function fleetView(c: FleetCache | null, now: number, freshMs: number): FleetView {
  if (!c) return { fleet: null, status: 'pending', fetchedAt: null, stale: false };
  const stale = !c.fleet || now - c.fetchedAt > freshMs;
  const err = c.error ? { error: c.error } : {};
  if (c.status === 'auth') return { fleet: c.fleet, status: 'auth-error', fetchedAt: c.fleet ? c.fetchedAt : null, stale, ...err };
  if (c.status === 'rate-limited') return { fleet: c.fleet, status: 'rate-limited', fetchedAt: c.fleet ? c.fetchedAt : null, stale, ...err };
  if (c.status !== 'ok') return { fleet: c.fleet, status: 'error', fetchedAt: c.fleet ? c.fetchedAt : null, stale, ...err };
  return { fleet: c.fleet, status: stale ? 'stale' : 'fresh', fetchedAt: c.fetchedAt, stale };
}

/** Append transitions to events.jsonl, keeping the last `keep` lines. Lot 2 reads it with an id cursor. */
export function appendFleetEvents(events: FleetEvent[], keep: number): void {
  if (events.length === 0) return;
  const path = gitlabEventsFile();
  withFileLock(path + '.lock', () => {
    let lines: string[] = [];
    try { lines = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { /* first write */ }
    lines.push(...events.map((e) => JSON.stringify(e)));
    writeTextAtomic(path, lines.slice(-keep).join('\n') + '\n');
  });
}

export function readFleetEvents(): FleetEvent[] {
  try {
    return readFileSync(gitlabEventsFile(), 'utf8').split('\n').filter(Boolean).flatMap((l) => {
      try { return [JSON.parse(l) as FleetEvent]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

function writeTextAtomic(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export interface Focus { jobId: number; projectPath: string; setAt: number }

/** Lot 2's entry to follow one job's log every few seconds; null stops it. Read by the poller on its next tick. */
export function setFocus(target: { jobId: number; projectPath: string } | null, now: number = Date.now()): void {
  if (!target) {
    try { unlinkSync(focusFile()); } catch { /* not focused */ }
    return;
  }
  writeJsonAtomic(focusFile(), { jobId: target.jobId, projectPath: target.projectPath, setAt: now } satisfies Focus);
}

export function readFocus(): Focus | null {
  const f = readJson<Focus>(focusFile());
  return f && typeof f.jobId === 'number' && typeof f.projectPath === 'string' ? f : null;
}

export interface TraceCache { fetchedAt: number; jobId: number; status: string; tail: TraceTail }
export function writeTrace(t: TraceCache): void { writeJsonAtomic(traceFile(t.jobId), t); }
export function readTrace(jobId: number): TraceCache | null { return readJson<TraceCache>(traceFile(jobId)); }

/** status: the pipeline's status when the jobs were read (a child pipeline's jobs are read again when it moves). */
export interface JobsCache { fetchedAt: number; pipelineId: number; jobs: Job[]; status?: string }
export function writeJobs(c: JobsCache): void { writeJsonAtomic(jobsFile(c.pipelineId), c); }
export function readJobs(pipelineId: number): JobsCache | null { return readJson<JobsCache>(jobsFile(pipelineId)); }

/** Job dependencies of a pipeline (needs: and the previous-stage rule), once per pipeline id: they do not change inside a pipeline. */
export function writeNeeds(c: PipelineNeeds): void { writeJsonAtomic(needsFile(c.pipelineId), c); }
export function readNeeds(pipelineId: number): PipelineNeeds | null { return readJson<PipelineNeeds>(needsFile(pipelineId)); }

export interface ReportCache { fetchedAt: number; pipelineId: number; report: TestReport }

/**
 * Merge a fresh report into the stored one: failing cases are only ever added.
 * A retry overwrites GitLab's report, so a case seen failing once must survive the retry's green report.
 */
export function mergeReport(pipelineId: number, report: TestReport, now: number): ReportCache {
  const prev = readJson<ReportCache>(reportFile(pipelineId));
  const key = (c: FailedCase) => c.suite + '\0' + c.classname + '\0' + c.name;
  const seen = new Set(report.failedCases.map(key));
  const kept = (prev?.report.failedCases ?? []).filter((c) => !seen.has(key(c)));
  const merged: ReportCache = { fetchedAt: now, pipelineId, report: { ...report, failedCases: [...kept, ...report.failedCases] } };
  writeJsonAtomic(reportFile(pipelineId), merged);
  return merged;
}
export function readReport(pipelineId: number): ReportCache | null { return readJson<ReportCache>(reportFile(pipelineId)); }

export function hasFleetCache(): boolean { return existsSync(fleetFile()); }

/* ---------- lot 2 ---------- */

const safeKey = (key: string): string => key.replace(/[^A-Za-z0-9._-]+/g, '_');

/** The plain-text log tail of a job (failing section when found), the path a failure brief points at. */
export function traceLogFile(jobId: number): string { return join(gitlabDir(), 'trace', jobId + '.log'); }
export function writeTraceLog(jobId: number, text: string): string {
  const p = traceLogFile(jobId);
  writeTextAtomic(p, text.endsWith('\n') ? text : text + '\n');
  return p;
}

export interface DurationsEntry { fetchedAt: number; mr: number[]; byRef: Record<string, number[]> }
export function durationsFile(): string { return join(gitlabDir(), 'durations.json'); }
export function readDurations(): Record<string, DurationsEntry> { return readJson<Record<string, DurationsEntry>>(durationsFile()) ?? {}; }
export function writeDurations(projectPath: string, e: DurationsEntry): void {
  withFileLock(durationsFile() + '.lock', () => writeJsonAtomic(durationsFile(), { ...readDurations(), [projectPath]: e }));
}

export interface HistoryCache { fetchedAt: number; headPipelineId: number | null; pipelines: PipelineRef[] }
export function historyFile(mrKey: string): string { return join(gitlabDir(), 'mr', safeKey(mrKey), 'pipelines.json'); }
export function readHistory(mrKey: string): HistoryCache | null { return readJson<HistoryCache>(historyFile(mrKey)); }
export function writeHistory(mrKey: string, c: HistoryCache): void { writeJsonAtomic(historyFile(mrKey), c); }

export interface Thread { id: string; author: string; body: string; path: string | null; line: number | null; replies: number }
export interface ThreadsCache { fetchedAt: number; unresolved: number; threads: Thread[] }
export function threadsFile(mrKey: string): string { return join(gitlabDir(), 'mr', safeKey(mrKey), 'threads.json'); }
export function readThreads(mrKey: string): ThreadsCache | null { return readJson<ThreadsCache>(threadsFile(mrKey)); }
export function writeThreads(mrKey: string, c: ThreadsCache): void { writeJsonAtomic(threadsFile(mrKey), c); }

/** Failed master pipelines whose reports are saved under reports/: the flake history. */
export interface MasterHistory { fetchedAt: number; pipelineIds: number[] }
export function masterHistoryFile(): string { return join(gitlabDir(), 'master-history.json'); }
export function readMasterHistory(): Record<string, MasterHistory> { return readJson<Record<string, MasterHistory>>(masterHistoryFile()) ?? {}; }
export function writeMasterHistory(projectPath: string, h: MasterHistory): void {
  withFileLock(masterHistoryFile() + '.lock', () => writeJsonAtomic(masterHistoryFile(), { ...readMasterHistory(), [projectPath]: h }));
}

/** Classifier verdicts of one pipeline, by job id: the raw verdict line and its parsed kind. */
export interface VerdictsCache { fetchedAt: number; pipelineId: number; jobs: Record<string, { kind: string; retry: boolean; text: string }>; error?: string }
export function verdictsFile(pipelineId: number): string { return join(gitlabDir(), 'verdicts', pipelineId + '.json'); }
export function readVerdicts(pipelineId: number): VerdictsCache | null { return readJson<VerdictsCache>(verdictsFile(pipelineId)); }
export function writeVerdicts(c: VerdictsCache): void {
  withFileLock(verdictsFile(c.pipelineId) + '.lock', () => {
    const prev = readVerdicts(c.pipelineId);
    writeJsonAtomic(verdictsFile(c.pipelineId), { ...c, jobs: { ...(prev?.jobs ?? {}), ...c.jobs } });
  });
}

/** A push was seen (phase hook): poll the fleet now and often for a few minutes, so the new pipeline shows within seconds. */
export function kickFile(): string { return join(gitlabDir(), 'kick.json'); }
export function writeKick(at: number): void { writeJsonAtomic(kickFile(), { at }); }
export function readKick(): number | null {
  const k = readJson<{ at: number }>(kickFile());
  return k && typeof k.at === 'number' ? k.at : null;
}

/** An open dashboard renews this: the watcher stays up (and keeps polling) while someone looks. */
export function dashAliveFile(): string { return join(gitlabDir(), 'dash-alive.json'); }
export function touchDashAlive(at: number): void { writeJsonAtomic(dashAliveFile(), { at }); }
export function readDashAlive(): number | null {
  const k = readJson<{ at: number }>(dashAliveFile());
  return k && typeof k.at === 'number' ? k.at : null;
}

/** Which events.jsonl entries the alert consumer has handled. */
export interface AlertCursor { id: string; at: number }
export function alertCursorFile(): string { return join(gitlabDir(), 'alerts-cursor.json'); }
export function readAlertCursor(): AlertCursor | null { return readJson<AlertCursor>(alertCursorFile()); }
export function writeAlertCursor(c: AlertCursor): void { writeJsonAtomic(alertCursorFile(), c); }
