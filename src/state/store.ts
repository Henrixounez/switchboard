import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { errorsFile, eventsFile, sessionsDir, stateDir } from '../paths.ts';
import type { HookRecord } from './model.ts';
import { withFileLock } from './lock.ts';

/** Session ids come from hook JSON: keep them from escaping the sessions directory. */
export function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function writeJsonAtomic(path: string, value: unknown, mode?: number): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = path + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  writeFileSync(tmp, JSON.stringify(value) + '\n', { mode });
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function recordPath(sessionId: string): string {
  return join(sessionsDir(), safeId(sessionId) + '.json');
}

export function readRecord(sessionId: string): HookRecord | null {
  return readJson<HookRecord>(recordPath(sessionId));
}

export function writeRecord(rec: HookRecord): void {
  writeJsonAtomic(recordPath(rec.sessionId), rec);
}

/**
 * Read-change-write one record under its lock, so two hooks (or a hook and the notifier) of the same session never lose each other's update.
 * fn returns the record to write, or null to leave the file alone.
 */
export function updateRecord(sessionId: string, fn: (prev: HookRecord | null) => HookRecord | null): HookRecord | null {
  return withFileLock(join(sessionsDir(), safeId(sessionId) + '.lock'), () => {
    const next = fn(readRecord(sessionId));
    if (next) writeRecord(next);
    return next;
  });
}

export function listRecords(): HookRecord[] {
  let files: string[] = [];
  try {
    files = readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const out: HookRecord[] = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const r = readJson<HookRecord>(join(sessionsDir(), f));
    if (r && typeof r.sessionId === 'string') out.push(r);
  }
  return out;
}

export function removeRecord(sessionId: string): void {
  try {
    unlinkSync(recordPath(sessionId));
  } catch {
    /* already gone */
  }
}

export function appendEvent(entry: Record<string, unknown>): void {
  mkdirSync(stateDir(), { recursive: true });
  appendFileSync(eventsFile(), JSON.stringify(entry) + '\n');
}

/** Hooks must never fail loudly: errors go to a bounded log instead. */
export function logError(where: string, err: unknown): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
    const path = errorsFile();
    let prev = '';
    if (existsSync(path)) {
      prev = readFileSync(path, 'utf8');
      if (prev.length > 64_000) prev = prev.slice(-32_000);
    }
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    writeFileSync(path, prev + new Date().toISOString() + ' ' + where + ' ' + msg.split('\n').slice(0, 4).join(' | ') + '\n');
  } catch {
    /* nothing left to try */
  }
}
