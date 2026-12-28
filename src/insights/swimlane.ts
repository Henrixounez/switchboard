/**
 * View 5, session swimlanes: for one picked session (↑↓ choose among the recent ones) a lane each for thinking (the model's text and
 * reasoning), tool use by kind (Bash, Edit, Read, REPL …), waiting on you and sub-agents running, over its lifetime, with the counts
 * (permission prompts, average wait). Lifetimes and waits come from events.jsonl; thinking and tools from the session's transcript
 * (each line carries a timestamp: an assistant line's span runs from the line before it, a tool's from its call to its result).
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { ReportEvent } from '../cost/report.ts';
import { findTranscript } from '../cost/index.ts';
import { padW, clipW } from '../dash/text.ts';
import { dayLabel, fmtSpan, hhmm, notEnough, shade, heading } from './charts.ts';
import { readEventsCached, recordedDays, spansOfSession } from './events.ts';
import { readShips, shipSpans, type ShipRecord } from '../dash/shipping-store.ts';
import type { ReadDeps, ViewOpts, ViewOut } from './types.ts';
import { transcriptTitle } from '../history/transcript-title.ts';

export type Iv = [number, number];

export interface SwSession { id: string; title: string; cwd: string; from: number; to: number; live: boolean; prompts: number }
export interface SessionLanes {
  from: number;
  to: number;
  /** The lifetime was longer than the window: how long it really is. */
  trimmedFrom: number | null;
  think: Iv[];
  /** Tool kind -> the spans its calls ran. */
  tools: Map<string, Iv[]>;
  waiting: Iv[];
  /** Done or idle with an MR still in CI, review or on the train (ships.jsonl; empty before it was first recorded). */
  shipping: Iv[];
  agents: Iv[];
  /** Permission prompts, other prompts (questions, plans), the longest number of sub-agents at once. */
  permission: number;
  other: number;
  maxAgents: number;
  hasTranscript: boolean;
}
export interface SwimlaneData { sessions: SwSession[]; lanes: (id: string) => SessionLanes | null; recorded: number }

/** A lifetime longer than this shows its last stretch only. */
export const WINDOW_MS = 36 * 3600_000;
/** Events further apart than this end a burst of activity: a session left open for days shows its last burst, not a smear. */
export const BURST_GAP_MS = 3 * 3600_000;
const THINK_CAP_MS = 10 * 60_000;
const AGENT_CAP_MS = 45 * 60_000;

/** A session's directory name; a worktree (…/.claude/worktrees/x) is named after its project. */
const dirName = (cwd: string, id: string) => (cwd.split('/.claude/worktrees/')[0].split('/').filter(Boolean).pop() ?? id.slice(0, 8));

/** Pure: the sessions with events in the last `days` days, the most recently active first. */
export function swimSessions(events: ReportEvent[], now: number, days: number, titles: Map<string, string>, live: ReadonlySet<string> = new Set(), titleOf?: (id: string, cwd: string) => string | null): SwSession[] {
  const since = now - days * 86_400_000;
  const by = new Map<string, ReportEvent[]>();
  for (const e of events) by.set(e.session, [...(by.get(e.session) ?? []), e]);
  const out: SwSession[] = [];
  for (const [id, list] of by) {
    const last = list[list.length - 1];
    if (last.t < since) continue;
    const cwd = [...list].reverse().find((e) => e.cwd)?.cwd ?? '';
    const prompts = countPrompts(list).permission;
    out.push({ id, title: titles.get(id) ?? titleOf?.(id, cwd) ?? dirName(cwd, id) + ' ' + id.slice(0, 4), cwd, from: list[0].t, to: live.has(id) && last.state !== 'ended' ? now : last.t, live: live.has(id) && last.state !== 'ended', prompts });
  }
  return out.sort((a, b) => b.to - a.to || a.id.localeCompare(b.id)).slice(0, 40);
}

/** Pure: prompts that asked for the user: transitions into needs-you, by kind. */
export function countPrompts(list: ReportEvent[]): { permission: number; other: number } {
  let permission = 0;
  let other = 0;
  let prev: ReportEvent | null = null;
  for (const e of [...list].sort((a, b) => a.t - b.t)) {
    if (e.state === 'needs-you' && !(prev?.state === 'needs-you' && prev.reason === e.reason)) { if (e.reason === 'permission') permission++; else other++; }
    prev = e;
  }
  return { permission, other };
}

/** Pure: sub-agent spans from SubagentStart / SubagentStop events (a start with no stop runs to `end`, at most 45 minutes). */
export function agentSpans(list: ReportEvent[], end: number): { spans: Iv[]; max: number } {
  const open: number[] = [];
  const spans: Iv[] = [];
  let max = 0;
  for (const e of [...list].sort((a, b) => a.t - b.t)) {
    if (e.event === 'SubagentStart') { open.push(e.t); max = Math.max(max, open.length); }
    else if (e.event === 'SubagentStop' && open.length) spans.push([open.shift()!, e.t]);
    else if (e.event === 'UserPromptSubmit' || e.event === 'Stop') { /* a lost stop must not outlive its turn */ }
  }
  for (const s of open) spans.push([s, Math.min(end, s + AGENT_CAP_MS)]);
  return { spans, max };
}

export interface Tr { think: Iv[]; tools: Map<string, Iv[]> }

/**
 * Stateful transcript parser: feed() takes whole lines (text ending at a newline, or the last line of a file) and keeps what it needs
 * between calls (the line before, the tool calls still open), so a transcript that only grew is parsed from its new bytes alone.
 */
export class TrParser {
  readonly tr: Tr = { think: [], tools: new Map() };
  private open = new Map<string, { name: string; at: number }>();
  private prev: number | null = null;

  feed(text: string): void {
    const { think, tools } = this.tr;
    for (const line of text.split('\n')) {
      if (!line || !(line.includes('"type":"assistant"') || line.includes('"type":"user"'))) continue;
      let j: any;
      try { j = JSON.parse(line); } catch { continue; }
      if ((j.type !== 'assistant' && j.type !== 'user') || j.isSidechain === true) continue;
      const ts = Date.parse(j.timestamp);
      if (!Number.isFinite(ts)) continue;
      const content = Array.isArray(j.message?.content) ? j.message.content : [];
      if (j.type === 'assistant') {
        const gen = content.some((b: any) => b?.type === 'thinking' || b?.type === 'text' || b?.type === 'tool_use');
        if (gen && this.prev !== null && ts > this.prev) think.push([Math.max(this.prev, ts - THINK_CAP_MS), ts]);
        for (const b of content) if (b?.type === 'tool_use' && typeof b.id === 'string') this.open.set(b.id, { name: String(b.name ?? 'tool'), at: ts });
      } else {
        for (const b of content) {
          if (b?.type !== 'tool_result') continue;
          const o = this.open.get(b.tool_use_id);
          if (!o) continue;
          this.open.delete(b.tool_use_id);
          let spans = tools.get(o.name);
          if (!spans) tools.set(o.name, (spans = []));
          spans.push([o.at, Math.max(ts, o.at + 1000)]);
        }
      }
      this.prev = ts;
    }
  }
}

/** Pure: thinking and tool spans from transcript text. */
export function parseTranscript(text: string): Tr {
  const p = new TrParser();
  p.feed(text);
  return p.tr;
}

/** Read sizes of the incremental reader (mutable so a test can lower them) and a counter of the bytes it read. */
export const trTuning = { chunkBytes: 8 * 1024 * 1024, probeBytes: 256 * 1024, bytesRead: 0 };
/** The longest stretch a probe scans for a line with a timestamp before the search gives up and starts at 0. */
const PROBE_SCAN_MAX = 64 * 1024 * 1024;

interface TrMemo { key: string; size: number; offset: number; startOffset: number; parser: TrParser }
const trMemo = new Map<string, TrMemo>();
/** What the reader remembers of a path: where it started parsing and how far it got (for tests). */
export const trMemoOf = (path: string): { startOffset: number; offset: number } | undefined => {
  const m = trMemo.get(path);
  return m && { startOffset: m.startOffset, offset: m.offset };
};

function readAt(fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  trTuning.bytesRead += got;
  return got === len ? buf : buf.subarray(0, got);
}

/** The first line starting at or after `pos` that carries a top-level timestamp: where it starts and its time; null when none before the end. */
function probeLine(fd: number, pos: number, size: number): { start: number; ts: number } | null {
  let cur = pos;
  let carry: Buffer = Buffer.alloc(0);
  let carryStart = pos;
  let atBoundary = pos === 0;
  const scanEnd = Math.min(size, pos + PROBE_SCAN_MAX);
  while (cur < scanEnd || carry.length) {
    const chunk = cur < size ? readAt(fd, cur, Math.min(trTuning.probeBytes, size - cur)) : Buffer.alloc(0);
    cur += chunk.length;
    let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let base = carryStart;
    if (!atBoundary) {
      // land on a line boundary: drop what is left of the line `pos` falls in
      const nl = buf.indexOf(10);
      if (nl < 0) {
        if (!chunk.length) return null;
        carry = buf; continue;
      }
      buf = buf.subarray(nl + 1); base += nl + 1; atBoundary = true;
    }
    let from = 0;
    for (;;) {
      const nl = buf.indexOf(10, from);
      if (nl < 0) break;
      const line = buf.toString('utf8', from, nl);
      if (line.includes('"timestamp":"')) {
        try {
          const ts = Date.parse(JSON.parse(line).timestamp);
          if (Number.isFinite(ts)) return { start: base + from, ts };
        } catch { /* a line that is not JSON has no time */ }
      }
      from = nl + 1;
    }
    carry = Buffer.from(buf.subarray(from));
    carryStart = base + from;
    if (!chunk.length || cur >= scanEnd) return null;
  }
  return null;
}

/** The byte offset of a line start before which every line is older than `sinceMs` (lines are time-ordered); 0 when in doubt. */
function startOffsetFor(fd: number, size: number, sinceMs: number): number {
  let lo = 0;
  let hi = size;
  while (hi - lo > trTuning.probeBytes) {
    const mid = Math.floor((lo + hi) / 2);
    const p = probeLine(fd, mid, size);
    if (!p) hi = mid;
    else if (p.ts < sinceMs) lo = p.start;
    else hi = mid;
  }
  return lo;
}

/** Feed the parser the whole lines in [from, size) in chunks; the offset reached is the byte after the last newline consumed. */
function feedFrom(fd: number, parser: TrParser, from: number, size: number): number {
  let pos = from;
  let consumed = from;
  let carry: Buffer = Buffer.alloc(0);
  while (pos < size) {
    const chunk = readAt(fd, pos, Math.min(trTuning.chunkBytes, size - pos));
    if (!chunk.length) break;
    pos += chunk.length;
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const nl = buf.lastIndexOf(10);
    if (nl < 0) { carry = Buffer.from(buf); continue; }
    parser.feed(buf.toString('utf8', 0, nl + 1));
    consumed += nl + 1;
    carry = Buffer.from(buf.subarray(nl + 1));
  }
  return consumed;
}

/**
 * Thinking and tool spans of a transcript, read incrementally: only the bytes appended since the last call are parsed (a line still
 * being written is left for the next call), and the first read skips what is older than `sinceMs`.
 */
export function readTr(path: string, sinceMs = 0): Tr {
  let fd: number | null = null;
  try {
    const st = statSync(path);
    const key = st.mtimeMs + ':' + st.size;
    let m = trMemo.get(path);
    if (m?.key === key) return m.parser.tr;
    fd = openSync(path, 'r');
    if (!m || st.size <= m.size) {
      // first read, or the file shrank or was rewritten: start over
      trMemo.delete(path);
      let start = 0;
      if (sinceMs > 0) { try { start = startOffsetFor(fd, st.size, sinceMs); } catch { start = 0; } }
      m = { key, size: st.size, offset: start, startOffset: start, parser: new TrParser() };
    }
    trMemo.set(path, m);
    m.offset = feedFrom(fd, m.parser, m.offset, st.size);
    m.size = st.size;
    m.key = key;
    return m.parser.tr;
  } catch {
    trMemo.delete(path);
    return { think: [], tools: new Map() };
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* nothing to do */ }
  }
}

const clip = (iv: Iv[], from: number, to: number): Iv[] => iv.filter(([a, b]) => b > from && a < to).map(([a, b]) => [Math.max(a, from), Math.min(b, to)]);

/** Pure: one session's lanes from its events and its transcript's spans. */
export function sessionLanes(list: ReportEvent[], tr: Tr | null, now: number, live = false, ships: readonly ShipRecord[] = []): SessionLanes {
  const ev = [...list].sort((a, b) => a.t - b.t);
  const last = ev[ev.length - 1];
  const to = live && last.state !== 'ended' ? now : last.t + 1000;
  const full = ev[0].t;
  // the last burst: back from the end while events are less than BURST_GAP_MS apart (at most WINDOW_MS)
  let burst = ev.length - 1;
  while (burst > 0 && ev[burst].t - ev[burst - 1].t <= BURST_GAP_MS && to - ev[burst - 1].t <= WINDOW_MS) burst--;
  const from = Math.max(full, Math.min(ev[burst].t, to - 60_000));
  const spans = spansOfSession(ev, now);
  const ag = agentSpans(ev, to);
  const pr = countPrompts(ev);
  const tools = new Map<string, Iv[]>();
  for (const [k, v] of tr?.tools ?? []) { const c = clip(v, from, to); if (c.length) tools.set(k, c); }
  return {
    from, to, trimmedFrom: full < from ? full : null,
    think: clip(tr?.think ?? [], from, to), tools,
    waiting: clip(spans.filter((s) => s.state === 'waiting').map((s): Iv => [s.from, s.to]), from, to),
    shipping: clip(shipSpans(ships, ev, ev[0].session, now).map((s): Iv => [s.from, s.to]), from, to),
    agents: clip(ag.spans, from, to), permission: pr.permission, other: pr.other, maxAgents: ag.max, hasTranscript: tr !== null,
  };
}

export function readSwimlane(d: ReadDeps): SwimlaneData {
  const events = readEventsCached();
  const titles = new Map(d.sessions.map((s) => [s.id, s.title] as const));
  const live = new Set(d.sessions.map((s) => s.id));
  const sessions = swimSessions(events, d.now, d.days, titles, live, transcriptTitle);
  const memo = new Map<string, SessionLanes>();
  const ships = readShips();
  return {
    sessions,
    recorded: recordedDays(events),
    lanes: (id) => {
      const s = sessions.find((x) => x.id === id);
      if (!s) return null;
      if (!memo.has(id)) {
        const list = events.filter((e) => e.session === id);
        const path = findTranscript(id, { cwd: s.cwd });
        memo.set(id, sessionLanes(list, path ? readTr(path, Math.max(0, s.to - WINDOW_MS - THINK_CAP_MS)) : null, d.now, s.live, ships));
      }
      return memo.get(id)!;
    },
  };
}

/** Busy share of each of n equal cells over [from, to). */
export function busyCells(iv: Iv[], from: number, to: number, n: number): number[] {
  const per = (to - from) / n;
  const out = new Array<number>(n).fill(0);
  if (per <= 0) return out;
  for (const [a, b] of iv) {
    for (let i = Math.max(0, Math.floor((a - from) / per)); i < n && from + i * per < b; i++) {
      const lo = Math.max(a, from + i * per);
      const hi = Math.min(b, from + (i + 1) * per);
      if (hi > lo) out[i] += (hi - lo) / per;
    }
  }
  return out.map((v) => Math.min(1, v));
}

const PALETTE = ['33', '32', '34', '35', '36', '31'];

/** One session over its lifetime: a lane each for thinking, the tools, waiting, shipping and sub-agents, then the counts. */
export function laneLines(s: SwSession, L: SessionLanes, o: ViewOpts): string[] {
  const lines: string[] = [];
  lines.push(heading(clipW(s.title, Math.max(10, o.w - 40)) + ' · ' + hhmm(L.from) + '–' + (s.live ? 'now' : hhmm(L.to)) + ' (' + fmtSpan(L.to - L.from) + (L.trimmedFrom ? ', last burst of a ' + fmtSpan(L.to - L.trimmedFrom) + ' session' : '') + ')', o.w - 1, o.c));
  const labelW = 12;
  const n = Math.max(20, o.w - labelW - 22);
  // the ruler: a time every ~12 cells
  let ruler = '';
  const step = 14;
  const long = L.to - L.from > 20 * 3600_000;
  for (let i = 0; i < n; i += step) { const t = L.from + ((L.to - L.from) * i) / n; ruler += padW(long ? dayLabel(t).slice(0, 2) + ' ' + hhmm(t) : hhmm(t), Math.min(step, n - i)); }
  lines.push(' ' + ' '.repeat(labelW) + o.c('90', ruler));
  const lane = (label: string, code: string, iv: Iv[], right: string) => {
    const cells = busyCells(iv, L.from, L.to, n);
    const text = cells.map((v) => { const g = shade(v, 1); return g === ' ' ? o.c('90', '·') : o.c(code, g); }).join('');
    lines.push(' ' + padW(clipW(label, labelW - 1), labelW) + text + '  ' + o.c('90', right));
  };
  const total = (iv: Iv[]) => iv.reduce((a, [x, y]) => a + (y - x), 0);
  lane('thinking', '36', L.think, L.hasTranscript ? fmtSpan(total(L.think)) : 'no transcript');
  const kinds = [...L.tools.entries()].sort((a, b) => b[1].length - a[1].length);
  kinds.slice(0, 6).forEach(([k, iv], i) => lane(k, PALETTE[i % PALETTE.length], iv, iv.length + ' call' + (iv.length === 1 ? '' : 's') + ' · ' + fmtSpan(total(iv))));
  if (kinds.length > 6) lane('other tools', '90', kinds.slice(6).flatMap(([, iv]) => iv), kinds.slice(6).reduce((a, [, iv]) => a + iv.length, 0) + ' calls');
  if (!kinds.length && L.hasTranscript) lane('tools', '90', [], 'none');
  lane('waiting', '38;5;214', L.waiting, L.waiting.length ? fmtSpan(total(L.waiting)) : '–');
  lane('shipping', '36', L.shipping, L.shipping.length ? fmtSpan(total(L.shipping)) : '–');
  lane('sub-agents', '1;35', L.agents, L.maxAgents ? 'up to ' + L.maxAgents + ' at once' : '–');
  const avg = L.waiting.length ? total(L.waiting) / L.waiting.length : null;
  lines.push('');
  lines.push(' ' + 'permission prompts ' + o.c('38;5;214', String(L.permission)) + (L.other ? '   other prompts ' + L.other : '') + '   average wait ' + (avg === null ? o.c('90', '–') : o.c('38;5;214', fmtSpan(avg))) + '   sub-agents started ' + o.c('35', String(L.agents.length)));
  return lines;
}

export function swimlaneView(d: SwimlaneData, o: ViewOpts): ViewOut {
  const legend = 'lanes: thinking · tools · waiting on you · shipping · sub-agents; shade = share of the cell busy · ↑↓ pick a session';
  if (!d.sessions.length) return { lines: [' ' + o.c('90', notEnough(d.recorded, 'swimlanes'))], legend, count: 0 };
  const sel = Math.max(0, Math.min(d.sessions.length - 1, o.sel));
  const lines: string[] = [];
  // the session list: a window of 8 around the pick
  const room = Math.max(3, Math.min(8, o.h - 14));
  const top = Math.max(0, Math.min(sel - Math.floor(room / 2), d.sessions.length - room));
  lines.push(heading('sessions (' + d.sessions.length + ')', o.w - 1, o.c));
  const titleW = Math.max(16, Math.min(60, o.w - 52));
  for (const [i, s] of d.sessions.slice(top, top + room).entries()) {
    const k = top + i;
    const on = k === sel;
    lines.push(' ' + (on ? o.c('36', '▸') : ' ') + ' ' + padW(clipW(s.title, titleW), titleW) + ' ' + o.c('90', dayLabel(s.from) + ' ' + hhmm(s.from) + (s.live ? ' → now' : new Date(s.from).toDateString() === new Date(s.to).toDateString() ? '–' + hhmm(s.to) : ' → ' + dayLabel(s.to) + ' ' + hhmm(s.to))) + '  ' + padW(fmtSpan(s.to - s.from), 6, true) + (s.prompts ? '  ' + o.c('38;5;214', '✋' + s.prompts) : ''));
  }
  if (d.sessions.length > room) lines.push(o.c('90', '   ' + (top > 0 ? '↑ ' + top + ' newer  ' : '') + (top + room < d.sessions.length ? '↓ ' + (d.sessions.length - top - room) + ' older' : '')));
  const s = d.sessions[sel];
  const L = d.lanes(s.id);
  lines.push('');
  if (!L) return { lines, legend, count: d.sessions.length };
  lines.push(...laneLines(s, L, o));
  return { lines, legend, count: d.sessions.length };
}
