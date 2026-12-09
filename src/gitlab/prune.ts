import { readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { gitlabDir, readFleetCache, readFocus, readHistory, readJobs, readMasterHistory } from './cache.ts';
import { readBeyond, readDropped, readMerged, readSnoozes } from './lot3-cache.ts';
import { readReleaseState } from './release-watch.ts';

/**
 * The watcher's per-pipeline and per-job read caches (gitlab/trace, needs, reports, jobs, mr) are written for every pipeline it ever
 * looked at and never removed. This removes the ones that are both old and no longer pointed at by the current state.
 * Conservative by construction: a name it cannot attribute stays, any doubt about what is still referenced (no fleet cache, an
 * unreadable one, a stale one, a reader that throws) removes nothing, and the walk is readdir + stat; only the references are read.
 */

export type PruneDir = 'trace' | 'needs' | 'reports' | 'jobs' | 'mr';
/** removed: files (mr: whole MR directories) deleted, or that a dry run would delete; kept: the others; bytes: size of the removed files. */
export interface DirResult { removed: number; kept: number; bytes: number; /** Dry run only: what would go. */ would?: string[] }
export interface PruneResult { dryRun: boolean; /** Why nothing was looked at (the references could not be trusted), else null. */ skipped: string | null; dirs: Record<PruneDir, DirResult> }
export interface PruneOpts { dryRun?: boolean; /** Default 14 days: only files whose mtime is older go. */ maxAgeMs?: number; /** Default 7 days: a fleet cache older than this says nothing about what is current. */ maxFleetAgeMs?: number }

export const PRUNE_MAX_AGE_MS = 14 * 86_400_000;
const FLEET_MAX_AGE_MS = 7 * 86_400_000;
const DIRS: PruneDir[] = ['trace', 'needs', 'reports', 'jobs', 'mr'];

/** The same key-to-directory mapping as cache.ts (historyFile / threadsFile). */
const safeKey = (key: string): string => key.replace(/[^A-Za-z0-9._-]+/g, '_');

interface Refs { pipelines: Set<string>; jobs: Set<string>; mrDirs: Set<string> }

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null;
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

function emptyResult(dryRun: boolean, skipped: string | null): PruneResult {
  const dirs = {} as Record<PruneDir, DirResult>;
  for (const d of DIRS) dirs[d] = { removed: 0, kept: 0, bytes: 0, ...(dryRun ? { would: [] } : {}) };
  return { dryRun, skipped, dirs };
}

/** Every pipeline id, job id and MR directory the current state still points at; null when that cannot be told. */
function collectRefs(now: number, maxFleetAgeMs: number): Refs | string {
  const fc = readFleetCache();
  if (!fc?.fleet) return 'no fleet cache';
  if (!(now - fc.fetchedAt <= maxFleetAgeMs)) return 'fleet cache is stale';
  const pipelines = new Set<string>();
  const jobs = new Set<string>();
  const mrDirs = new Set<string>();
  const pid = (v: unknown) => { if (typeof v === 'number') pipelines.add(String(v)); };
  const jid = (v: unknown) => { if (typeof v === 'number') jobs.add(String(v)); };
  const mrKey = (k: unknown) => { if (typeof k === 'string') mrDirs.add(safeKey(k)); };

  // the fleet: each MR's head pipeline, its child pipelines, every job, its train car, and its pipeline history (the reports of a retried pipeline)
  for (const mr of list(fc.fleet.mrs)) {
    mrKey(mr?.key);
    const p = mr?.pipeline;
    if (isObj(p)) {
      pid(p.id);
      for (const dn of list(p.downstream)) pid(dn?.id);
      for (const s of list(p.stages)) for (const j of list(s?.jobs)) jid(j?.id);
    }
    pid(mr?.train?.pipelineId);
    pid(mr?.trainGone?.car?.pipelineId);
    if (typeof mr?.key === 'string') {
      const h = readHistory(mr.key);
      pid(h?.headPipelineId);
      for (const p2 of list(h?.pipelines)) pid(p2?.id);
    }
  }
  for (const cars of Object.values(fc.fleet.trains ?? {})) for (const c of list(cars)) pid(c?.pipelineId);

  // the reads beyond the fleet
  for (const e of Object.values(readBeyond())) {
    if (!isObj(e)) continue;
    for (const p of list(e.master?.pipelines)) pid(p?.id);
    pid(e.master?.schedule?.id);
    pid(e.manual?.pipelineId);
    pid(e.masterJobs?.pipelineId);
    for (const r of [...list(e.jobHistory?.runs), ...list(e.jobHistory?.other)]) pid(r?.pipelineId);
    for (const d of list(e.trainDurations?.done)) pid(d?.pipelineId);
    for (const l of list(e.trainLeft)) { pid(l?.pipelineId); jid(l?.failedJob?.id); }
  }
  for (const h of Object.values(readMasterHistory())) for (const id of list(h?.pipelineIds)) pid(id);

  // the release lanes (the pipelines they draw, their jobs, the ids already announced: a pipeline id or a job id, kept as both)
  const rel = readReleaseState();
  for (const w of Object.values(rel?.watch ?? {})) {
    if (!isObj(w)) continue;
    for (const snap of [w.master, w.tag, ...list(w.runs)]) {
      pid(snap?.id);
      for (const j of list(snap?.jobs)) jid(j?.id);
    }
    for (const k of Object.keys(isObj(w.announced) ? w.announced : {})) {
      const m = /:(\d+)$/.exec(k);
      if (m) { pipelines.add(m[1]); jobs.add(m[1]); }
    }
  }

  // MRs the dashboard may still show or act on
  for (const k of Object.keys(readMerged())) mrKey(k);
  for (const k of Object.keys(readDropped())) mrKey(k);
  for (const k of Object.keys(readSnoozes())) mrKey(k);

  // the followed job, and the jobs of every pipeline still referenced (their logs)
  jid(readFocus()?.jobId);
  for (const id of [...pipelines]) for (const j of list(readJobs(Number(id))?.jobs)) jid(j?.id);
  return { pipelines, jobs, mrDirs };
}

function statOr(path: string): { mtimeMs: number; size: number; dir: boolean } | null {
  try { const s = statSync(path); return { mtimeMs: s.mtimeMs, size: s.size, dir: s.isDirectory() }; } catch { return null; }
}

function names(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

/** Delete one file when it is still as old as it was when judged (the poller may have rewritten it since). True when gone (or would be). */
function drop(path: string, cutoff: number, dryRun: boolean): boolean {
  if (dryRun) return true;
  try {
    const again = statOr(path);
    if (!again || again.mtimeMs >= cutoff) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the cache files that are older than maxAgeMs (14 days) and not referenced by the current state. Best effort and quiet:
 * it never throws, a file it cannot remove is skipped. dryRun removes nothing and lists what would go.
 * Naming: jobs, needs and reports are <pipeline id>.json, trace is <job id>.json and .log, mr is one directory per merge request
 * (pipelines.json, threads.json). Anything else stays.
 */
export function pruneGitlabCache(now: number, opts: PruneOpts = {}): PruneResult {
  const dryRun = opts.dryRun === true;
  const cutoff = now - (opts.maxAgeMs ?? PRUNE_MAX_AGE_MS);
  let refs: Refs | string;
  try {
    refs = collectRefs(now, opts.maxFleetAgeMs ?? FLEET_MAX_AGE_MS);
  } catch {
    return emptyResult(dryRun, 'references unreadable');
  }
  if (typeof refs === 'string') return emptyResult(dryRun, refs);
  const res = emptyResult(dryRun, null);
  const base = gitlabDir();

  const flat = (d: PruneDir, pattern: RegExp, referenced: Set<string>) => {
    const r = res.dirs[d];
    for (const name of names(join(base, d))) {
      try {
        const m = pattern.exec(name);
        const path = join(base, d, name);
        const st = statOr(path);
        if (!m || !st || st.dir || st.mtimeMs >= cutoff || referenced.has(String(Number(m[1])))) { r.kept++; continue; }
        if (drop(path, cutoff, dryRun)) { r.removed++; r.bytes += st.size; r.would?.push(name); } else r.kept++;
      } catch { r.kept++; }
    }
  };
  flat('jobs', /^(\d+)\.json$/, refs.pipelines);
  flat('needs', /^(\d+)\.json$/, refs.pipelines);
  flat('reports', /^(\d+)\.json$/, refs.pipelines);
  flat('trace', /^(\d+)\.(?:json|log)$/, refs.jobs);

  const r = res.dirs.mr;
  const KNOWN = new Set(['pipelines.json', 'threads.json']);
  for (const name of names(join(base, 'mr'))) {
    try {
      const dir = join(base, 'mr', name);
      const st = statOr(dir);
      const kids = st?.dir ? names(dir) : [];
      // a directory named like safeKey(group/project!iid), holding only what cache.ts writes, whose newest file is old, and no MR still points at
      if (!st?.dir || !/^[A-Za-z0-9._-]+_\d+$/.test(name) || refs.mrDirs.has(name) || kids.some((k) => !KNOWN.has(k))) { r.kept++; continue; }
      let newest = st.mtimeMs;
      const files: Array<{ path: string; size: number }> = [];
      for (const k of kids) {
        const fs = statOr(join(dir, k));
        if (!fs || fs.dir) { newest = Infinity; break; }
        newest = Math.max(newest, fs.mtimeMs);
        files.push({ path: join(dir, k), size: fs.size });
      }
      if (newest >= cutoff) { r.kept++; continue; }
      let gone = true;
      for (const f of files) {
        if (drop(f.path, cutoff, dryRun)) r.bytes += f.size;
        else gone = false;
      }
      if (gone && !dryRun) {
        try { rmdirSync(dir); } catch { gone = false; }
      }
      if (gone) { r.removed++; r.would?.push(name + '/'); } else r.kept++;
    } catch { r.kept++; }
  }
  return res;
}
