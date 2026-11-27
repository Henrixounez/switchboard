import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eventsFile, stateDir, transcriptPathGuess } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { projectsDir } from './search.ts';

export interface RestoreCandidate {
  id: string;
  cwd: string;
  title: string;
  lastAt: number;
  lastEvent: string;
  /** The session ended with SessionEnd: closed on purpose, or the machine shut down cleanly. */
  exited: boolean;
}

/** "yesterday" / "today" (local midnight), "6h", "2d", or a date Date.parse accepts. null when unreadable. */
export function parseSince(s: string, now: number = Date.now()): number | null {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (s === 'today') return startOfDay(new Date(now));
  if (s === 'yesterday') return startOfDay(new Date(now - 24 * 3600_000));
  const m = s.match(/^(\d+)([hd])$/);
  if (m) return now - Number(m[1]) * (m[2] === 'h' ? 3600_000 : 24 * 3600_000);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export interface EventSummary { id: string; cwd: string; firstAt: number; lastAt: number; lastEvent: string; /** The last state other than ended (needs-you, failed, done …). */ lastState?: string }

/** Fold events.jsonl lines (one JSON object each; garbage skipped) into one entry per session. Pure. */
export function foldEvents(lines: string[]): EventSummary[] {
  const byId = new Map<string, EventSummary>();
  for (const line of lines) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e.session !== 'string' || typeof e.t !== 'number') continue;
    const cur = byId.get(e.session);
    const st = typeof e.state === 'string' && e.state !== 'ended' ? e.state : undefined;
    if (!cur) byId.set(e.session, { id: e.session, cwd: String(e.cwd ?? ''), firstAt: e.t, lastAt: e.t, lastEvent: String(e.event ?? ''), ...(st ? { lastState: st } : {}) });
    else if (e.t >= cur.lastAt) {
      cur.lastAt = e.t;
      cur.lastEvent = String(e.event ?? '');
      if (e.cwd) cur.cwd = String(e.cwd);
      if (st) cur.lastState = st;
    } else if (e.t < cur.firstAt) cur.firstAt = e.t;
  }
  return [...byId.values()];
}

export interface RestoreInput {
  events: EventSummary[];
  sinceMs: number;
  liveIds: Set<string>;
  archived: Set<string>;
  restored: Record<string, number>;
  /** Does a transcript exist (nothing to resume without one)? */
  hasTranscript: (id: string, cwd: string) => boolean;
  dirExists: (cwd: string) => boolean;
  titleFor: (id: string, cwd: string) => string | null;
}

/** Sessions that were live since `sinceMs` and are not now, newest first. Pure given its inputs. */
export function restoreCandidates(i: RestoreInput): RestoreCandidate[] {
  const out: RestoreCandidate[] = [];
  for (const e of i.events) {
    if (e.lastAt < i.sinceMs || i.liveIds.has(e.id) || i.archived.has(e.id)) continue;
    if ((i.restored[e.id] ?? 0) >= e.lastAt) continue;
    if (!e.cwd || !i.dirExists(e.cwd) || !i.hasTranscript(e.id, e.cwd)) continue;
    out.push({ id: e.id, cwd: e.cwd, title: i.titleFor(e.id, e.cwd) ?? e.cwd.split('/').pop() ?? e.id, lastAt: e.lastAt, lastEvent: e.lastEvent, exited: e.lastEvent === 'SessionEnd' });
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}

export function transcriptFor(id: string, cwd: string): string | null {
  const guess = transcriptPathGuess(cwd, id);
  if (existsSync(guess)) return guess;
  try {
    for (const d of readdirSync(projectsDir())) {
      const p = join(projectsDir(), d, id + '.jsonl');
      if (existsSync(p)) return p;
    }
  } catch {
    /* no projects dir */
  }
  return null;
}

/** Last custom (or generated) title in the final 256 KB of a transcript. */
export function titleFromTail(path: string): string | null {
  try {
    const size = statSync(path).size;
    const len = Math.min(size, 262_144);
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    let custom: string | null = null;
    let ai: string | null = null;
    for (const line of buf.toString('utf8').split('\n')) {
      if (line.startsWith('{"type":"custom-title"')) { try { custom = JSON.parse(line).customTitle ?? custom; } catch { /* cut line */ } }
      else if (line.startsWith('{"type":"ai-title"')) { try { ai = JSON.parse(line).aiTitle ?? ai; } catch { /* cut line */ } }
    }
    return custom ?? ai;
  } catch {
    return null;
  }
}

export function readEventLines(max = 8_000_000): string[] {
  try {
    const size = statSync(eventsFile()).size;
    if (size <= max) return readFileSync(eventsFile(), 'utf8').split('\n').filter(Boolean);
    const fd = openSync(eventsFile(), 'r');
    const buf = Buffer.alloc(max);
    readSync(fd, buf, 0, max, size - max);
    closeSync(fd);
    return buf.toString('utf8').split('\n').slice(1).filter(Boolean);
  } catch {
    return [];
  }
}

export function restoredFile(): string { return join(stateDir(), 'restored.json'); }
export function readRestored(): Record<string, number> { return readJson<Record<string, number>>(restoredFile()) ?? {}; }
export function markRestored(ids: string[], now: number): void {
  const cur = readRestored();
  for (const id of ids) cur[id] = now;
  writeJsonAtomic(restoredFile(), cur);
}

/** "1,3 5" -> [1,3,5] within 1..max; null when anything is out of range. */
export function parseSelection(input: string, max: number): number[] | null {
  const nums = input.split(/[\s,]+/).filter(Boolean).map(Number);
  if (nums.length === 0 || nums.some((n) => !Number.isInteger(n) || n < 1 || n > max)) return null;
  return [...new Set(nums)];
}
