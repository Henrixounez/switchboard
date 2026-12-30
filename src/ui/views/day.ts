/**
 * Day: what shipped today, and what is left, on one screen as dense as the classic Day tab: a headline, the timeline with each
 * session's time and cost, then shipped | waiting for review | tomorrow side by side, and a line at the bottom that says the
 * selected row whole. The facts are the classic tab's (timeline.ts, recap.ts). Today's cost is the recap's own figures, never
 * summed again, so that it agrees with the other pages.
 */
import type { GlMr } from '../../dash/gltab.ts';
import type { Key } from '../../dash/keys.ts';
import type { Recap } from '../../dash/recap.ts';
import { fmtSpan } from '../../dash/recap.ts';
import { shipSpans, type ShipSpan } from '../../dash/shipping-store.ts';
import { clipW, strWidth } from '../../dash/text.ts';
import { readyToBoard } from '../../dash/trainview.ts';
import { isBotAuthor } from '../../gitlab/rules.ts';
import { blockerText } from '../../gitlab/session.ts';
import { laneCells, panEnd, pipeCells, timeWindow, ZOOMS, type TimelineData, type TlMr, type TlPipe, type Zoom } from '../../dash/timeline.ts';
import { dayStart, hhmm } from '../../insights/charts.ts';
import { Canvas } from '../canvas.ts';
import { drawRows, heading, row, type Row, type Seg } from '../list.ts';
import { CORD, INK } from '../theme.ts';
import type { Act, Command, Drawn, Hit, Source, Step, View } from '../view.ts';
import { clean, flash, urlAct } from './mr.ts';

export interface DayLane {
  id: string;
  name: string;
  color: string;
  endedAt: number | null;
  ships: ShipSpan[];
  mrs: TlMr[];
  work: string | null;
  /** How long it waited for you; null under a minute. */
  waited: string | null;
}
/** Shipped and opened go left, review and on its way in the middle, tomorrow right. */
type Group = 'shipped' | 'opened' | 'review' | 'way' | 'resume';
export interface DayItem {
  key: string;
  group: Group;
  /** '!366', or '' when the line has no number. */
  ref: string;
  title: string;
  /** What stands at the right of its line: a time, an author, a state. */
  right: Seg[];
  /** What it needs or what happened to it, on the bottom line. */
  say: Seg;
  facts: Array<[label: string, text: string]>;
  url: string | null;
  /** The id Ship knows it by, while it is still open. */
  ship: string | null;
  /** The session to go to on the Board. */
  board: string | null;
  words: string;
}
export interface DayBot { key: string; ref: string; title: string; author: string; url: string | null }
export interface DaySession {
  id: string;
  name: string;
  cost: string | null;
  work: string | null;
  /** What it did, most pressing first; `mr`: a merge request, which gets a row of its own when the column is too narrow. */
  marks: Array<Seg & { mr?: boolean }>;
  /** The Board has something to show for it. */
  board: boolean;
}
export interface DayMaster { key: string; name: string; project: string; list: TlPipe[] }
export interface DayModel {
  now: number;
  /** What the window is worked out from; null: the timeline was not read. */
  time: Pick<TimelineData, 'events' | 'mrs' | 'master' | 'dayStart'> | null;
  lanes: DayLane[];
  masters: DayMaster[];
  recap: { activeMs: number; waitedMs: number; costUsd: number | null } | null;
  items: DayItem[];
  bots: DayBot[];
  sessions: DaySession[];
  /** Ship has something to show (GitLab was read). */
  gitlab: boolean;
}
export interface DayState {
  sel: string | null;
  /** Where the selection stood, to land beside it when its line is gone. */
  at: number;
  /** The column the selection last was in, to go down into it again. */
  col: number;
  zoom: Zoom;
  /** The end of a zoomed window; null = now. */
  endAt: number | null;
  /** The bots' reviews are shown one by one. */
  unfolded: boolean;
  /** The columns are stacked: draw says so, and the arrows walk them as one. */
  stacked: boolean;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const short = (p: string) => p.split('/').pop() || p;
const money = (n: number) => '$' + (n >= 10 ? String(Math.round(n)) : n.toFixed(2));
const plural = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's');

/* ---------- the model ---------- */

/** What an open merge request still needs, in Ship's order: the word on its line and the sentence in its detail. */
function needOf(m: GlMr): { mark: Seg; say: Seg } {
  const mr = m.mr;
  const approved = mr.approvedBy.length > 0 || (!!mr.approvalsRequired && mr.approvalsLeft === 0);
  const both = (word: string, text: string, color: string) => ({ mark: { text: word, color }, say: { text, color } });
  if (mr.train) return both('on train', 'on the merge train', CORD.sky);
  if (mr.conflicts || mr.mergeStatus === 'conflict') return both('conflicts', 'conflicts, needs a rebase', CORD.red);
  if (mr.pipeline?.status === 'failed') return both('failed', 'the pipeline failed', CORD.red);
  if (blockerText(mr) === 'changes requested') return both('changes', 'changes asked by a reviewer', CORD.coral);
  const threads = mr.discussions.unresolved;
  if (threads) return both(plural(threads, 'thread'), plural(threads, 'thread') + ' to answer', CORD.sun);
  if (mr.pipeline?.status === 'running' || mr.pipeline?.status === 'pending') return both('checks', 'checks running', CORD.sky);
  if (mr.draft) return both('draft', 'still a draft', INK.mut);
  if (readyToBoard(m)) return both('ready', 'ready to merge', INK.mut);
  if (approved) return both('approved', 'approved', INK.mut);
  return both('in review', mr.reviewers.length ? 'waits for ' + clean(mr.reviewers[0]) : 'no reviewer yet', INK.mut);
}

/** The recap's merge requests, releases, reviews and leftovers as one line each. Nothing is said on two lines. */
function itemsOf(src: Source, r: Recap): { items: DayItem[]; bots: DayBot[] } {
  const gl = src.gl;
  const titles = new Map<string, string>();
  for (const s of src.col.sessions) titles.set(s.id, clean(s.title));
  for (const s of r.sessions) titles.set(s.id, clean(s.title));
  const inBoard = (id: string | null | undefined): string | null =>
    (id && (src.col.sessions.some((s) => s.id === id) || src.col.resume.some((e) => e.id === id)) ? id : null);
  const inShip = (key: string): GlMr | undefined => gl?.mrs.find((m) => m.mr.key.toLowerCase() === key);
  const shipId = (key: string): string | null => {
    const found = inShip(key);
    return found ? 'mr:' + found.mr.key : null;
  };
  const openedAt = new Map(r.opened.map((m) => [m.key, m.at] as const));
  const where = (ref: string, session: string | null, key: string): Array<[string, string]> => {
    const at = openedAt.get(key);
    return [
      ['project', clean(ref.split('!')[0])],
      ...(session && titles.get(session) ? [['session', titles.get(session)!] as [string, string]] : []),
      ...(at != null ? [['opened', hhmm(at)] as [string, string]] : []),
    ];
  };
  const bang = (ref: string) => (ref.includes('!') ? '!' + ref.split('!')[1] : clean(ref));
  const items: DayItem[] = [];

  for (const m of r.merged) {
    items.push({
      key: 'mr:' + m.key, group: 'shipped', ref: bang(m.ref), title: clean(m.title), right: m.at === null ? [] : [{ text: hhmm(m.at), color: INK.dim }],
      say: { text: m.at === null ? 'merged' : 'merged at ' + hhmm(m.at), color: INK.mut }, facts: where(m.ref, m.session, m.key),
      url: m.url, ship: null, board: inBoard(m.session), words: 'shipped merged livre ' + short(m.ref.split('!')[0]),
    });
  }
  for (const x of r.releases) {
    const project = clean(short(x.project));
    items.push({
      key: 'rel:' + x.project + ':' + x.env + ':' + x.version, group: 'shipped', ref: 'release', title: project + ' ' + clean(x.version) + ' to ' + clean(x.env),
      right: [{ text: hhmm(x.at), color: INK.dim }], say: { text: 'released to ' + clean(x.env) + ' at ' + hhmm(x.at), color: INK.mut },
      facts: [['project', project]], url: null, ship: gl ? 'project:' + x.project : null, board: null, words: 'shipped released livre ' + project,
    });
  }

  const merged = new Map(r.merged.map((m) => [m.key, m] as const));
  for (const m of r.opened) {
    const done = merged.get(m.key);
    const found = done ? undefined : inShip(m.key);
    const need = found ? needOf(found) : null;
    const say: Seg = done ? { text: done.at === null ? 'merged' : 'merged at ' + hhmm(done.at), color: INK.mut } : need?.say ?? { text: 'still open', color: INK.mut };
    // only what needs you is said beside the time
    const loud = need && (need.mark.color === CORD.red || need.mark.color === CORD.sun || need.mark.color === CORD.coral) ? [{ text: need.mark.text + '  ', color: need.mark.color }] : [];
    items.push({
      key: 'op:' + m.key, group: 'opened', ref: bang(m.ref), title: clean(m.title) || 'title not read',
      right: [...loud, ...(m.at === null ? [] : [{ text: hhmm(m.at), color: INK.dim }])], say, facts: where(m.ref, m.session, m.key),
      url: m.url, ship: done ? null : shipId(m.key), board: inBoard(m.session), words: 'opened ouvert ' + short(m.ref.split('!')[0]),
    });
  }

  const open: DayItem[] = [];
  for (const m of r.mineWaiting) {
    const threads = /(\d+) open threads?/.exec(m.why);
    const found = inShip(m.key);
    const need = found ? needOf(found) : {
      mark: threads ? { text: threads[0].replace(' open', ''), color: CORD.sun } : { text: 'in review', color: INK.mut },
      say: threads ? { text: plural(Number(threads[1]), 'thread') + ' to answer', color: CORD.sun } : { text: 'waits for review', color: INK.mut },
    };
    open.push({
      key: 'mr:' + m.key, group: 'review', ref: bang(m.ref), title: clean(m.title), right: [need.mark], say: need.say,
      facts: [...clean(m.why).split(' · ').map((t): [string, string] => ['review', t]), ...where(m.ref, m.session, m.key)],
      url: m.url, ship: shipId(m.key), board: inBoard(m.session), words: 'open review ouvert ' + short(m.ref.split('!')[0]),
    });
  }
  r.waitingToShip.forEach((x) => {
    const label = clean(x.label);
    const same = x.ref ? open.filter((i) => i.ref === x.ref) : [];
    if (same.length === 1) {
      same[0].facts.push(['on its way', label || 'out']);
      return;
    }
    const name = clean(x.title);
    const session = [...titles].find(([, t]) => t === name)?.[0] ?? null;
    const done = x.ref ? r.merged.filter((m) => bang(m.ref) === x.ref) : [];
    const ridden = x.ref ? gl?.mrs.filter((m) => '!' + m.mr.iid === x.ref) ?? [] : [];
    open.push({
      key: 'way:' + x.ref + ':' + name, group: 'way', ref: clean(x.ref), title: name, right: [{ text: label || 'shipping', color: CORD.sky }],
      say: { text: 'on its way out' + (label ? ': ' + label : ''), color: CORD.sky }, facts: [['session', name]],
      url: done.length === 1 ? done[0].url : null, ship: ridden.length === 1 ? 'mr:' + ridden[0].mr.key : null,
      board: inBoard(session), words: 'open shipping ouvert',
    });
  });
  // people wait for an answer, bots do not: theirs are one line
  const bots: DayBot[] = [];
  for (const t of r.forMe) {
    const author = clean(t.author);
    const ref = bang(t.ref);
    const key = 'rev:' + (t.url || t.ref);
    if (isBotAuthor(t.author)) {
      bots.push({ key: 'bot:' + bots.length, ref, title: clean(t.title), author: /^(project|group)_\d+_bot/.test(author) ? 'bot' : author, url: t.url || null });
      continue;
    }
    const todo = gl?.lines.find((l) => l.ref?.kind === 'todo' && l.url === t.url)?.ref!.id;
    open.push({
      key, group: 'review', ref, title: clean(t.title), right: [{ text: author, color: INK.mut }],
      say: { text: 'asked of you' + (author ? ' by ' + author : ''), color: CORD.sun }, facts: [['project', clean(t.ref.split('!')[0])]],
      url: t.url || null, ship: gl ? 'rev:' + (todo ?? (t.url || t.ref)) : null, board: null, words: 'open review relecture ouvert ' + short(t.ref.split('!')[0]),
    });
  }
  if (bots.length) {
    open.push({
      key: 'bots', group: 'review', ref: '', title: plural(bots.length, 'review') + ' asked by bots', right: [],
      say: { text: 'no one is waiting for these', color: INK.mut }, facts: [], url: null, ship: null, board: null, words: 'open review bot ouvert',
    });
  }
  items.push(...open);

  r.resume.forEach((x) => {
    const name = clean(x.title);
    const live = x.live ? src.col.sessions.find((s) => clean(s.title) === name) : undefined;
    const id = live?.id ?? src.col.resume.find((e) => clean(e.title) === name)?.id ?? r.sessions.find((s) => clean(s.title) === name)?.id ?? null;
    const state = live?.state;
    const mark: Seg | null = state === 'needs-you' ? { text: 'waits for you', color: CORD.sun } : state === 'failed' || state === 'stuck' ? { text: state, color: CORD.red }
      : state === 'working' ? { text: 'working', color: CORD.sky } : null;
    const did = id ? r.sessions.find((s) => s.id === id) : undefined;
    // the state is said under the title already, and a merge request the reason names is not listed again
    const why = clean(x.why);
    const reasons = why.split(' · ').filter((t) => t !== 'still open' && t !== state);
    const facts: Array<[string, string]> = reasons.map((t, i) => (t.startsWith('next: ') ? ['next', t.slice(6)] : [i ? '' : 'left', t]));
    const mrs = id ? [...r.merged.filter((m) => m.session === id).map((m) => [bang(m.ref), ' merged' + (m.at === null ? '' : ' ' + hhmm(m.at))]), ...r.opened.filter((m) => m.session === id && !merged.has(m.key)).map((m) => [bang(m.ref), ' opened'])]
      .filter(([ref]) => !why.includes(ref + ' ')).map(([ref, did]) => ref + did) : [];
    if (did) facts.push(['today', fmtSpan(did.activeMs) + ' of work' + (did.costUsd === null ? '' : ', ' + money(did.costUsd))]);
    mrs.forEach((t, i) => facts.push([i ? '' : 'merge requests', t]));
    let key = 'next:' + (id ?? name);
    while (items.some((i) => i.key === key)) key += '+';
    items.push({
      key, group: 'resume', ref: '', title: name, right: mark ? [mark] : [], say: mark ?? { text: x.live ? 'still open' : 'ended with work left', color: INK.mut },
      facts, url: null, ship: null, board: inBoard(id), words: 'tomorrow resume demain reprendre',
    });
  });
  return { items, bots };
}

/** Every session that did anything today, whether the recap or only the timeline knows it. */
function sessionsOf(src: Source, r: Recap | null, lanes: DayLane[]): DaySession[] {
  const ids = [...new Set([...(r?.sessions ?? []).map((s) => s.id), ...lanes.map((l) => l.id)])];
  return ids.map((id) => {
    const s = r?.sessions.find((x) => x.id === id);
    const lane = lanes.find((l) => l.id === id);
    const state = src.col.sessions.find((x) => x.id === id)?.state;
    const merged = (r?.merged ?? []).filter((m) => m.session === id);
    const marks: DaySession['marks'] = [];
    if (state === 'needs-you') marks.push({ text: 'waits for you', color: CORD.sun });
    if (state === 'failed' || state === 'stuck') marks.push({ text: state, color: CORD.red });
    for (const m of merged) marks.push({ text: '!' + m.ref.split('!')[1] + ' merged' + (m.at === null ? '' : ' ' + hhmm(m.at)), color: INK.mut, mr: true });
    for (const m of r?.opened ?? []) if (m.session === id && !merged.some((x) => x.key === m.key)) marks.push({ text: '!' + m.ref.split('!')[1] + ' opened', color: INK.mut, mr: true });
    if (lane?.endedAt != null) marks.push({ text: 'ended ' + hhmm(lane.endedAt), color: INK.dim });
    else if (s?.ended) marks.push({ text: 'ended', color: INK.dim });
    if (s && s.waitedMs >= 60_000) marks.push({ text: 'waited ' + fmtSpan(s.waitedMs), color: INK.mut });
    return {
      id,
      name: clean(s?.title ?? lane?.name ?? id.slice(0, 8)),
      cost: s && s.costUsd !== null ? money(s.costUsd) : null,
      work: s ? fmtSpan(s.activeMs) : null,
      marks,
      board: src.col.sessions.some((x) => x.id === id) || src.col.resume.some((e) => e.id === id),
    };
  });
}

function model(src: Source): DayModel {
  const tl = src.timeline();
  const recap = src.recap();
  const byId = new Map(src.col.sessions.map((s) => [s.id, s] as const));
  const sessions = new Map((recap?.sessions ?? []).map((s) => [s.id, s] as const));
  const lanes: DayLane[] = (tl?.lanes ?? []).map((l) => {
    const s = byId.get(l.id);
    const r = sessions.get(l.id);
    const endedAt = l.endedAt ?? null;
    return {
      id: l.id,
      name: clean(l.label),
      color: s && endedAt === null ? CORD.sky : CORD.sand,
      endedAt,
      ships: shipSpans(tl!.ships ?? [], tl!.events.filter((e) => e.session === l.id), l.id, src.now),
      mrs: tl!.mrs.filter((m) => m.session === l.id),
      work: r ? fmtSpan(r.activeMs) : null,
      waited: r && r.waitedMs >= 60_000 ? fmtSpan(r.waitedMs) : null,
    };
  });
  const projects = [...new Set((tl?.master ?? []).map((p) => p.project))];
  const { items, bots } = recap ? itemsOf(src, recap) : { items: [], bots: [] };
  return {
    now: src.now,
    time: tl ? { events: tl.events, mrs: tl.mrs, master: tl.master, dayStart: tl.dayStart } : null,
    lanes,
    masters: projects.map((p) => ({ key: 'master:' + p, name: clean(short(p)), project: p, list: tl!.master.filter((x) => x.project === p) })),
    recap: recap ? { activeMs: recap.activeMs, waitedMs: recap.sessions.reduce((a, s) => a + s.waitedMs, 0), costUsd: recap.costUsd } : null,
    items,
    bots,
    sessions: sessionsOf(src, recap, lanes),
    gitlab: !!src.gl,
  };
}

/* ---------- the timeline ---------- */

const STEPS = [5, 10, 15, 30, 60, 120, 240].map((m) => m * 60_000);

/** Hour marks of the window, on the local clock, far enough apart to be read. */
function ticks(win: { start: number; end: number }, barW: number): Array<{ t: number; label: string }> {
  const per = (win.end - win.start) / barW;
  const step = STEPS.find((s) => s / per >= 8) ?? STEPS[STEPS.length - 1];
  const base = dayStart(win.start);
  const out: Array<{ t: number; label: string }> = [];
  for (let t = base + Math.ceil((win.start - base) / step) * step; t <= win.end; t += step) {
    const d = new Date(t);
    out.push({ t, label: step >= 3600_000 && d.getMinutes() === 0 ? String(d.getHours()) : hhmm(t) });
  }
  return out;
}

const PIPE_COLOR: Record<string, string> = { '✓': CORD.lime, '✗': CORD.red, '‖': CORD.sun, '●': CORD.sky };

interface Geo { x0: number; barW: number; win: { start: number; end: number } }

/** One lane on row `y`: working, waited for you, failed, on its way out, and where its merge requests joined the train or merged. */
function drawLane(cv: Canvas, m: DayModel, l: DayLane, g: Geo, y: number): void {
  laneCells(m.time!.events, l.id, g.win, g.barW, m.now, l.ships).forEach((c, i) => {
    const put = (ch: string, fg: string) => cv.text(g.x0 + i, y, ch, fg);
    // not the full block: rows of bars must not run into each other
    if (c.g === '▓') put('▆', l.color);
    else if (c.g === '▒' || c.g === '✋') put('▒', INK.ink);
    else if (c.g === '!') put('✗', CORD.red);
    else if (c.g === '▞') put('━', l.color);
  });
  const per = (g.win.end - g.win.start) / g.barW;
  const mark = (t: number | null, ch: string, fg: string) => {
    if (t !== null && t >= g.win.start && t < g.win.end) cv.text(g.x0 + Math.floor((t - g.win.start) / per), y, ch, fg, { bold: true });
  };
  for (const mr of l.mrs) {
    mark(mr.trainAt, '⇡', CORD.sun);
    mark(mr.mergedAt, '◆', INK.ink);
  }
}

interface Mean { mark: string; color: string; word: string; brief: string }

/** What this window draws, and only that. */
function meanings(m: DayModel, g: Geo): Mean[] {
  const seen = new Set<string>();
  for (const l of m.lanes) for (const c of laneCells(m.time!.events, l.id, g.win, g.barW, m.now, l.ships)) seen.add(c.g);
  const pipes = new Set<string>();
  for (const p of m.masters) for (const c of pipeCells(p.list, g.win, g.barW)) pipes.add(c.g);
  const has = (at: (x: TlMr) => number | null) => m.lanes.some((l) => l.mrs.some((x) => at(x) !== null && at(x)! >= g.win.start && at(x)! < g.win.end));
  const all: Array<[boolean, string, string, string, string]> = [
    [seen.has('▓') && m.lanes.some((l) => l.color === CORD.sky), '▆', CORD.sky, 'open session', 'open'],
    [seen.has('▓') && m.lanes.some((l) => l.color === CORD.sand), '▆', CORD.sand, 'ended session', 'ended'],
    [seen.has('▒') || seen.has('✋'), '▒', INK.ink, 'waited for you', 'wait'],
    [seen.has('▞'), '━', INK.mut, 'on CI or review', 'ship'],
    [has((x) => x.mergedAt), '◆', INK.ink, 'merged', 'merged'],
    [has((x) => x.trainAt), '⇡', CORD.sun, 'train', 'train'],
    [seen.has('!'), '✗', CORD.red, 'failed', 'failed'],
    [pipes.has('✓'), '✓', CORD.lime, 'master passed', 'ok'],
    [pipes.has('✗') && !seen.has('!'), '✗', CORD.red, 'failed', 'failed'],
    [pipes.has('‖'), '‖', CORD.sun, 'master waits on a manual job', 'manual'],
    [pipes.has('●'), '●', CORD.sky, 'master running', 'run'],
  ];
  return all.filter((x) => x[0]).map(([, mark, color, word, brief]) => ({ mark, color, word, brief }));
}

/** The legend under the chart, in its `w` columns: long words if they fit, else short ones, as many as there is room for. */
function legend(cv: Canvas, list: Mean[], x: number, y: number, w: number): void {
  const long = list.reduce((n, k) => n + strWidth(k.mark + ' ' + k.word) + 2, -2) <= w;
  const gap = long ? 2 : 1;
  let at = x;
  for (const k of list) {
    const word = long ? k.word : k.brief;
    if (at + strWidth(k.mark) + 1 + strWidth(word) > x + w) break;
    at = cv.text(at, y, k.mark, k.color) + 1;
    at = cv.text(at, y, word, INK.dim) + gap;
  }
}

const windowOf = (m: DayModel, s: DayState) => timeWindow(m.time ?? { events: [], mrs: [], master: [], dayStart: dayStart(m.now) }, s.zoom, m.now, s.endAt);

/** A line of the timeline block; a key makes it selectable. */
interface TlRow { key: string | null; paint: (cv: Canvas, y: number, on: boolean) => void }

/** The heading line and the rows under it: a session each with what it did, its time, its cost and when it worked; then the default branches. */
function timelineRows(m: DayModel, s: DayState, w: number): { axis: (cv: Canvas, y: number) => void; rows: TlRow[]; key: (cv: Canvas, y: number) => void } {
  const nameW = w >= 200 ? 44 : w >= 130 ? 34 : w >= 100 ? 24 : 22;
  const cap = w >= 200 ? 40 : w >= 130 ? 24 : w >= 100 ? 18 : 0;
  const didW = Math.min(cap, Math.max(0, ...m.sessions.map((x) => strWidth(x.marks.map((k) => k.text).join(', ')))));
  const didX = nameW + 3;
  // time (7) then cost (8), each right aligned
  const workEnd = didX + (didW ? didW + 2 : 0) + 6;
  const costEnd = workEnd + 8;
  const x0 = costEnd + 3;
  const barW = Math.max(8, w - 1 - x0);
  const g: Geo = { x0, barW, win: windowOf(m, s) };
  const xOf = (t: number) => x0 + Math.floor(((t - g.win.start) / (g.win.end - g.win.start)) * barW);
  const nowX = m.time && m.now >= g.win.start && m.now <= g.win.end ? Math.min(x0 + barW, xOf(m.now)) : null;
  const nowLine = (cv: Canvas, y: number) => { if (nowX !== null) cv.text(nowX, y, '│', INK.mut); };

  const axis = (cv: Canvas, y: number): void => {
    cv.text(1, y, 'Sessions today', INK.ink, { bold: true, max: nameW });
    if (didW) cv.text(didX, y, 'what it did', INK.dim, { max: didW });
    cv.right(workEnd, y, 'worked', INK.dim);
    cv.right(costEnd, y, 'cost', INK.dim);
    if (!m.time) { cv.text(x0, y, 'Timeline not read yet.', INK.mut, { max: barW }); return; }
    let free = x0;
    for (const tick of ticks(g.win, barW)) {
      const x = xOf(tick.t);
      const after = x + strWidth(tick.label);
      if (x < free || after > x0 + barW || (nowX !== null && after >= nowX - 3 && x <= nowX + 1)) continue;
      cv.text(x, y, tick.label, INK.dim);
      free = after + 1;
    }
    if (nowX !== null) cv.text(Math.min(nowX - 1, x0 + barW - 2), y, 'now', INK.ink);
  };

  const rows: TlRow[] = [];
  for (const x of m.sessions) {
    const lane = m.lanes.find((l) => l.id === x.id);
    const shown: DaySession['marks'] = [];
    let used = 0;
    for (const k of x.marks) {
      const n = strWidth(k.text) + (shown.length ? 2 : 0);
      if (used + n > didW) break;
      shown.push(k);
      used += n;
    }
    rows.push({
      key: 'ses:' + x.id,
      paint: (cv, y, on) => {
        cv.text(1, y, x.name, lane && lane.endedAt !== null ? INK.mut : INK.ink, { bold: on, max: nameW });
        let at = didX;
        shown.forEach((k, i) => { if (i) at = cv.text(at, y, ', ', INK.dim); at = cv.text(at, y, k.text, k.color); });
        cv.right(workEnd, y, x.work ?? '-', INK.mut);
        cv.right(costEnd, y, x.cost ?? '-', x.cost ? INK.ink : INK.dim);
        if (lane && m.time) drawLane(cv, m, lane, g, y);
        nowLine(cv, y);
      },
    });
    // a merge request the column has no room for gets the row under its session
    const under = x.marks.filter((k) => k.mr && !shown.includes(k));
    if (under.length) rows.push({ key: null, paint: (cv, y) => { cv.text(3, y, '└ ' + under.map((k) => k.text).join(', '), INK.dim, { max: x0 - 4 }); nowLine(cv, y); } });
  }
  if (!m.sessions.length) rows.push({ key: null, paint: (cv, y) => cv.text(1, y, m.recap || m.time ? 'No session has worked yet today.' : 'Sessions not read yet.', INK.mut, { max: w - 2 }) });
  for (const p of m.masters) {
    rows.push({
      key: p.key,
      paint: (cv, y, on) => {
        cv.text(1, y, 'master · ' + p.name, INK.mut, { bold: on, max: nameW });
        if (didW) cv.text(didX, y, plural(p.list.length, 'pipeline'), INK.dim, { max: didW });
        pipeCells(p.list, g.win, g.barW).forEach((c, k) => { if (c.g !== ' ') cv.text(x0 + k, y, c.g, PIPE_COLOR[c.g] ?? INK.dim); });
        nowLine(cv, y);
      },
    });
  }
  return { axis, rows, key: (cv, y) => { if (m.time) legend(cv, meanings(m, g), x0, y, barW); } };
}

/* ---------- the columns ---------- */

const projectOf = (i: DayItem): string => short(i.facts.find(([l]) => l === 'project')?.[1] ?? '');

/** The lines of one list, one project after the other, in the order each project first shows. */
function byProject(items: DayItem[]): Array<[string, DayItem[]]> {
  const out = new Map<string, DayItem[]>();
  for (const i of items) out.set(projectOf(i), [...(out.get(projectOf(i)) ?? []), i]);
  return [...out];
}

/** The lists of the three columns, as they are drawn: shipped and opened; yours that wait, what is asked of you, what is on its way; tomorrow. */
function lists(m: DayModel): { shipped: DayItem[]; opened: DayItem[]; mine: DayItem[]; asked: DayItem[]; way: DayItem[]; resume: DayItem[]; bots: DayItem | undefined } {
  const of = (g: Group) => m.items.filter((i) => i.group === g);
  const flat = (items: DayItem[]) => byProject(items).flatMap(([, list]) => list);
  const review = of('review');
  return {
    shipped: flat(of('shipped')), opened: flat(of('opened')),
    mine: flat(review.filter((i) => i.key.startsWith('mr:'))), asked: flat(review.filter((i) => i.key.startsWith('rev:'))),
    way: of('way'), resume: of('resume'), bots: review.find((i) => i.key === 'bots'),
  };
}

/** The keys of each column, top to bottom. */
function columnKeys(m: DayModel, s: DayState): string[][] {
  const l = lists(m);
  const keys = (items: DayItem[]) => items.map((i) => i.key);
  const bots = l.bots ? [l.bots.key, ...(s.unfolded ? m.bots.map((b) => b.key) : [])] : [];
  return [keys([...l.shipped, ...l.opened]), [...keys([...l.mine, ...l.asked]), ...bots, ...keys(l.way)], keys(l.resume)];
}

function columnRows(m: DayModel, s: DayState, colW: number): Row[][] {
  const l = lists(m);
  const refW = (items: DayItem[], extra: string[] = []) => Math.max(4, ...items.map((i) => strWidth(i.ref)), ...extra.map((t) => strWidth(t))) + 2;
  const left = refW([...l.shipped, ...l.opened]);
  const mid = refW([...l.mine, ...l.asked, ...l.way], s.unfolded ? m.bots.map((b) => b.ref) : []);
  const line = (i: DayItem, idW: number): Row => ({
    key: i.key,
    segs: [...(idW ? [{ text: i.ref, color: INK.mut, w: idW }] : []), { text: i.title, color: i.key === 'bots' ? INK.mut : INK.ink }],
    ...(i.right.length ? { right: i.right } : {}),
  });
  const projects = (items: DayItem[], idW: number): Row[] => byProject(items).flatMap(([name, list]): Row[] => [...(name ? [row(name, INK.dim)] : []), ...list.map((i) => line(i, idW))]);
  const none = (empty: string): Row => row(m.recap ? empty : 'not read yet', INK.dim);
  const block = (name: string, items: DayItem[], idW: number): Row[] => (items.length ? [row(), heading(name + ' ' + items.length, colW), ...projects(items, idW)] : []);
  const asked = l.asked.length + m.bots.length;
  const middle = [
    ...block('Yours, waiting', l.mine, mid),
    ...(asked ? [row(), heading('Asked of you ' + asked, colW), ...projects(l.asked, mid), ...(l.bots ? [line(l.bots, mid)] : []),
      ...(s.unfolded ? m.bots.map((b): Row => ({ key: b.key, segs: [{ text: b.ref, color: INK.mut, w: mid }, { text: b.title, color: INK.mut }], right: [{ text: b.author, color: INK.dim }] })) : [])] : []),
    ...block('Waiting to ship', l.way, mid),
  ].slice(1);
  return [
    [
      heading(l.shipped.length ? 'Shipped ' + l.shipped.length : 'Shipped', colW), ...(l.shipped.length ? projects(l.shipped, left) : [none('nothing merged or released')]),
      ...block('Opened', l.opened, left),
    ],
    middle.length ? middle : [heading('Waiting for review', colW), none('nothing waits')],
    [
      heading(l.resume.length ? 'For tomorrow ' + l.resume.length : 'For tomorrow', colW),
      // why it is left stands after the name, as far as there is room
      ...(l.resume.length ? l.resume.map((i): Row => {
        const why = i.facts.find(([k]) => k === 'next') ?? i.facts.find(([k]) => k === 'left');
        const out = line(i, 0);
        if (why && colW - strWidth(i.title) - i.right.reduce((n, k) => n + strWidth(k.text) + 2, 0) >= 14) {
          out.segs[0].w = strWidth(i.title) + 2;
          out.segs.push({ text: (why[0] === 'next' ? 'next: ' : '') + why[1], color: INK.dim });
        }
        return out;
      }) : [none('nothing left open')]),
    ],
  ];
}

/* ---------- the bottom line ---------- */

/** The selected row whole: its title, then what it needs or did, then the rest. */
function saidOf(m: DayModel, sel: string | null): Seg[] {
  const item = m.items.find((i) => i.key === sel);
  if (item) {
    const facts = item.facts.map(([label, text]) => (label === 'next' ? 'next: ' + text : ['project', 'review', 'left', ''].includes(label) ? text : label + ' ' + text));
    return [{ text: (item.ref.startsWith('!') ? item.ref + ' ' : '') + item.title, color: INK.ink }, item.say, ...facts.map((text) => ({ text, color: INK.mut }))];
  }
  const bot = m.bots.find((b) => b.key === sel);
  if (bot) return [{ text: bot.ref + ' ' + bot.title, color: INK.ink }, { text: 'asked of you by ' + bot.author, color: INK.mut }];
  const session = m.sessions.find((x) => 'ses:' + x.id === sel);
  if (session) {
    const facts = [session.cost ?? 'no cost today', ...(session.work ? [session.work + ' of work'] : [])];
    return [{ text: session.name, color: INK.ink }, ...facts.map((text) => ({ text, color: INK.mut })), ...session.marks];
  }
  const master = m.masters.find((p) => p.key === sel);
  if (!master) return [];
  const by = new Map<string, number>();
  for (const p of master.list) by.set(clean(p.status), (by.get(clean(p.status)) ?? 0) + 1);
  const last = Math.max(...master.list.map((p) => p.at));
  return [{ text: 'master · ' + master.name, color: INK.ink }, { text: plural(master.list.length, 'pipeline') + ' today: ' + [...by].map(([k, n]) => n + ' ' + k).join(', '), color: INK.mut }, { text: 'last at ' + hhmm(last), color: INK.mut }];
}

/** Those pieces as lines of `w`, "·" between two, each word in its piece's colour; past `max` lines the last one is cut. */
function flow(parts: Seg[], w: number, max: number): Seg[][] {
  const words = parts.flatMap((p, i) => [...(i ? [{ text: '·', color: INK.dim }] : []), ...p.text.split(' ').filter(Boolean).map((text) => ({ text, color: p.color }))]);
  const lines: Seg[][] = [];
  let used = 0;
  for (let i = 0; i < words.length; i++) {
    const n = strWidth(words[i].text);
    if (!lines.length || used + 1 + n > w) {
      if (lines.length === max) {
        const last = lines[max - 1].at(-1)!;
        last.text = clipW(last.text + ' ' + words.slice(i).map((x) => x.text).join(' '), w - used + strWidth(last.text));
        break;
      }
      lines.push([]);
      used = -1;
    }
    lines.at(-1)!.push({ text: clipW(words[i].text, w), color: words[i].color });
    used += 1 + Math.min(n, w);
  }
  return lines;
}

/* ---------- the page ---------- */

const allKeys = (m: DayModel, s: DayState): string[] => [...m.sessions.map((x) => 'ses:' + x.id), ...m.masters.map((p) => p.key), ...columnKeys(m, s).flat()];

/** The selection that exists: the one held, else whatever now stands where it stood. At first: the first thing shipped. */
function settle(m: DayModel, s: DayState): DayState {
  const keys = allKeys(m, s);
  const cols = columnKeys(m, s);
  const wanted = s.sel ?? cols.flat()[0] ?? null;
  const i = wanted ? keys.indexOf(wanted) : -1;
  const at = i >= 0 ? i : Math.max(0, Math.min(s.sel ? s.at : 0, keys.length - 1));
  const sel = keys[at] ?? null;
  const col = cols.findIndex((c) => c.includes(sel ?? ''));
  return s.sel === sel && s.at === at && (col < 0 || col === s.col) ? s : { ...s, sel, at, col: col < 0 ? s.col : col };
}

/** What enter does on a line: Ship while Ship still knows it, else GitLab, else its session on the Board. */
function enterOf(m: DayModel, s: DayState): { does: string; act: Act } | null {
  const sel = s.sel;
  const item = m.items.find((i) => i.key === sel);
  const bot = m.bots.find((b) => b.key === sel);
  const session = m.sessions.find((x) => 'ses:' + x.id === sel);
  const master = m.masters.find((p) => p.key === sel);
  if (bot) return { does: 'open in GitLab', act: urlAct('open', bot.url, bot.ref) };
  if (session) return { does: 'go to session', act: session.board ? { t: 'go', view: 'board', open: session.id } : flash('that session is gone: nothing to go to') };
  if (master) return { does: 'open in Ship', act: m.gitlab ? { t: 'go', view: 'ship', open: 'project:' + master.project } : flash('GitLab is not read: nothing to open') };
  if (!item) return null;
  if (item.ship) return { does: 'open in Ship', act: { t: 'go', view: 'ship', open: item.ship } };
  if (item.url) return { does: 'open in GitLab', act: urlAct('open', item.url, item.ref || item.title) };
  if (item.board) return { does: 'go to session', act: { t: 'go', view: 'board', open: item.board } };
  return { does: 'open', act: flash('nothing to open for this line') };
}

const linkOf = (m: DayModel, sel: string | null): { url: string; label: string } | null => {
  const x = m.items.find((i) => i.key === sel) ?? m.bots.find((b) => b.key === sel);
  return x?.url ? { url: x.url, label: x.ref || x.title } : null;
};

function hintsFor(m: DayModel, s: DayState): Array<[string, string]> {
  const inColumn = columnKeys(m, s).some((c) => c.includes(s.sel ?? ''));
  const out: Array<[string, string]> = [['↑↓', 'move']];
  if (inColumn) out.push(['←→', s.stacked ? 'next list' : 'column']);
  const enter = enterOf(m, s);
  if (s.sel === 'bots') out.push(['enter', s.unfolded ? 'fold them' : 'show them']);
  else if (enter) out.push(['enter', enter.does]);
  if (linkOf(m, s.sel) && enter?.does !== 'open in GitLab') out.push(['o', 'open in GitLab']);
  if (!inColumn) out.push(['+ −', 'zoom'], ...(s.zoom !== 'day' ? [['h l', 'move in time']] as Array<[string, string]> : []));
  out.push(['y', 'copy for stand-up']);
  return out;
}

function headline(cv: Canvas, m: DayModel, s: DayState): void {
  const d = new Date(m.now);
  const r = m.recap;
  const waited = !r || r.waitedMs < 60_000 ? []
    : ['you kept them waiting ' + (r.waitedMs < 3600_000 ? plural(Math.round(r.waitedMs / 60_000), 'minute') : fmtSpan(r.waitedMs))];
  const parts = !r ? ['Recap not read yet.'] : [
    m.items.filter((i) => i.group === 'shipped').length + ' shipped',
    plural(m.sessions.length, 'session'),
    r.activeMs > 0 ? fmtSpan(r.activeMs) + ' of work' : 'no work yet',
    r.costUsd === null ? 'cost not read' : money(r.costUsd),
    ...waited,
  ];
  const win = windowOf(m, s);
  const range = s.zoom === 'day' ? '' : s.zoom + ' window, ' + hhmm(win.start) + ' to ' + hhmm(win.end);
  if (range) cv.right(cv.w - 1, 0, range, INK.mut);
  const x = cv.text(1, 0, WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()], INK.ink, { bold: true });
  cv.text(x, 0, ' · ' + parts.join(' · '), INK.mut, { max: Math.max(0, cv.w - x - 1 - (range ? strWidth(range) + 2 : 0)) });
}

/** The fewest rows the lists keep before the timeline has to scroll. */
const LISTS_MIN = 12;

function draw(m: DayModel, s0: DayState, w: number, h: number): Drawn<DayState> {
  const cv = new Canvas(w, h);
  // three columns while each has 40 cells and more
  const colW = Math.floor((w - 11) / 3);
  const stacked = colW < 40;
  const s: DayState = { ...settle(m, s0), stacked };
  const hits: Hit[] = [];
  const pick = (cvs: Canvas, y: number) => { cvs.fill(0, y, w, 1, INK.hi); cvs.text(0, y, '▌', INK.ink); };

  // the bottom line first: the rest has what it leaves, two rows at least so that moving does not shift the lists
  const said = flow(saidOf(m, s.sel), w - 2, 3);
  const foot = Math.max(2, said.length);
  said.forEach((line, i) => { let x = 1; for (const k of line) x = cv.text(x, h - foot + i, k.text, k.color) + 1; });

  headline(cv, m, s);
  const columns = columnRows(m, s, stacked ? w - 3 : colW);
  const oneList = stacked ? columns.flatMap((c, i) => (i ? [row(), ...c] : c)) : [];
  const need = stacked ? oneList.length : Math.max(...columns.map((c) => c.length));

  const tl = timelineRows(m, s, w);
  // air under the headline and a legend under the chart, when the window has the rows for them
  const air = h >= 40 ? 1 : 0;
  const head = 1 + air;
  tl.axis(cv, head);
  const room = Math.max(1, h - head - 2 - Math.min(need, LISTS_MIN) - foot - air);
  const at = tl.rows.findIndex((x) => x.key !== null && x.key === s.sel);
  const cut = tl.rows.length > room;
  const view = cut ? Math.max(1, room - 1) : tl.rows.length;
  const off = cut && at >= 0 ? Math.max(0, Math.min(at - Math.floor(view / 2), tl.rows.length - view)) : 0;
  tl.rows.slice(off, off + view).forEach((x, i) => {
    const y = head + 1 + i;
    const on = x.key !== null && x.key === s.sel;
    if (on) pick(cv, y);
    x.paint(cv, y, on);
    if (x.key) hits.push({ x: 0, y, w, h: 1, id: x.key });
  });
  let y = head + 1 + view;
  if (cut) cv.text(1, y++, '+' + (tl.rows.filter((x) => x.key).length - tl.rows.slice(off, off + view).filter((x) => x.key).length) + ' more', INK.dim);
  if (air) tl.key(cv, y++);
  y++;

  const listH = Math.max(1, h - y - foot - 1);
  if (stacked) hits.push(...drawRows(cv, oneList, { x: 2, y, w: w - 3, h: listH }, s.sel, true));
  else {
    columns.forEach((c, i) => {
      const x = 2 + i * (colW + 4);
      if (i) for (let k = 0; k < Math.min(listH, need); k++) cv.text(x - 3, y + k, '│', INK.line);
      // the last one takes what the division left over
      hits.push(...drawRows(cv, c, { x, y, w: i === 2 ? w - 1 - x : colW, h: listH }, s.sel, true));
    });
  }
  return { cv, state: s, hits, hints: hintsFor(m, s) };
}

/* ---------- keys ---------- */

const COPY = { t: 'do', action: { t: 'copy-recap' } } as const;

const zoomed = (s: DayState, d: 1 | -1): DayState => {
  const z = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(s.zoom) + d))];
  return z === s.zoom ? s : { ...s, zoom: z, endAt: null };
};

const select = (m: DayModel, s: DayState, sel: string): DayState => settle(m, { ...s, sel });

/** ↑ and ↓ walk the timeline, then go on into the column last used; stacked, the three lists are one. */
function vertical(m: DayModel, s: DayState, d: number): DayState {
  const top = [...m.sessions.map((x) => 'ses:' + x.id), ...m.masters.map((p) => p.key)];
  const cols = columnKeys(m, s);
  const col = cols[s.col]?.length ? s.col : cols.findIndex((c) => c.length);
  const list = s.stacked ? cols.flat() : cols[col] ?? [];
  const inTop = top.includes(s.sel ?? '');
  const line = [...top, ...list];
  const i = line.indexOf(s.sel ?? '');
  if (i < 0) return s;
  let next = Math.max(0, Math.min(line.length - 1, i + d));
  // a long step stops at the border between the two, so that a page down does not fly past it
  if (Math.abs(d) > 1 && inTop !== next < top.length) next = inTop ? Math.min(line.length - 1, top.length) : Math.max(0, top.length - 1);
  return select(m, { ...s, col: Math.max(0, col) }, line[next]);
}

/** ← and → go to the same height in the column beside, past an empty one. In the timeline they move a zoomed window. */
function sideways(m: DayModel, s: DayState, d: 1 | -1): Step<DayState> {
  const cols = columnKeys(m, s);
  const from = cols.findIndex((c) => c.includes(s.sel ?? ''));
  if (from < 0) return s.zoom === 'day' ? { state: s } : pan(m, s, d);
  const row = cols[from].indexOf(s.sel!);
  for (let i = from + d; i >= 0 && i < cols.length; i += d) {
    if (cols[i].length) return { state: select(m, s, cols[i][Math.min(row, cols[i].length - 1)]) };
  }
  return { state: s };
}

function pan(m: DayModel, s: DayState, d: -1 | 1): Step<DayState> {
  if (s.zoom === 'day') return { state: s, act: flash('+ zooms in, then h and l move the window') };
  return { state: { ...s, endAt: panEnd(s.zoom, s.endAt, m.now, d) } };
}

function enterKey(m: DayModel, s: DayState): Step<DayState> | null {
  if (s.sel === 'bots') return { state: { ...s, unfolded: !s.unfolded } };
  const enter = enterOf(m, s);
  return enter ? { state: s, act: enter.act } : null;
}

function key(m: DayModel, s0: DayState, k: Key): Step<DayState> | null {
  const s = settle(m, s0);
  const move = (d: number): Step<DayState> => ({ state: vertical(m, s, d) });
  switch (k.t) {
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return move(-10);
    case 'pgdn': return move(10);
    case 'home': return move(-allKeys(m, s).length);
    case 'end': return move(allKeys(m, s).length);
    case 'mouse': return k.kind === 'wheel-up' ? move(-1) : k.kind === 'wheel-down' ? move(1) : null;
    case 'left': return sideways(m, s, -1);
    case 'right': return sideways(m, s, 1);
    case 'enter': return enterKey(m, s);
    // esc folds the bots away again
    case 'esc': return s.unfolded ? { state: select(m, { ...s, unfolded: false }, m.bots.some((b) => b.key === s.sel) ? 'bots' : s.sel!) } : null;
  }
  if (k.t !== 'char') return null;
  if (k.ch === '+' || k.ch === '=') return { state: zoomed(s, 1) };
  if (k.ch === '-' || k.ch === '_' || k.ch === '−') return { state: zoomed(s, -1) };
  switch (k.ch) {
    case 'j': return move(1);
    case 'k': return move(-1);
    case 'h': return pan(m, s, -1);
    case 'l': return pan(m, s, 1);
    case 'y': return { state: s, act: COPY };
    case 'o': {
      const link = linkOf(m, s.sel);
      return { state: s, act: link ? urlAct('open', link.url, link.label) : flash('no link on this line') };
    }
    default: return null;
  }
}

function click(m: DayModel, s0: DayState, id: string): Step<DayState> | null {
  const s = settle(m, s0);
  if (!allKeys(m, s).includes(id)) return null;
  return s.sel === id ? enterKey(m, s) : { state: select(m, s, id) };
}

/** A session id or a line's own id, from another page or a command: select it. */
function open(m: DayModel, s: DayState, id: string): DayState {
  const low = id.toLowerCase();
  const keys = allKeys(m, s);
  const found = keys.find((k) => k === 'ses:' + id) ?? keys.find((k) => k.toLowerCase() === low);
  return found ? select(m, s, found) : s;
}

const WHEN: Record<Group, string> = { shipped: 'shipped today', opened: 'opened today', review: 'waiting for review', way: 'waiting to ship', resume: 'for tomorrow' };

function commands(m: DayModel, s: DayState): Command[] {
  const link = linkOf(m, settle(m, s).sel);
  return [
    { cmd: 'copy-recap', label: 'Copy the day for stand-up', key: 'y', act: COPY },
    ...(link ? [{ cmd: 'open', label: 'Open ' + link.label + ' in GitLab', key: 'o', onSelection: true, act: urlAct('open', link.url, link.label) } satisfies Command] : []),
    ...m.items.map((i): Command => ({
      cmd: 'open', label: (i.ref.startsWith('!') ? i.ref + ' ' : '') + i.title + ', ' + WHEN[i.group], quiet: true, words: i.words,
      act: { t: 'go', view: 'day', open: i.key },
    })),
  ];
}

export const day: View<DayModel, DayState> = {
  id: 'day',
  title: 'Day',
  init: () => ({ sel: null, at: 0, col: 0, zoom: 'day', endAt: null, unfolded: false, stacked: false }),
  model,
  draw,
  key,
  click,
  open,
  commands,
};
