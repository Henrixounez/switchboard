import { readFileSync } from 'node:fs';
import { eventsFile } from '../paths.ts';

/** One line of events.jsonl, as written by the hooks (src/hooks/handle.ts): the state AFTER the event. */
export interface ReportEvent { t: number; session: string; event: string; state: string; reason?: string | null; cwd?: string }

export interface SessionDay {
  id: string;
  cwd: string;
  firstAt: number;
  lastAt: number;
  events: number;
  workingMs: number;
  /** Time the session spent in needs-you: waiting for the user. */
  waitingMs: number;
  /** done / idle / failed / stuck: not working and not asking. */
  otherMs: number;
}

export function readEvents(path = eventsFile()): ReportEvent[] {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: ReportEvent[] = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try {
      const j = JSON.parse(l);
      if (typeof j.t === 'number' && typeof j.session === 'string' && typeof j.state === 'string') out.push(j as ReportEvent);
    } catch {
      /* skip a damaged line */
    }
  }
  return out;
}

export function dayBounds(day: string): { start: number; end: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  if (start.getFullYear() !== Number(m[1]) || start.getMonth() !== Number(m[2]) - 1 || start.getDate() !== Number(m[3])) return null;
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

export interface ReportOptions {
  dayStart: number;
  dayEnd: number;
  now: number;
  /** A "working" stretch counts at most this long between two events (Esc fires no Stop hook, so a silent gap is not work). */
  workingCapMs?: number;
  /** A trailing "needs-you" with no later event counts at most this long. */
  waitingCapMs?: number;
}

/**
 * Pure: time per session in each state during [dayStart, dayEnd), from the state each event left behind.
 * The state at the start of the day carries over from the last earlier event. A session's time ends at its SessionEnd (state "ended").
 */
export function computeReport(events: ReportEvent[], o: ReportOptions): SessionDay[] {
  const workingCap = o.workingCapMs ?? 45 * 60_000;
  const waitingCap = o.waitingCapMs ?? 8 * 3600_000;
  const horizon = Math.min(o.dayEnd, o.now);
  const bySession = new Map<string, ReportEvent[]>();
  for (const e of events) {
    const l = bySession.get(e.session) ?? [];
    l.push(e);
    bySession.set(e.session, l);
  }
  const out: SessionDay[] = [];
  for (const [id, list] of bySession) {
    list.sort((a, b) => a.t - b.t);
    const today = list.filter((e) => e.t >= o.dayStart && e.t < o.dayEnd);
    if (today.length === 0) continue;
    const carry = [...list].reverse().find((e) => e.t < o.dayStart);
    const seq: ReportEvent[] = carry ? [{ ...carry, t: o.dayStart }, ...today] : today;
    const row: SessionDay = { id, cwd: today[today.length - 1].cwd ?? '', firstAt: today[0].t, lastAt: today[today.length - 1].t, events: today.length, workingMs: 0, waitingMs: 0, otherMs: 0 };
    for (let i = 0; i < seq.length; i++) {
      const e = seq[i];
      const next = seq[i + 1];
      const end = next ? next.t : horizon;
      if (e.state === 'ended') continue;
      let len = Math.max(0, Math.min(end, horizon) - e.t);
      if (e.state === 'working') len = Math.min(len, workingCap);
      else if (e.state === 'needs-you' && !next) len = Math.min(len, waitingCap);
      if (e.state === 'working') row.workingMs += len;
      else if (e.state === 'needs-you') row.waitingMs += len;
      else row.otherMs += len;
    }
    out.push(row);
  }
  return out;
}
