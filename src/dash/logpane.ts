import { formatAge } from '../render.ts';
import { padW, stripSgr, truncateVisible, visibleWidth } from './text.ts';

/**
 * The job-log pane of the dashboard: pure state transitions and row building, no I/O. The caller owns the log fetch
 * (src/gitlab/trace-follow.ts) and the focus; this module only decides what a key does to the pane and what its rows look like.
 */

/** Same shape as the dashboard's paint function: wraps `s` in the SGR `code` and closes it. */
export type LogPaint = (code: string, s: string) => string;

/** One open log pane. `top` null means pinned to the bottom, so a growing log keeps showing its newest line. */
export interface LogPane {
  /** The job-tree key the pane was opened on, e.g. 'job:test:e2e 3/6'. */
  key: string;
  jobId: number;
  projectPath: string;
  /** e.g. 'test:e2e 3/6'. */
  label: string;
  follow: boolean;
  /** Index of the first line shown; null = pinned to the bottom. */
  top: number | null;
  /** Keys go to the pane (true) or to the job graph (false); the caller manages it. */
  focus: boolean;
  /** `cur` indexes the matches array (not the log), so n / N survive the log growing. */
  search: { q: string; editing: boolean; cur: number } | null;
  /** Opened by auto-show (the cursor rested on the job), not by v: it never took the keys; v or a click gives it them (and drops this). */
  auto?: true;
}

/** The pane with the keys (v, or a click in it). It stops being an auto-show pane: the user chose it. */
export function takeKeys(p: LogPane): LogPane {
  const { auto: _auto, ...rest } = p;
  return { ...rest, focus: true };
}

/** What the last read of the log gave back; the pane shows it as is. */
export interface LogData {
  lines: string[];
  totalBytes: number;
  truncated: boolean;
  fetchedAt: number | null;
  error: string | null;
  loading: boolean;
  /** The test count of the whole log (TraceFollow.tests): the lines kept no longer hold the header of a long one. */
  tests?: import('./testprogress.ts').TestProgress | null;
}

/** A key as the pane sees it: the caller maps its own key events onto these. */
export type LogKey =
  | { t: 'up' } | { t: 'down' } | { t: 'left' } | { t: 'pgup' } | { t: 'pgdn' } | { t: 'enter' } | { t: 'esc' } | { t: 'backspace' } | { t: 'clear' }
  | { t: 'char'; ch: string } | { t: 'wheel-up' } | { t: 'wheel-down' };

/** How often a followed log is read again; shown in the title so the delay is not a surprise. */
export const LOG_FOLLOW_MS = 5000;

const RESET = '\x1b[0m';
const SGR_SEQ = /\x1b\[([0-9;:]*)m/g;

/**
 * Colon-separated SGR parameters (ESC[38:5:208m, what some runners print) rewritten with ';'. The width helpers in text.ts
 * only recognise [0-9;] sequences and would count the colon form as visible text, so a row would come out too wide.
 */
export function normSgr(line: string): string {
  return line.replace(SGR_SEQ, (_m, p: string) => '\x1b[' + p.replace(/:/g, ';') + 'm');
}

/** Indices of the lines holding `q` once colours are stripped. Smart case, like less/ripgrep: an uppercase letter makes it exact. */
export function logMatches(lines: string[], q: string): number[] {
  if (q.trim() === '') return [];
  const exact = q !== q.toLowerCase();
  const needle = exact ? q : q.toLowerCase();
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = stripSgr(normSgr(lines[i]));
    if ((exact ? text : text.toLowerCase()).includes(needle)) out.push(i);
  }
  return out;
}

/** The first index shown: null follows the end of the log; a number is clamped so the window never runs past the last line. */
export function logTop(total: number, view: number, top: number | null): number {
  const max = Math.max(0, total - view);
  return top === null ? max : Math.min(Math.max(0, top), max);
}

/** Top that puts a line a third of the way down the view: context above it, more below, and clamped at both ends. */
function topFor(index: number, total: number, view: number): number {
  return logTop(total, view, index - Math.floor(view / 3));
}

function scrolled(p: LogPane, lines: string[], view: number, delta: number): LogPane {
  const max = Math.max(0, lines.length - view);
  const next = logTop(lines.length, view, p.top) + delta;
  // the bottom is "pinned" (null), not a number, so a log that grows keeps showing its end
  const pinned = next >= max;
  return { ...p, follow: delta < 0 ? false : p.follow, top: pinned ? null : Math.max(0, next) };
}

/**
 * One key applied to a pane. `view` is the number of log rows visible. `handled: false` hands the key back to the caller
 * (q, tab, ... belong to the dashboard); `pane: null` closes the pane. While the search prompt is open every key is
 * ours, so typing a letter never triggers a dashboard shortcut.
 */
export function reduceLog(p: LogPane, k: LogKey, lines: string[], view: number): { pane: LogPane | null; handled: boolean; flash?: string } {
  const s = p.search;
  if (s && s.editing) {
    // the prompt takes one row of the view, so a match must clear view - 1 rows to be seen
    const v = Math.max(1, view - 1);
    if (k.t === 'esc') return { pane: { ...p, search: null }, handled: true };
    if (k.t === 'enter') return { pane: { ...p, search: { ...s, editing: false } }, handled: true };
    let q = s.q;
    if (k.t === 'char' && k.ch >= ' ' && k.ch !== '\x7f') q += k.ch;
    else if (k.t === 'backspace') q = [...q].slice(0, -1).join('');
    else if (k.t === 'clear') q = '';
    else return { pane: p, handled: true };
    const matches = logMatches(lines, q);
    if (matches.length === 0) return { pane: { ...p, search: { q, editing: true, cur: 0 } }, handled: true };
    // live: jump to the first match at or after what is on screen, so the view only moves when it has to
    const here = logTop(lines.length, v, p.top);
    const at = matches.findIndex((m) => m >= here);
    const cur = at < 0 ? 0 : at;
    const m = matches[cur];
    const visible = m >= here && m < here + v;
    return { pane: { ...p, search: { q, editing: true, cur }, top: visible ? p.top : topFor(m, lines.length, v) }, handled: true };
  }

  switch (k.t) {
    case 'esc':
    case 'left': return { pane: null, handled: true };
    case 'up': return { pane: scrolled(p, lines, view, -1), handled: true };
    case 'down': return { pane: scrolled(p, lines, view, 1), handled: true };
    case 'pgup': return { pane: scrolled(p, lines, view, -Math.max(1, view - 1)), handled: true };
    case 'pgdn': return { pane: scrolled(p, lines, view, Math.max(1, view - 1)), handled: true };
    case 'wheel-up': return { pane: scrolled(p, lines, view, -3), handled: true };
    case 'wheel-down': return { pane: scrolled(p, lines, view, 3), handled: true };
    case 'char': break;
    default: return { pane: p, handled: false };
  }

  switch (k.ch) {
    case 'h': return { pane: null, handled: true };
    case 'k': return { pane: scrolled(p, lines, view, -1), handled: true };
    case 'j': return { pane: scrolled(p, lines, view, 1), handled: true };
    case 'f': return { pane: { ...p, follow: !p.follow, top: p.follow ? p.top : null }, handled: true };
    case '/': return { pane: { ...p, follow: false, search: { q: '', editing: true, cur: 0 } }, handled: true };
    case 'g': return { pane: { ...p, follow: false, top: 0 }, handled: true };
    case 'G': return { pane: { ...p, top: null }, handled: true };
    case 'n':
    case 'N': {
      const matches = s ? logMatches(lines, s.q) : [];
      if (!s || matches.length === 0) return { pane: p, handled: true, flash: 'no match' };
      const n = matches.length;
      const from = Math.min(s.cur, n - 1);
      const cur = k.ch === 'n' ? (from + 1) % n : (from - 1 + n) % n;
      return { pane: { ...p, follow: false, top: topFor(matches[cur], lines.length, view), search: { ...s, cur } }, handled: true };
    }
    default: return { pane: p, handled: false };
  }
}

const HINT_FOCUS = 'f follow · / search · ←/esc close';
const HINT_IDLE = 'v keys · esc close';

/**
 * The pane as exactly `h` rows of exactly `w` cells: a title bar (what is shown, how fresh, search state), then the log window
 * with a line-number gutter, then the search prompt in the last row while it is being typed. Never wider than `w`: a log line
 * is untrusted and arbitrarily long, so every row is cut with truncateVisible.
 */
export function logPaneLines(p: LogPane, d: LogData, w: number, h: number, now: number, c: LogPaint, o: { running: boolean; waiting?: boolean }): string[] {
  const width = Math.max(1, w);
  const rowsTotal = Math.max(1, h);
  const barColor = p.focus ? '36' : '90';
  const HINT = p.focus ? HINT_FOCUS : HINT_IDLE;
  const s = p.search;
  const matches = s ? logMatches(d.lines, s.q) : [];

  // title bar: head (bar colour) + status (red when it is an error) + tail (bar colour)
  let status = '';
  let statusRed = false;
  // a job that has not started has no log yet: GitLab answers 404 or an empty body, neither is a failure
  const waiting = !!o.waiting && d.lines.length === 0;
  if (waiting) status = 'waiting for log…';
  else if (d.loading && d.fetchedAt === null) status = 'reading…';
  else if (d.error) { status = d.error.replace(/\s+/g, ' ').trim(); statusRed = true; }
  else if (p.follow && o.running) status = 'following · ' + Math.round(LOG_FOLLOW_MS / 1000) + 's';
  else if (d.fetchedAt !== null) status = 'fetched ' + formatAge(now - d.fetchedAt) + ' ago';
  let tail = '';
  if (d.truncated) tail += ' · last ' + d.lines.length + ' lines';
  if (s && s.q.trim() !== '') tail += matches.length ? ' · /' + s.q + ' ' + (Math.min(s.cur, matches.length - 1) + 1) + '/' + matches.length : ' · /' + s.q + ' no match';
  const head = '─ log ' + p.label + (status ? ' · ' : '');
  const left = c(barColor, head) + (statusRed ? c('31', status) : c(barColor, status)) + c(barColor, tail);
  const leftW = visibleWidth(left);
  let bar: string;
  if (leftW + HINT.length + 3 <= width) {
    bar = left + c(barColor, ' ' + '─'.repeat(width - leftW - HINT.length - 2) + ' ' + HINT);
  } else if (leftW < width) {
    bar = left + c(barColor, ' ' + '─'.repeat(width - leftW - 1));
  } else {
    bar = truncateVisible(left, width);
  }

  const out: string[] = [padW(bar, width)];
  const editing = !!s && s.editing;
  const rows = rowsTotal - 1 - (editing ? 1 : 0);
  if (rows > 0) {
    if (d.lines.length === 0) {
      const msg = waiting ? 'waiting for log…' : d.loading ? 'reading the log…' : d.error ? '' : '(empty log)';
      out.push(padW(truncateVisible(c('90', msg), width), width));
      while (out.length < 1 + rows) out.push(' '.repeat(width));
    } else {
      const first = logTop(d.lines.length, rows, p.follow ? null : p.top);
      const gutterW = String(d.lines.length).length;
      const textW = width - gutterW - 1;
      const hit = new Set(matches);
      const current = s && matches.length ? matches[Math.min(s.cur, matches.length - 1)] : -1;
      for (let i = first; i < Math.min(d.lines.length, first + rows); i++) {
        const num = String(i + 1).padStart(gutterW);
        const code = i === current ? '7;33' : hit.has(i) ? '33' : '90';
        let text = normSgr(d.lines[i]).replace(/\t/g, '    ');
        if (text.includes('\x1b') && !text.endsWith(RESET)) text += RESET;
        const row = textW > 0 ? c(code, num) + ' ' + truncateVisible(text, textW) : truncateVisible(c(code, num), width);
        out.push(padW(row, width));
      }
      while (out.length < 1 + rows) out.push(' '.repeat(width));
    }
  }
  if (editing && s) out.push(padW(truncateVisible(c('36', '/') + s.q + c('36', '▏'), width), width));
  return out.slice(0, rowsTotal);
}
