/**
 * The day timeline (the Day tab, T from any tab; T or esc go back): the legend first, then one lane per session active today, drawn from the hooks'
 * events.jsonl (working ▓, waiting on you ▒ with ✋ where it asked, done ░, idle ·, failed or stuck !), a line under it for its
 * MRs (created ══!N══, joined the train ⇡, merged ◆, from the link ledger, the fleet and merged.json), one lane per project's
 * default branch (the cached pipelines: ✓ ✗ ‖ ●), an hour ruler and a now marker, fitted to the width. Zoom: the day, 4 h, 1 h.
 * The layout is pure; timelineData folds the caches the dashboard already reads.
 */
import type { ReportEvent } from '../cost/report.ts';
import type { LinkIndex } from '../gitlab/links.ts';
import type { MergedEntry } from '../gitlab/lot3-cache.ts';
import type { Mr, PipelineRef } from '../gitlab/types.ts';
import { clipW, padW, strWidth, truncateVisible } from './text.ts';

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

/** Pure: the window a zoom shows. The day: from the hour of the first activity (an hour back at least) to the next hour; 4h and 1h end at `endAt` (now, rounded up to 15 min, when null). */
export function timeWindow(d: Pick<TimelineData, 'events' | 'dayStart' | 'mrs' | 'master'>, zoom: Zoom, now: number, endAt: number | null = null): { start: number; end: number } {
  const q = 15 * 60_000;
  if (zoom !== 'day') {
    const end = endAt ?? Math.ceil(now / q) * q;
    return { start: end - SPAN[zoom], end };
  }
  const firsts = [...d.events.map((e) => e.t), ...d.mrs.flatMap((m) => [m.createdAt, m.trainAt, m.mergedAt]).filter((x): x is number => x !== null), ...d.master.map((p) => p.at)].filter((t) => t >= d.dayStart && t <= now);
  const first = Math.min(now - HOUR, ...firsts);
  const start = Math.max(d.dayStart, Math.floor(first / HOUR) * HOUR);
  const end = Math.max(start + HOUR, Math.ceil(now / HOUR) * HOUR);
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
const GLYPH: Record<string, string> = { 'needs-you': '▒', failed: '!', stuck: '!', working: '▓', done: '░', idle: '·' };
/** Working is green, waiting for you amber (256-colour orange, not the yellow of the master marks), so the two cannot be mistaken. */
export const CODE: Record<string, string> = { 'needs-you': '38;5;214', failed: '31', stuck: '31', working: '32', done: '37', idle: '90' };
const ASCII: Record<string, string> = { '▓': '#', '▒': '=', '░': '-', '·': '.', '═': '=', '⇡': '^', '◆': '*', '✓': 'v', '✗': 'x', '‖': '|', '●': 'o', '▼': 'v', '✋': '!' };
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
export function laneCells(events: TimelineData['events'], id: string, win: { start: number; end: number }, n: number, now: number): Array<{ g: string; code: string }> {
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

/** Pure: a session's MR line: ═ from creation to merge (or now) with !iid inside, ⇡ where it joined the train, ◆ at the merge. Null when none shows in the window. */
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
    const label = '!' + m.iid;
    const room = b - a + 1;
    const off = room >= label.length + 2 ? a + Math.floor((room - label.length) / 2) : from >= win.start && a + label.length < n ? a : -1;
    if (off >= 0) for (let j = 0; j < label.length && off + j < n; j++) cells[off + j] = { g: label[j], code: '1;36' };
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

/** Pure: the hour ruler ("09:00" at each hour that has room; quarter hours at the 1h zoom) with ▼ over now. */
export function rulerText(win: { start: number; end: number }, n: number, now: number, ascii = false): string {
  const per = (win.end - win.start) / n;
  const span = win.end - win.start;
  const step = span <= 1.5 * HOUR ? 15 * 60_000 : span <= 3 * HOUR ? 30 * 60_000 : HOUR;
  const row = Array.from({ length: n }, () => ' ');
  const nowAt = now >= win.start && now < win.end ? Math.min(n - 1, Math.floor((now - win.start) / per)) : -1;
  let free = 0;
  for (let t = Math.ceil(win.start / step) * step; t < win.end; t += step) {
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

/** Legend entries by the glyph a lane cell shows. */
const LEGEND: Array<{ g: string; state: string; word: string; wide: boolean }> = [
  { g: '▓', state: 'working', word: 'working', wide: true },
  { g: '▒', state: 'needs-you', word: 'waiting for you', wide: true },
  { g: '░', state: 'done', word: 'done', wide: true },
  { g: '·', state: 'idle', word: 'idle', wide: false },
  { g: '!', state: 'failed', word: 'failed', wide: false },
];
const asciiOf = (s: string, ascii: boolean) => (ascii ? [...s].map((ch) => ASCII[ch] ?? ch).join('') : s);

export interface TimelineOpts { w: number; h: number; now: number; zoom: Zoom; endAt?: number | null; c: Paint; ascii?: boolean }

/** Pure: the timeline's lines, at most `h`, none wider than `w`. */
export function timelineLines(d: TimelineData, o: TimelineOpts): string[] {
  const { c } = o;
  const ascii = !!o.ascii;
  const win = timeWindow(d, o.zoom, o.now, o.endAt ?? null);
  const ended = (l: TlLane) => (l.endedAt != null ? ' (ended ' + hhmm(l.endedAt) + ')' : '');
  const projects = [...new Set(d.master.map((p) => p.project))];
  const masterLabel = (p: string) => 'master · ' + (p.split('/').pop() ?? p);
  const cap = Math.min(40, Math.max(20, Math.floor(o.w / 3)));
  const labelW = Math.max(8, Math.min(cap, Math.max(...d.lanes.map((l) => strWidth(l.label + ended(l))), ...projects.map((p) => strWidth(masterLabel(p))), 10)));
  const n = Math.max(10, o.w - labelW - 3);
  const lab = (s: string) => ' ' + padW(clipW(s, labelW), labelW) + ' ';
  /** A session lane's label; "(ended hh:mm)" dim after it, the name clipped to leave it room. */
  const laneLab = (l: TlLane) => { const sfx = ended(l); return ' ' + padW(clipW(l.label, labelW - strWidth(sfx)) + (sfx ? c('90', sfx) : ''), labelW) + ' '; };
  const zooms = ZOOMS.map((z) => (z === o.zoom ? c('1;7', ' ' + z + ' ') : c('90', z))).join(' ');
  const title = ' ' + c('1', 'TODAY') + c('90', ' ' + hhmm(win.start) + '–' + hhmm(win.end) + ' · ') + zooms + c('90', '  + / − zoom' + (o.zoom === 'day' ? '' : ' · ←→ move') + ' · T / esc back');
  const out: string[] = [title];
  const ruler: string[] = [c('90', lab('') + rulerText(win, n, o.now, ascii))];
  if (d.lanes.length > 0) ruler.push(c('90', clipW(' one lane per Claude session today · colour = what it was doing', o.w)));
  const body: string[] = [];
  const seen = new Set<string>();
  let anyMr = false;
  for (const l of d.lanes) {
    const cells = laneCells(d.events, l.id, win, n, o.now);
    for (const x of cells) if (x.g !== ' ') seen.add(x.g);
    body.push(laneLab(l) + paintCells(cells, c, ascii));
    const mine = d.mrs.filter((m) => m.session === l.id);
    const mc = mine.length ? mrCells(mine, win, n, o.now) : null;
    if (mc) { anyMr = true; body.push(lab('') + paintCells(mc, c, ascii)); }
  }
  if (d.lanes.length === 0) body.push(c('90', lab('') + 'no session activity recorded today (events.jsonl)'));
  for (const p of projects) body.push(lab(masterLabel(p)) + paintCells(pipeCells(d.master.filter((x) => x.project === p), win, n), c, ascii));
  // the legend names only what this frame draws: states, then MR marks, then master marks
  const legend: string[] = [];
  const chips = LEGEND.filter((e) => seen.has(e.g) || (e.state === 'needs-you' && seen.has('✋'))).map((e) => {
    const g = g1(e.g, ascii);
    return c(CODE[e.state], e.wide ? g + g : g) + c('90', ' ' + e.word + (e.state === 'needs-you' && seen.has('✋') ? ' (' + asciiOf('✋', ascii) + ' where it asked)' : ''));
  });
  if (chips.length) legend.push(truncateVisible(' ' + chips.join(c('90', '  ')), o.w));
  if (anyMr) legend.push(truncateVisible(' ' + c('36', asciiOf('═', ascii) + c('1;36', '!N') + asciiOf('═', ascii)) + c('90', ' MR open  ') + c('33', asciiOf('⇡', ascii)) + c('90', ' merge train  ') + c('32', asciiOf('◆', ascii)) + c('90', ' merged'), o.w));
  if (projects.length) legend.push(truncateVisible(' ' + c('90', 'master: ') + c('32', asciiOf('✓', ascii)) + c('90', ' passed  ') + c('31', asciiOf('✗', ascii)) + c('90', ' failed  ') + c('33', asciiOf('‖', ascii)) + c('90', ' waiting on a manual job  ') + c('33', asciiOf('●', ascii)) + c('90', ' running'), o.w));
  // the legend opens the view (owner: make it obvious): a LEGEND label on its first line, the marks it explains after it
  if (legend.length) {
    out.push(truncateVisible(' ' + c('1;7', ' LEGEND ') + legend[0], o.w));
    for (const l of legend.slice(1)) out.push(truncateVisible(' ' + ' '.repeat(8) + l, o.w));
  }
  out.push('', ...ruler);
  const room = Math.max(0, o.h - out.length);
  const shown = body.length > room ? [...body.slice(0, Math.max(0, room - 1)), c('90', lab('') + '… ' + (body.length - room + 1) + ' more lines')] : body;
  out.push(...shown);
  return out.slice(0, o.h);
}

/** Pure: the timeline's data from the caches: today's events, the link ledger, the fleet's trains, merged.json, the default-branch pipelines. */
export function timelineData(i: { events: ReportEvent[]; now: number; sessions: Array<{ id: string; number: number; title: string; name?: string | null }>; links: LinkIndex; fleet: Mr[]; merged: Record<string, MergedEntry>; master: Record<string, PipelineRef[]> }): TimelineData {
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
    const label = s ? s.number + ' ' + s.title + (s.name === null ? ' (unnamed)' : '') : dir + ' (unnamed)';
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
  return { lanes, events: keep.map((e) => ({ t: e.t, session: e.session, state: e.state })), mrs, master, dayStart };
}
