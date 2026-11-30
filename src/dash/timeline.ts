/**
 * The day timeline (the Day tab, T from any tab; T or esc go back): a one-line header (the window, the zoom, the legend of what this
 * frame draws), then one lane per session active today, drawn from the hooks' events.jsonl (working ▓, waiting on you ▒ with ✋ where
 * it asked, done ░, idle ·, failed or stuck !) between a fixed name column and a fixed totals column (working time, cost today); under
 * its session one labelled line per MR (═ from created to merged, ⇡ joined the train, ◆ merged, from the link ledger, the fleet and
 * merged.json), one lane per project's default branch (the cached pipelines: ✓ ✗ ‖ ●), an hour ruler and a now marker. The window
 * of the day zoom fits the activity (first event to now, a small pad, rounded) so the bars fill the width; 4h and 1h end at now.
 * The layout is pure; timelineData folds the caches the dashboard already reads.
 */
import type { ReportEvent } from '../cost/report.ts';
import type { LinkIndex } from '../gitlab/links.ts';
import type { MergedEntry } from '../gitlab/lot3-cache.ts';
import type { Mr, PipelineRef } from '../gitlab/types.ts';
import { clipW, padW, strWidth, truncateVisible, visibleWidth } from './text.ts';
import { shipSpans, type ShipRecord, type ShipSpan } from './shipping-store.ts';

export type Paint = (code: string, s: string) => string;
export type Zoom = 'day' | '4h' | '1h';
export const ZOOMS: Zoom[] = ['day', '4h', '1h'];
const SPAN: Record<Exclude<Zoom, 'day'>, number> = { '4h': 4 * 3600_000, '1h': 3600_000 };

/** A lane: its label, and when the session ended (its last event) when it is no longer live, else null. */
export interface TlLane { id: string; label: string; endedAt?: number | null }
/** One MR of a lane's session: when it was created (ledger "created"), joined the train, merged; null = not known. */
export interface TlMr { session: string; iid: number; createdAt: number | null; trainAt: number | null; mergedAt: number | null }
export interface TlPipe { project: string; at: number; status: string }
export interface TimelineData {
  lanes: TlLane[];
  /** Events of the lanes' sessions, oldest first (the last one before the day included: it carries the state in). */
  events: Array<Pick<ReportEvent, 't' | 'session' | 'state'>>;
  mrs: TlMr[];
  master: TlPipe[];
  dayStart: number;
  /** The derived shipping transitions (ships.jsonl) of the lanes' sessions: drawn ▞ over their done / idle stretches. Absent: none recorded. */
  ships?: ShipRecord[];
}

/** A "working" stretch counts at most this long without a new event (Esc fires no Stop hook), as the day report does. */
export const WORKING_CAP_MS = 45 * 60_000;
const HOUR = 3600_000;

/** Local midnight of `now`'s day. */
export function dayStartOf(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The first thing that happened today (an event, an MR mark, a master pipeline), or null on an empty day. */
export function firstActivity(d: Pick<TimelineData, 'events' | 'dayStart' | 'mrs' | 'master'>, now: number): number | null {
  const ts = [...d.events.map((e) => e.t), ...d.mrs.flatMap((m) => [m.createdAt, m.trainAt, m.mergedAt]).filter((x): x is number => x !== null), ...d.master.map((p) => p.at)].filter((x) => x >= d.dayStart && x <= now);
  return ts.length ? Math.min(...ts) : null;
}

/**
 * Pure: the window a zoom shows. The day fits the activity: from a little before the first event to a little after now (the pad is
 * 4% of the span, 2 to 10 minutes), both rounded (from local midnight) to a grid of 5 minutes that grows with the span, at least 30 minutes wide, so the bars fill the
 * width. 4h and 1h end at `endAt` (now, rounded up to 15 min, when null).
 */
export function timeWindow(d: Pick<TimelineData, 'events' | 'dayStart' | 'mrs' | 'master'>, zoom: Zoom, now: number, endAt: number | null = null): { start: number; end: number } {
  const q = 15 * 60_000;
  if (zoom !== 'day') {
    const end = endAt ?? Math.ceil(now / q) * q;
    return { start: end - SPAN[zoom], end };
  }
  const MIN = 60_000;
  const first = firstActivity(d, now) ?? now - 30 * MIN;
  const pad = Math.min(10 * MIN, Math.max(2 * MIN, (now - first) * 0.04));
  const a = first - pad;
  const b = now + pad;
  const grid = b - a <= 2 * HOUR ? 5 * MIN : b - a <= 5 * HOUR ? 10 * MIN : b - a <= 10 * HOUR ? 30 * MIN : HOUR;
  // rounded from local midnight, so the grid follows the local clock
  const start = Math.max(d.dayStart, d.dayStart + Math.floor((a - d.dayStart) / grid) * grid);
  const end = Math.max(d.dayStart + Math.ceil((b - d.dayStart) / grid) * grid, start + 30 * MIN);
  return { start, end };
}

/** 4h and 1h move by half a window; the day does not move. Never past now. */
export function panEnd(zoom: Zoom, endAt: number | null, now: number, dir: -1 | 1): number | null {
  if (zoom === 'day') return null;
  const q = 15 * 60_000;
  const cur = endAt ?? Math.ceil(now / q) * q;
  const next = cur + dir * SPAN[zoom] / 2;
  return next >= Math.ceil(now / q) * q ? null : next;
}

const RANK: Record<string, number> = { 'needs-you': 5, failed: 4, stuck: 4, working: 3, done: 2, idle: 1 };
const GLYPH: Record<string, string> = { 'needs-you': '▒', failed: '!', stuck: '!', working: '▓', done: '░', idle: '·', shipping: '▞' };
/** Working is green, waiting for you amber (256-colour orange, not the yellow of the master marks), so the two cannot be mistaken. */
export const CODE: Record<string, string> = { 'needs-you': '38;5;214', failed: '31', stuck: '31', working: '32', done: '37', idle: '90', shipping: '36' };
const ASCII: Record<string, string> = { '▞': '/', '▓': '#', '▒': '=', '░': '-', '·': '.', '═': '=', '⇡': '^', '◆': '*', '✓': 'v', '✗': 'x', '‖': '|', '●': 'o', '▼': 'v', '✋': '!' };
const g1 = (g: string, ascii: boolean, w = 1) => (!ascii && strWidth(g) === w ? g : ASCII[g] ?? '?');

/** Stretches of one session: [from, to) in a state, the working ones capped, nothing after "ended". */
export function stretches(events: TimelineData['events'], id: string, now: number): Array<{ from: number; to: number; state: string }> {
  const list = events.filter((e) => e.session === id).sort((a, b) => a.t - b.t);
  const out: Array<{ from: number; to: number; state: string }> = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.state === 'ended') continue;
    let to = Math.min(list[i + 1]?.t ?? now, now);
    if (e.state === 'working' && to - e.t > WORKING_CAP_MS) {
      out.push({ from: e.t, to: e.t + WORKING_CAP_MS, state: 'working' });
      out.push({ from: e.t + WORKING_CAP_MS, to, state: 'idle' });
      continue;
    }
    if (to > e.t) out.push({ from: e.t, to, state: e.state });
    else if (i === list.length - 1) out.push({ from: e.t, to: e.t + 1, state: e.state });
  }
  return out;
}

/** Pure: one session lane's cells over [start, end) in `n` cells: the most urgent state each cell saw, ✋ where a wait began. */
export function laneCells(events: TimelineData['events'], id: string, win: { start: number; end: number }, n: number, now: number, ships: readonly ShipSpan[] = []): Array<{ g: string; code: string }> {
  const per = (win.end - win.start) / n;
  const cells = Array.from({ length: n }, () => ({ g: ' ', code: '0', rank: 0 }));
  for (const s of stretches(events, id, now)) {
    if (s.to <= win.start || s.from >= win.end) continue;
    const a = Math.max(0, Math.floor((s.from - win.start) / per));
    const b = Math.min(n - 1, Math.ceil((Math.min(s.to, win.end) - win.start) / per) - 1);
    const r = RANK[s.state] ?? 0;
    for (let i = a; i <= Math.max(a, b); i++) if (i < n && r > cells[i].rank) cells[i] = { g: GLYPH[s.state] ?? '?', code: CODE[s.state] ?? '0', rank: r };
    if (s.state === 'needs-you' && s.from >= win.start) cells[a] = { g: '✋', code: '1;33', rank: 9 };
  }
  // shipping (an MR in CI, review or on the train) is drawn over the done and idle parts only: a turn, a wait or a failure outranks it
  for (const sp of ships) {
    if (sp.to <= win.start || sp.from >= win.end) continue;
    const a = Math.max(0, Math.floor((sp.from - win.start) / per));
    const b = Math.min(n - 1, Math.ceil((Math.min(sp.to, win.end) - win.start) / per) - 1);
    for (let i = a; i <= Math.max(a, b); i++) if (i < n && (cells[i].rank === 1 || cells[i].rank === 2)) cells[i] = { g: GLYPH.shipping, code: CODE.shipping, rank: 2 };
  }
  return cells;
}

/** Glyph cells to text: a two-cell ✋ takes its neighbour's cell (or falls back to ! at the end). */
function paintCells(cells: Array<{ g: string; code: string }>, c: Paint, ascii: boolean): string {
  let s = '';
  for (let i = 0; i < cells.length; i++) {
    const x = cells[i];
    if (x.g === '✋') {
      if (!ascii && strWidth('✋') === 2 && i + 1 < cells.length) { s += c(x.code, '✋'); i++; continue; }
      s += c(x.code, '!');
      continue;
    }
    s += x.g === ' ' ? ' ' : c(x.code, g1(x.g, ascii));
  }
  return s;
}

/** Pure: an MR line: ═ from creation to merge (or now), ⇡ where it joined the train, ◆ at the merge (the !iid is in the name column). Null when none shows in the window. */
export function mrCells(mrs: TlMr[], win: { start: number; end: number }, n: number, now: number): Array<{ g: string; code: string }> | null {
  const per = (win.end - win.start) / n;
  const at = (t: number) => Math.floor((t - win.start) / per);
  const cells = Array.from({ length: n }, () => ({ g: ' ', code: '0' }));
  let any = false;
  for (const m of mrs) {
    const from = m.createdAt ?? m.trainAt ?? m.mergedAt;
    if (from === null) continue;
    const to = m.mergedAt ?? Math.min(now, win.end);
    if (to < win.start || from >= win.end) continue;
    any = true;
    const a = Math.max(0, at(from));
    const b = Math.min(n - 1, at(Math.min(to, win.end - 1)));
    for (let i = a; i <= b; i++) cells[i] = { g: '═', code: '36' };
    if (m.trainAt !== null && m.trainAt >= win.start && m.trainAt < win.end) cells[at(m.trainAt)] = { g: '⇡', code: '33' };
    if (m.mergedAt !== null && m.mergedAt >= win.start && m.mergedAt < win.end) cells[at(m.mergedAt)] = { g: '◆', code: '32' };
  }
  return any ? cells : null;
}

const PIPE: Record<string, { g: string; code: string; rank: number }> = {
  failed: { g: '✗', code: '31', rank: 5 }, manual: { g: '‖', code: '33', rank: 3 }, running: { g: '●', code: '33', rank: 2 }, pending: { g: '●', code: '33', rank: 2 },
  created: { g: '●', code: '33', rank: 2 }, success: { g: '✓', code: '32', rank: 1 }, canceled: { g: '⊘', code: '90', rank: 0 },
};

/** Pure: a project's default-branch lane: each pipeline at its creation, the worst one when several share a cell. */
export function pipeCells(pipes: TlPipe[], win: { start: number; end: number }, n: number): Array<{ g: string; code: string }> {
  const per = (win.end - win.start) / n;
  const cells = Array.from({ length: n }, () => ({ g: ' ', code: '0', rank: -1 }));
  for (const p of pipes) {
    if (p.at < win.start || p.at >= win.end) continue;
    const i = Math.floor((p.at - win.start) / per);
    const v = PIPE[p.status] ?? { g: '?', code: '90', rank: 0 };
    if (v.rank > cells[i].rank) cells[i] = { ...v };
  }
  return cells;
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Ruler labels sit this many cells apart at least (a "09:00" and a gap). */
const LABEL_CELLS = 14;
const RULER_STEPS = [5, 10, 15, 30, 60, 120, 240].map((m) => m * 60_000);

/** Pure: the ruler ("09:00" every 5 min to 4 h, the smallest step that leaves each label room) with ▼ over now. */
export function rulerText(win: { start: number; end: number }, n: number, now: number, ascii = false): string {
  const per = (win.end - win.start) / n;
  const step = RULER_STEPS.find((s) => s / per >= LABEL_CELLS) ?? RULER_STEPS[RULER_STEPS.length - 1];
  const row = Array.from({ length: n }, () => ' ');
  const nowAt = now >= win.start && now < win.end ? Math.min(n - 1, Math.floor((now - win.start) / per)) : -1;
  let free = 0;
  // ticks fall on the local clock (from local midnight), not on the epoch
  const base = dayStartOf(win.start);
  for (let t = base + Math.ceil((win.start - base) / step) * step; t < win.end; t += step) {
    const i = Math.round((t - win.start) / per);
    const label = hhmm(t);
    // a label never runs into the next one nor under the now marker
    if (i < free || i + label.length > n || (nowAt >= i && nowAt <= i + label.length)) continue;
    for (let j = 0; j < label.length; j++) row[i + j] = label[j];
    free = i + label.length + 1;
  }
  if (nowAt >= 0) row[nowAt] = g1('▼', ascii);
  return row.join('');
}

/** Legend chips by the glyph a lane cell shows. */
const LEGEND: Array<{ g: string; state: string; word: string }> = [
  { g: '▓', state: 'working', word: 'working' },
  { g: '▒', state: 'needs-you', word: 'waiting on you' },
  { g: '░', state: 'done', word: 'done' },
  { g: '·', state: 'idle', word: 'idle' },
  { g: '!', state: 'failed', word: 'failed' },
  { g: '▞', state: 'shipping', word: 'shipping (MR in CI/review/train)' },
];
const MARKS: Array<{ g: string; code: string; word: string }> = [
  { g: '◆', code: '32', word: 'merged' },
  { g: '⇡', code: '33', word: 'train' },
];
const PIPE_MARKS: Array<{ g: string; code: string; word: string }> = [
  { g: '✓', code: '32', word: 'passed' },
  { g: '✗', code: '31', word: 'failed' },
  { g: '‖', code: '33', word: 'manual job' },
  { g: '●', code: '33', word: 'running' },
];
const asciiOf = (s: string, ascii: boolean) => (ascii ? [...s].map((ch) => ASCII[ch] ?? ch).join('') : s);
const plainPaint: Paint = (_c, s) => s;

/** A lane's totals, already formatted: the working time and the cost today ("" = unknown). */
export interface TlTotals { work: string; cost: string }
export interface TimelineOpts {
  w: number;
  h: number;
  now: number;
  zoom: Zoom;
  endAt?: number | null;
  c: Paint;
  ascii?: boolean;
  /** Per session id: the right-hand totals column (the Day tab passes the recap's); none = no column. */
  totals?: Record<string, TlTotals> | null;
}

/**
 * Pure: the timeline's lines, at most `h`, none wider than `w`. Columns: a name column (the longest lane name, 12 to 30 cells, never
 * just "…"), the bars (all the rest), the totals column. The header holds the window, the zoom and the legend of what is drawn.
 */
export function timelineLines(d: TimelineData, o: TimelineOpts): string[] {
  const { c } = o;
  const ascii = !!o.ascii;
  const win = timeWindow(d, o.zoom, o.now, o.endAt ?? null);
  const endedSfx = (l: TlLane) => (l.endedAt != null ? ' (ended ' + hhmm(l.endedAt) + ')' : '');
  const projects = [...new Set(d.master.map((p) => p.project))];
  const masterLabel = (p: string) => 'master · ' + (p.split('/').pop() ?? p);
  const mrBody = (m: TlMr) => '└ !' + m.iid + ' ' + (m.mergedAt !== null ? 'merged ' + hhmm(m.mergedAt) : m.trainAt !== null ? 'on the train' : 'open');
  const mrLabel = (m: TlMr) => '  ' + mrBody(m);
  const laneW = (l: TlLane) => strWidth(l.label) + (l.endedAt != null ? 2 + strWidth(endedSfx(l)) : 0);
  const cap = Math.max(14, Math.min(36, Math.floor(o.w * 0.22)));
  const labelW = Math.max(12, Math.min(cap, Math.max(...d.lanes.map(laneW), ...projects.map((p) => strWidth(masterLabel(p))), ...d.mrs.map((m) => strWidth(mrLabel(m))), 12)));
  const tot = o.totals ?? null;
  const workW = tot ? Math.max(4, ...Object.values(tot).map((x) => strWidth(x.work))) : 0;
  const costW = tot ? Math.max(4, ...Object.values(tot).map((x) => strWidth(x.cost))) : 0;
  const totW = tot ? workW + 2 + costW : 0;
  const n = Math.max(10, o.w - 1 - labelW - 1 - (totW ? totW + 2 : 0) - 1);
  const cellOf = (s: string) => ' ' + padW(s, labelW) + ' ';
  /** A session lane's name: ended ones start with a dim "·" and end with "(ended hh:mm)"; the name is clipped to leave that room, and keeps its emoji. */
  const laneName = (l: TlLane) => {
    if (l.endedAt == null) return cellOf(clipW(l.label, labelW));
    const sfx = endedSfx(l);
    const room = labelW - 2 - strWidth(sfx);
    // too long: the "(unnamed)" goes first, then the name is clipped (its emoji and start stay)
    const name = strWidth(l.label) > room ? l.label.replace(/ \(unnamed\)$/, '') : l.label;
    return cellOf(c('90', '· ' + (room >= 6 ? clipW(name, room) + sfx : clipW(l.label, labelW - 2))));
  };
  const totalsOf = (id: string) => {
    const x = tot?.[id];
    return totW ? '  ' + (x ? padW(x.work, workW, true) + '  ' + c('90', padW(x.cost, costW, true)) : ' '.repeat(totW)) : '';
  };
  const ruler = cellOf('') + c('90', rulerText(win, n, o.now, ascii)) + (totW ? '  ' + c('90', padW('work', workW, true) + '  ' + padW('cost', costW, true)) : '');
  const body: string[] = [];
  const seen = new Set<string>();
  for (const l of d.lanes) {
    const cells = laneCells(d.events, l.id, win, n, o.now, shipSpans(d.ships ?? [], d.events.filter((e) => e.session === l.id), l.id, o.now));
    for (const x of cells) if (x.g !== ' ') seen.add(x.g);
    body.push(laneName(l) + paintCells(cells, c, ascii) + totalsOf(l.id));
    // one labelled line per MR of the session, under it
    for (const m of d.mrs.filter((x) => x.session === l.id)) {
      const mc = mrCells([m], win, n, o.now);
      if (!mc) continue;
      for (const x of mc) if (x.g !== ' ') seen.add(x.g);
      body.push(cellOf(c('36', '  ' + clipW(mrBody(m), labelW - 2))) + paintCells(mc, c, ascii) + (totW ? '  ' + ' '.repeat(totW) : ''));
    }
  }
  if (d.lanes.length === 0) body.push(c('90', cellOf('') + 'no session activity recorded today (events.jsonl)'));
  for (const p of projects) {
    const cells = pipeCells(d.master.filter((x) => x.project === p), win, n);
    for (const x of cells) if (x.g !== ' ') seen.add(x.g);
    body.push(cellOf(c('90', clipW(masterLabel(p), labelW))) + paintCells(cells, c, ascii) + (totW ? '  ' + ' '.repeat(totW) : ''));
  }

  // the header: the window, the zoom, then the legend of what this frame draws (on the same line when it fits, else under it)
  const build = (p: Paint) => {
    const zooms = ZOOMS.map((z) => (z === o.zoom ? p('1;7', ' ' + z + ' ') : p('90', z))).join(p('90', '·'));
    const first = o.zoom === 'day' ? firstActivity(d, o.now) : null;
    const span = o.zoom === 'day' ? hhmm(first ?? win.start) + ' → ' + hhmm(o.now) + ' now' : hhmm(win.start) + ' → ' + hhmm(win.end);
    const title = ' ' + p('1', 'TODAY') + p('90', ' ' + span + '   zoom: ') + zooms + p('90', ' (+/−' + (o.zoom === 'day' ? '' : ' ←→ move') + ')');
    const groups: string[] = [];
    const states = LEGEND.filter((e) => seen.has(e.g) || (e.state === 'needs-you' && seen.has('✋'))).map((e) => p(CODE[e.state], g1(e.g, ascii)) + p('90', ' ' + e.word));
    if (seen.has('✋')) states.splice(states.findIndex((s) => s.includes('waiting')) + 1, 0, p('1;33', asciiOf('✋', ascii)) + p('90', ' asked'));
    if (states.length) groups.push(states.join('  '));
    const marks = MARKS.filter((m) => seen.has(m.g)).map((m) => p(m.code, asciiOf(m.g, ascii)) + p('90', ' ' + m.word));
    if (marks.length) groups.push(marks.join('  '));
    const pipes = PIPE_MARKS.filter((m) => seen.has(m.g)).map((m) => p(m.code, asciiOf(m.g, ascii)) + p('90', ' ' + m.word));
    if (pipes.length) groups.push(p('90', 'master ') + pipes.join('  '));
    return { title, groups };
  };
  const plainB = build(plainPaint);
  const paintB = build(c);
  const sep = '    ';
  const fitsOne = visibleWidth(plainB.title) + sep.length + visibleWidth(plainB.groups.join(sep)) <= o.w;
  const out: string[] = [];
  const tt = truncateVisible(paintB.title, o.w);
  if (!plainB.groups.length) out.push(tt);
  else if (fitsOne) out.push(paintB.title + sep + paintB.groups.join(sep));
  else if (1 + visibleWidth(plainB.groups.join(sep)) <= o.w) out.push(tt, ' ' + paintB.groups.join(sep));
  else out.push(tt, ...paintB.groups.map((g) => truncateVisible(' ' + g, o.w)));
  out.push(truncateVisible(ruler, o.w));
  const room = Math.max(0, o.h - out.length);
  const shown = body.length > room ? [...body.slice(0, Math.max(0, room - 1)), c('90', cellOf('') + '… ' + (body.length - room + 1) + ' more lines')] : body;
  out.push(...shown.map((l) => truncateVisible(l, o.w)));
  return out.slice(0, o.h);
}

/** Pure: the timeline's data from the caches: today's events, the link ledger, the fleet's trains, merged.json, the default-branch pipelines. */
export function timelineData(i: { events: ReportEvent[]; now: number; /** The name of a session that has no live record (an ended one): its transcript's title. */ titleOf?: (id: string, cwd: string) => string | null; sessions: Array<{ id: string; number: number; title: string; name?: string | null }>; links: LinkIndex; fleet: Mr[]; merged: Record<string, MergedEntry>; master: Record<string, PipelineRef[]>; ships?: ShipRecord[] }): TimelineData {
  const dayStart = dayStartOf(i.now);
  const today = new Set(i.events.filter((e) => e.t >= dayStart && e.t <= i.now).map((e) => e.session));
  const byId = new Map(i.sessions.map((s) => [s.id, s] as const));
  // live = in the sessions list (the dashboard's non-ended ones); a session out of it, or whose last event is "ended", is over
  const last = new Map<string, ReportEvent>();
  for (const e of [...i.events].sort((a, b) => a.t - b.t)) if (e.t <= i.now) last.set(e.session, e);
  const endedAt = (id: string): number | null => (byId.has(id) && last.get(id)?.state !== 'ended' ? null : last.get(id)?.t ?? null);
  const ids = [...today].sort((a, b) => Number(endedAt(a) !== null) - Number(endedAt(b) !== null) || (endedAt(a) ?? 0) - (endedAt(b) ?? 0) || (byId.get(a)?.number ?? 1e9) - (byId.get(b)?.number ?? 1e9) || a.localeCompare(b));
  const lanes: TlLane[] = ids.map((id) => {
    const s = byId.get(id);
    const dir = (last.get(id)?.cwd ?? '').split('/').filter(Boolean).pop() ?? id.slice(0, 8);
    // an unnamed session says so (its title is then just the directory); one with no session record is shown by its directory
    const cwd = last.get(id)?.cwd ?? '';
    const ended = (cwd ? i.titleOf?.(id, cwd) : null) ?? null;
    const label = s ? s.title + (s.name === null ? ' (unnamed)' : '') : ended ?? dir + ' (unnamed)';
    return { id, label, endedAt: endedAt(id) };
  });
  const events = i.events.filter((e) => today.has(e.session) && e.t <= i.now).sort((a, b) => a.t - b.t);
  // the state a session carried into the day: its last event before midnight, and nothing older
  const keep = events.filter((e, k) => e.t >= dayStart || !events.slice(k + 1).some((x) => x.session === e.session && x.t < dayStart));
  const fleet = new Map(i.fleet.map((m) => [m.projectPath.toLowerCase() + '!' + m.iid, m] as const));
  const merged = new Map(Object.values(i.merged).map((m) => [m.projectPath.toLowerCase() + '!' + m.iid, m] as const));
  const mrs: TlMr[] = [];
  for (const id of ids) {
    for (const l of i.links.bySession.get(id) ?? []) {
      const f = fleet.get(l.key);
      const m = merged.get(l.key);
      mrs.push({ session: id, iid: l.iid, createdAt: l.source === 'created' ? l.at : null, trainAt: f?.train?.createdAt ?? null, mergedAt: m?.mergedAt ?? null });
    }
  }
  const master: TlPipe[] = [];
  for (const [p, list] of Object.entries(i.master)) for (const x of list) if (x.createdAt !== null && x.createdAt >= dayStart) master.push({ project: p, at: x.createdAt, status: x.status });
  return { lanes, events: keep.map((e) => ({ t: e.t, session: e.session, state: e.state })), mrs, master, dayStart, ...(i.ships?.length ? { ships: i.ships.filter((r) => today.has(r.session) && r.at <= i.now) } : {}) };
}