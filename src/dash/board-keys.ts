/**
 * Keys of the Board tab and of the Day tab, pure. reduceDash calls boardKeys first: the Day tab takes its keys,
 * T opens it from any tab, and the Board handles its own moves (↑↓, enter, →, m, space, tab). Every other key
 * on the Board — the ? menu, s, o, y, e, n, digits, prompts — runs as it would on the Agents tab (a session row) or the GitLab
 * tab (an MR row) with that row selected, and the Board stays the tab on screen.
 */
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';
import { landOn, landOnGl, nextInQueue, type Tab } from './cockpit.ts';
import { BOARD_REL, boardCursor, type BoardRow } from './board.ts';
import { panEnd, ZOOMS, type Zoom } from './timeline.ts';
import { RELEASE_PREFIX, RESUME_PREFIX } from './view.ts';
import { BOARD_RES, BOARD_RESFOLD, RESUME_FOLD } from './resume-view.ts';
import { insightsKey, toInsights } from './insights-keys.ts';
import { openUpdate } from './update-keys.ts';
import { openCaffeinate } from './caffeinate-keys.ts';
import { openServices } from './services-keys.ts';
import { openStatus } from './status-keys.ts';
import { INSIGHTS_DEFAULT } from '../insights/types.ts';

export const TAB_ORDER: Tab[] = ['board', 'agents', 'gitlab', 'day', 'insights'];
export const nextTab = (t: Tab): Tab => TAB_ORDER[(TAB_ORDER.indexOf(t) + 1) % TAB_ORDER.length];
/** shift+tab: the tab on the left, wrapping. */
export const prevTab = (t: Tab): Tab => TAB_ORDER[(TAB_ORDER.indexOf(t) + TAB_ORDER.length - 1) % TAB_ORDER.length];
export const LANDING_TABS: Tab[] = ['agents', 'board', 'gitlab', 'day', 'insights'];

/** Switching to a tab: the Day tab and the Insights tab remember where they were entered from (their key and esc go back there). */
export function goTab(ui: UiState, to: Tab, from: Tab): UiState {
  return to === 'day' ? toDay(ui, from) : to === 'insights' ? toInsights(ui, from) : { ...ui, tab: to, focus: 'list' };
}

type Reduce = (ui: UiState, key: Key, ctx: DashCtx, now: number) => Reduced;

const rowOf = (ui: UiState, ctx: DashCtx): BoardRow | null => {
  const k = boardCursor(ui.boardSel, ctx.board);
  return ctx.board?.rows.find((r) => r.key === k) ?? null;
};
const relOf = (ui: UiState, ctx: DashCtx): string | null => {
  const k = boardCursor(ui.boardSel, ctx.board);
  return k?.startsWith(BOARD_REL) ? k.slice(BOARD_REL.length) : null;
};
const mrTarget = (ctx: DashCtx, key: string | null) => (key ? ctx.gl.find((t) => t.ref.kind === 'mr' && t.ref.id.toLowerCase() === key) : undefined);

/** The UiState the Board's row stands for on its home tab: a session row is the Agents tab on that session, an MR row the GitLab tab on that MR. */
export function boardAs(ui: UiState, ctx: DashCtx): UiState {
  const k = boardCursor(ui.boardSel, ctx.board);
  // a TO RESUME line stands for the same line of the Agents list (R, x and the ? menu act on it there)
  if (k === BOARD_RESFOLD) return { ...ui, tab: 'agents', focus: 'list', selectedId: RESUME_FOLD };
  if (k?.startsWith(BOARD_RES)) return { ...ui, tab: 'agents', focus: 'list', selectedId: RESUME_PREFIX + k.slice(BOARD_RES.length) };
  const r = rowOf(ui, ctx);
  const rel = relOf(ui, ctx);
  if (r?.kind === 'session' && r.sessionId) return { ...ui, tab: 'agents', focus: 'list', selectedId: r.sessionId };
  const t = r?.kind === 'mr' ? mrTarget(ctx, r.mrKey) : r?.kind === 'review' ? ctx.gl.find((x) => x.key === 'todo:' + r.key.slice('b:todo:'.length)) : undefined;
  if (t) return { ...ui, tab: 'gitlab', focus: 'list', glSel: t.key, glTree: null };
  if (rel) return { ...ui, tab: 'agents', focus: 'list', selectedId: RELEASE_PREFIX + rel };
  return { ...ui, tab: 'agents', focus: 'list' };
}

/** A key the Board leaves to the row's home tab: run there, then back on the Board unless the key itself went to another tab. */
function via(ui: UiState, key: Key, ctx: DashCtx, now: number, reduce: Reduce): Reduced {
  const as = boardAs(ui, ctx);
  const r = reduce(as, key, ctx, now);
  return { ui: r.ui.tab === as.tab ? { ...r.ui, tab: 'board', focus: 'list' } : r.ui, action: r.action };
}

/** → on a session: its Agents detail; on an MR: its GitLab detail; on a review: the review line; on a release line: the lane. */
function detail(ui: UiState, ctx: DashCtx): Reduced {
  const k = boardCursor(ui.boardSel, ctx.board);
  if (k === BOARD_RESFOLD) return { ui: { ...ui, resumeOpen: true }, action: null };
  if (k?.startsWith(BOARD_RES)) return { ui: { ...ui, tab: 'agents', focus: 'detail', resumeOpen: true, filter: null, selectedId: RESUME_PREFIX + k.slice(BOARD_RES.length) }, action: null };
  const r = rowOf(ui, ctx);
  const rel = relOf(ui, ctx);
  if (rel) return toLane(ui, ctx, rel);
  if (!r) return { ui: { ...ui, flash: 'nothing on the board' }, action: null };
  if (r.kind === 'session' && r.sessionId) {
    const row = ctx.visible.find((x) => x.s.id === r.sessionId) ?? ctx.order.find((x) => x.s.id === r.sessionId);
    const hidden = !ctx.nav.includes(r.sessionId);
    return { ui: { ...ui, tab: 'agents', focus: 'detail', selectedId: r.sessionId, filter: hidden ? null : ui.filter, idleOpen: hidden ? true : ui.idleOpen, known: landOn(ui.known, row) }, action: null };
  }
  const as = boardAs(ui, ctx);
  if (as.tab === 'gitlab') {
    const t = ctx.gl.find((x) => x.key === as.glSel);
    return { ui: { ...as, focus: r.kind === 'mr' ? 'detail' : 'list', glLog: null, known: landOnGl(ui.known, t) }, action: null };
  }
  if (r.kind === 'review') return { ui: { ...ui, tab: 'gitlab', focus: 'list', glOpen: [...new Set([...(ui.glOpen ?? []), 'grp:reviews'])], glSel: 'todo:' + r.key.slice('b:todo:'.length), glTree: null }, action: null };
  return { ui: { ...ui, flash: 'the GitLab tab does not list ' + r.mr + ' (yet)' }, action: null };
}

function toLane(ui: UiState, ctx: DashCtx, project: string): Reduced {
  const p = project.toLowerCase();
  const t = ctx.gl.find((x) => (x.ref.kind === 'master' || x.ref.kind === 'project') && x.ref.id.toLowerCase() === p);
  if (!t) return { ui: { ...ui, flash: 'the GitLab tab has no line for ' + project + ' yet' }, action: null };
  return { ui: { ...ui, tab: 'gitlab', focus: 'list', glSel: t.key, glTree: null, glLog: null, flash: '→ ' + (project.split('/').pop() ?? project) + ' release lane (→ walks it)', known: landOnGl(ui.known, t) }, action: null };
}

/** Space on the Board: the next attention entry, on the Board when it has a row for it, else on its own tab. */
function nextAttention(ui: UiState, ctx: DashCtx, now: number, reduce: Reduce): Reduced {
  const r = rowOf(ui, ctx);
  const rel = relOf(ui, ctx);
  const cur: { tab: Tab; id: string | null } = r?.sessionId ? { tab: 'agents', id: r.sessionId } : r?.mrKey ? { tab: 'gitlab', id: mrTarget(ctx, r.mrKey)?.key ?? null } : rel ? { tab: 'gitlab', id: 'master:' + rel } : { tab: 'agents', id: null };
  const e = nextInQueue(ctx.queue, cur.tab, cur.id);
  if (!e) return { ui: { ...ui, flash: 'nothing waiting' }, action: null };
  const b = ctx.board;
  const hit = e.tab === 'agents'
    ? b?.rows.find((x) => x.sessionId === e.id)
    : e.id.startsWith('mr:') ? b?.rows.find((x) => x.mrKey === e.id.slice(3).toLowerCase() && x.kind === 'mr') ?? b?.rows.find((x) => x.mrKey === e.id.slice(3).toLowerCase()) : undefined;
  const relHit = !hit && e.tab === 'gitlab' && e.id.startsWith('master:') ? b?.releases.find((x) => x.project.toLowerCase() === e.id.slice(7).toLowerCase()) : undefined;
  if (hit || relHit) return { ui: { ...ui, boardSel: (hit ?? relHit)!.key, flash: null }, action: null };
  const r2 = reduce({ ...ui, tab: cur.tab, selectedId: cur.tab === 'agents' ? cur.id : ui.selectedId, glSel: cur.tab === 'gitlab' ? cur.id : ui.glSel }, { t: 'char', ch: ' ' }, ctx, now);
  return { ui: { ...r2.ui, flash: '→ ' + e.label }, action: r2.action };
}

function move(ui: UiState, ctx: DashCtx, d: number): Reduced {
  const keys = ctx.board?.keys ?? [];
  if (!keys.length) return { ui, action: null };
  const i = Math.max(0, keys.indexOf(boardCursor(ui.boardSel, ctx.board) ?? ''));
  return { ui: { ...ui, boardSel: keys[Math.max(0, Math.min(keys.length - 1, i + d))] }, action: null };
}

/** Arriving on the Day tab: from `from` (T and esc go back there), at the top, the zoom kept from the last visit. */
export function toDay(ui: UiState, from: Tab): UiState {
  return { ...ui, tab: 'day', dayFrom: from === 'day' ? ui.dayFrom ?? 'agents' : from, focus: 'list', listOff: 0, timeline: ui.timeline ?? { zoom: 'day', endAt: null } };
}

/** The tab T or esc on the Day tab goes back to. */
const dayBack = (ui: UiState): UiState => ({ ...ui, tab: ui.dayFrom && ui.dayFrom !== 'day' ? ui.dayFrom : 'agents', focus: 'list' });

/**
 * The Day tab's keys: + / − zoom the timeline (day, 4h, 1h), ←→ (h l) move a zoomed window, ↑↓ (j k, pgup pgdn) scroll the tab,
 * y copies the recap as markdown, T or esc go back to the tab T was pressed on, tab the next tab, space the next attention entry
 * (on its own tab), q quits. ? , and the digits run as anywhere else (null: reduceDash carries on); the rest only says the keys.
 */
function dayKey(ui: UiState, key: Key, ctx: DashCtx, now: number, reduce: Reduce): Reduced | null {
  const tl = ui.timeline ?? { zoom: 'day' as Zoom, endAt: null };
  const zoom = (d: 1 | -1): Reduced => {
    const z = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(tl.zoom) + d))] as Zoom;
    return { ui: { ...ui, timeline: { zoom: z, endAt: null } }, action: null };
  };
  const pan = (d: -1 | 1): Reduced => ({ ui: { ...ui, timeline: { ...tl, endAt: panEnd(tl.zoom, tl.endAt, now, d) }, flash: tl.zoom === 'day' ? '←→ move a 4h or 1h window (+ zooms in)' : null }, action: null });
  const scroll = (d: number): Reduced => ({ ui: { ...ui, listOff: Math.max(0, (ui.listOff ?? 0) + d) }, action: null });
  switch (key.t) {
    case 'esc': return { ui: dayBack(ui), action: null };
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'left': return pan(-1);
    case 'right': return pan(1);
    case 'up': return scroll(-1);
    case 'down': return scroll(1);
    case 'pgup': return scroll(-10);
    case 'pgdn': return scroll(10);
    case 'tab': return { ui: goTab(ui, nextTab('day'), 'day'), action: null };
    case 'btab': return { ui: goTab(ui, prevTab('day'), 'day'), action: null };
    case 'char': {
      const ch = key.ch;
      if (ch === 'T') return { ui: dayBack(ui), action: null };
      if (ch === 'I') return { ui: toInsights(ui, 'day'), action: null };
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      if (ch === '+' || ch === '=') return zoom(1);
      if (ch === '-' || ch === '_' || ch === '−') return zoom(-1);
      if (ch === 'h') return pan(-1);
      if (ch === 'l') return pan(1);
      if (ch === 'j') return scroll(1);
      if (ch === 'k') return scroll(-1);
      if (ch === 'y') return { ui, action: { t: 'copy-recap' } };
      if (ch === ' ') {
        // the next thing that needs you is on another tab: go there as space would from it
        const r = reduce({ ...ui, tab: ui.dayFrom && ui.dayFrom !== 'day' ? ui.dayFrom : 'agents' }, key, ctx, now);
        return r.ui.tab === 'day' ? { ui: { ...r.ui, tab: 'day' }, action: r.action } : r;
      }
      if (ch === '?' || ch === ',' || /^[0-9]$/.test(ch)) return null;
      return { ui: { ...ui, flash: 'Day: + / − zoom · ←→ move · ↑↓ scroll · y copy the recap · T or esc back' }, action: null };
    }
    default: return { ui, action: null };
  }
}

/**
 * The Board and timeline layer of reduceDash: a Reduced when it handled the key, null to let reduceDash carry on. `reduce` is
 * reduceDash itself (passed in: no import cycle).
 */
export function boardKeys(ui0: UiState, key: Key, ctx: DashCtx, now: number, reduce: Reduce): Reduced | null {
  if (key.t === 'mouse') return null;
  const busy = !!(ui0.prompt || ui0.confirm || ui0.menu || ui0.picker || ui0.mrPick || ui0.settings || ui0.filter?.editing);
  const ui: UiState = { ...ui0, lastKeyAt: now, flash: null, digitBuf: '' };
  // U: the update overlay (or the reload once the installed copy changed) from any tab, the Day and Insights tabs included
  if (!busy && key.t === 'char' && key.ch === 'U') return openUpdate(ui, ctx);
  // K: the keep-awake overlay from any tab too
  if (!busy && key.t === 'char' && key.ch === 'K') return openCaffeinate(ui, ctx);
  // S: the selected session's services page from any tab too
  if (!busy && key.t === 'char' && key.ch === 'S') return openServices(ui, ctx);
  // Y: the Slack status page from any tab too
  if (!busy && key.t === 'char' && key.ch === 'Y') return openStatus(ui, ctx);
  if (ui0.tab === 'day' && !busy) return dayKey(ui, key, ctx, now, reduce);
  if (ui0.tab === 'insights' && !busy) return insightsKey(ui, key, ctx, now, reduce);
  // I: the Insights tab from any tab (I or esc there come back)
  if (!busy && key.t === 'char' && key.ch === 'I') return { ui: toInsights(ui, ui0.tab), action: null };
  // T: the Day tab from any tab (T or esc there come back)
  if (!busy && key.t === 'char' && key.ch === 'T') return { ui: toDay(ui, ui0.tab), action: null };
  if (ui0.tab !== 'board') return null;
  if (busy || key.t === 'cancel') return via(ui0, key, ctx, now, reduce);
  const r = rowOf(ui, ctx);
  const rel = relOf(ui, ctx);
  switch (key.t) {
    case 'up': return move(ui, ctx, -1);
    case 'down': return move(ui, ctx, 1);
    case 'pgup': return move(ui, ctx, -10);
    case 'pgdn': return move(ui, ctx, 10);
    case 'right': return detail(ui, ctx);
    case 'left': {
      const k = boardCursor(ui.boardSel, ctx.board);
      return k?.startsWith(BOARD_RES) ? { ui: { ...ui, resumeOpen: false, boardSel: BOARD_RESFOLD }, action: null } : { ui, action: null };
    }
    case 'esc': case 'backspace': case 'clear': return { ui, action: null };
    case 'tab': return { ui: { ...ui, tab: nextTab('board'), focus: 'list' }, action: null };
    case 'btab': return { ui: goTab(ui, prevTab('board'), 'board'), action: null };
    case 'enter': {
      const k = boardCursor(ui.boardSel, ctx.board);
      if (k === BOARD_RESFOLD) return { ui: { ...ui, resumeOpen: true }, action: null };
      if (k?.startsWith(BOARD_RES)) return { ui: { ...ui, flash: 'R reopens it (claude --resume in a new Terminal tab) · → its detail · x dismisses' }, action: null };
    }
      if (rel) return toLane(ui, ctx, rel);
      if (r?.kind === 'session' && r.sessionId) return { ui: { ...ui, known: landOn(ui.known, ctx.visible.find((x) => x.s.id === r.sessionId)) }, action: { t: 'focus', id: r.sessionId } };
      if (r?.url) return { ui, action: { t: 'gl-link', kind: 'open', url: r.url, label: r.mr } };
      return { ui: { ...ui, flash: 'no link on this line' }, action: null };
    case 'char': {
      const ch = key.ch;
      if (ch === 'j') return move(ui, ctx, 1);
      if (ch === 'k') return move(ui, ctx, -1);
      if (ch === 'l') return detail(ui, ctx);
      if (ch === 'h') return { ui, action: null };
      if (ch === ' ') return nextAttention(ui, ctx, now, reduce);
      if (ch === '/') return { ui: { ...ui, flash: '/: filters the Agents list only' }, action: null };
      if (ch === 'm') {
        if (rel) return toLane(ui, ctx, rel);
        if (r?.kind === 'mr') {
          const t = mrTarget(ctx, r.mrKey);
          return t ? { ui: { ...ui, tab: 'gitlab', focus: 'list', glSel: t.key, glTree: null, glLog: null, flash: '→ ' + r.mr + ' (no session owns it)', known: landOnGl(ui.known, t) }, action: null } : { ui: { ...ui, flash: 'm: the GitLab tab does not list ' + r.mr }, action: null };
        }
        if (r?.kind === 'review') return { ui: { ...ui, flash: 'm: a review asked of you, no session owns it (→ shows it)' }, action: null };
      }
      return via(ui0, key, ctx, now, reduce);
    }
    default: return via(ui0, key, ctx, now, reduce);
  }
}

/** The Board's footer keys for the row under the cursor (at most 3), and the timeline's. */
export function boardItemKeys(ui: UiState, ctx: DashCtx): Array<{ key: string; label: string }> {
  if (ui.tab === 'insights') {
    const v = (ui.insights ?? INSIGHTS_DEFAULT).view;
    if (v === 'leadtime') return [{ key: '↑↓', label: 'pick MR' }, { key: 'enter', label: 'open MR' }, { key: 'r', label: 'release' }, { key: 'I', label: 'back' }];
    return [{ key: v === 'swimlane' || v === 'burn' ? '↑↓' : '←→', label: v === 'swimlane' ? 'pick session' : v === 'burn' ? 'pick window' : 'view' }, ...(v === 'swimlane' ? [{ key: '←→', label: 'view' }] : []), ...(v === 'burn' ? [] : [{ key: '+/−', label: 'period' }]), ...(v === 'heatmap' || v === 'burn' ? [{ key: 'm', label: 'mode' }] : v === 'swimlane' ? [] : [{ key: '[ ]', label: 'view' }]), { key: 'I', label: 'back' }].slice(0, 4);
  }
  if (ui.tab === 'day') return [{ key: '+/−', label: 'zoom' }, ...(ui.timeline && ui.timeline.zoom !== 'day' ? [{ key: '←→', label: 'move' }] : []), { key: '↑↓', label: 'scroll' }, { key: 'y', label: 'copy recap' }, { key: 'T', label: 'back' }];
  if (relOf(ui, ctx)) return [{ key: 'm', label: 'release lane' }];
  const k = boardCursor(ui.boardSel, ctx.board);
  if (k === BOARD_RESFOLD) return [{ key: '→', label: 'expand' }];
  if (k?.startsWith(BOARD_RES)) return [{ key: 'R', label: 'reopen' }, { key: 'x', label: 'dismiss' }, { key: '→', label: 'detail' }];
  const r = rowOf(ui, ctx);
  if (!r) return [{ key: 'T', label: 'timeline' }];
  if (r.kind === 'session') return [{ key: 'enter', label: 'go to tab' }, { key: '→', label: 'detail' }, ...(r.mrKey ? [{ key: 'm', label: 'MR ' + r.mr }] : [{ key: 'T', label: 'timeline' }])];
  if (r.kind === 'mr') return [{ key: 'enter', label: 'open' }, { key: '→', label: 'MR detail' }];
  return [{ key: 'enter', label: 'open' }, { key: '→', label: 'reviews' }];
}
