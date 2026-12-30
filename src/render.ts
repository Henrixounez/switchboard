import { clipW, padW } from './dash/text.ts';
import { stripLeadingEmoji } from './phase.ts';
import type { Session } from './state/model.ts';

const useColor = () => !process.env.NO_COLOR && !!process.stdout.isTTY;
const c = (code: string, s: string) => (useColor() ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);

export function stateGlyph(s: Pick<Session, 'state' | 'unseen'>): string {
  switch (s.state) {
    case 'needs-you': return '✋';
    case 'working': return '●';
    case 'done': return s.unseen ? '✅' : '✓';
    case 'failed': return '❌';
    case 'stuck': return '⚠';
    case 'ended': return '✗';
    default: return '○';
  }
}

/**
 * The dashboard list's glyph: single-width shapes only (the unseen dot and the detail pane say the rest).
 * ✋ is the one wide glyph; the list measures it and its cell is two columns wide.
 */
export function listGlyph(s: Pick<Session, 'state'>): string {
  switch (s.state) {
    case 'needs-you': return '✋';
    case 'working': return '●';
    case 'done': return '✓';
    case 'failed':
    case 'stuck': return '!';
    case 'ended': return '✗';
    default: return '○';
  }
}

/** In front of a cloud session's name in every row. */
export const cloudMark = (s: Pick<Session, 'cloud'>): string => (s.cloud ? '☁ ' : '');

/** A row's icon column: the cloud mark, else the lifecycle phase emoji. In the name it would push that row's name out of line. */
export const rowIcon = (s: Pick<Session, 'cloud' | 'phase'>): string => (s.cloud ? '☁️' : s.phase?.emoji ?? '');

/** The name to show in a row: the phase emoji (or the cloud mark) in front of the name without its own leading emoji. */
export function displayTitle(s: Pick<Session, 'title' | 'phase' | 'cloud'>): string {
  return s.phase ? s.phase.emoji + ' ' + stripLeadingEmoji(s.title) : cloudMark(s) + s.title;
}

/** An age: "45s", "4m", "22h", "2d" (one unit, rounded down: nobody needs "22h11" to know a session is old). */
export function formatAge(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  return Math.floor(h / 24) + 'd';
}

/** A length of time (working / waiting totals): "0m", "4m", "2h13", never days. */
export function formatDuration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
}

function clipTo(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/** One line of text describing why the session is in its state. */
export function detailOf(s: Session): string {
  const parts: string[] = [];
  // a merged request never archives itself: the row only suggests it
  if (s.phase?.id === 'merged') parts.push('merged — archive? sb archive ' + s.number);
  if (s.state === 'needs-you' || s.state === 'failed' || s.state === 'stuck') {
    if (s.reason) parts.push((s.reason.kind === 'error' || s.reason.kind === 'no-activity' ? '' : s.reason.kind + ': ') + s.reason.detail);
  } else if (s.state === 'done' && s.lastMessage) {
    parts.push('"' + s.lastMessage + '"');
  } else if (s.state === 'working' && s.reason?.kind === 'background') {
    parts.push(s.reason.detail);
  } else if (s.state === 'idle' && s.reason?.kind === 'interrupted') {
    parts.push('interrupted');
  } else if (s.state === 'ended' && s.reason) {
    parts.push(s.reason.detail);
  }
  if (s.workers > 0) parts.push('workers ' + s.workers);
  if (s.backgroundTasks > 0) parts.push('bg ' + s.backgroundTasks);
  return parts.join(' · ');
}

/** detailOf plus the session's CI line (GitLab module): what waits on the user first. */
export function detailWithCi(s: Session, ci: string | null | undefined): string {
  const d = detailOf(s);
  if (!ci) return d;
  if (!d) return ci;
  return s.state === 'needs-you' || s.state === 'failed' || s.state === 'stuck' ? d + ' · ' + ci : ci + ' · ' + d;
}

export function formatRow(s: Session, widths: { title: number; detail: number } = { title: 30, detail: 52 }, ci: string | null = null): string {
  const age = formatAge(s.ageMs).padStart(5);
  const ageC = s.ageing === 'stale' ? c('31', age) : s.ageing === 'aging' ? c('33', age) : age;
  const num = String(s.number).padStart(2);
  const here = s.tab?.frontmost ? c('36', '◂') : ' ';
  const tabMark = s.tab || s.cloud ? '' : c('90', ' (no tab)');
  return (
    num + ' ' + stateGlyph(s) + ' ' + padW(clipW(displayTitle(s), widths.title), widths.title) + '  ' +
    padW(clipW(detailWithCi(s, ci), widths.detail), widths.detail) + ' ' + ageC + '  ' + c('90', clipTo(s.project, 24)) + here + tabMark
  );
}

export function formatSummary(sessions: Session[]): string {
  const n = (st: Session['state']) => sessions.filter((s) => s.state === st).length;
  const bits = [
    ['✋', n('needs-you'), 'need you'],
    ['●', n('working'), 'working'],
    ['✅', sessions.filter((s) => s.state === 'done' && s.unseen).length, 'done'],
    ['❌', n('failed'), 'failed'],
    ['⚠', n('stuck'), 'stuck'],
  ] as const;
  const shown = bits.filter((b) => b[1] > 0).map((b) => b[0] + ' ' + b[1] + ' ' + b[2]);
  return shown.length ? shown.join(' · ') : 'nothing needs you';
}

export function formatList(sessions: Session[], ciOf: (id: string) => string | null = () => null): string {
  if (sessions.length === 0) return 'no Claude Code sessions found';
  return c('1', 'switchboard') + '  ' + formatSummary(sessions) + '\n' + sessions.map((s) => formatRow(s, undefined, ciOf(s.id))).join('\n');
}
