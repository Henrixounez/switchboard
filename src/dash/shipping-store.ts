/**
 * The shipping transitions, recorded: one line in <state>/ships.jsonl whenever a session's derived state (shipping.ts) changes,
 * {kind:'ship', session, state:'shipping'|'off', label, at, stage?, iid?}. A sibling of events.jsonl rather than lines in it: every
 * line of events.jsonl is a hook state change and its readers (the day report, the timeline, restore, TO RESUME, Insights) take any
 * line with a session and a state for one. Only a change is written (the stage counts as one: ci, review, train, master; the
 * job progress and the watcher flag do not). Past days are not reconstructed: the file starts when this feature first ran.
 * Written by the notify watcher (a loop tick, once more before it exits) and by the dashboard's refresh, whichever runs.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { shipsFile } from '../paths.ts';
import type { Shipping } from './shipping.ts';

export interface ShipRecord {
  kind: 'ship';
  session: string;
  state: 'shipping' | 'off';
  /** "⇡ CI · bg watcher", "⇡ review", "⇡ train 2", "⇡ master" (no job progress: only a change of stage is recorded); empty on 'off'. */
  label: string;
  at: number;
  stage?: string;
  iid?: number;
}

/** The file keeps about this many lines (the oldest go when it passes the size). */
const KEEP_LINES = 3000;
const TRIM_OVER_BYTES = 600_000;

const valid = (j: any): j is ShipRecord => !!j && j.kind === 'ship' && typeof j.session === 'string' && (j.state === 'shipping' || j.state === 'off') && typeof j.at === 'number';

let memo: { file: string; key: string; recs: ShipRecord[] } | null = null;

/** Every record on disk, oldest first; garbage lines skipped; re-read only when the file changed. Never throws. */
export function readShips(file = shipsFile()): ShipRecord[] {
  let key = 'none';
  try { const s = statSync(file); key = s.mtimeMs + ':' + s.size; } catch { return []; }
  if (memo?.file === file && memo.key === key) return memo.recs;
  const recs: ShipRecord[] = [];
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try { const j = JSON.parse(line); if (valid(j)) recs.push(j); } catch { /* a torn line */ }
    }
  } catch { return []; }
  recs.sort((a, b) => a.at - b.at);
  memo = { file, key, recs };
  return recs;
}

/** The last record of each session. */
export function lastShips(recs: readonly ShipRecord[]): Map<string, ShipRecord> {
  const m = new Map<string, ShipRecord>();
  for (const r of recs) m.set(r.session, r);
  return m;
}

const sigOf = (s: Shipping | null): string => (s ? 'shipping:' + s.stage : 'off');
const sigOfRec = (r: ShipRecord | undefined): string => (r && r.state === 'shipping' ? 'shipping:' + (r.stage ?? '') : 'off');

/**
 * Pure: the records to append, given what is on disk and each live session's derived state now. A session missing from `current`
 * (it ended) whose last record says shipping gets an 'off'. A session never recorded and not shipping gets nothing.
 */
export function shipChanges(last: ReadonlyMap<string, ShipRecord>, current: ReadonlyMap<string, Shipping | null>, now: number): ShipRecord[] {
  const out: ShipRecord[] = [];
  for (const [session, s] of current) {
    if (sigOf(s) === sigOfRec(last.get(session))) continue;
    out.push(s ? { kind: 'ship', session, state: 'shipping', label: s.short, at: now, stage: s.stage, iid: s.iid } : { kind: 'ship', session, state: 'off', label: '', at: now });
  }
  for (const [session, r] of last) if (!current.has(session) && r.state === 'shipping') out.push({ kind: 'ship', session, state: 'off', label: '', at: now });
  return out;
}

/** Appends the changes (and trims an oversized file). Returns what it wrote. Never throws: a read-only state dir records nothing. */
export function recordShipping(current: ReadonlyMap<string, Shipping | null>, now: number, file = shipsFile()): ShipRecord[] {
  try {
    const recs = shipChanges(lastShips(readShips(file)), current, now);
    if (!recs.length) return [];
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    try {
      if (statSync(file).size > TRIM_OVER_BYTES) {
        const keep = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-KEEP_LINES);
        writeFileSync(file, keep.join('\n') + '\n');
      }
    } catch { /* trimming is a courtesy */ }
    return recs;
  } catch {
    return [];
  }
}

/** A stretch a session spent shipping: from the record to the next 'off', or to `end`. */
export interface ShipSpan { from: number; to: number; stage: string | null; label: string }

/**
 * Pure: one session's shipping stretches. A stretch ends at the next 'off' record, or when the session starts something else (the
 * first later event whose state is working, needs-you, failed, stuck or ended: it is not waiting to ship any more), or at `now`.
 */
export function shipSpans(recs: readonly ShipRecord[], events: ReadonlyArray<{ t: number; state: string }>, session: string, now: number): ShipSpan[] {
  const mine = recs.filter((r) => r.session === session && r.at <= now).sort((a, b) => a.at - b.at);
  const ev = [...events].sort((a, b) => a.t - b.t);
  const out: ShipSpan[] = [];
  for (let i = 0; i < mine.length; i++) {
    const r = mine[i];
    if (r.state !== 'shipping') continue;
    const next = mine[i + 1]; // only changes are recorded: the next record, whatever it is, ends this stretch
    const busy = ev.find((e) => e.t > r.at && (e.state === 'working' || e.state === 'needs-you' || e.state === 'failed' || e.state === 'stuck' || e.state === 'ended'));
    const to = Math.min(next?.at ?? now, busy?.t ?? now, now);
    if (to > r.at) out.push({ from: r.at, to, stage: r.stage ?? null, label: r.label });
  }
  return out;
}
