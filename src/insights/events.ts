/**
 * events.jsonl for the Insights views: re-read only when the file changed, and folded into per-session spans (working / waiting on
 * you / other), the working ones capped like the day report does (Esc fires no Stop hook, so a silent gap is not work).
 */
import { statSync } from 'node:fs';
import { readEvents, type ReportEvent } from '../cost/report.ts';
import { eventsFile } from '../paths.ts';
import { distinctDays } from './charts.ts';

let memo: { key: string; events: ReportEvent[] } | null = null;

/** Every event on disk, oldest first. Never throws. */
export function readEventsCached(): ReportEvent[] {
  let key = 'none';
  try { const s = statSync(eventsFile()); key = s.mtimeMs + ':' + s.size; } catch { /* no events yet */ }
  if (memo?.key !== key) memo = { key, events: key === 'none' ? [] : readEvents().sort((a, b) => a.t - b.t) };
  return memo.events;
}

export const WORKING_CAP_MS = 45 * 60_000;
export const WAITING_CAP_MS = 8 * 3600_000;

export type SpanState = 'working' | 'waiting' | 'other';
export interface Span { from: number; to: number; state: SpanState }

/** Pure: one session's spans from its events (any order), up to `now`. Nothing after "ended". */
export function spansOfSession(list: ReportEvent[], now: number): Span[] {
  const ev = [...list].filter((e) => e.t <= now).sort((a, b) => a.t - b.t);
  const out: Span[] = [];
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    if (e.state === 'ended') continue;
    const next = ev[i + 1];
    const to = Math.min(next ? next.t : now, now);
    if (to <= e.t) continue;
    if (e.state === 'working') {
      const cut = Math.min(to, e.t + WORKING_CAP_MS);
      out.push({ from: e.t, to: cut, state: 'working' });
      if (cut < to) out.push({ from: cut, to, state: 'other' });
    } else if (e.state === 'needs-you') {
      const cut = Math.min(to, e.t + WAITING_CAP_MS);
      out.push({ from: e.t, to: cut, state: 'waiting' });
      if (cut < to) out.push({ from: cut, to, state: 'other' });
    } else out.push({ from: e.t, to, state: 'other' });
  }
  // contiguous spans of one state are one stretch (a wait that several hook events re-announce is one wait)
  const merged: Span[] = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && last.state === s.state && last.to === s.from) last.to = s.to;
    else merged.push({ ...s });
  }
  return merged;
}

/** Pure: the spans of every session. */
export function spansOf(events: ReportEvent[], now: number): Map<string, Span[]> {
  const by = new Map<string, ReportEvent[]>();
  for (const e of events) by.set(e.session, [...(by.get(e.session) ?? []), e]);
  const out = new Map<string, Span[]>();
  for (const [id, list] of by) out.set(id, spansOfSession(list, now));
  return out;
}

/** The local days with at least one event: what "n days recorded" counts. */
export const recordedDays = (events: ReportEvent[]): number => distinctDays(events.map((e) => e.t));
