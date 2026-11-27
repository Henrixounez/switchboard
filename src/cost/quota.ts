import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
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

/** Append a snapshot unless it repeats the last one. Returns whether a line was written. */
export function recordQuota(snap: QuotaSnap): boolean {
  const last = lastQuota();
  if (last && same(last.five, snap.five) && same(last.seven, snap.seven)) return false;
  mkdirSync(stateDir(), { recursive: true });
  appendFileSync(quotaFile(), JSON.stringify(snap) + '\n');
  return true;
}

/** Record the rate limits found in one statusline snapshot. */
export function recordQuotaFrom(sl: Statusline, t: number): boolean {
  const s = snapFromStatusline(sl, t);
  return s ? recordQuota(s) : false;
}

export function readQuotaHistory(sinceMs = 0): QuotaSnap[] {
  let text = '';
  try {
    text = readFileSync(quotaFile(), 'utf8');
  } catch {
    return [];
  }
  const out: QuotaSnap[] = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try {
      const s = JSON.parse(l) as QuotaSnap;
      if (typeof s.t === 'number' && s.t >= sinceMs) out.push(s);
    } catch {
      /* skip */
    }
  }
  // appended in the order they were noticed, which is not always the order they were read
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Every statusline file that changed since `sinceMs` feeds the history (newest reading of each session), so the history fills
 * whenever any sb command runs, not only while the dashboard is open.
 */
export function harvestQuota(sinceMs: number, readSnapshot: (id: string) => { data: Statusline; mtimeMs: number } | null): number {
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
  /** Percent per hour over the recent readings, or null when there are too few or usage is flat. */
  ratePerHour: number | null;
  /** Epoch ms the limit is projected to be hit, only when that comes before the window resets. */
  hitAt: number | null;
}

/**
 * Linear projection of a window's usage. Uses the readings of the CURRENT window (same resets_at) from the last hour (24 hours for the 7-day window),
 * least squares percent-over-time; needs two readings at least 3 minutes apart and a rising trend.
 * hitAt is set only if 100% is reached before resets_at.
 */
export function project(history: QuotaSnap[], which: 'five' | 'seven', now: number): Projection | null {
  const pts = history.filter((h) => h[which]).sort((a, b) => a.t - b.t);
  // the 7-day meter moves too slowly for an hour of readings to say anything
  const lookback = which === 'five' ? 3600_000 : 24 * 3600_000;
  const cur = pts[pts.length - 1]?.[which];
  if (!cur) return null;
  if (cur.resetsAt * 1000 <= now) return null;
  const window = pts.filter((h) => Math.abs((h[which] as { resetsAt: number }).resetsAt - cur.resetsAt) < 120 && h.t >= now - lookback);
  const base: Projection = { pct: cur.pct, resetsAt: cur.resetsAt, ratePerHour: null, hitAt: null };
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
  const hitAt = now + ((100 - cur.pct) / slope) * 3600_000;
  if (cur.pct < 100 && hitAt < cur.resetsAt * 1000) base.hitAt = hitAt;
  else if (cur.pct >= 100) base.hitAt = now;
  return base;
}
