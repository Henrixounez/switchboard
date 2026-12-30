/**
 * What surrounds the five views: the top bar, the bottom line, the overlays (find a command, a question, a line to type, a short
 * list) and which key goes where. Pure: the runner (src/dash/run.ts) hands in the models, performs the actions that come back
 * and writes the lines.
 */
import type { Action, Key } from '../dash/keys.ts';
import { clipW, strWidth } from '../dash/text.ts';
import { Canvas, type Depth } from './canvas.ts';
import { drawFinder, finderClick, finderKey, openFinder, type FinderState } from './finder.ts';
import { CORD, INK, gaugeColor } from './theme.ts';
import { VIEWS, type Act, type Command, type Hit, type View, type ViewId } from './view.ts';

type Do = NonNullable<Action>;

type Overlay =
  | { t: 'find'; st: FinderState }
  | { t: 'ask'; label: string; buf: string; secret: boolean; empty?: boolean; session?: string; asking?: boolean; note?: string; then: (text: string) => Act | null }
  | { t: 'confirm'; text: string; action: Do }
  | { t: 'goto' }
  | { t: 'pick'; title: string; options: Array<{ label: string; note?: string; act: Act }>; at: number; off: number };

export interface ShellState {
  view: ViewId;
  /** Each view's own state, kept while another view shows. */
  states: Record<ViewId, unknown>;
  over: Overlay | null;
  /** Digits typed so far, when a longer session number is still possible. */
  digits: string;
  /** The last call space went to: the next press takes the one after it. */
  called: string | null;
  /** Where the user was before each jump, the last one at the end: backspace goes back there. */
  trail: Array<{ view: ViewId; state: unknown }>;
}

/** The views by id. Their model and state types differ, so the shell holds them as unknown and only passes them back. */
export type Views = Record<ViewId, View<unknown, unknown>>;

/** What the frame around the views shows. */
export interface Bar {
  clock: string;
  /** "1h 40m", "on" (no end), or null when the Mac may sleep. */
  awake: string | null;
  five: { pct: number; note: string } | null;
  week: { pct: number; note: string } | null;
  message: string | null;
  /** The last notification, for a few seconds: a click opens it. */
  toast: { text: string; action: Do } | null;
}

/** What the shell knows of the world when a key comes. */
export interface Env {
  /** What waits for the user, in the order of the Board's cards, each with the view that shows it. */
  calls: Array<{ view: ViewId; id: string }>;
  /** `sb <n>` number to session id. */
  numbers: Map<number, string>;
  /** Commands that belong to no view (quit, the classic look). */
  extra: Command[];
}

export interface ShellStep { st: ShellState; actions: Do[]; flash?: string; quit?: boolean }

export interface Frame {
  lines: string[];
  st: ShellState;
  /** Clickable areas in screen coordinates; the last one that contains the point wins. */
  hits: Hit[];
}

// one line of bar, one line of keys: every other row belongs to the page
const TOP = 1;
const BOTTOM = 1;
export const MIN_COLS = 70;
export const MIN_ROWS = 16;

export function initShell(views: Views, view: ViewId = 'board'): ShellState {
  return { view, states: Object.fromEntries(VIEWS.map((v) => [v, views[v].init()])) as Record<ViewId, unknown>, over: null, digits: '', called: null, trail: [] };
}

/** The places g reaches. The letters avoid what needs shift or option on a French keyboard. */
export const PLACES: ReadonlyArray<{ key: string; label: string; view: ViewId; open?: string; words: string }> = [
  { key: 'b', label: 'Board', view: 'board', words: 'sessions lines home accueil tableau' },
  { key: 's', label: 'Ship', view: 'ship', words: 'gitlab merge requests mr pipelines ci releases deploy' },
  { key: 'd', label: 'Day', view: 'day', words: 'today standup recap journee aujourd hui' },
  { key: 'i', label: 'Insights', view: 'insights', words: 'reports charts stats rapports statistiques' },
  { key: 'k', label: 'Desk', view: 'desk', words: 'tools bureau outils' },
  { key: 'a', label: 'Keep awake', view: 'desk', open: 'keep', words: 'caffeinate coffee sleep don not ne pas dormir veille' },
  { key: 't', label: 'Slack status', view: 'desk', open: 'slack', words: 'statut' },
  { key: 'v', label: 'Services', view: 'desk', open: 'services', words: 'dev server api logs serveur' },
  { key: 'n', label: 'Inbox', view: 'desk', open: 'inbox', words: 'notifications messages boite reception' },
  { key: 'u', label: 'Claude usage', view: 'desk', open: 'usage', words: 'quota limit weekly tokens limite consommation' },
  { key: ',', label: 'Settings', view: 'desk', open: 'settings', words: 'preferences options config reglages parametres' },
];

/** The digit row without shift on a French keyboard. */
const AZERTY: Record<string, string> = { '&': '1', 'é': '2', '"': '3', "'": '4', '(': '5', '§': '6', 'è': '7', '!': '8', 'ç': '9' };

const TRAIL = 20;
const leave = (st: ShellState, to: ShellState): ShellState => (to.view === st.view && to.states[to.view] === st.states[st.view] ? to : { ...to, trail: [...st.trail, { view: st.view, state: st.states[st.view] }].slice(-TRAIL) });

const setState = (st: ShellState, view: ViewId, s: unknown): ShellState => (st.states[view] === s ? st : { ...st, states: { ...st.states, [view]: s } });

/** Every view's commands, and how many of the first ones belong to the view on screen. */
export function allCommands(views: Views, st: ShellState, models: Record<ViewId, unknown>, env: Env): { list: Command[]; here: number } {
  // the shown view first: what is selected there is what the user most likely means
  const order = [st.view, ...VIEWS.filter((v) => v !== st.view)];
  const seen = new Set<string>();
  const list: Command[] = [];
  let here = 0;
  const add = (cs: Command[]): void => {
    for (const c of cs) {
      if (seen.has(c.label)) continue;
      seen.add(c.label);
      list.push(c);
    }
  };
  for (const v of order) {
    // the pages come before what the other views offer: "ship" means the page
    if (v !== st.view && v === order[1]) add(PLACES.map((p): Command => ({ cmd: 'open', label: 'Go to ' + p.label, key: 'g ' + p.key, words: p.words, act: { t: 'go', view: p.view, open: p.open } })));
    const cs = views[v].commands(models[v], st.states[v]);
    // the selection of a view that is not on screen is out of sight: nothing may act on it from here
    add(v === st.view ? cs : cs.filter((c) => !c.onSelection));
    if (v === st.view) here = list.length;
  }
  add(env.extra);
  return { list, here };
}

/* ---------- what an Act does ---------- */

function apply(views: Views, models: Record<ViewId, unknown>, st: ShellState, act: Act | null | undefined): ShellStep {
  if (!act) return { st, actions: [] };
  switch (act.t) {
    case 'do': return { st, actions: [act.action] };
    case 'flash': return { st, actions: [], flash: act.text };
    case 'confirm': return { st: { ...st, over: { t: 'confirm', text: act.text, action: act.action } }, actions: [] };
    case 'ask': {
      const asking = !!(act.asking && act.session);
      const over: Overlay = { t: 'ask', label: act.label, buf: asking ? '' : act.value ?? '', secret: !!act.secret, empty: act.empty, session: act.session, asking, then: act.then };
      return { st: { ...st, over }, actions: asking ? [{ t: 'suggest-name', id: act.session! }] : [] };
    }
    case 'pick': return { st: { ...st, over: { t: 'pick', title: act.title, options: act.options, at: 0, off: 0 } }, actions: [] };
    case 'go': {
      const next = { ...st, view: act.view };
      const there = act.open === undefined ? next : setState(next, act.view, views[act.view].open(models[act.view], st.states[act.view], act.open));
      // a view that changes one of its own switches this way did not take the user anywhere
      return { st: act.view === st.view ? there : leave(st, there), actions: [] };
    }
  }
}

/* ---------- keys ---------- */

export function shellKey(views: Views, models: Record<ViewId, unknown>, st0: ShellState, k: Key, env: Env): ShellStep {
  if (k.t === 'cancel') return { st: st0, actions: [], quit: true };
  if (st0.over) return overlayKey(views, models, st0, st0.over, k, env);
  const digits = st0.digits;
  const st: ShellState = digits ? { ...st0, digits: '' } : st0;
  const view = views[st.view];
  const mine = (): ShellStep => {
    const r = view.key(models[st.view], st.states[st.view], k);
    return r ? apply(views, models, setState(st, st.view, r.state), r.act) : { st, actions: [] };
  };
  if (view.typing?.(st.states[st.view])) return mine();
  if (k.t === 'find' || (k.t === 'char' && k.ch === '?')) return { st: { ...st, over: { t: 'find', st: openFinder() } }, actions: [] };
  if (k.t === 'tab' || k.t === 'btab') {
    const i = VIEWS.indexOf(st.view) + (k.t === 'tab' ? 1 : -1);
    return { st: leave(st, { ...st, view: VIEWS[(i + VIEWS.length) % VIEWS.length] }), actions: [] };
  }
  if (k.t === 'backspace' && st.trail.length) {
    const was = st.trail[st.trail.length - 1];
    return { st: { ...setState({ ...st, view: was.view }, was.view, was.state), trail: st.trail.slice(0, -1) }, actions: [] };
  }
  if (k.t === 'char') {
    if (k.ch === 'q') return { st, actions: [], quit: true };
    if (k.ch === 'g') return { st: { ...st, over: { t: 'goto' } }, actions: [] };
    if (k.ch === ' ') return nextCall(views, models, st, env);
    const n = AZERTY[k.ch] ?? k.ch;
    if (/^\d$/.test(n) && (digits || n !== '0')) return digit(st, digits + n, env);
  }
  return mine();
}

function nextCall(views: Views, models: Record<ViewId, unknown>, st: ShellState, env: Env): ShellStep {
  if (!env.calls.length) return { st, actions: [], flash: 'nothing waits for you' };
  const next = env.calls[(env.calls.findIndex((c) => c.view + ' ' + c.id === st.called) + 1) % env.calls.length];
  const r = apply(views, models, st, { t: 'go', view: next.view, open: next.id });
  return { ...r, st: { ...r.st, called: next.view + ' ' + next.id } };
}

function digit(st: ShellState, buf: string, env: Env): ShellStep {
  const n = Number(buf);
  // 1 waits a moment when a session 10 to 19 exists; the runner calls commitDigits when no other digit follows
  if ([...env.numbers.keys()].some((x) => x >= n * 10 && x < n * 10 + 10)) return { st: { ...st, digits: buf }, actions: [] };
  return commitDigits({ ...st, digits: buf }, env);
}

export function commitDigits(st: ShellState, env: Env): ShellStep {
  const id = env.numbers.get(Number(st.digits));
  const done = { ...st, digits: '' };
  return id ? { st: done, actions: [{ t: 'focus', id }] } : { st: done, actions: [], flash: 'no session ' + st.digits };
}

const chars = (s: string): string[] => [...s];

function overlayKey(views: Views, models: Record<ViewId, unknown>, st: ShellState, over: Overlay, k: Key, env: Env): ShellStep {
  const closed: ShellState = { ...st, over: null };
  const stay = (o: Overlay): ShellStep => ({ st: { ...st, over: o }, actions: [] });
  switch (over.t) {
    case 'find': {
      if (k.t === 'find') return { st: closed, actions: [] };
      const { list, here } = allCommands(views, st, models, env);
      const r = finderKey(list, over.st, k, here);
      return r.state ? stay({ t: 'find', st: r.state }) : apply(views, models, closed, r.act);
    }
    case 'confirm':
      // only y: enter repeats easily, and what is asked here cannot be undone
      return k.t === 'char' && (k.ch === 'y' || k.ch === 'Y') ? { st: closed, actions: [over.action] } : k.t === 'mouse' ? { st, actions: [] } : { st: closed, actions: [], flash: 'nothing done' };
    case 'goto': {
      const p = k.t === 'char' ? PLACES.find((x) => x.key === k.ch.toLowerCase()) : undefined;
      const r = p && apply(views, models, closed, { t: 'go', view: p.view, open: p.open });
      // from one tool of the Desk to another is a jump too
      return r ? { ...r, st: p.view === st.view ? leave(closed, r.st) : r.st } : k.t === 'mouse' ? { st, actions: [] } : { st: closed, actions: [] };
    }
    case 'ask': {
      // typing over a wait drops it: the answer no longer lands on what the user wrote
      const type = (buf: string): ShellStep => stay({ ...over, buf, asking: false, note: undefined });
      if (k.t === 'esc') return { st: closed, actions: [] };
      if (k.t === 'tab' && over.session && !over.asking) return { st: { ...st, over: { ...over, buf: '', asking: true, note: undefined } }, actions: [{ t: 'suggest-name', id: over.session }] };
      if (k.t === 'enter' && over.asking) return { st, actions: [] };
      if (k.t === 'enter') return over.buf.trim() || over.empty ? apply(views, models, closed, over.then(over.buf.trim())) : { st: closed, actions: [] };
      if (k.t === 'backspace') return type(chars(over.buf).slice(0, -1).join(''));
      if (k.t === 'clear') return type('');
      if (k.t === 'wordback') return type(over.buf.replace(/\S*\s*$/, ''));
      return k.t === 'char' ? type(over.buf + k.ch) : { st, actions: [] };
    }
    case 'pick': {
      const n = over.options.length;
      const to = (at: number): ShellStep => stay({ ...over, at: Math.max(0, Math.min(n - 1, at)) });
      if (k.t === 'esc' || k.t === 'left' || !n) return { st: closed, actions: [] };
      if (k.t === 'up') return to(over.at - 1);
      if (k.t === 'down') return to(over.at + 1);
      if (k.t === 'pgup') return to(over.at - 8);
      if (k.t === 'pgdn') return to(over.at + 8);
      return k.t === 'enter' ? apply(views, models, closed, over.options[over.at].act) : { st, actions: [] };
    }
  }
}

/* ---------- mouse ---------- */

export function shellMouse(views: Views, models: Record<ViewId, unknown>, st: ShellState, k: Extract<Key, { t: 'mouse' }>, hits: Hit[], env: Env, bar: Bar): ShellStep {
  if (k.kind === 'wheel-up' || k.kind === 'wheel-down') {
    const key: Key = { t: k.kind === 'wheel-up' ? 'up' : 'down' };
    return st.over && st.over.t !== 'find' && st.over.t !== 'pick' ? { st, actions: [] } : shellKey(views, models, st, key, env);
  }
  if (k.kind !== 'press') return { st, actions: [] };
  const hit = hits.findLast((h) => k.x >= h.x && k.x < h.x + h.w && k.y >= h.y && k.y < h.y + h.h);
  if (st.over) {
    const over = st.over;
    if (over.t === 'find' && hit?.id.startsWith('over:')) {
      const { list, here } = allCommands(views, st, models, env);
      const r = finderClick(list, over.st, hit.id.slice(5), here);
      return r.state ? { st: { ...st, over: { t: 'find', st: r.state } }, actions: [] } : apply(views, models, { ...st, over: null }, r.act);
    }
    if (over.t === 'pick' && hit?.id.startsWith('over:')) {
      const i = Number(hit.id.slice(5));
      return i === over.at ? overlayKey(views, models, st, over, { t: 'enter' }, env) : { st: { ...st, over: { ...over, at: i } }, actions: [] };
    }
    // a click beside a list closes it; a question and a typed line wait for the keyboard
    return hit?.id === 'panel' || over.t === 'ask' || over.t === 'confirm' ? { st, actions: [] } : { st: { ...st, over: null }, actions: [] };
  }
  if (!hit) return { st, actions: [] };
  if (hit.id === 'toast') return { st, actions: bar.toast ? [bar.toast.action] : [] };
  if (hit.id === 'find') return { st: { ...st, over: { t: 'find', st: openFinder() } }, actions: [] };
  if (hit.id.startsWith('view:')) return { st: leave(st, { ...st, view: hit.id.slice(5) as ViewId }), actions: [] };
  const r = views[st.view].click(models[st.view], st.states[st.view], hit.id.slice(5));
  return r ? apply(views, models, setState(st, st.view, r.state), r.act) : { st, actions: [] };
}

/* ---------- drawing ---------- */

export function shellDraw(views: Views, models: Record<ViewId, unknown>, st0: ShellState, bar: Bar, env: Env, w: number, h: number, depth: Depth = 'true', through = false): Frame {
  const cv = new Canvas(w, h);
  if (w < MIN_COLS || h < MIN_ROWS) {
    cv.text(1, 1, 'Make this window larger', INK.ink, { bold: true, max: w - 2 });
    cv.text(1, 2, 'at least ' + MIN_COLS + ' by ' + MIN_ROWS + ', it is ' + w + ' by ' + h, INK.mut, { max: w - 2 });
    return { lines: cv.lines(depth, through), st: st0, hits: [] };
  }
  const hits: Hit[] = [];
  topBar(cv, st0.view, views, bar, hits);
  const d = views[st0.view].draw(models[st0.view], st0.states[st0.view], w, h - TOP - BOTTOM);
  cv.blit(0, TOP, d.cv);
  for (const x of d.hits) hits.push({ ...x, y: x.y + TOP, id: 'body:' + x.id });
  let st = setState(st0, st0.view, d.state);
  const was = st.trail[st.trail.length - 1];
  bottomLine(cv, was && was.view !== st.view ? [...d.hints, ['⌫', 'back to ' + views[was.view].title] as [string, string]] : d.hints, bar, st.digits, hits);
  if (st.over) st = { ...st, over: drawOverlay(cv, st.over, views, st, models, env, hits) };
  return { lines: cv.lines(depth, through), st, hits };
}

function topBar(cv: Canvas, view: ViewId, views: Views, bar: Bar, hits: Hit[]): void {
  [CORD.coral, CORD.sun, CORD.lime, CORD.sky, CORD.violet].forEach((c, i) => cv.text(1 + i, 0, '▬', c));
  let x = 7;
  for (const v of VIEWS) {
    const t = views[v].title;
    const n = strWidth(t) + 2;
    if (v === view) cv.fill(x, 0, n, 1, INK.ink);
    cv.text(x + 1, 0, t, v === view ? INK.dark : INK.mut, { bold: v === view });
    hits.push({ x, y: 0, w: n, h: 1, id: 'view:' + v });
    x += n + 1;
  }
  // from the right: the clock, then what fits; the notes (reset times) go first when there is no room, the figures never
  type Part = { text: string; color: string; bold?: boolean };
  const gauge = (label: string, g: Bar['five'], notes: boolean): Part[] => [{ text: label + ' ', color: INK.mut }, g ? { text: Math.round(g.pct) + '%', color: gaugeColor(g.pct), bold: true } : { text: 'not known', color: INK.dim }, ...(g && notes && g.note ? [{ text: ' ' + g.note, color: INK.dim }] : [])];
  // a reset time matters once the limit is near; until then the figure is enough
  const near = (g: Bar['five']): boolean => !!g && g.pct >= 70;
  const groups = (notes: boolean): Part[][] => [
    ...(bar.awake ? [[{ text: 'awake ', color: INK.mut }, { text: bar.awake, color: INK.ink, bold: true }]] : []),
    gauge('5h', bar.five, notes && near(bar.five)),
    gauge('week', bar.week, notes && near(bar.week)),
    [{ text: bar.clock, color: INK.ink, bold: true }],
  ];
  const width = (g: Part[][], gap: number): number => g.reduce((a, p) => a + p.reduce((b, q) => b + strWidth(q.text), 0), 0) + gap * (g.length - 1);
  const room = cv.w - 1 - x;
  const [g, gap] = width(groups(true), 4) <= room ? [groups(true), 4] : width(groups(true), 2) <= room ? [groups(true), 2] : [groups(false), 2];
  let rx = cv.w - 1 - width(g, gap);
  for (const part of g) {
    for (const p of part) rx = cv.text(rx, 0, p.text, p.color, { bold: p.bold });
    rx += gap;
  }
}

function bottomLine(cv: Canvas, hints: Array<[string, string]>, bar: Bar, digits: string, hits: Hit[]): void {
  const y = cv.h - 1;
  const find = 'g  go to    ctrl+k  find anything';
  const said = digits ? 'session ' + digits + '…' : bar.message;
  const short = cv.w < 100 ? 'ctrl+k' : find;
  const end = cv.w - 1 - strWidth(short);
  cv.text(end, y, short, INK.mut);
  hits.push({ x: end, y, w: strWidth(short), h: 1, id: 'find' });
  if (said) { cv.text(2, y, said, CORD.sun, { bold: true, max: end - 4 }); return; }
  if (bar.toast) {
    const t = clipW(bar.toast.text, end - 4);
    cv.text(2, y, t, CORD.sun);
    hits.push({ x: 2, y, w: strWidth(t), h: 1, id: 'toast' });
    return;
  }
  let x = 1;
  for (const [k, does] of hints) {
    if (x + strWidth(k) + 1 + strWidth(does) > end - 2) break;
    x = cv.text(x, y, k, INK.ink, { bold: true });
    x = cv.text(x + 1, y, does, INK.mut) + 4;
  }
}

function drawOverlay(cv: Canvas, over: Overlay, views: Views, st: ShellState, models: Record<ViewId, unknown>, env: Env, hits: Hit[]): Overlay {
  if (over.t === 'find') {
    const { list, here } = allCommands(views, st, models, env);
    const d = drawFinder(cv, list, over.st, here);
    for (const x of d.hits) hits.push({ ...x, id: 'over:' + x.id });
    return { t: 'find', st: d.state };
  }
  cv.fade();
  if (over.t === 'goto') {
    const gw = 34;
    const gx = Math.floor((cv.w - gw) / 2);
    const gy = Math.max(0, Math.floor((cv.h - PLACES.length - 6) / 3));
    panel(cv, gx, gy, gw, PLACES.length + 6, 'Go to', hits);
    PLACES.forEach((p, i) => {
      const y = gy + 4 + i + (i >= VIEWS.length ? 1 : 0);
      cv.text(gx + 4, y, p.key, INK.ink, { bold: true });
      cv.text(gx + 9, y, p.label, INK.ink);
    });
    return over;
  }
  const w = Math.min(84, cv.w - 6);
  const x = Math.floor((cv.w - w) / 2);
  const inner = w - 6;
  if (over.t === 'pick') {
    const rows = Math.min(over.options.length, cv.h - 12);
    const off = Math.max(0, Math.min(Math.max(over.at - rows + 1, Math.min(over.off, over.at)), over.options.length - rows));
    const y = Math.max(1, Math.floor((cv.h - rows - 5) / 3));
    panel(cv, x, y, w, rows + 5, over.title, hits);
    over.options.slice(off, off + rows).forEach((o, i) => {
      const on = off + i === over.at;
      const ry = y + 4 + i;
      if (on) cv.fill(x, ry, w, 1, CORD.sun);
      const note = o.note ? clipW(o.note, Math.floor(inner / 2)) : '';
      if (on) cv.text(x + 1, ry, '▸', INK.dark);
      cv.text(x + 3, ry, o.label, on ? INK.dark : INK.ink, { bold: on, max: inner - strWidth(note) - 2 });
      cv.right(x + w - 3, ry, note, on ? INK.dark : INK.mut);
      hits.push({ x, y: ry, w, h: 1, id: 'over:' + (off + i) });
    });
    if (over.options.length > rows) cv.right(x + w - 3, y + rows + 4, (over.at + 1) + ' of ' + over.options.length, INK.mut);
    return { ...over, off };
  }
  const y = Math.max(1, Math.floor(cv.h / 3) - 3);
  if (over.t === 'confirm') {
    const lines = wrapPlain(over.text, inner, 8);
    panel(cv, x, y, w, lines.length + 7, 'Are you sure?', hits, CORD.coral);
    lines.forEach((l, i) => cv.text(x + 3, y + 4 + i, l, INK.ink));
    let kx = cv.text(x + 3, y + lines.length + 5, ' y ', INK.dark, { bold: true, bg: CORD.coral });
    kx = cv.text(kx + 1, y + lines.length + 5, 'yes, do it', INK.ink);
    cv.text(kx + 4, y + lines.length + 5, 'any other key: no', INK.mut);
    return over;
  }
  panel(cv, x, y, w, 8, over.label, hits);
  const shown = over.secret ? '•'.repeat(chars(over.buf).length) : over.buf;
  let tail = shown;
  while (strWidth(tail) > inner - 1) tail = chars(tail).slice(1).join('');
  cv.fill(x + 3, y + 4, inner, 1, INK.bg);
  const end = cv.text(x + 3, y + 4, tail, INK.ink, { bold: true });
  cv.text(end, y + 4, '▏', CORD.coral);
  if (over.asking) cv.text(end + 2, y + 4, '✨ asking Haiku…', CORD.sun, { bold: true, max: inner - 2 });
  if (over.note) cv.text(x + 3, y + 6, over.note, CORD.sun, { max: inner });
  else {
    const kx = cv.text(cv.text(x + 3, y + 6, 'enter', INK.ink, { bold: true }) + 1, y + 6, 'send', INK.mut) + 4;
    const tx = over.session ? cv.text(cv.text(kx, y + 6, 'tab', INK.ink, { bold: true }) + 1, y + 6, '✨ Haiku name', INK.mut) + 4 : kx;
    cv.text(tx, y + 6, 'esc cancel', INK.mut);
  }
  return over;
}

function panel(cv: Canvas, x: number, y: number, w: number, h: number, title: string, hits: Hit[], color: string = INK.ink): void {
  cv.fill(x, y, w, h, INK.hi);
  cv.fill(x, y, w, 3, color);
  cv.text(x + 3, y + 1, title, INK.dark, { bold: true, max: w - 6 });
  hits.push({ x, y, w, h, id: 'panel' });
}

/** Wraps to `w`, words longer than the line cut into pieces so that a command is always readable whole; past `max` lines it says so. */
function wrapPlain(text: string, w: number, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let rest = word;
    if (cur && strWidth(cur) + 1 + strWidth(rest) <= w) { cur += ' ' + rest; continue; }
    if (cur) out.push(cur);
    while (strWidth(rest) > w) { out.push(chars(rest).slice(0, w).join('')); rest = chars(rest).slice(w).join(''); }
    cur = rest;
  }
  if (cur) out.push(cur);
  return out.length <= max ? out : [...out.slice(0, max - 1), '… and ' + (out.length - max + 1) + ' more lines'];
}
