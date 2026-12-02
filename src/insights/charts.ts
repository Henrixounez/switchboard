/**
 * Chart primitives shared by the six Insights views: block sparklines, shaded cells, partial-block bars, durations, medians, local
 * days. Pure. A glyph is painted by the caller; nothing here sets a background.
 */
import { padW, strWidth, visibleWidth } from '../dash/text.ts';
import type { Paint } from '../dash/timeline.ts';
import type { Projection } from '../cost/quota.ts';

export const SPARK = '▁▂▃▄▅▆▇█';
/** Four shades from a trace to full: ░ ▒ ▓ █. */
export const SHADES = '░▒▓█';
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];

export const HOUR_MS = 3600_000;
export const DAY_MS = 24 * HOUR_MS;

/** One block per value, scaled between lo and hi (default: the values' own range, floor 0); null / NaN draws a dim-able "·". */
export function spark(values: Array<number | null | undefined>, o: { lo?: number; hi?: number } = {}): string {
  const real = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (!real.length) return values.map(() => '·').join('');
  const lo = o.lo ?? Math.min(0, ...real);
  const hi = o.hi ?? Math.max(...real);
  return values.map((v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '·';
    if (hi <= lo) return SPARK[0];
    return SPARK[Math.max(0, Math.min(SPARK.length - 1, Math.round(((v - lo) / (hi - lo)) * (SPARK.length - 1))))];
  }).join('');
}

/** A shaded cell for v of max: a space for none, then ░ ▒ ▓ █ by quarter (anything above zero shows at least ░). */
export function shade(v: number, max: number): string {
  if (!(v > 0) || !(max > 0)) return ' ';
  return SHADES[Math.max(0, Math.min(SHADES.length - 1, Math.ceil((v / max) * SHADES.length) - 1))];
}

/** A horizontal bar of frac (0..1) over w cells, eighths of a cell at the end (▏ … █). */
export function hbar(frac: number, w: number): string {
  if (w <= 0) return '';
  const f = Math.max(0, Math.min(1, Number.isFinite(frac) ? frac : 0));
  const eighths = Math.round(f * w * 8);
  const full = Math.floor(eighths / 8);
  return '█'.repeat(full) + (full < w ? EIGHTHS[eighths % 8] : '');
}

/** "3h20" / "45m" / "1d4h" / "12s": two units at most, for a span in ms. */
export function fmtSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h' + (m % 60 ? String(m % 60).padStart(2, '0') : '');
  const d = Math.floor(h / 24);
  return d + 'd' + (h % 24 ? (h % 24) + 'h' : '');
}

/** Hours with one decimal ("3.5h"), "0h" for none. */
export function fmtHours(ms: number): string {
  const h = ms / HOUR_MS;
  return (h >= 10 ? String(Math.round(h)) : (Math.round(h * 10) / 10).toString()) + 'h';
}

export const usd = (n: number): string => '$' + (n >= 100 ? String(Math.round(n)) : n.toFixed(2));

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Local midnight of a time. */
export function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** Local midnight n days after the day of `ms` (negative: before); DST-safe. */
export function addDays(ms: number, n: number): number {
  const d = new Date(dayStart(ms));
  d.setDate(d.getDate() + n);
  return d.getTime();
}
/** The local midnights of the last n days, oldest first, today last. */
export function lastDays(now: number, n: number): number[] {
  const out: number[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(addDays(now, -i));
  return out;
}
export const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
const WD = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
export const weekday = (ms: number): string => WD[new Date(ms).getDay()];
/** "Mon 24" style day label, 6 cells. */
export const dayLabel = (ms: number): string => weekday(ms) + ' ' + String(new Date(ms).getDate()).padStart(2, '0');
export const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** The degrade message every view shows instead of an empty chart. */
export function notEnough(daysRecorded: number, what = ''): string {
  return 'not enough data yet' + (what ? ' for ' + what : '') + ' (' + daysRecorded + ' day' + (daysRecorded === 1 ? '' : 's') + ' recorded)';
}

/** The distinct local days a set of timestamps falls on. */
export function distinctDays(ts: number[]): number {
  return new Set(ts.map(dayKey)).size;
}

/** A dim section heading with a rule to the width: " ── title ───". */
export function heading(title: string, w: number, c: Paint): string {
  const t = ' ── ' + title + ' ';
  return c('90', t + '─'.repeat(Math.max(0, w - strWidth(t))));
}

/** Left text and right text on one line of w cells (right dropped when they do not fit). */
export function lr(left: string, right: string, w: number): string {
  const gap = w - visibleWidth(left) - visibleWidth(right);
  return gap >= 1 ? left + ' '.repeat(gap) + right : left;
}

export { padW };

/** "pace 0.9%/work-h → ends ~72% (28% left) · 100% ~Tue 11:00 after reset" / "… → 100% ~Thu 15:00, before reset": what a window's pace comes to, or null while there is no pace yet. */
export function paceText(p: Projection | null, win: 'five' | 'seven', now: number): { text: string; hot: boolean; warm: boolean } | null {
  if (!p || p.ratePerHour === null || p.endPct === null) return null;
  const rate = (p.ratePerHour < 10 ? p.ratePerHour.toFixed(1) : String(Math.round(p.ratePerHour))) + (win === 'seven' ? '%/work-h' : '%/h');
  const clock = (ms: number) => (ms - now < DAY_MS ? '' : weekday(ms) + ' ') + hhmm(ms);
  if (p.hitAt !== null) return { text: 'pace ' + rate + ' → 100% ~' + clock(p.hitAt) + ', before reset', hot: true, warm: false };
  const left = Math.max(0, Math.round(100 - p.endPct));
  return {
    text: 'pace ' + rate + ' → ends ~' + Math.round(p.endPct) + '% (' + left + '% left)' + (p.fullAt !== null ? ' · 100% ~' + clock(p.fullAt) + ' after reset' : ''),
    hot: false,
    warm: p.endPct >= 85,
  };
}
