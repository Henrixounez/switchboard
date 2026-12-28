import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir, statuslineDir } from '../paths.ts';
import type { Statusline } from './statusline.ts';

/** One reading of the subscription rate limits (statusline "rate_limits"; resets_at is epoch SECONDS there, kept as is). */
export interface QuotaSnap {
  /** Epoch ms of the reading. */
  t: number;
  five?: { pct: number; resetsAt: number };
  seven?: { pct: number; resetsAt: number };
}

export function quotaFile(): string { return join(stateDir(), 'quota.jsonl'); }

export function snapFromStatusline(sl: Statusline, t: number): QuotaSnap | null {
  const rl = sl.rate_limits;
  if (!rl) return null;
  const pick = (w?: { used_percentage?: number; resets_at?: number }) =>
    w && typeof w.used_percentage === 'number' && typeof w.resets_at === 'number' ? { pct: w.used_percentage, resetsAt: w.resets_at } : undefined;
  const five = pick(rl.five_hour);
  const seven = pick(rl.seven_day);
  return five || seven ? { t, five, seven } : null;
}

function same(a?: { pct: number; resetsAt: number }, b?: { pct: number; resetsAt: number }): boolean {
  return (!a && !b) || (!!a && !!b && a.pct === b.pct && a.resetsAt === b.resetsAt);
}

/** The last line of quota.jsonl, read from the end of the file. */
export function lastQuota(): QuotaSnap | null {
  let fd: number;
  try {
    fd = openSync(quotaFile(), 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]) as QuotaSnap;
      } catch {
        /* partial first line of the window */
      }
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Append a snapshot unless it repeats the last one, or a line already in the file. Returns whether a line was written. */
export function recordQuota(snap: QuotaSnap): boolean {
  const last = lastQuota();
  if (last && same(last.five, snap.five) && same(last.seven, snap.seven)) return false;
  const line = JSON.stringify(snap);
  // readings of two sessions alternate (each reads the limits at its own moment): the last line alone cannot tell a repeat
  if (loadAll()?.seen.has(line)) return false;
  mkdirSync(stateDir(), { recursive: true });
  appendFileSync(quotaFile(), line + '\n');
  return true;
}

/** Record the rate limits found in one statusline snapshot. */
export function recordQuotaFrom(sl: Statusline, t: number): boolean {
  const s = snapFromStatusline(sl, t);
  return s ? recordQuota(s) : false;
}

/**
 * The file as parsed so far, kept in memory per process: a refresh reads only the bytes appended since the last one, and a line
 * seen before (the file once held 2.4 million lines, 5 800 of them distinct) is skipped before it is parsed.
 */
interface Memo { path: string; offset: number; snaps: QuotaSnap[]; seen: Set<string>; sorted: boolean; maxT: number }
let memo: Memo | null = null;
const CHUNK = 32 * 1024 * 1024;

function loadAll(): Memo | null {
  const path = quotaFile();
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    memo = null;
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (!memo || memo.path !== path || size < memo.offset) memo = { path, offset: 0, snaps: [], seen: new Set(), sorted: true, maxT: 0 };
    const m = memo;
    let pos = m.offset;
    let carry: Buffer = Buffer.alloc(0);
    const block = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, size - pos)));
    while (pos < size) {
      const n = readSync(fd, block, 0, Math.min(block.length, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, block.subarray(0, n)]) : block.subarray(0, n);
      const nl = buf.lastIndexOf(10);
      if (nl < 0) { carry = Buffer.from(buf); continue; }
      for (const l of buf.subarray(0, nl).toString('utf8').split('\n')) {
        if (!l || m.seen.has(l)) continue;
        try {
          const s = JSON.parse(l) as QuotaSnap;
          if (typeof s.t !== 'number') continue;
          m.seen.add(l);
          if (m.snaps.length && s.t < m.snaps[m.snaps.length - 1].t) m.sorted = false;
          m.snaps.push(s);
          if (s.t > m.maxT) m.maxT = s.t;
        } catch {
          /* skip */
        }
      }
      carry = Buffer.from(buf.subarray(nl + 1));
    }
    m.offset = pos - carry.length;
    return m;
  } finally {
    closeSync(fd);
  }
}

export function readQuotaHistory(sinceMs = 0): QuotaSnap[] {
  const m = loadAll();
  if (!m) return [];
  // appended in the order they were noticed, which is not always the order they were read
  if (!m.sorted) { m.snaps.sort((a, b) => a.t - b.t); m.sorted = true; }
  return m.snaps.filter((s) => s.t >= sinceMs);
}

const RETAIN_MS = 35 * 86400_000;
const COMPACT_OVER = 8 * 1024 * 1024;

/**
 * Rewrites an oversized file as its distinct readings of the last 35 days, ordered by time (atomic rename). A line another process
 * appends during the rewrite is lost; its statusline file is newer than the last reading kept, so the next harvest records it again.
 */
export function compactQuota(now = Date.now(), over = COMPACT_OVER): boolean {
  try {
    if (statSync(quotaFile()).size <= over) return false;
    const m = loadAll();
    if (!m) return false;
    if (!m.sorted) { m.snaps.sort((a, b) => a.t - b.t); m.sorted = true; }
    const keep = m.snaps.filter((s) => s.t >= now - RETAIN_MS);
    const tmp = quotaFile() + '.' + process.pid + '.tmp';
    try {
      writeFileSync(tmp, keep.map((s) => JSON.stringify(s)).join('\n') + (keep.length ? '\n' : ''));
      renameSync(tmp, quotaFile());
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* nothing written */ }
      throw e;
    }
    memo = null;
    return true;
  } catch {
    return false;
  }
}

/**
 * Every statusline file that changed since `sinceMs` feeds the history (newest reading of each session), so the history fills
 * whenever any sb command runs, not only while the dashboard is open.
 */
export function harvestQuota(sinceMs: number, readSnapshot: (id: string) => { data: Statusline; mtimeMs: number } | null): number {
  compactQuota();
  // a statusline file no newer than the newest reading on record was read already: a fresh process (the menu bar runs every 5 s)
  // starts with sinceMs 0 and must not append every old file again
  sinceMs = Math.max(sinceMs, loadAll()?.maxT ?? 0);
  let files: string[] = [];
  try {
    files = readdirSync(statuslineDir());
  } catch {
    return 0;
  }
  const fresh: Array<{ t: number; sl: Statusline }> = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    let m = 0;
    try { m = statSync(join(statuslineDir(), f)).mtimeMs; } catch { continue; }
    if (m <= sinceMs) continue;
    const snap = readSnapshot(f.slice(0, -5));
    if (snap) fresh.push({ t: snap.mtimeMs, sl: snap.data });
  }
  fresh.sort((a, b) => a.t - b.t);
  let n = 0;
  for (const f of fresh) if (recordQuotaFrom(f.sl, f.t)) n++;
  return n;
}

export const FIVE_HOURS_MS = 5 * 3600_000;
export const SEVEN_DAYS_MS = 7 * 24 * 3600_000;

export interface Projection {
  pct: number;
  resetsAt: number;
  /** Percent per hour (per WORKING hour for the 7-day window), or null when there are too few readings or usage is flat. */
  ratePerHour: number | null;
  /** Epoch ms the limit is projected to be hit, only when that comes before the window resets. */
  hitAt: number | null;
  /** Percent used when the window resets if the pace holds, capped at 100 (null: no pace yet). 100 minus it is what is left. */
  endPct: number | null;
  /** Epoch ms 100% is reached at that pace even when the window resets first (null: no pace, or further than 30 days). */
  fullAt: number | null;
}

const FAR_MS = 30 * 86400_000;

/** When the user works: local days (0 = Sunday) and the hours [from, to) of those days. The 7-day projection only spends quota inside it. */
export interface WorkSchedule { days: number[]; fromHour: number; toHour: number }
export const DEFAULT_WORK: WorkSchedule = { days: [1, 2, 3, 4, 5], fromHour: 9, toHour: 19 };

/** The working intervals [start, end) of the local day containing `ms`, or null on a day off. */
function workDay(ms: number, w: WorkSchedule): [number, number] | null {
  const d = new Date(ms);
  if (!w.days.includes(d.getDay())) return null;
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate(), w.fromHour).getTime();
  const e = new Date(d.getFullYear(), d.getMonth(), d.getDate(), w.toHour).getTime();
  return e > s ? [s, e] : null;
}

const nextDay = (ms: number): number => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 12).getTime(); };

/** Milliseconds of working time between two instants. */
export function workMsBetween(from: number, to: number, w: WorkSchedule = DEFAULT_WORK): number {
  let sum = 0;
  for (let day = from; day < to + 86400_000; day = nextDay(day)) {
    const iv = workDay(day, w);
    if (!iv) continue;
    const s = Math.max(iv[0], from);
    const e = Math.min(iv[1], to);
    if (e > s) sum += e - s;
    if (iv[0] >= to) break;
  }
  return sum;
}

/** The instant at which `workMs` of working time have passed since `from`, or null when that is later than `limit`. */
export function addWorkMs(from: number, workMs: number, limit: number, w: WorkSchedule = DEFAULT_WORK): number | null {
  let left = workMs;
  for (let day = from; day <= limit + 86400_000; day = nextDay(day)) {
    const iv = workDay(day, w);
    if (!iv) continue;
    const s = Math.max(iv[0], from);
    if (iv[1] <= s) continue;
    if (s + left <= iv[1]) {
      const at = s + left;
      return at <= limit ? at : null;
    }
    left -= iv[1] - s;
  }
  return null;
}

/**
 * The readings of the window open now, oldest first. A session that sat idle reports the limit as it last saw it: an expired window must not
 * hide the open one, and a late lower reading must not take the figure down, since use never drops inside a window.
 */
function openWindow(history: QuotaSnap[], which: 'five' | 'seven', now: number): QuotaSnap[] {
  const open = history.filter((h) => h[which] && h[which].resetsAt * 1000 > now).sort((a, b) => a.t - b.t);
  const reset = open.reduce((m, h) => Math.max(m, h[which]!.resetsAt), 0);
  let top = 0;
  return open.filter((h) => reset - h[which]!.resetsAt < 120).map((h) => ({ ...h, [which]: { ...h[which]!, pct: (top = Math.max(top, h[which]!.pct)) } }));
}

/**
 * Projection of a window's usage.
 * 5-hour window: least squares percent-over-time on the CURRENT window's readings (same resets_at) of the last hour; needs two readings
 * at least 3 minutes apart and a rising trend. Wall-clock, since a session in progress is by definition work.
 * 7-day window: nobody works nights and weekends, so the rate is the percent used so far over the WORKING hours elapsed since the window opened
 * (resets_at - 7 days), spent forward over the working hours still to come (`work`, Mon-Fri 9-19 local by default). It needs two working hours of window.
 * hitAt is set only if 100% is reached before resets_at.
 */
export function project(history: QuotaSnap[], which: 'five' | 'seven', now: number, work: WorkSchedule = DEFAULT_WORK): Projection | null {
  const pts = openWindow(history, which, now);
  const cur = pts[pts.length - 1]?.[which];
  if (!cur) return null;
  const base: Projection = { pct: cur.pct, resetsAt: cur.resetsAt, ratePerHour: null, hitAt: null, endPct: null, fullAt: null };
  const done = (): Projection => ({ ...base, hitAt: now, endPct: 100, fullAt: now });
  if (which === 'seven') {
    const elapsed = workMsBetween(cur.resetsAt * 1000 - SEVEN_DAYS_MS, now, work) / 3600_000;
    if (elapsed < 2 || cur.pct <= 0) return cur.pct >= 100 ? done() : base;
    const rate = cur.pct / elapsed;
    base.ratePerHour = rate;
    if (cur.pct >= 100) return { ...done(), ratePerHour: rate };
    base.fullAt = addWorkMs(now, ((100 - cur.pct) / rate) * 3600_000, now + FAR_MS, work);
    base.hitAt = base.fullAt !== null && base.fullAt < cur.resetsAt * 1000 ? base.fullAt : null;
    base.endPct = Math.min(100, cur.pct + rate * (workMsBetween(now, cur.resetsAt * 1000, work) / 3600_000));
    return base;
  }
  const window = pts.filter((h) => h.t >= now - 3600_000);
  if (window.length < 2) return base;
  const span = window[window.length - 1].t - window[0].t;
  if (span < 180_000) return base;
  const t0 = window[0].t;
  const xs = window.map((h) => (h.t - t0) / 3600_000);
  const ys = window.map((h) => (h[which] as { pct: number }).pct);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  if (sxx === 0) return base;
  const slope = sxy / sxx;
  if (slope <= 0.01) return base;
  base.ratePerHour = slope;
  if (cur.pct >= 100) return { ...done(), ratePerHour: slope };
  const fullAt = now + ((100 - cur.pct) / slope) * 3600_000;
  if (fullAt - now <= FAR_MS) base.fullAt = fullAt;
  if (fullAt < cur.resetsAt * 1000) base.hitAt = fullAt;
  base.endPct = Math.min(100, cur.pct + slope * ((cur.resetsAt * 1000 - now) / 3600_000));
  return base;
}
