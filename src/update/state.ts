/**
 * The update check's state: what the last `git fetch` of the checkout found, the audit log of every apply, the run claim and the
 * stamps a running process compares to learn that its code was replaced. Everything here is plain files under the state dir.
 */
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateConfig } from '../config.ts';
import { updateFile, updateLogFile, updateRunFile } from '../paths.ts';
import { pidAlive } from '../proc.ts';
import { withFileLock } from '../state/lock.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { codeRoot, readVersionStamp } from '../install/app.ts';

export interface ApplyRecord {
  at: number;
  ok: boolean;
  /** Where it stopped: check, refused, pull, tests, copy, nothing (already current) or done. */
  stage: string;
  message: string;
  from?: string;
  to?: string;
  commits: number;
  by: 'auto' | 'manual';
}

export interface UpdateState {
  checkedAt: number;
  /** Commits on origin/main that HEAD lacks, and local commits origin/main lacks. */
  behind: number;
  ahead: number;
  /** Subjects of the incoming commits, newest first (capped). */
  subjects: string[];
  /** Why the last check could not read origin; behind / ahead / subjects are then the previous check's. */
  error?: string;
  branch?: string;
  headSha?: string;
  remoteSha?: string;
  /** The commit the installed copy was copied from (its version stamp); null when it has none. */
  installedSha?: string | null;
  /** Why an update would be refused right now (dirty tree, not on main, local commits); only set while behind. */
  blocked?: string;
  /** The remote commit the inbox was last told about: one notification per version. */
  notifiedSha?: string;
  lastApply?: ApplyRecord;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Pure: a parsed update.json, or null when it is not one. Unknown fields are dropped, wrong types too. */
export function parseUpdateState(v: unknown): UpdateState | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!isNum(o.checkedAt)) return null;
  const str = (k: string): string | undefined => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
  const la = o.lastApply as Record<string, unknown> | undefined;
  const lastApply: ApplyRecord | undefined = la && isNum(la.at) && typeof la.ok === 'boolean' && typeof la.message === 'string'
    ? { at: la.at, ok: la.ok, stage: String(la.stage ?? ''), message: la.message, commits: isNum(la.commits) ? la.commits : 0, by: la.by === 'auto' ? 'auto' : 'manual', ...(typeof la.from === 'string' ? { from: la.from } : {}), ...(typeof la.to === 'string' ? { to: la.to } : {}) }
    : undefined;
  return {
    checkedAt: o.checkedAt,
    behind: isNum(o.behind) ? Math.max(0, Math.floor(o.behind)) : 0,
    ahead: isNum(o.ahead) ? Math.max(0, Math.floor(o.ahead)) : 0,
    subjects: Array.isArray(o.subjects) ? o.subjects.filter((s): s is string => typeof s === 'string') : [],
    ...(str('error') ? { error: str('error') } : {}),
    ...(str('branch') ? { branch: str('branch') } : {}),
    ...(str('headSha') ? { headSha: str('headSha') } : {}),
    ...(str('remoteSha') ? { remoteSha: str('remoteSha') } : {}),
    ...(typeof o.installedSha === 'string' || o.installedSha === null ? { installedSha: o.installedSha as string | null } : {}),
    ...(str('blocked') ? { blocked: str('blocked') } : {}),
    ...(str('notifiedSha') ? { notifiedSha: str('notifiedSha') } : {}),
    ...(lastApply ? { lastApply } : {}),
  };
}

/** The cached state; null before the first check. Never throws. */
export function readUpdateState(file: string = updateFile()): UpdateState | null {
  return parseUpdateState(readJson<unknown>(file));
}

export function writeUpdateState(s: UpdateState, file: string = updateFile()): void {
  writeJsonAtomic(file, s);
}

/** Read-change-write the state under its lock (the watcher, the dashboard's check and a manual `sb update` may all write it). */
export function updateUpdateState(fn: (prev: UpdateState | null) => UpdateState | null, file: string = updateFile()): UpdateState | null {
  return withFileLock(file + '.lock', () => {
    const next = fn(readUpdateState(file));
    if (next) writeUpdateState(next, file);
    return next;
  });
}

/** A start-up check is skipped when the last check is younger than this. */
export const STARTUP_MIN_MS = 10 * 60_000;

/** A failed check is retried after this long at most, whatever update.everyHours says. */
export const RETRY_AFTER_ERROR_MS = 3600_000;

/** Pure: is a check due? Never checked, or the interval (shorter after an error) has passed. */
export function updateDue(cfg: Pick<UpdateConfig, 'mode' | 'everyHours'>, state: UpdateState | null, now: number, opts: { startup?: boolean } = {}): boolean {
  if (cfg.mode === 'off') return false;
  if (!state) return true;
  const every = cfg.everyHours * 3600_000;
  // a start (the dashboard opening, the watcher starting) checks unless the last check is younger than STARTUP_MIN_MS: repeated launches never hammer GitHub
  const wait = opts.startup ? Math.min(every, STARTUP_MIN_MS) : state.error ? Math.min(every, RETRY_AFTER_ERROR_MS) : every;
  return now - state.checkedAt >= wait;
}

/** "just now", "5m", "2h", "3d" ago. */
export function agoText(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86_400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86_400) + 'd ago';
}

export const plural = (n: number, word: string): string => n + ' ' + word + (n === 1 ? '' : 's');

/** Is an update cycle running right now (a live holder of update.run, not stale)? The watcher and the dashboard do not start another. */
export function updateRunActive(now: number, opts: { file?: string; isAlive?: (pid: number) => boolean; staleMs?: number } = {}): boolean {
  const held = readJson<{ pid?: number; at?: number }>(opts.file ?? updateRunFile());
  return !!held && isNum(held.pid) && isNum(held.at) && (opts.isAlive ?? pidAlive)(held.pid) && now - held.at < (opts.staleMs ?? RUN_STALE_MS);
}

/** Pure: the one-line state of the update, for `sb doctor` and `sb update --check`. */
export function describeUpdate(s: UpdateState | null, mode: UpdateConfig['mode'], now: number): { level: 'ok' | 'warn'; text: string } {
  if (mode === 'off') return { level: 'ok', text: 'off (update.mode): nothing is checked' + (s ? '; last check ' + agoText(s.checkedAt, now) + (s.behind ? ', ' + plural(s.behind, 'commit') + ' behind' : '') : '') };
  if (!s) return { level: 'ok', text: 'not checked yet (' + (mode === 'auto' ? 'auto' : 'notify') + ': the watcher or the dashboard checks, "sb update --check" does it now)' };
  const when = 'checked ' + agoText(s.checkedAt, now);
  const behind = s.behind > 0 ? plural(s.behind, 'commit') + ' behind origin/main' : '';
  if (s.error) return { level: 'warn', text: (behind ? behind + '; ' : '') + 'last check failed (' + when + '): ' + s.error };
  if (s.behind > 0) return { level: 'warn', text: s.blocked ? behind + ", can't auto-update: " + s.blocked + ' (' + when + ')' : behind + ' (' + when + (mode === 'auto' ? '; auto will apply it' : '; "sb update" applies it') + ')' };
  if (s.installedSha && s.headSha && s.installedSha !== s.headSha) return { level: 'warn', text: 'the checkout is at ' + s.headSha.slice(0, 7) + ' but the installed copy is at ' + s.installedSha.slice(0, 7) + (s.lastApply && !s.lastApply.ok ? ' (' + s.lastApply.message + ')' : '') + ': "sb self-update" copies it' };
  return { level: 'ok', text: 'up to date (' + when + ')' };
}

/** The audit log of every apply (updates.jsonl, one JSON line each). Never throws: an audit that cannot be written must not undo an update. */
export function appendUpdateLog(entry: Record<string, unknown>, file: string = updateLogFile()): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch {
    /* nothing left to try */
  }
}

/** The run claim: pid and start time in update.run, exclusive create. A dead holder, or one running longer than staleMs, is replaced. */
export const RUN_STALE_MS = 20 * 60_000;
export function claimUpdateRun(now: number, opts: { pid?: number; file?: string; isAlive?: (pid: number) => boolean; staleMs?: number } = {}): boolean {
  const file = opts.file ?? updateRunFile();
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? pidAlive;
  mkdirSync(dirname(file), { recursive: true });
  return withFileLock(file + '.lock', () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(file, JSON.stringify({ pid, at: now }) + '\n', { flag: 'wx' });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
      const held = readJson<{ pid?: number; at?: number }>(file);
      if (held && isNum(held.pid) && isNum(held.at) && held.pid !== pid && isAlive(held.pid) && now - held.at < (opts.staleMs ?? RUN_STALE_MS)) return false;
      try { unlinkSync(file); } catch { /* someone else removed it */ }
    }
    return false;
  });
}

export function releaseUpdateRun(pid: number = process.pid, file: string = updateRunFile()): void {
  try {
    if (readJson<{ pid?: number }>(file)?.pid === pid) unlinkSync(file);
  } catch {
    /* nothing to release */
  }
}

/** What a running process compares: the stamp of the tree it runs from. null: none (a checkout, or an install older than the stamp). */
export interface CodeStamp { sha: string | null; mtimeMs: number }
export function readCodeStamp(root: string = codeRoot()): CodeStamp | null {
  return readVersionStamp(root);
}

/** Pure: did the tree change under a process that started with `start`? A stamp that appeared since counts, a stamp that vanished does not. */
export function stampChanged(start: CodeStamp | null, now: CodeStamp | null): boolean {
  if (!now) return false;
  if (!start) return true;
  return now.mtimeMs !== start.mtimeMs || now.sha !== start.sha;
}
