/**
 * Sessions left unfinished (the TO RESUME group of the dashboard, and `sb restore`'s default window). Pure rules first.
 * "Last working day": the most recent calendar day before today with session activity in events.jsonl, looked for at most
 * LOOKBACK_DAYS back; the window runs from the start of that day to now (so today's ended sessions are in it too).
 * Nothing here reopens anything by itself: a reopen is always a key (R, or "reopen all" behind a y/N line) or an answer to sb restore.
 */
import type { RowLink } from '../gitlab/links.ts';
import type { Ship } from '../dash/ship.ts';
import type { EventSummary } from './restore.ts';
import { withCodeMode } from './codemode.ts';

export const LOOKBACK_DAYS = 14;
/** A handoff counts for a session when it was written while the session ran (its first event, minus a minute, to its last plus this). */
export const HANDOFF_AFTER_MS = 30 * 60_000;

export function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** The start of the calendar day n days before the day of ms (local time, DST-safe). */
function dayBefore(ms: number, n: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n).getTime();
}

export interface Workday {
  /** Start of the last working day before today; null when nothing happened in the lookback (the window is then today). */
  day: number | null;
  /** Where the window starts: day, else the start of today. */
  sinceMs: number;
}

/** Pure: the last working day before today among the activity times (any order), at most lookbackDays back. */
export function lastWorkday(times: Iterable<number>, now: number, lookbackDays = LOOKBACK_DAYS): Workday {
  const today = startOfDay(now);
  const floor = dayBefore(now, lookbackDays);
  let best: number | null = null;
  for (const t of times) {
    if (!Number.isFinite(t) || t >= today || t < floor) continue;
    if (best === null || t > best) best = t;
  }
  const day = best === null ? null : startOfDay(best);
  return { day, sinceMs: day ?? today };
}

/** Every event time of events.jsonl lines (garbage skipped). */
export function eventTimes(lines: string[]): number[] {
  const out: number[] = [];
  for (const l of lines) {
    const m = /"t":(\d{10,})/.exec(l);
    if (m) out.push(Number(m[1]));
  }
  return out;
}

/** "Friday 27 Nov", "Today · Monday 30 Nov". */
export function dayLabel(day: number, now: number): string {
  const d = new Date(day);
  const s = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' }).replace(',', '');
  return (day === startOfDay(now) ? 'Today · ' : '') + s;
}

// ---------- what a session left ----------

/** One owned MR, as the TO RESUME row says it. open / red / merged-not-staging are unfinished; shipped is done; unknown says nothing. */
export interface ResumeMr {
  key: string;
  iid: number;
  title: string | null;
  url: string | null;
  status: 'open' | 'red' | 'merged-not-staging' | 'shipped' | 'unknown';
  /** "!226 merged · not on staging", "!231 red", "!229 conflicts". */
  text: string;
  tone: 'ok' | 'bad' | 'wait' | 'none';
}

/**
 * Pure: an owned MR's status from its row link (link ledger + fleet + merged.json) and its ship track. A merged MR is shipped
 * once its staging station is ✓ (or it reached production, or the ship track let it go a day after production); it is
 * "merged · not on staging" only when the release lane says so (a project with no lane: shipped, nothing to chase).
 */
export function mrStatus(l: RowLink, ship: Ship | null): ResumeMr {
  const base = { key: l.key, iid: l.iid, title: l.title, url: l.url };
  const bang = '!' + l.iid;
  if (l.open) {
    if (l.urgency === 'red') return { ...base, status: 'red', text: bang + ' red', tone: 'bad' };
    return { ...base, status: 'open', text: bang + ' ' + l.state, tone: l.urgency === 'action' ? 'bad' : 'wait' };
  }
  if (l.urgency === 'merged') {
    const st = ship?.track[3];
    if (!ship || ship.onProduction === true || st?.g === '✓' || st?.g === '·') return { ...base, status: 'shipped', text: bang + ' merged' + (ship?.onProduction ? ' · on production' : st?.g === '✓' ? ' · on staging' : ''), tone: 'ok' };
    return { ...base, status: 'merged-not-staging', text: bang + ' merged · not on staging' + (st?.g === '✗' ? ' (staging ✗)' : ''), tone: st?.g === '✗' ? 'bad' : 'wait' };
  }
  return { ...base, status: 'unknown', text: bang + ' ' + l.state, tone: 'none' };
}

/** Pure: a handoff's next step as a row shows it, without the "Phase: Build" / "Phase: Harden" marker some handoffs open it with. */
export function cleanNext(next: string | null | undefined): string | null {
  const t = (next ?? '').replace(/^\s*phase:\s*(build|harden)\b[\s.;:—-]*/i, '').trim();
  return t || null;
}

export type Signal = 'handoff' | 'mr' | 'state';
const LEFT_STATES = new Set(['needs-you', 'failed', 'stuck']);

export interface ResumeEntry {
  id: string;
  cwd: string;
  title: string;
  /** The phase emoji the session name carried, else null. */
  phase: string | null;
  firstAt: number;
  /** Its last event (usually SessionEnd). */
  endedAt: number;
  /** Start of the calendar day it ended. */
  day: number;
  /** The handoff's next step, when the handoff was written while it ran. */
  next: string | null;
  mrs: ResumeMr[];
  /** The MR the row shows: the most pressing unfinished one. */
  mr: ResumeMr | null;
  /** The last state before it ended (needs-you, failed, stuck, done, idle, working). */
  lastState: string;
  /** Ended with SessionEnd (closed on purpose) rather than interrupted. */
  exited: boolean;
  signals: Signal[];
  dismissed: boolean;
  transcriptPath: string | null;
}

export interface ResumeInput {
  events: EventSummary[];
  sinceMs: number;
  liveIds: Set<string>;
  archived: Set<string>;
  dismissed: Set<string>;
  /** sb restore / R: reopened at (epoch ms); a session reopened after its last event is not listed again. */
  restored: Record<string, number>;
  transcriptFor: (id: string, cwd: string) => string | null;
  dirExists: (cwd: string) => boolean;
  titleFor: (id: string, cwd: string, transcript: string) => string | null;
  /** The handoff of a checkout: its next step and when the file was written. */
  handoff: (cwd: string) => { nextStep: string | null; mtimeMs: number } | null;
  /** The MRs a session owns (the link ledger), with their status. */
  mrs: (id: string) => ResumeMr[];
}

const MR_RANK: Record<ResumeMr['status'], number> = { red: 0, open: 1, 'merged-not-staging': 2, unknown: 3, shipped: 4 };
const LEADING_EMOJI = /^(\p{Extended_Pictographic}\u{FE0F}?(?:\u{200D}\p{Extended_Pictographic}\u{FE0F}?)*)\s*/u;

/** Pure: the phase emoji at the start of a session name, and the name without it. */
export function splitPhase(title: string): { phase: string | null; name: string } {
  const m = LEADING_EMOJI.exec(title);
  return m ? { phase: m[1], name: title.slice(m[0].length) || title } : { phase: null, name: title };
}

/**
 * Pure (given its readers): the ended sessions of the window that left something — a handoff next step written while they ran,
 * an owned MR still open / red / merged but not on staging, or a last state of needs-you / failed / stuck. Out: live sessions,
 * archived ones, work fully shipped (an owned MR shipped and none pending), sessions whose folder or transcript is gone
 * (nothing to resume), and reopened ones. Dismissed ones stay with dismissed set (the view hides them unless "show dismissed").
 * Newest first.
 */
export function unfinishedSessions(i: ResumeInput): ResumeEntry[] {
  const out: ResumeEntry[] = [];
  for (const e of i.events) {
    if (e.lastAt < i.sinceMs || i.liveIds.has(e.id) || i.archived.has(e.id)) continue;
    if ((i.restored[e.id] ?? 0) >= e.lastAt) continue;
    if (!e.cwd || !i.dirExists(e.cwd)) continue;
    const transcript = i.transcriptFor(e.id, e.cwd);
    if (!transcript) continue;
    const mrs = i.mrs(e.id).slice().sort((a, b) => MR_RANK[a.status] - MR_RANK[b.status]);
    const pendingMr = mrs.find((m) => m.status === 'red' || m.status === 'open' || m.status === 'merged-not-staging') ?? null;
    if (!pendingMr && mrs.some((m) => m.status === 'shipped')) continue;
    const h = i.handoff(e.cwd);
    const next = h?.nextStep && h.mtimeMs >= e.firstAt - 60_000 && h.mtimeMs <= e.lastAt + HANDOFF_AFTER_MS ? cleanNext(h.nextStep) : null;
    const lastState = e.lastState ?? '';
    const signals: Signal[] = [];
    if (next) signals.push('handoff');
    if (pendingMr) signals.push('mr');
    if (LEFT_STATES.has(lastState)) signals.push('state');
    if (!signals.length) continue;
    const raw = i.titleFor(e.id, e.cwd, transcript) ?? e.cwd.split('/').pop() ?? e.id;
    const { phase, name } = splitPhase(raw);
    out.push({
      id: e.id, cwd: e.cwd, title: name, phase, firstAt: e.firstAt, endedAt: e.lastAt, day: startOfDay(e.lastAt), next, mrs, mr: pendingMr,
      lastState, exited: e.lastEvent === 'SessionEnd', signals, dismissed: i.dismissed.has(e.id), transcriptPath: transcript,
    });
  }
  return out.sort((a, b) => b.endedAt - a.endedAt);
}

export interface ResumeDay { day: number; label: string; entries: ResumeEntry[] }

/** Pure: entries grouped by the day they ended, newest day first, newest entry first inside a day. */
export function groupByDay(entries: ResumeEntry[], now: number): ResumeDay[] {
  const byDay = new Map<number, ResumeEntry[]>();
  for (const e of entries) byDay.set(e.day, [...(byDay.get(e.day) ?? []), e]);
  return [...byDay.entries()].sort((a, b) => b[0] - a[0]).map(([day, list]) => ({ day, label: dayLabel(day, now), entries: list.sort((a, b) => b.endedAt - a.endedAt) }));
}

// ---------- reopening ----------

/**
 * The argv a reopen runs in the session's folder: never a shell string (open-tab.ts writes it to a /bin/sh launcher, each word quoted).
 * A session that ran in Code Mode is resumed with env CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 (via env(1)), else the resumed session blocks.
 */
export function reopenArgv(claude: string, id: string, codeMode = false): string[] {
  return withCodeMode([claude, '--resume', id], codeMode);
}

/** Pure: sb restore's list narrowed to the unfinished rule of TO RESUME (not dismissed there); null entries (rule not computed) or `all`: the list as it is. */
export function restrictToUnfinished<T extends { id: string }>(cands: T[], entries: Array<Pick<ResumeEntry, 'id' | 'dismissed'>> | null, all: boolean): T[] {
  if (all || !entries) return cands;
  const keep = new Set(entries.filter((e) => !e.dismissed).map((e) => e.id));
  return cands.filter((c) => keep.has(c.id));
}

export type OpenTab = (cwd: string, argv: string[]) => Promise<{ ok: boolean; detail: string }>;

/**
 * Reopen each entry in a new Terminal tab (a window when tabs cannot open), one after the other; marks the ones that opened as
 * restored (they leave the group). Returns the flash. Only ever called after a key press (R, or "reopen all" confirmed with y).
 */
export async function reopenEntries(entries: Array<Pick<ResumeEntry, 'id' | 'cwd' | 'title'> & { transcriptPath?: string | null }>, d: { open: OpenTab; claude: string; /** Did the session at this transcript run in Code Mode? (codemode.ts); absent: never. */ codeMode?: (transcriptPath: string | null) => boolean; mark: (ids: string[], now: number) => void; now: () => number; pause?: (ms: number) => Promise<void> }): Promise<{ flash: string; opened: string[] }> {
  const opened: string[] = [];
  let failed: string | null = null;
  let window = false;
  for (const [n, e] of entries.entries()) {
    if (n > 0 && d.pause) await d.pause(700);
    const r = await d.open(e.cwd, reopenArgv(d.claude, e.id, d.codeMode?.(e.transcriptPath ?? null) ?? false));
    if (r.ok) {
      opened.push(e.id);
      if (/window/.test(r.detail)) window = true;
    } else failed ??= e.title + ': ' + r.detail;
  }
  if (opened.length) d.mark(opened, d.now());
  const what = entries.length === 1 ? entries[0].title : opened.length + ' of ' + entries.length + ' sessions';
  const where = window ? ' in a new Terminal window (new tabs need Accessibility: sb doctor says how)' : ' in a new Terminal tab';
  const flash = opened.length === 0 ? 'could not reopen ' + (failed ?? what) : 'reopened ' + what + where + (failed ? ' · failed: ' + failed : '');
  return { flash: flash.slice(0, 300), opened };
}
