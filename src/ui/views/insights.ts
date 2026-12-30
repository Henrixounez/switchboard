/**
 * Insights: the seven reports in a narrow list, each with its finding as one figure; the selected one takes all the rest of the
 * window: a finding line and the real charts and lists, scaled to the room. ↑↓ reads them all with nothing to open; → goes into
 * the rows of the ones that have some. What does not fit a small window waits behind `d`.
 * Findings say only what the data says, state no median from fewer than three, and say how much data there is when too little.
 */
import type { Key } from '../../dash/keys.ts';
import { clipW, strWidth, stripSgr, visibleWidth, wrapAnsi, wrapText } from '../../dash/text.ts';
import type { Paint } from '../../dash/timeline.ts';
import { project } from '../../cost/quota.ts';
import { burnCells, burnCharts, burnCode, windowQuota, type BurnData, type BurnWindow, type SessionBurn } from '../../insights/burn.ts';
import { DAY_MS, SPARK, addDays, dayKey, dayLabel, dayStart, fmtHours, fmtSpan, hhmm, HOUR_MS, paceText, usd } from '../../insights/charts.ts';
import { MIN_RUNS, type CiData, type CiProject } from '../../insights/ci.ts';
import { allocate, openReadings, quotaBlock, type CostData } from '../../insights/cost.ts';
import { hourRange, type HeatmapData } from '../../insights/heatmap.ts';
import { periodOf } from '../../insights/index.ts';
import { MEDIAN_MIN, SEG_NAME, allocate as stageCells, leadSummary, linkOf, segments, toMerge, total, type LeadProject, type LeadtimeData, type LtMr, type Seg as Stage } from '../../insights/leadtime.ts';
import { calendarStart, shortVersion, weeksFor, type ReleasesData, type ReleasesProject } from '../../insights/releases.ts';
import { laneLines, type SwimlaneData, type SwSession } from '../../insights/swimlane.ts';
import { PERIODS, type InsightsView, type Period, type ViewOpts } from '../../insights/types.ts';
import { Canvas } from '../canvas.ts';
import { divide, drawRows, type Row, type Seg, type Split } from '../list.ts';
import { CORD, INK, gaugeColor } from '../theme.ts';
import type { Act, Command, Drawn, Hit, Source, Step, View } from '../view.ts';

export interface InsightsModel {
  now: number;
  /** One report's data for a period, read when first shown and kept until the next refresh; null: it could not be read. */
  read: (view: InsightsView, days: number) => unknown;
  /** One report's finding, worked out once until the next refresh: a key never recomputes it. */
  say: (view: InsightsView, days: number, mode: 'working' | 'waiting') => Said;
  /** The sessions Board can show (open ones and those to resume). */
  board: ReadonlySet<string>;
  /** "project!iid" (lower case) to Ship's id, for the merge requests Ship has open. */
  ship: Readonly<Record<string, string>>;
  /** GitLab is read: Ship has its job history. */
  gitlab: boolean;
}
export interface InsightsState {
  /** The report the list is on. */
  sel: number;
  /** → went into the report: ↑↓ walk its rows. */
  inside: boolean;
  days: Period;
  mode: 'working' | 'waiting';
  /** `d`: show what a small window leaves out. */
  detail: boolean;
  /** The picked row of the report, and the limit window (0 = the current one). */
  pick: number;
  win: number;
  /** Where the report stands to show the picked row, the lines scrolled past that, and the furthest it goes (settled by draw). */
  scroll: number;
  over: number;
  max: number;
  /** Something is left out of the report until `d` asks for it (settled by draw). */
  hidden: boolean;
  /** One side at a time (settled by draw). */
  narrow: boolean;
}

const REPORTS: ReadonlyArray<{ view: InsightsView; title: string; what: string; words: string }> = [
  { view: 'heatmap', title: 'When you work', what: 'week heatmap', words: 'hours peak busy waiting heures semaine quand travail pic attente' },
  { view: 'cost', title: 'What it costs', what: 'cost and usage', words: 'money spend price dollars tokens cout depense argent prix consommation' },
  { view: 'ci', title: 'Is CI healthy', what: 'CI health', words: 'pipelines flaky slow jobs tests sante instable lent' },
  { view: 'leadtime', title: 'How fast you ship', what: 'merge request lead time', words: 'mr review merge slow delay delai livraison vitesse relecture' },
  { view: 'swimlane', title: 'Who worked in parallel', what: 'swimlanes', words: 'sessions lines concurrent agents parallele en meme temps' },
  { view: 'releases', title: 'When releases go out', what: 'release calendar', words: 'deploy production version staging livraison mise en prod calendrier deploiement' },
  { view: 'burn', title: 'Will the limit hold', what: 'token burn', words: 'quota limit reset 5 hour usage limite tenir reste' },
];
const indexOfView = (v: InsightsView): number => REPORTS.findIndex((t) => t.view === v);
const isReport = (s: string): s is InsightsView => REPORTS.some((t) => t.view === s);
const viewAt = (s: InsightsState): InsightsView => REPORTS[s.sel].view;
/** What `m` switches, for the reports it changes. */
const MODES: Partial<Record<InsightsView, string>> = { heatmap: 'working or waiting', burn: 'tokens or cost', leadtime: 'from start or on the calendar' };

const WD3 = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WD2 = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const paint: Paint = (code, s) => '\x1b[' + code + 'm' + s + '\x1b[0m';
const money = (n: number): string => '$' + (n >= 10 ? String(Math.round(n)) : n.toFixed(2));
const plural = (n: number, one: string): string => n + ' ' + one + (n === 1 ? '' : 's');
const date = (ms: number): string => new Date(ms).getDate() + ' ' + MONTHS[new Date(ms).getMonth()];
const short = (p: string): string => p.split('/').pop() || p;
/** Text from GitLab and the transcripts is untrusted: no control character reaches a cell. */
/** The colour codes of the burn chart, as the canvas paints them. */
const ANSI: Record<string, string> = { '36': CORD.sky, '33': CORD.sun, '35': CORD.pink, '32': CORD.lime, '34': CORD.sky, '90': INK.dim };
const tokens = (n: number): string => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'G' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n)));
const clean = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
const when = (t: number, now: number): string => (dayKey(t) === dayKey(now) ? 'today ' : date(t) + ' ') + hhmm(t);
/** A job's shard group "x 4" reads "x x4", as in the CI report. */
const jobName = (name: string): string => clean(name).replace(/^(.*\S)\s+(\d+)$/, '$1 x$2');

/** `a` moved `t` of the way to `b`: the quieter shades of a cord. */
function mix(a: string, b: string, t: number): string {
  const at = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return '#' + [1, 3, 5].map((i) => Math.round(at(a, i) + (at(b, i) - at(a, i)) * t).toString(16).padStart(2, '0')).join('');
}

/* ---------- findings ---------- */

/** The sentence over a report, and its figure in the list. */
export interface Said { text: string; short: string; color?: string }

/** The two hours in a row with the most in them, over every day of the period. */
function peakHour(grid: number[][]): number | null {
  const byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((a, r) => a + r[h], 0));
  let best: number | null = null;
  let top = 0;
  for (let h = 0; h < 23; h++) if (byHour[h] + byHour[h + 1] > top + 1e-9) { top = byHour[h] + byHour[h + 1]; best = h; }
  return best;
}

function heatmapSaid(d: HeatmapData, days: number, waiting: boolean): Said {
  const grid = waiting ? d.waiting : d.working;
  const h = peakHour(grid);
  if (h === null) {
    if (d.recorded < 2) return { text: 'Only ' + plural(d.recorded, 'day') + ' recorded so far', short: 'too early' };
    return { text: (waiting ? 'Nothing waited on you' : 'No work recorded') + ' in the last ' + periodOf('heatmap', days) + ' days', short: 'nothing' };
  }
  const active = grid.filter((r) => r.some((v) => v > 0)).length;
  const span = h + ' to ' + (h + 2);
  return { text: (waiting ? 'You are waited on most from ' : 'You work most from ') + span + (active < 3 ? ', on ' + plural(active, 'day') + ' only' : ''), short: (waiting ? 'waited on ' : '') + span };
}

function costSaid(d: CostData): Said {
  const n = d.dayMs.length;
  if (d.daysRecorded === 0) return d.pending ? { text: 'Still reading the transcripts', short: 'reading' } : { text: 'No cost recorded in the last ' + n + ' days', short: 'nothing' };
  const more = d.pending ? ', still counting' : '';
  const figure = money(d.today) + ' today';
  if (d.daysRecorded === 1) return { text: money(d.total) + ' at list prices, on one day only' + more, short: d.today ? figure : money(d.total) };
  return { text: money(d.today) + ' today, ' + money(d.total) + ' in ' + n + ' days, at list prices' + more, short: figure };
}

function ciSaid(d: CiData): Said {
  if (!d.projects.length) return { text: 'No pipeline read yet', short: 'not read' };
  const passed = d.projects.reduce((a, p) => a + p.passed, 0);
  const total = passed + d.projects.reduce((a, p) => a + p.failed, 0);
  if (!total) return { text: 'No finished pipeline in the last ' + d.days.length + ' days', short: 'nothing' };
  return { text: passed + ' of ' + total + ' default-branch ' + (total === 1 ? 'pipeline' : 'pipelines') + ' passed', short: Math.floor((100 * passed) / total) + '% passed' };
}

function leadtimeSaid(d: LeadtimeData, days: number): Said {
  if (!d.mrs.length) return { text: 'No merge request in the last ' + days + ' days', short: 'none' };
  const all = leadSummary(d.mrs, d.now);
  const p = all[0];
  if (p.median === null) return { text: p.merged ? plural(p.merged, 'merged request') + ', too few for a median' : plural(d.mrs.length, 'merge request') + ', none merged yet', short: p.merged + ' merged' };
  const who = all.length > 1 ? clean(short(p.project)) + ': ' : '';
  return { text: who + fmtSpan(p.median) + ' from start to merge, median of ' + p.merged, short: fmtSpan(p.median) + ' to merge' };
}

/** The most sessions open at the same moment inside the period. */
function mostOpen(d: SwimlaneData, since: number, now: number): { open: number; sessions: number } {
  const edges: Array<[number, number]> = [];
  let sessions = 0;
  for (const s of d.sessions) {
    const from = Math.max(since, s.from);
    const to = s.live ? now : s.to;
    if (to <= since) continue;
    sessions++;
    edges.push([from, 1], [Math.max(to, from + 1), -1]);
  }
  let cur = 0;
  let open = 0;
  for (const [, step] of edges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) open = Math.max(open, (cur += step));
  return { open, sessions };
}

function swimlaneSaid(d: SwimlaneData, days: number, now: number): Said {
  const { open, sessions } = mostOpen(d, now - days * DAY_MS, now);
  if (!sessions) return { text: 'No session in the last ' + days + ' days', short: 'none' };
  if (sessions === 1) return { text: 'One session in the last ' + days + ' days', short: '1 session' };
  if (open < 2) return { text: plural(sessions, 'session') + ', one at a time', short: 'one at a time' };
  return { text: 'Up to ' + open + ' sessions open at the same time', short: open + ' at once' };
}

function releasesSaid(d: ReleasesData, days: number, now: number): Said {
  const weeks = weeksFor(days);
  const from = calendarStart(now, weeks);
  const prod = d.projects.flatMap((p) => p.prod).filter((m) => m.at >= from);
  if (!prod.length) {
    const staging = d.projects.flatMap((p) => p.staging).filter((m) => m.at >= from).length;
    return { text: staging ? 'No production release, ' + plural(staging, 'staging deploy') : 'No release recorded in ' + weeks + ' weeks', short: 'none' };
  }
  // a tag date says nothing about the time of day
  const timed = prod.filter((m) => !m.approx);
  const morning = timed.filter((m) => new Date(m.at).getHours() < 12).length;
  const time = timed.length < 4 ? '' : morning * 2 > timed.length ? ', mostly before noon' : morning * 2 < timed.length ? ', mostly after noon' : '';
  return { text: plural(prod.length, 'release') + ' in ' + weeks + ' weeks' + time, short: prod.length + ' in ' + weeks + ' weeks' };
}

/** The window that is open now, and how much of the limit it has used (null: no reading names it). */
function current(d: BurnData, now: number): { win: BurnWindow; pct: number; at: number } | null {
  const win = d.windows.find((w) => w.kind === 'quota' && w.end > now);
  const last = win && windowQuota(d.quota, win).pop();
  return win && last?.five ? { win, pct: Math.round(last.five.pct), at: last.t } : null;
}

function burnSaid(d: BurnData, now: number): Said {
  const c = current(d, now);
  if (!c) return d.quota.some((s) => s.five) ? { text: 'The limit reset, no new reading yet', short: 'reset' } : { text: 'No quota reading yet', short: 'not read' };
  const p = project(windowQuota(d.quota, c.win), 'five', now);
  const reset = hhmm(c.win.end);
  if (c.pct >= 100) return { text: 'Limit reached, back at ' + reset, short: 'full until ' + reset, color: CORD.red };
  if (p && p.hitAt !== null) return { text: 'At this pace you reach the limit at ' + hhmm(p.hitAt) + ', before the ' + reset + ' reset', short: 'full at ' + hhmm(p.hitAt), color: CORD.sun };
  if (p && p.endPct !== null) return { text: 'Holds until reset: ends near ' + Math.round(p.endPct) + '% at ' + reset, short: c.pct + '%, holds' };
  return { text: c.pct + '% used' + (now - c.at > 15 * 60_000 ? ' at ' + hhmm(c.at) : '') + ', resets ' + reset + ', no pace yet', short: c.pct + '% used' };
}

function said(view: InsightsView, data: unknown, o: { now: number; days: number; mode: 'working' | 'waiting' }): Said {
  if (data === null || data === undefined) return { text: 'Not read yet', short: 'not read' };
  const days = periodOf(view, o.days);
  switch (view) {
    case 'heatmap': return heatmapSaid(data as HeatmapData, days, o.mode === 'waiting');
    case 'cost': return costSaid(data as CostData);
    case 'ci': return ciSaid(data as CiData);
    case 'leadtime': return leadtimeSaid(data as LeadtimeData, days);
    case 'swimlane': return swimlaneSaid(data as SwimlaneData, days, o.now);
    case 'releases': return releasesSaid(data as ReleasesData, days, o.now);
    case 'burn': return burnSaid(data as BurnData, o.now);
  }
}

/** One report's finding, in words. */
export const finding = (view: InsightsView, data: unknown, o: { now: number; days: number; mode: 'working' | 'waiting' }): string => said(view, data, o).text;

/* ---------- the rows of a report ---------- */

/** One thing ↑↓ can stand on inside a report. `does`: what the hint says enter opens. */
interface Item { key: string; does: string; enter: Act; mr?: LtMr; session?: string; project?: string; job?: string }

const flash = (text: string): Act => ({ t: 'flash', text });
const gl = (kind: 'open' | 'copy-url', l: { url: string; label: string } | null | undefined, what: string): Act =>
  (l ? { t: 'do', action: { t: 'gl-link', kind, url: l.url, label: l.label } } : flash('No ' + what + ' link known for that row.'));

/** Per project, the busiest first: the ones open now, then the merged ones; the slowest first in each. */
interface LeadGroup { pr: LeadProject; open: LtMr[]; merged: LtMr[] }
function leadGroups(d: LeadtimeData): LeadGroup[] {
  const slow = [...d.mrs].sort((a, b) => toMerge(b, d.now) - toMerge(a, d.now));
  return leadSummary(d.mrs, d.now).map((pr) => ({ pr, open: slow.filter((m) => m.project === pr.project && m.open), merged: slow.filter((m) => m.project === pr.project && !m.open) }));
}
const shipId = (m: InsightsModel, mr: LtMr): string | undefined => m.ship[(mr.project + '!' + mr.iid).toLowerCase()];

/** The window the burn report shows. */
const winOf = (d: BurnData, s: InsightsState): number => Math.max(0, Math.min(d.windows.length - 1, s.win));
function burners(d: BurnData, s: InsightsState): { list: SessionBurn[]; total: number; byUsd: boolean; cells: ReturnType<typeof burnCells> } {
  const byUsd = s.mode === 'waiting';
  const c = burnCells(d, d.windows[winOf(d, s)], 60, byUsd);
  return { list: byUsd ? [...c.sessions].sort((a, b) => b.usd - a.usd) : c.sessions, total: byUsd ? c.totalUsd : c.totalTok, byUsd, cells: c };
}

const onBoard = (m: InsightsModel, id: string): { does: string; enter: Act } =>
  (m.board.has(id) ? { does: 'open on Board', enter: { t: 'go', view: 'board', open: id } } : { does: 'open', enter: flash('That session is closed: Board no longer has it.') });

/** In the order they are drawn. */
function itemsOf(m: InsightsModel, s: InsightsState, view: InsightsView = viewAt(s)): Item[] {
  if (view !== 'leadtime' && view !== 'burn' && view !== 'swimlane' && view !== 'ci') return [];
  const data = m.read(view, s.days);
  if (data === null || data === undefined) return [];
  if (view === 'leadtime') {
    return leadGroups(data as LeadtimeData).flatMap((g) => [...g.open, ...g.merged]).map((mr): Item => {
      const ship = shipId(m, mr);
      const l = linkOf(mr).mr;
      return { key: mr.key, mr, does: 'open !' + mr.iid, enter: ship ? { t: 'go', view: 'ship', open: ship } : gl('open', l, 'merge request') };
    });
  }
  if (view === 'burn') return burners(data as BurnData, s).list.map((x): Item => ({ key: x.id, session: x.id, ...onBoard(m, x.id) }));
  if (view === 'swimlane') return (data as SwimlaneData).sessions.map((x): Item => ({ key: x.id, session: x.id, ...onBoard(m, x.id) }));
  return (data as CiData).projects.flatMap((p) => [
    ...p.slow.map((j) => ({ kind: 'slow', name: j.name })), ...p.flaky.map((f) => ({ kind: 'flaky', name: f.name })),
  ].map((j): Item => ({
    key: p.project + '|' + j.kind + '|' + j.name, project: p.project, job: j.name, does: 'job history',
    enter: m.gitlab ? { t: 'go', view: 'ship', open: 'grid:' + p.project } : flash('GitLab is off: there is no job history to open.'),
  })));
}

/* ---------- the drawings ---------- */

/** What a drawing is given: a sheet as tall as it needs, whose text starts at column 2 (the pick's marker stands left of it). */
interface Pen {
  cv: Canvas;
  /** The room on screen: charts scale to it, lists may run past it. */
  w: number;
  h: number;
  m: InsightsModel;
  s: InsightsState;
  /** The picked row's key while inside, else null, and the line it stands on. */
  on: string | null;
  at: number | null;
  /** Something did not fit and waits for `d`. */
  hidden: boolean;
  hits: Hit[];
}
const X = 2;
/** A report's sheet, beside one more line a row it lists. */
const SHEET = 320;

/** Rows at (x, y), one line each; returns the line after them. */
function list(p: Pen, x: number, y: number, w: number, rows: Row[]): number {
  p.hits.push(...drawRows(p.cv, rows, { x, y, w, h: rows.length }, p.on, true).map((h) => ({ ...h, id: 'row:' + h.id })));
  const at = rows.findIndex((r) => r.key !== null && r.key === p.on);
  if (at >= 0) p.at = y + at;
  return y + rows.length;
}

/** Lines of an existing report (they carry colour codes); one too long goes on the next line, nothing is cut. */
function ansi(p: Pen, x: number, y: number, w: number, lines: string[]): number {
  const folded = lines.flatMap((l) => {
    if (visibleWidth(l) <= w) return [l];
    // the reports start their lines with one blank: keep it on the folded ones too
    const lead = stripSgr(l).startsWith(' ') ? ' ' : '';
    return wrapAnsi(l, w - lead.length).map((part) => lead + part.replace(/^((?:\x1b\[[0-9;]*m)*) +/, '$1'));
  });
  for (const l of folded) p.cv.ansi(x, y++, l, INK.mut);
  return y;
}

/** Shows what comes below the drawing when there is room for a useful part of it, or when `d` asked. */
function room(p: Pen, y: number, need: number): boolean {
  if (p.s.detail || p.h - y >= need) return true;
  p.hidden = true;
  return false;
}

const opts = (p: Pen, w: number, days = p.s.days): ViewOpts => ({ w, h: p.h, now: p.m.now, days, c: paint, mode: p.s.mode, sel: 0 });

/** A column `h` cells high and `w` wide standing on row `bottom`; anything above zero shows. Returns its height. */
function column(cv: Canvas, x: number, bottom: number, h: number, v: number, max: number, w: number, fg: string): number {
  const units = v > 0 && max > 0 ? Math.max(1, Math.round((v / max) * h * 8)) : 0;
  let rows = 0;
  for (let left = units; rows < h && left > 0; rows++, left -= 8) cv.text(x, bottom - rows, SPARK[Math.min(8, left) - 1].repeat(w), fg);
  return rows;
}

/** Four steps of one colour, solid: a textured shade reads as noise at this size. */
const step = (color: string, k: number): string => mix(color, INK.bg, 0.75 - 0.25 * k);

function heatmapDraw(p: Pen, d: HeatmapData): number {
  const waiting = p.s.mode === 'waiting';
  const grid = waiting ? d.waiting : d.working;
  const color = waiting ? CORD.sun : CORD.lime;
  const [h0, h1] = hourRange(d);
  const n = h1 - h0 + 1;
  const labelW = 7;
  const rightW = 13;
  const cw = Math.max(2, Math.floor((p.w - labelW - rightW) / n));
  // the grid fills the height: a ruler above, the totals and the shades below
  const rh = Math.max(1, Math.floor((p.h - 4) / d.days.length));
  const fill = Math.max(1, rh - 1);
  const max = Math.max(waiting ? 0.25 : 1, ...grid.flat());
  const peak = peakHour(grid);
  const x = (h: number) => X + labelW + (h - h0) * cw;
  const sumOf = (row: number[]) => row.reduce((a, v) => a + v, 0);
  for (let h = h0; h <= h1; h++) {
    const hot = peak !== null && (h === peak || h === peak + 1);
    if (cw >= 3 || (h - h0) % 2 === 0) p.cv.text(x(h) + Math.max(0, Math.floor((cw - 3) / 2)), 0, String(h).padStart(2, '0'), hot ? INK.ink : INK.dim, { bold: hot });
  }
  p.cv.right(X + p.w - 6, 0, 'work', INK.dim);
  p.cv.right(X + p.w, 0, 'wait', INK.dim);
  d.days.forEach((day, i) => {
    const y = 1 + i * rh;
    const today = i === d.days.length - 1;
    const mid = y + Math.floor((fill - 1) / 2);
    p.cv.text(X, mid, dayLabel(day), today ? INK.ink : INK.mut, { bold: today });
    for (let h = h0; h <= h1; h++) {
      const v = grid[i][h];
      if (!(v > 0)) p.cv.text(x(h) + Math.floor((cw - 1) / 2), mid, '·', INK.line);
      else for (let k = 0; k < fill; k++) p.cv.text(x(h), y + k, '█'.repeat(cw - 1), step(color, Math.min(3, Math.ceil((v / max) * 4) - 1)));
    }
    const work = sumOf(d.working[i]);
    const wait = sumOf(d.waiting[i]);
    p.cv.right(X + p.w - 6, mid, work > 0 ? fmtHours(work * HOUR_MS) : '–', work > 0 ? INK.mut : INK.line);
    p.cv.right(X + p.w, mid, wait > 0 ? fmtHours(wait * HOUR_MS) : '–', wait > 0 ? INK.mut : INK.line);
  });
  let y = 1 + d.days.length * rh;
  const active = d.days.filter((_, i) => sumOf(d.working[i]) + sumOf(d.waiting[i]) > 0).length;
  p.cv.text(X, y++, 'total ' + fmtHours(sumOf(d.working.map(sumOf)) * HOUR_MS) + ' working · ' + fmtHours(sumOf(d.waiting.map(sumOf)) * HOUR_MS) + ' waited on you · ' + plural(active, 'active day'), INK.mut, { max: p.w });
  let at = p.cv.text(X, y, (waiting ? 'waited on you: ' : 'sessions at once: ') + 'a quarter ', INK.dim, { max: p.w });
  for (let k = 0; k < 4; k++) at = p.cv.text(at, y, '██', step(color, k));
  p.cv.text(at + 1, y, waiting ? 'the most' : 'one or more', INK.dim);
  return y + 1;
}

const SHARES = [CORD.lime, CORD.sky, CORD.violet, CORD.sand, CORD.pink];

function costDraw(p: Pen, d: CostData): number {
  const q: string[] = [];
  const quota = (w: number) => (q.length ? q : q.push(...quotaBlock(d, w, p.m.now, paint)), q);
  if (!d.daysRecorded) return room(p, 0, 6) ? ansi(p, X, 0, p.w, quota(p.w)) : 0;
  const n = d.perDay.length;
  const colorOf = (i: number) => (d.projects[i].other ? INK.dim : SHARES[i % SHARES.length]);
  const wide = p.w >= 120;
  const under = wide ? Math.max(d.projects.length + 1, 7) : d.projects.length + 1;
  // the columns take what the projects and the limits leave
  const height = Math.max(4, p.h - under - 4 - (wide ? 0 : p.h >= 30 ? 8 : 0));
  const slot = Math.max(1, Math.floor(p.w / n));
  const bw = Math.max(1, slot - Math.max(slot > 1 ? 1 : 0, Math.floor(slot / 4)));
  const bottom = height;
  const max = Math.max(...d.perDay);
  let cut = false;
  d.perDay.forEach((v, i) => {
    const x = X + i * slot;
    const today = i === n - 1;
    let rows = 0;
    if (v > 0 && max > 0) {
      // one column, its cells split by project
      rows = Math.max(1, Math.round((v / max) * (height - 1)));
      let k = 0;
      allocate(d.projects.map((pr) => pr.byDay[i]), rows).forEach((cells, j) => { for (let c = 0; c < cells; c++, k++) p.cv.text(x, bottom - k, '█'.repeat(bw), colorOf(j)); });
    } else p.cv.text(x, bottom, '·', INK.line);
    if (v > 0) {
      if (strWidth(money(v)) <= slot - (slot > 1 ? 1 : 0)) p.cv.text(x, bottom - rows, money(v), today ? INK.ink : INK.mut, { bold: today });
      else cut = true;
    }
    const day = new Date(d.dayMs[i]);
    const label = bw >= 6 ? WD2[(day.getDay() + 6) % 7] + ' ' + day.getDate() : slot >= 3 ? String(day.getDate()).padStart(2) : '';
    p.cv.text(x, bottom + 1, label, today ? INK.ink : INK.mut, { bold: today });
  });
  if (slot < 3) {
    p.cv.text(X, bottom + 1, date(d.dayMs[0]), INK.mut);
    p.cv.right(X + Math.min(p.w, n * slot), bottom + 1, 'today', INK.ink);
  }
  let y = bottom + 3;
  p.cv.text(X, bottom + 2, 'this week ' + usd(d.week) + ' · ' + usd(d.total / d.daysRecorded) + ' a day with cost' + (d.pending ? ' · still reading ' + plural(d.pending, 'transcript') : ''), INK.mut, { max: p.w });

  // one line a project: its colour in the columns, its days, its total and share
  const half = wide ? Math.floor((p.w - 3) * 0.5) : p.w;
  const nameW = Math.min(24, Math.max(14, Math.floor(half * 0.25)));
  const top = Math.max(...d.projects.map((x) => x.total), 0);
  const days = n <= 14 ? 2 : 1;
  const sparkW = n * days;
  const barW = Math.max(0, half - 2 - nameW - sparkW - 1 - 13);
  d.projects.forEach((pr, i) => {
    const at = y + i;
    p.cv.text(X, at, '■', colorOf(i));
    p.cv.text(X + 2, at, clean(pr.label), INK.mut, { max: nameW - 1 });
    const most = Math.max(...pr.byDay);
    pr.byDay.forEach((v, k) => p.cv.text(X + 2 + nameW + k * days, at, v > 0 ? SPARK[Math.max(0, Math.min(7, Math.round((v / most) * 8) - 1))].repeat(days) : '·'.repeat(days), v > 0 ? colorOf(i) : INK.line));
    const x = X + 2 + nameW + sparkW + 1;
    p.cv.right(x + 6, at, usd(pr.total), INK.ink);
    p.cv.right(x + 11, at, (d.total > 0 ? Math.round((100 * pr.total) / d.total) : 0) + '%', INK.mut);
    if (barW >= 6 && top > 0) p.cv.text(x + 13, at, '▆'.repeat(Math.max(1, Math.round((pr.total / top) * barW))), colorOf(i));
  });
  const projectsEnd = y + d.projects.length;
  if (wide) {
    if (room(p, y, 7)) y = Math.max(projectsEnd, ansi(p, X + half + 3, y, p.w - half - 3, quota(p.w - half - 3)));
    else y = projectsEnd;
  } else {
    y = projectsEnd;
    if (room(p, y, 8)) y = ansi(p, X, y + 1, p.w, quota(p.w));
  }
  // values the columns had no room to carry
  if (cut && room(p, y, n + 2)) {
    y++;
    d.perDay.forEach((v, i) => p.cv.text(X, y++, dayLabel(d.dayMs[i]) + '  ' + (v > 0 ? usd(v) : '–'), INK.mut));
  }
  return y;
}

/** One project's CI from (x, y), `w` wide. `chart`: the height of its time-per-day columns (0: none). */
function ciProject(p: Pen, x: number, y: number, w: number, pr: CiProject, chart: number): number {
  const all = pr.passed + pr.failed;
  p.cv.text(x, y, clean(short(pr.project)), INK.ink, { bold: true, max: Math.floor(w / 2) });
  if (all) p.cv.right(x + w, y, pr.passed + ' of ' + all + ' passed  ' + Math.floor((100 * pr.passed) / all) + '%', INK.ink);
  y++;
  if (!all) p.cv.text(x, y++, 'no finished pipeline', INK.dim);
  else {
    const red = pr.failed ? Math.max(0, Math.min(w, Math.max(1, Math.round((pr.failed / all) * w)))) : 0;
    p.cv.text(x, y, '━'.repeat(Math.max(0, w - red)), CORD.lime);
    p.cv.text(x + w - red, y++, '━'.repeat(red), CORD.red);
  }
  p.cv.text(x, y++, pipelineTime(pr), INK.mut, { max: w });
  const n = pr.perDay.length;
  const slot = Math.max(1, Math.floor(w / n));
  if (chart && all) {
    // a column a day: its height the median time, its colour how much passed
    const max = Math.max(...pr.perDay.map((d) => d.medianSecs ?? 0), 0);
    const bw = Math.max(1, slot - (slot > 1 ? 1 : 0));
    const bottom = y + chart - 1;
    pr.perDay.forEach((d, i) => {
      const runs = d.passed + d.failed;
      const rate = runs ? d.passed / runs : 1;
      const color = rate >= 1 ? CORD.lime : rate >= 0.8 ? mix(CORD.lime, CORD.red, 0.4) : CORD.red;
      const cx = x + i * slot;
      if (d.medianSecs !== null) column(p.cv, cx, bottom, chart, d.medianSecs, max, bw, color);
      else p.cv.text(cx, bottom, runs ? '▁'.repeat(bw) : '·', runs ? color : INK.line);
      const day = new Date(d.day);
      if (slot >= 3) p.cv.text(cx, bottom + 1, String(day.getDate()).padStart(2), INK.dim);
      if (runs && slot >= 6) p.cv.text(cx, bottom + 2, d.passed + '/' + runs, d.failed ? CORD.red : INK.mut);
    });
    y = bottom + (slot >= 6 ? 3 : slot >= 3 ? 2 : 1);
    if (slot < 3) { p.cv.text(x, y, date(pr.perDay[0].day), INK.dim); p.cv.right(x + Math.min(w, n * slot), y++, 'today', INK.dim); }
  }
  const nameW = Math.max(14, Math.min(40, Math.floor(w * 0.42)));
  const barW = Math.max(4, w - nameW - 8);
  if (pr.slow.length) {
    y++;
    p.cv.text(x, y++, 'Slowest jobs, median run', INK.dim);
    const top = pr.slow[0].secs;
    y = list(p, x, y, w, pr.slow.map((j) => ({ key: pr.project + '|slow|' + j.name, segs: [{ text: clipW(jobName(j.name), nameW - 1), color: INK.mut, w: nameW }, { text: '▆'.repeat(Math.max(1, Math.round((j.secs / top) * barW))), color: CORD.lime }], right: [{ text: fmtSpan(j.secs * 1000), color: INK.ink }] })));
  }
  y++;
  if (!pr.flaky.length) p.cv.text(x, y++, pr.jobRuns ? 'No flaky job: none failed then passed again' : 'No job history yet', INK.dim, { max: w });
  else {
    p.cv.text(x, y++, 'Flaky jobs, failed then passed in the same pipeline', INK.dim, { max: w });
    y = list(p, x, y, w, pr.flaky.map((f) => ({
      key: pr.project + '|flaky|' + f.name,
      segs: [{ text: clipW(jobName(f.name), nameW - 1), color: INK.mut, w: nameW }, { text: w < 70 ? f.retried + '× retried' : f.retried === 1 ? 'retried green once' : 'retried green ' + f.retried + ' times', color: INK.mut }],
      right: [{ text: w < 70 ? f.failed + '/' + f.total + ' failed' : f.failed + ' of ' + f.total + ' runs failed', color: INK.dim }],
    })));
  }
  if (pr.jobRuns) p.cv.text(x, y++, pr.jobRuns + ' job runs' + (pr.jobSince !== null ? ' since ' + date(pr.jobSince) : ''), INK.dim, { max: w });
  return y;
}

function ciDraw(p: Pen, d: CiData): number {
  const n = d.projects.length;
  if (!n) return 0;
  const cols = p.w >= 88 ? Math.min(2, n) : 1;
  const w = Math.floor((p.w - 4 * (cols - 1)) / cols);
  const rows = Math.ceil(n / cols);
  // the columns take what the job lists leave of the window
  const taken = Math.max(...d.projects.map((x) => x.slow.length + x.flaky.length)) + 12;
  const chart = Math.max(p.h >= 30 ? 4 : 0, Math.min(16, Math.floor(p.h / rows) - taken));
  let y = 0;
  for (let i = 0; i < n; i += cols) {
    y = Math.max(...d.projects.slice(i, i + cols).map((pr, c) => ciProject(p, X + c * (w + 4), y, w, pr, chart))) + 1;
  }
  return y - 1;
}

/** The pipeline time of one project: a median only from enough of them; wall time says so. */
function pipelineTime(p: CiProject): string {
  if (p.medianSecs === null || p.timed < MIN_RUNS) return 'too few timed pipelines for a median';
  return 'median pipeline ' + fmtSpan(p.medianSecs * 1000) + (p.wall ? ', queueing included' : '');
}

/** The colour of a stretch, in the stage bars and in every merge request's line. */
const STAGE: Record<Stage['ms'], string> = { opened: CORD.sand, green: CORD.sky, review: CORD.violet, merged: CORD.coral, staging: mix(CORD.lime, INK.bg, 0.4), prod: CORD.lime };

/** The head of one project from (x, y): its name, its median, where the time goes until the merge; returns the line after. */
function stages(p: Pen, x: number, y: number, w: number, pr: LeadProject): number {
  const name = clean(short(pr.project));
  p.cv.text(x, y, name, INK.ink, { bold: true, max: Math.floor(w / 3) });
  p.cv.right(x + w, y++, pr.median !== null ? fmtSpan(pr.median) + ' to merge, median of ' + pr.merged : pr.merged ? pr.merged + ' merged, too few for a median' : 'none merged yet', INK.mut, { max: Math.max(0, w - strWidth(name) - 2) });
  if (pr.median === null) return y;
  const enough = pr.stages.filter((z) => z.n >= MEDIAN_MIN);
  const before = enough.filter((z) => z.ms !== 'staging' && z.ms !== 'prod');
  const after = enough.filter((z) => z.ms === 'staging' || z.ms === 'prod').map((z) => fmtSpan(z.median) + ' ' + SEG_NAME[z.ms]).join(', ');
  // a small window keeps the list in sight: the same figures on one line
  if (p.h < 30) {
    for (const l of wrapText(before.map((z) => SEG_NAME[z.ms] + ' ' + fmtSpan(z.median)).join(' · '), w)) p.cv.text(x, y++, l, INK.mut);
  } else {
    const max = Math.max(1, ...before.map((z) => z.median));
    const barW = Math.max(4, w - 15 - 8);
    for (const z of before) {
      p.cv.text(x, y, SEG_NAME[z.ms], STAGE[z.ms]);
      p.cv.text(x + 15, y, '▆'.repeat(Math.max(1, Math.round((z.median / max) * barW))), STAGE[z.ms]);
      p.cv.right(x + w, y++, fmtSpan(z.median), INK.ink);
    }
  }
  if (after) p.cv.text(x, y++, 'once merged: ' + after, INK.dim, { max: w });
  return y;
}

/** The stretches of one request as a bar of `w` cells: from its own start to its merge, or (m) on the clock of the period. */
function stageBar(mr: LtMr, d: LeadtimeData, w: number, days: number, longest: number, onClock: boolean): Seg[] {
  const segs = segments(mr, d.now).filter((g) => onClock || (g.ms !== 'staging' && g.ms !== 'prod'));
  const cells: Array<{ ch: string; color: string }> = Array.from({ length: w }, () => ({ ch: ' ', color: INK.line }));
  if (onClock) {
    const t0 = d.now - days * DAY_MS;
    const x = (t: number) => Math.max(0, Math.min(w - 1, Math.floor(((t - t0) / (d.now - t0)) * w)));
    let cur = segs.length ? x(segs[0].from) : 0;
    for (const g of segs) {
      const end = Math.min(w, Math.max(cur + 1, x(g.to) + (g.pending ? 1 : 0)));
      for (let k = cur; k < end; k++) cells[k] = { ch: g.pending ? '┄' : '▆', color: STAGE[g.ms] };
      cur = end;
    }
    if (segs.length && segs[0].from < t0) cells[0] = { ch: '‹', color: INK.dim };
  } else {
    let cur = 0;
    stageCells(segs, longest, w).forEach((n, i) => { for (let k = 0; k < n && cur < w; k++, cur++) cells[cur] = { ch: segs[i].pending ? '┄' : '▆', color: STAGE[segs[i].ms] }; });
    if (total(segs) > longest) cells[w - 1] = { ch: '›', color: INK.mut };
  }
  const out: Seg[] = [];
  for (const c of cells) {
    const last = out[out.length - 1];
    if (last && last.color === c.color) last.text += c.ch; else out.push({ text: c.ch, color: c.color });
  }
  return out.map((c) => (c.text.trim() ? c : { text: '', color: c.color, w: c.text.length }));
}

/** One project: its head, then its merge requests, the open ones apart. */
function leadProject(p: Pen, x: number, y0: number, w: number, d: LeadtimeData, g: LeadGroup): number {
  let y = stages(p, x, y0, w, g.pr);
  const onClock = p.s.mode === 'waiting';
  const all = [...g.open, ...g.merged];
  const idW = Math.max(...all.map((r) => String(r.iid).length + 1)) + 2;
  const durW = 8;
  const relW = w >= 80 ? 11 : 0;
  const rest = w - idW - durW - relW;
  const barW = rest >= 40 ? Math.floor(rest * 0.42) : 0;
  const nameW = rest - barW;
  // one that dragged on must not flatten the others: the scale is what nine in ten take, a longer bar is cut with ›
  const spans = (g.merged.length ? g.merged : all).map((r) => toMerge(r, d.now)).sort((a, b) => a - b);
  const scale = Math.max(1, spans[Math.min(spans.length - 1, Math.floor(spans.length * 0.9))]);
  const line = (r: LtMr): Row => {
    const rel = r.rel?.prod;
    const where = rel ? clean(rel.version ?? (rel.sha ? rel.sha.slice(0, 8) : '')) : r.rel?.staging ? 'staging' : '';
    const title = clean(r.title);
    return {
      key: r.key,
      segs: [
        { text: '!' + r.iid, color: INK.mut, w: idW },
        { text: clipW(title || 'no title recorded', nameW - 2), color: title ? INK.ink : INK.dim, w: nameW },
        ...(barW ? stageBar(r, d, barW, p.s.days, scale, onClock) : []),
      ],
      right: [...(relW ? [{ text: clipW(where, relW - 1).padEnd(relW - 1), color: INK.dim }] : []), { text: fmtSpan(toMerge(r, d.now)).padStart(durW - 1), color: INK.ink }],
    };
  };
  for (const [name, rows] of [['Open now', g.open], ['Merged, slowest first', g.merged]] as const) {
    if (!rows.length) continue;
    y++;
    p.cv.text(x, y, name, INK.dim);
    if (relW && rows === g.merged && rows.some((r) => r.rel?.prod || r.rel?.staging)) p.cv.text(x + w - relW - durW + 2, y, 'release', INK.dim);
    y = list(p, x, y + 1, w, rows.map(line));
  }
  return y;
}

function leadtimeDraw(p: Pen, d: LeadtimeData): number {
  if (!d.mrs.length) return 0;
  const groups = leadGroups(d);
  const picked = p.on ? d.mrs.find((r) => r.key === p.on) : undefined;
  // the first line explains the bars, or tells the picked one in full: nothing below moves
  let text = p.s.mode === 'waiting' ? 'Bars: the last ' + p.s.days + ' days, left to right (m: from each start)' : 'Bars: from start to merge, in the colours of the stages (m: on the calendar)';
  if (picked) {
    const rel = picked.rel?.prod ?? picked.rel?.staging ?? null;
    text = [
      '!' + picked.iid,
      picked.at.opened !== null ? 'opened ' + when(picked.at.opened, d.now) : '',
      picked.at.merged !== null ? 'merged ' + when(picked.at.merged, d.now) : 'still open',
      rel ? clean(rel.version ?? (rel.sha ? rel.sha.slice(0, 8) : 'release')) + (picked.rel?.prod ? ' in production ' : ' on staging ') + when(rel.at, d.now) : '',
      ...segments(picked, d.now).map((g) => SEG_NAME[g.ms] + ' ' + fmtSpan(g.to - g.from) + (g.pending ? ' so far' : '')),
    ].filter(Boolean).join(' · ');
  }
  const lines = p.w >= 130 ? 1 : 2;
  wrapText(text, p.w).slice(0, lines).forEach((l, i) => p.cv.text(X, i, l, picked ? INK.mut : INK.dim));
  const cols = p.w >= 130 ? Math.min(2, groups.length) : 1;
  const w = Math.floor((p.w - 4 * (cols - 1)) / cols);
  let y = lines;
  for (let i = 0; i < groups.length; i += cols) y = Math.max(...groups.slice(i, i + cols).map((g, c) => leadProject(p, X + c * (w + 4), y, w, d, g))) + 1;
  if (d.unknown) p.cv.text(X, y++, plural(d.unknown, 'other') + ' left out: no longer open, and how ' + (d.unknown === 1 ? 'it' : 'they') + ' ended was not recorded', INK.dim, { max: p.w });
  return y;
}

function swimlaneDraw(p: Pen, d: SwimlaneData): number {
  if (!d.sessions.length) return 0;
  const since = p.m.now - p.s.days * DAY_MS;
  const to = (x: SwSession) => (x.live ? p.m.now : x.to);
  const start = Math.max(since, Math.min(...d.sessions.map((x) => x.from)));
  const nameW = Math.max(14, Math.min(46, Math.floor(p.w * 0.32)));
  const timeW = p.w >= 110 ? 24 : 0;
  const stripW = Math.max(6, p.w - nameW - timeW - 12);
  const per = Math.max(1, p.m.now - start) / stripW;
  const clock = (t: number) => (dayKey(t) === dayKey(p.m.now) ? hhmm(t) : dayLabel(t) + ' ' + hhmm(t));
  p.cv.text(X + nameW, 0, dayKey(start) === dayKey(p.m.now) ? hhmm(start) : date(start), INK.dim);
  p.cv.right(X + nameW + stripW, 0, 'now', INK.ink);
  const rows: Row[] = d.sessions.map((x) => {
    const a = Math.min(stripW - 1, Math.max(0, Math.floor((x.from - start) / per)));
    const z = Math.min(stripW - 1, Math.max(a, Math.floor((to(x) - start) / per)));
    const color = x.live ? CORD.sky : CORD.sand;
    return {
      key: x.id,
      segs: [{ text: clipW(clean(x.title), nameW - 2), color: INK.mut, w: nameW }, { text: '·'.repeat(a), color: INK.line }, { text: '▆'.repeat(z - a + 1), color }, { text: '·'.repeat(stripW - z - 1), color: INK.line }],
      right: [
        ...(timeW ? [{ text: (clock(x.from) + ' to ' + (x.live ? 'now' : clock(x.to))).padEnd(timeW - 2), color: INK.dim }] : []),
        { text: (x.prompts ? '✋' + x.prompts : '').padStart(4), color: INK.mut },
        { text: fmtSpan(to(x) - x.from).padStart(6), color: INK.ink },
      ],
    };
  });
  let y = list(p, X, 1, p.w, rows);
  p.cv.text(X, y++, 'bar: from first to last activity · ✋ permission prompts', INK.dim, { max: p.w });
  // the picked session's own lanes: what it did with that time
  if (!room(p, y, 10)) return y;
  const x = d.sessions[Math.max(0, p.s.inside ? Math.min(d.sessions.length - 1, p.s.pick) : 0)];
  const lanes = d.lanes(x.id);
  return lanes ? ansi(p, X - 1, y + 1, p.w + 1, laneLines({ ...x, title: clean(x.title) }, lanes, opts(p, p.w + 1))) : y;
}

/** One project's releases: a calendar with a line a week, then each release with what it carried. */
function releasesProject(p: Pen, x: number, y: number, w: number, pr: ReleasesProject, weeks: number): number {
  const first = calendarStart(p.m.now, weeks);
  const prod = pr.prod.filter((m) => m.at >= first);
  const staging = pr.staging.filter((m) => m.at >= first);
  const last = pr.prod[0];
  const day = (m: { at: number; approx?: boolean }) => (m.approx ? date(m.at) : when(m.at, p.m.now));
  let at = p.cv.text(x, y, clean(pr.label), INK.ink, { bold: true, max: Math.floor(w / 3) }) + 2;
  if (last) at = p.cv.text(at, y, clean(last.version), CORD.lime, { bold: true, max: 16 }) + 1;
  at = p.cv.text(at, y, last ? 'live since ' + day(last) : 'no production release', INK.mut, { max: Math.max(0, x + w - at) }) + 2;
  p.cv.right(x + w, y++, plural(prod.length, 'release') + ', ' + plural(staging.length, 'staging deploy'), INK.dim, { max: Math.max(0, x + w - at) });
  y++;
  // the weekend only when something went out on one
  const weekend = [...prod, ...staging].some((m) => [0, 6].includes(new Date(m.at).getDay()));
  const days = weekend ? 7 : 5;
  const cw = Math.min(18, Math.floor((w - 8) / days));
  const today = dayStart(p.m.now);
  for (let i = 0; i < days; i++) p.cv.text(x + 8 + i * cw, y, WD3[i], INK.dim);
  y++;
  for (let k = 0; k < weeks; k++, y++) {
    const monday = addDays(first, k * 7);
    const now = today >= monday && today < addDays(monday, 7);
    p.cv.text(x, y, date(monday), now ? INK.ink : INK.dim);
    for (let i = 0; i < days; i++) {
      const ms = addDays(monday, i);
      if (ms > today) break;
      const mine = prod.filter((m) => dayStart(m.at) === ms).reverse();
      const names = mine.map((m) => clean(shortVersion(m.version))).join(' ');
      const cx = x + 8 + i * cw;
      if (mine.length) p.cv.text(cx, y, strWidth(names) < cw ? names : mine.length > 1 ? mine.length + (cw > 11 ? ' releases' : '') : names, CORD.lime, { bold: true, max: cw - 1 });
      else if (ms === today) p.cv.text(cx, y, 'today', INK.ink, { max: cw - 1 });
      else if (staging.some((m) => dayStart(m.at) === ms)) p.cv.text(cx, y, 'staging', INK.dim, { max: cw - 1 });
      else p.cv.text(cx, y, '·', INK.line);
    }
  }
  y++;
  if (!prod.length) return y;
  const cells: Array<{ w: number; head: string; right?: boolean; color: string; of: (m: (typeof prod)[number], prev: (typeof prod)[number] | undefined) => string }> = [
    { w: 18, head: 'released', color: INK.mut, of: (m) => WD3[(new Date(m.at).getDay() + 6) % 7] + ' ' + date(m.at).padStart(6) + (m.approx ? '' : '  ' + hhmm(m.at)) },
    { w: 11, head: 'version', color: INK.ink, of: (m) => clean(m.version) },
    { w: 7, head: 'MRs', right: true, color: INK.ink, of: (m) => (m.mrs === null ? '–' : String(m.mrs)) },
    { w: 17, head: 'staging deploys', right: true, color: INK.mut, of: (m, prev) => (prev ? String(pr.staging.filter((s) => s.at > prev.at && s.at <= m.at).length) : '–') },
    { w: 17, head: 'after previous', right: true, color: INK.mut, of: (m, prev) => (prev ? fmtSpan(m.at - prev.at) : '–') },
  ];
  const put = (line: number, texts: string[], color?: string): void => {
    let cx = x;
    cells.forEach((c, i) => {
      if (cx + c.w <= x + w) { if (c.right) p.cv.right(cx + c.w, line, texts[i], color ?? c.color); else p.cv.text(cx, line, texts[i], color ?? c.color, { max: c.w - 1 }); }
      cx += c.w;
    });
  };
  put(y++, cells.map((c) => c.head), INK.dim);
  for (const m of prod) put(y++, cells.map((c) => c.of(m, pr.prod[pr.prod.indexOf(m) + 1])));
  if (prod.some((m) => m.mrs === null)) p.cv.text(x, y++, '– not known', INK.dim);
  return y;
}

function releasesDraw(p: Pen, d: ReleasesData): number {
  const projects = d.projects.filter((x) => x.prod.length || x.staging.length);
  if (!projects.length) return 0;
  const cols = p.w >= 130 ? Math.min(2, projects.length) : 1;
  const w = Math.floor((p.w - 4 * (cols - 1)) / cols);
  let y = 0;
  for (let i = 0; i < projects.length; i += cols) y = Math.max(...projects.slice(i, i + cols).map((pr, c) => releasesProject(p, X + c * (w + 4), y, w, pr, weeksFor(p.s.days)))) + 1;
  return y - 1;
}

/** The limits as plain lines: name, percent, bar, what comes next. */
function limits(p: Pen, y: number, rows: Array<{ name: string; pct: number; note: string; color?: string }>): number {
  const noteW = Math.min(Math.max(...rows.map((r) => strWidth(r.note))), Math.floor(p.w * 0.6));
  const barW = Math.max(6, p.w - 16 - noteW - 2);
  for (const r of rows) {
    p.cv.text(X, y, r.name, INK.mut);
    p.cv.right(X + 14, y, r.pct + '%', gaugeColor(r.pct), { bold: true });
    p.cv.meter(X + 16, y, barW, r.pct / 100, gaugeColor(r.pct));
    p.cv.text(X + 16 + barW + 2, y++, r.note, r.color ?? INK.mut, { max: Math.max(0, p.w - 18 - barW) });
  }
  return y;
}

/** What the week's limit does next, in words. */
function weekLimit(d: BurnData, now: number): { name: string; pct: number; note: string; color?: string } | null {
  const snaps = openReadings(d.quota, 'seven', now);
  const pr = project(snaps, 'seven', now);
  if (!pr) return null;
  const resets = 'resets ' + WD3[(new Date(pr.resetsAt * 1000).getDay() + 6) % 7] + ' ' + date(pr.resetsAt * 1000);
  const pace = pr.ratePerHour === null ? '' : ', at ' + pr.ratePerHour.toFixed(1) + '% a work hour';
  if (pr.hitAt !== null) return { name: '7 days', pct: Math.round(pr.pct), note: 'full ' + when(pr.hitAt, now) + pace + ', ' + resets, color: CORD.sun };
  return { name: '7 days', pct: Math.round(pr.pct), note: (pr.endPct !== null ? 'ends near ' + Math.round(pr.endPct) + '%' + pace + ', ' : '') + resets };
}

function burnDraw(p: Pen, d: BurnData): number {
  const i = winOf(d, p.s);
  const win = d.windows[i];
  if (!win) return 0;
  const open = win.kind === 'quota' && win.end > p.m.now;
  const reading = win.kind === 'quota' ? windowQuota(d.quota, win).pop() : undefined;
  const pct = reading?.five ? Math.round(reading.five.pct) : null;
  let y = 0;
  const week = open ? weekLimit(d, p.m.now) : null;
  if (pct !== null) y = limits(p, y, [{ name: '5 hours', pct, note: open ? 'resets ' + hhmm(win.end) + ', in ' + fmtSpan(win.end - p.m.now) : 'this window is over' }, ...(week ? [week] : [])]);
  else p.cv.text(X, y++, win.kind === 'quota' ? 'no limit reading for this window' : 'no 5 hour limit reading for this stretch', INK.mut, { max: p.w });
  y++;
  const { list: sessions, total: all, byUsd, cells } = burners(d, p.s);
  if (!sessions.length) { p.cv.text(X, y, 'Nothing burned in this window' + (d.pending ? ' · still reading ' + plural(d.pending, 'transcript') : ''), INK.dim, { max: p.w }); return y + 1; }
  // one table: what each session burned, its bar in its colour of the chart below
  const wide = p.w >= 90;
  const nameW = Math.max(16, Math.min(50, Math.floor(p.w * 0.34)));
  const cols = wide ? 40 : 5;
  const barW = Math.max(4, p.w - nameW - cols - 6);
  const value = (x: SessionBurn) => (byUsd ? x.usd : x.tokens);
  const top = Math.max(...sessions.map(value), 1e-9);
  p.cv.text(X, y, 'Who burns, by ' + (byUsd ? 'cost' : 'tokens'), INK.dim);
  if (wide) p.cv.right(X + p.w, y, 'tokens'.padStart(9) + 'cost'.padStart(9) + 'share'.padStart(7) + 'agents'.padStart(8) + 'peak 10m'.padStart(9), INK.dim);
  y++;
  const rows: Row[] = sessions.map((x) => {
    const share = (all > 0 ? Math.round((100 * value(x)) / all) : 0) + '%';
    return {
      key: x.id,
      segs: [{ text: clipW(clean(x.title), nameW - 2), color: INK.mut, w: nameW }, { text: '▆'.repeat(Math.max(1, Math.round((value(x) / top) * barW))), color: ANSI[burnCode(cells, x.id)] ?? INK.dim }],
      right: [{ text: wide ? tokens(x.tokens).padStart(9) + usd(x.usd).padStart(9) + share.padStart(7) + String(x.subs || '–').padStart(8) + tokens(x.peak).padStart(9) : share.padStart(5), color: INK.ink }],
    };
  });
  y = list(p, X, y, p.w, rows);
  if (d.pending) p.cv.text(X, y++, 'still reading ' + plural(d.pending, 'transcript') + ', figures will grow', INK.dim, { max: p.w });
  if (!room(p, y, 16)) return y;
  // the chart scales to what is left
  const left = Math.max(0, p.h - y - 8);
  const qrows = Math.max(4, Math.min(10, Math.floor(left * 0.35)));
  const brows = Math.max(5, Math.min(24, left - qrows));
  const n = Math.max(20, Math.min(150, p.w - 10));
  const bc = burnCells(d, win, n, byUsd);
  y++;
  p.cv.text(X, y++, 'The limit over the window, then the burn by session every ' + fmtSpan(bc.cellMs), INK.dim, { max: p.w });
  const cw = Math.max(1, Math.min(4, Math.floor((p.w - 6) / bc.n)));
  const titled = { ...bc, sessions: bc.sessions.map((x) => ({ ...x, title: clean(x.title) })) };
  return ansi(p, X - 1, y, p.w + 1, burnCharts(d, win, titled, opts(p, p.w + 1), { qrows, brows, cw }));
}

/** The one report; returns how many lines it used. */
function drawing(p: Pen, view: InsightsView, data: unknown): number {
  switch (view) {
    case 'heatmap': return heatmapDraw(p, data as HeatmapData);
    case 'cost': return costDraw(p, data as CostData);
    case 'ci': return ciDraw(p, data as CiData);
    case 'leadtime': return leadtimeDraw(p, data as LeadtimeData);
    case 'swimlane': return swimlaneDraw(p, data as SwimlaneData);
    case 'releases': return releasesDraw(p, data as ReleasesData);
    case 'burn': return burnDraw(p, data as BurnData);
  }
}

/* ---------- the page ---------- */

/** The period choices, ending before column `x`; the chosen one in a block, so it reads without colour. */
function periodChoice(cv: Canvas, hits: Hit[], x: number, y: number, days: number): number {
  let at = x - PERIODS.reduce((a, p) => a + String(p).length + 4, 0) + 1;
  const from = at;
  for (const p of PERIODS) {
    const text = ' ' + p + 'd ';
    const on = p === days;
    cv.text(at, y, text, on ? INK.dark : INK.mut, { bold: on, bg: on ? INK.ink : undefined });
    hits.push({ x: at, y, w: text.length, h: 1, id: 'period:' + p });
    at += text.length + 1;
  }
  return from;
}

/** A narrow list, a thin line, and the report on all the rest. Below 100 columns one side at a time. */
function sides(w: number): Split {
  const two = w >= 100;
  const listW = two ? Math.max(40, Math.min(48, Math.floor(w * 0.2))) : w - 3;
  const rule = two ? listW + 3 : -1;
  // room for the picked row's mark beside the line
  const x = two ? rule + 3 : 2;
  return { two, list: { x: 2, w: listW }, detail: { x, w: Math.max(1, w - x - 1) }, rule };
}

interface Box { x: number; w: number; h: number }
interface Placed { scroll: number; over: number; max: number; hidden: boolean }

/** The selected report: its finding line, then everything on the rest of the height. */
function pane(cv: Canvas, hits: Hit[], m: InsightsModel, s: InsightsState, box: Box, titled: boolean): Placed {
  const view = viewAt(s);
  const data = m.read(view, s.days);
  const end = box.x + box.w;
  let right = end;
  if (view === 'burn') {
    const d = data as BurnData | null;
    const win = d?.windows[winOf(d, s)];
    if (win) { cv.right(end, 0, win.label, INK.mut, { max: box.w }); right = end - Math.min(box.w, strWidth(win.label)); }
  } else {
    right = periodChoice(cv, hits, end, 0, s.days);
    const note = view === 'heatmap' && s.days > 14 ? '14 days at most' : '';
    if (note && right - box.x >= strWidth(note) + 2) { cv.right(right - 2, 0, note, INK.dim); right -= strWidth(note) + 2; }
  }
  const say = m.say(view, s.days, s.mode);
  // on one side only the list is out of sight: the report says which it is
  const text = (titled ? REPORTS[s.sel].title + ': ' : '') + say.text;
  const first = wrapText(text, Math.max(10, right - box.x - 2))[0];
  const more = first === text ? [] : wrapText(text.slice(first.length).trim(), box.w).slice(0, 2);
  [first, ...more].forEach((l, i) => cv.text(box.x, i, l, say.color ?? INK.ink, { bold: true, max: box.w }));

  const y0 = 1 + more.length;
  const room = Math.max(1, box.h - y0);
  if (data === null || data === undefined) {
    cv.text(box.x, y0, 'This report has not been read yet.', INK.dim, { max: box.w });
    return { scroll: 0, over: 0, max: 0, hidden: false };
  }
  const items = itemsOf(m, s);
  const on = s.inside && items.length ? items[Math.min(items.length - 1, s.pick)].key : null;
  const pen: Pen = { cv: new Canvas(box.w + X + 1, SHEET + items.length), w: box.w, h: room, m, s, on, at: null, hidden: false, hits: [] };
  const used = Math.max(0, Math.min(pen.cv.h, drawing(pen, view, data)));
  const scrolls = used > room;
  const shown = scrolls ? Math.max(1, room - 1) : room;
  const max = scrolls ? used - shown : 0;
  // stand where the picked row shows, moving as little as possible; `over` is what was scrolled past it
  let base = 0;
  if (pen.at !== null && s.pick > 0) {
    base = Math.min(max, s.scroll);
    if (pen.at - 2 < base) base = Math.max(0, pen.at - 2);
    if (pen.at + 2 > base + shown) base = Math.min(max, pen.at + 2 - shown);
  }
  const scroll = Math.max(0, Math.min(max, base + s.over));

  const body = new Canvas(box.w + X + 1, shown);
  body.blit(0, -scroll, pen.cv);
  cv.blit(box.x - X, y0, body);
  for (const hit of pen.hits) if (hit.y >= scroll && hit.y - scroll < shown) hits.push({ ...hit, x: hit.x + box.x - X, y: hit.y - scroll + y0 });
  if (scrolls) {
    const left = [scroll ? '↑ ' + scroll : '', scroll < max ? '↓ ' + (max - scroll) : ''].filter(Boolean).join('  ');
    cv.right(end, box.h - 1, left + ' more', INK.dim);
  }
  return { scroll: base, over: scroll - base, max, hidden: pen.hidden };
}

function reportRows(m: InsightsModel, s: InsightsState): Row[] {
  return REPORTS.map((t) => {
    const say = m.say(t.view, s.days, s.mode);
    const color = say.color ?? INK.mut;
    const figure: Seg = { text: say.short, color };
    return { key: t.view, segs: [{ text: t.title, color: INK.ink }], right: [figure] };
  });
}

/** Something → can go into: rows to pick, a report that runs past the screen, or one side only showing the list. */
const enterable = (m: InsightsModel, s: InsightsState): boolean => s.narrow || itemsOf(m, s).length > 0 || s.max > 0;

function hintsFor(m: InsightsModel, s: InsightsState): Array<[string, string]> {
  const view = viewAt(s);
  const items = itemsOf(m, s);
  const d: Array<[string, string]> = s.detail ? [['d', 'hide details']] : s.hidden ? [['d', 'details']] : [];
  if (s.inside) {
    const it = items[Math.min(items.length - 1, s.pick)];
    const out: Array<[string, string]> = [['↑↓', items.length ? 'move' : 'scroll'], ['←', 'back']];
    if (it) out.push(['enter', it.does]);
    if (view === 'leadtime' && it?.mr) out.push(linkOf(it.mr).release ? ['r', 'release'] : ['y', 'copy link']);
    if (view === 'burn') out.push(['w', 'window']);
    return [...out, ...d].slice(0, 4);
  }
  const out: Array<[string, string]> = [['↑↓', 'report']];
  if (enterable(m, s)) out.push(['→', items.length ? 'go in' : 'read it']);
  // a window too small for all of it: that comes first
  out.push(...d);
  if (view === 'burn') out.push(['w', 'window']);
  else out.push(['p', '7, 14 or 30 days']);
  if (MODES[view]) out.push(['m', MODES[view]!]);
  return out.slice(0, 4);
}

/** The pick that exists now. */
function settle(m: InsightsModel, s: InsightsState): InsightsState {
  const count = itemsOf(m, s).length;
  const pick = Math.max(0, Math.min(count - 1, s.pick));
  return pick === s.pick ? s : { ...s, pick };
}

function draw(m: InsightsModel, s0: InsightsState, w: number, h: number): Drawn<InsightsState> {
  const cv = new Canvas(w, h);
  const hits: Hit[] = [];
  const sp = sides(w);
  let s = settle(m, { ...s0, narrow: !sp.two });
  if (sp.two || !s.inside) hits.push(...drawRows(cv, reportRows(m, s), { ...sp.list, y: 0, h }, viewAt(s), !s.inside).map((x) => ({ ...x, id: 'report:' + x.id })));
  if (sp.two || s.inside) {
    s = { ...s, ...pane(cv, hits, m, s, { x: sp.detail.x, w: sp.detail.w, h }, !sp.two) };
    divide(cv, sp, 0, h);
  }
  // rows gone and nothing to scroll: back to the list
  if (s.inside && !enterable(m, s)) s = { ...s, inside: false };
  return { cv, state: s, hits, hints: hintsFor(m, s) };
}

/* ---------- keys ---------- */

const TOP = { scroll: 0, over: 0 };
const toReport = (s: InsightsState, i: number): InsightsState => {
  const sel = Math.max(0, Math.min(REPORTS.length - 1, i));
  return sel === s.sel ? s : { ...s, sel, inside: false, pick: 0, win: 0, max: 0, hidden: false, ...TOP };
};
const show = (s: InsightsState, view: InsightsView): InsightsState => ({ ...toReport(s, indexOfView(view)), inside: s.narrow, ...TOP });
const toggle = (s: InsightsState): InsightsState => ({ ...s, mode: s.mode === 'working' ? 'waiting' : 'working' });
const details = (s: InsightsState): InsightsState => ({ ...s, detail: !s.detail, max: 0, ...TOP });
/** `by` 0 cycles 7, 14, 30. The limit's windows are five hours: no period changes them, so none is changed behind its back. */
function period(s: InsightsState, by: 1 | -1 | 0): Step<InsightsState> {
  if (viewAt(s) === 'burn') return { state: s, act: flash('The limit runs on 5 hour windows: w looks at another one.') };
  const i = PERIODS.indexOf(s.days);
  const days = PERIODS[by ? Math.max(0, Math.min(PERIODS.length - 1, i + by)) : (i + 1) % PERIODS.length];
  return { state: days === s.days ? s : { ...s, days } };
}
function otherWindow(m: InsightsModel, s: InsightsState, by: 1 | -1): InsightsState {
  const d = m.read('burn', s.days) as BurnData | null;
  const n = d?.windows.length ?? 0;
  return n ? { ...s, win: (winOf(d!, s) + by + n) % n, pick: 0, ...TOP } : s;
}

/** Lines scrolled, from where the picked row stands. */
const scrollBy = (s: InsightsState, by: number): InsightsState => ({ ...s, over: Math.max(-s.scroll, Math.min(s.max - s.scroll, s.over + by)) });

/** ↑↓ inside: along the rows, then on down the report; back up the other way. */
function move(m: InsightsModel, s: InsightsState, by: number): Step<InsightsState> {
  const count = itemsOf(m, s).length;
  if (by < 0 && s.over > 0) return { state: scrollBy(s, by * 3) };
  const pick = Math.max(0, Math.min(count - 1, s.pick + by));
  if (count && pick !== s.pick) return { state: { ...s, pick, over: 0 } };
  return { state: scrollBy(s, by * 3) };
}

function copyOr(m: InsightsModel, s: InsightsState, what: 'mr' | 'release', kind: 'open' | 'copy-url'): Act {
  const items = itemsOf(m, s, 'leadtime');
  const mr = items[Math.max(0, Math.min(items.length - 1, s.pick))]?.mr;
  return gl(kind, mr ? linkOf(mr)[what] : null, what === 'mr' ? 'merge request' : 'release');
}

function key(m: InsightsModel, s0: InsightsState, k: Key): Step<InsightsState> | null {
  const s = settle(m, s0);
  const view = viewAt(s);
  const ch = k.t === 'char' ? k.ch : '';
  if (ch === '+' || ch === '=') return period(s, 1);
  if (ch === '-' || ch === '_' || ch === '−') return period(s, -1);
  if (ch === 'p') return period(s, 0);
  if (ch === 'd') return { state: details(s) };
  if (ch === 'm') return MODES[view] ? { state: toggle(s) } : { state: s, act: flash('m changes the week heatmap, the lead time and the token burn only.') };
  if ((ch === 'w' || ch === 'W') && view === 'burn') return { state: otherWindow(m, s, ch === 'w' ? 1 : -1) };
  if (ch === '[' || ch === ']') return { state: toReport(s, s.sel + (ch === ']' ? 1 : -1)) };
  const wheel = k.t === 'mouse' ? (k.kind === 'wheel-up' ? -1 : k.kind === 'wheel-down' ? 1 : 0) : 0;
  const step = k.t === 'up' || ch === 'k' || wheel < 0 ? -1 : k.t === 'down' || ch === 'j' || wheel > 0 ? 1 : 0;
  const into = k.t === 'right' || ch === 'l' || k.t === 'enter';
  if (!s.inside) {
    if (step) return { state: toReport(s, s.sel + step) };
    if (into) return { state: enterable(m, s) ? { ...s, inside: true, pick: 0, ...TOP } : s };
    // a report that runs past the screen scrolls from the list too
    if (k.t === 'pgup' || k.t === 'pgdn') return { state: scrollBy(s, k.t === 'pgdn' ? 10 : -10) };
    return null;
  }
  if (step) return move(m, s, step);
  if (k.t === 'left' || k.t === 'esc' || ch === 'h') return { state: { ...s, inside: false, ...TOP } };
  const items = itemsOf(m, s);
  if (k.t === 'pgup' || k.t === 'pgdn') {
    const by = k.t === 'pgdn' ? 1 : -1;
    const pick = Math.max(0, Math.min(items.length - 1, s.pick + by * 5));
    return { state: items.length && pick !== s.pick && !(by < 0 && s.over > 0) ? { ...s, pick, over: 0 } : scrollBy(s, by * 10) };
  }
  if (k.t === 'home') return { state: { ...s, pick: 0, ...TOP } };
  if (k.t === 'end') return { state: { ...s, pick: Math.max(0, items.length - 1), over: s.max - s.scroll } };
  const it = items[s.pick];
  if (into) return k.t === 'enter' && it ? { state: s, act: it.enter } : { state: s };
  if (view !== 'leadtime') return null;
  if (ch === 'o') return { state: s, act: copyOr(m, s, 'mr', 'open') };
  if (ch === 'r') return { state: s, act: copyOr(m, s, 'release', 'open') };
  if (ch === 'y') return { state: s, act: copyOr(m, s, 'mr', 'copy-url') };
  if (ch === 'Y') return { state: s, act: copyOr(m, s, 'release', 'copy-url') };
  return null;
}

function click(m: InsightsModel, s: InsightsState, id: string): Step<InsightsState> | null {
  const at = id.indexOf(':');
  const what = id.slice(0, at);
  const value = id.slice(at + 1);
  if (what === 'period') return { state: { ...s, days: PERIODS.find((p) => p === Number(value)) ?? s.days } };
  if (what === 'report' && isReport(value)) {
    const i = indexOfView(value);
    if (i !== s.sel) return { state: { ...toReport(s, i), inside: s.narrow } };
    return { state: enterable(m, s) ? { ...s, inside: true } : s };
  }
  if (what !== 'row') return null;
  const items = itemsOf(m, s);
  const pick = items.findIndex((x) => x.key === value);
  if (pick < 0) return null;
  return s.inside && pick === s.pick ? { state: s, act: items[pick].enter } : { state: { ...s, inside: true, pick } };
}

function open(m: InsightsModel, s: InsightsState, id: string): InsightsState {
  // asked by name (ctrl+k), from any report
  if (id === 'period') return { ...s, days: PERIODS[(PERIODS.indexOf(s.days) + 1) % PERIODS.length] };
  if (id === 'mode') return toggle(s);
  if (id === 'details') return details(s);
  if (id === 'window') return otherWindow(m, { ...toReport(s, indexOfView('burn')), win: viewAt(s) === 'burn' ? s.win : 0 }, 1);
  if (id === 'wall') return { ...s, inside: false, ...TOP };
  return isReport(id) ? show(s, id) : s;
}

function commands(m: InsightsModel, s: InsightsState): Command[] {
  const next = PERIODS[(PERIODS.indexOf(s.days) + 1) % PERIODS.length];
  const go = (at: string): Act => ({ t: 'go', view: 'insights', open: at });
  const out: Command[] = [
    { cmd: 'insights:go', label: 'Insights: all seven reports', words: 'reports charts stats rapports statistiques tous', act: go('wall') },
    ...REPORTS.map((t): Command => ({ cmd: 'insights:view', label: 'Insights: ' + t.title.toLowerCase() + ' (' + t.what + ')', words: t.words, act: go(t.view) })),
    { cmd: 'insights:period', label: 'Insights: show ' + next + ' days (now ' + s.days + ')', key: 'p', words: 'period periode jours semaine mois week month', act: go('period') },
    { cmd: 'insights:mode', label: 'Insights: switch ' + (MODES[viewAt(s)] ?? MODES.heatmap), key: 'm', words: 'mode basculer', act: go('mode') },
    { cmd: 'insights:mode', label: 'Insights: ' + (s.detail ? 'hide' : 'show') + ' the details', key: 'd', words: 'tables legend full report details tableaux legende complet', act: go('details') },
    { cmd: 'insights:mode', label: 'Insights: look at another limit window', key: 'w', words: 'earlier previous 24h fenetre precedente limite', act: go('window') },
  ];
  if (viewAt(s) === 'leadtime') {
    const items = itemsOf(m, s);
    const mr = items[Math.max(0, Math.min(items.length - 1, s.pick))]?.mr;
    const links = mr ? linkOf(mr) : null;
    for (const [what, k, copy] of [['mr', 'o', 'y'], ['release', 'r', 'Y']] as const) {
      const l = links?.[what];
      if (!l) continue;
      out.push({ cmd: 'open', label: 'Open ' + (what === 'mr' ? '' : 'release ') + l.label + ' in GitLab', key: k, words: 'ouvrir', onSelection: true, act: gl('open', l, what) });
      out.push({ cmd: 'copy-url', label: 'Copy the link of ' + l.label, key: copy, words: 'copier lien', onSelection: true, act: gl('copy-url', l, what) });
    }
  }
  return out;
}

function model(src: Source): InsightsModel {
  const kept = new Map<string, unknown>();
  const heard = new Map<string, Said>();
  const now = src.now;
  const read: InsightsModel['read'] = (view, days) => {
    const n = periodOf(view, days);
    const id = view + ':' + n;
    if (!kept.has(id)) kept.set(id, src.insights(view, n) ?? null);
    return kept.get(id);
  };
  return {
    now,
    read,
    say: (view, days, mode) => {
      const id = view + ':' + periodOf(view, days) + ':' + mode;
      let out = heard.get(id);
      if (out === undefined) heard.set(id, (out = said(view, read(view, days), { now, days, mode })));
      return out;
    },
    board: new Set([...src.col.sessions.map((s) => s.id), ...(src.col.resume ?? []).map((e) => e.id)]),
    ship: Object.fromEntries((src.gl?.mrs ?? []).map((x) => [(x.mr.projectPath + '!' + x.mr.iid).toLowerCase(), 'mr:' + x.mr.key])),
    gitlab: src.gl !== null,
  };
}

export const insights: View<InsightsModel, InsightsState> = {
  id: 'insights',
  title: 'Insights',
  init: () => ({ sel: 0, inside: false, days: 7, mode: 'working', detail: false, pick: 0, win: 0, scroll: 0, over: 0, max: 0, hidden: false, narrow: false }),
  model,
  draw,
  key,
  click,
  open,
  commands,
};
