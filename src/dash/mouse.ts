/**
 * The mouse, pure: what a click or a wheel turn does, decided against the geometry the frame was drawn with (layoutFrame returns
 * it), never against a recomputed layout. Click a row to select it, click the selected row to go to its tab, click a tab name to
 * switch, click the detail to focus it, click a menu or picker entry to run it; the wheel moves the list (or the open menu).
 */
import { landOn, landOnGl, type Tab } from './cockpit.ts';
import { reduceDash, treeCursor, type DashCtx, type MouseKey, type Reduced, type UiState } from './keys.ts';
import { goTab } from './board-keys.ts';
import { reduceLog, takeKeys } from './logpane.ts';
import { runPanelEntry } from './actions-panel.ts';
import { INSIGHTS_DEFAULT, type InsightsView, type Period } from '../insights/types.ts';

/** Where everything of one frame sits. Columns and rows are 0-based screen cells. */
export interface Geometry {
  cols: number;
  rows: number;
  /** Screen row of the tab line and the column span [x0, x1) of each tab name. */
  tabRow: number;
  tabs: Array<{ tab: Tab; x0: number; x1: number }>;
  /** The body (list and detail) starts on screen row `bodyY` and is `bodyH` rows tall. */
  bodyY: number;
  bodyH: number;
  /** The list fills columns [0, listW) of the body; null when the body shows the detail alone. */
  listW: number | null;
  /** The detail (or the open menu / picker) starts at column `detailX`; null when the body shows the list alone. */
  detailX: number | null;
  /** The key of each drawn list row, by body row: a session id, "fold:…" or a GitLab line key; null on a header or a blank. */
  listKeys: Array<string | null>;
  /** The menu, picker or settings entries drawn in the detail area, by body row; value is a Cmd (menu), a phase argument (picker) or a setting id (settings). */
  entries: Array<{ y: number; value: string }>;
  overlay: 'menu' | 'picker' | 'settings' | 'mrpick' | 'inbox' | 'update' | 'caffeinate' | 'services' | 'status' | null;
  /** The header's update chip, on screen row 0: a click is U. */
  updateChip?: { x0: number; x1: number };
  /** The header's keep-awake chip ("☕ 1h12"), on screen row 0: a click is K. */
  caffChip?: { x0: number; x1: number };
  /** GitLab tab: the job-tree line key of each drawn detail row, by body row (null on a heading, the triage block, a blank). */
  detailKeys?: Array<string | null>;
  /** GitLab stage columns: each drawn job cell, by body row and its column span [x0, x1) on screen. */
  detailCells?: Array<{ y: number; x0: number; x1: number; key: string }>;
  /** The GitLab detail was drawn as stage columns (the runner copies it into UiState.glGraph). */
  graph?: boolean;
  /** The ACTIONS box at the bottom of the list column: each clickable entry's body row, its column span, what it runs (actions-panel.ts). */
  panel?: Array<{ y: number; x0: number; x1: number; value: string }>;
  /** The Insights page: its sub-tab strip and period choices (body row 0, valid while the page is not scrolled), the swimlane count ↑↓ can pick. */
  insights?: { strip: Array<{ view: string; x0: number; x1: number }>; periods: Array<{ days: number; x0: number; x1: number }>; count: number; top: boolean; /** Lead time: what enter / o and r open for each pickable row. */ links?: Array<{ mr: { url: string; label: string } | null; release: { url: string; label: string } | null }> };
  /** The log pane: its first body row and its height (title bar included); null when closed. */
  log?: { y0: number; h: number } | null;
}

/** One click or wheel turn. Pure. A press while a prompt or a filter is being typed does nothing: it must not strand the text. */
export function reduceMouse(ui0: UiState, k: MouseKey, ctx: DashCtx, geo: Geometry, now: number): Reduced {
  const none: Reduced = { ui: ui0, action: null };
  if (k.kind === 'release' || k.kind === 'other') return none;
  if (ui0.prompt || ui0.confirm || ui0.filter?.editing) return none;
  const by = k.y - geo.bodyY;
  const inBody = by >= 0 && by < geo.bodyH;
  const inList = inBody && geo.listW !== null && k.x < geo.listW;
  const inDetail = inBody && geo.detailX !== null && k.x >= geo.detailX;
  const ui: UiState = { ...ui0, flash: null, digitBuf: '', lastKeyAt: now };
  const key = (t: 'up' | 'down' | 'enter') => reduceDash(ui0, { t }, ctx, now);

  if (geo.overlay === 'settings') {
    // the settings screen is full width: a click selects a setting, a click on the selected one changes it (as enter would)
    if (!ui0.settings || !inBody) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    return ui0.settings.at === hit.value ? key('enter') : { ui: { ...ui, settings: { at: hit.value } }, action: null };
  }
  if (geo.overlay === 'inbox') {
    // the inbox is full width too: a click selects an entry, a click on the selected one goes there (as enter would)
    if (!ui0.inbox || !inBody) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    const at = ui0.inbox.at ?? ctx.inbox?.[0]?.id ?? null;
    return at === hit.value ? key('enter') : { ui: { ...ui, inbox: { at: hit.value } }, action: null };
  }
  if (geo.overlay === 'services') {
    // the services page: a click selects a service, a click on the selected one starts or stops it (as enter would)
    if (!ui0.services || !inDetail) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    return ui0.services.at === Number(hit.value) ? key('enter') : { ui: { ...ui, services: { ...ui0.services, at: Number(hit.value) } }, action: null };
  }
  if (geo.overlay === 'status') {
    // the status page: a click selects a suggestion, a click on the selected one sets it (as enter would)
    if (!ui0.status || !inDetail) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    return ui0.status.at === Number(hit.value) ? key('enter') : { ui: { ...ui, status: { ...ui0.status, at: Number(hit.value) } }, action: null };
  }
  if (geo.overlay === 'caffeinate') {
    // the keep-awake overlay is full width: a click selects a row, a click on the selected one runs it (as enter would)
    if (!ui0.caffeinate || !inDetail) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    return ui0.caffeinate.at === Number(hit.value) ? key('enter') : { ui: { ...ui, caffeinate: { ...ui0.caffeinate, at: Number(hit.value) } }, action: null };
  }
  if (geo.overlay === 'update') {
    // the update overlay has nothing to click: the wheel scrolls its commit list
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    return none;
  }
  if (geo.overlay) {
    if (!inDetail || (geo.overlay === 'menu' ? !ui0.menu : geo.overlay === 'mrpick' ? !ui0.mrPick : !ui0.picker)) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    // select the entry, then run it exactly as enter would
    if (geo.overlay === 'menu') return reduceDash({ ...ui0, menu: { ...ui0.menu!, cmd: hit.value as never } }, { t: 'enter' }, ctx, now);
    if (geo.overlay === 'mrpick') return reduceDash({ ...ui0, mrPick: { ...ui0.mrPick!, at: hit.value } }, { t: 'enter' }, ctx, now);
    return reduceDash({ ...ui0, picker: { ...ui0.picker!, at: hit.value } }, { t: 'enter' }, ctx, now);
  }

  if (k.kind === 'wheel-up' || k.kind === 'wheel-down') {
    // the wheel scrolls the log pane when over it (or while it has the focus), else the list under it or the focused job cursor
    const lg = ui0.tab === 'gitlab' ? ui0.glLog : null;
    const overLog = inDetail && !!geo.log && by >= geo.log.y0;
    if (lg && (overLog || (lg.focus && !inList))) {
      const r = reduceLog(lg, { t: k.kind }, ctx.log?.lines ?? [], Math.max(1, ctx.log?.view ?? 10));
      return { ui: { ...ui, glLog: r.pane }, action: null };
    }
    if (inList) return key(k.kind === 'wheel-up' ? 'up' : 'down');
    if (inDetail && ui0.tab === 'gitlab' && ui0.focus === 'detail') return key(k.kind === 'wheel-up' ? 'up' : 'down');
    return none;
  }

  // the header's update chip: U (the overlay, or the reload)
  if (k.y === 0 && geo.updateChip && k.x >= geo.updateChip.x0 && k.x < geo.updateChip.x1) return reduceDash(ui0, { t: 'char', ch: 'U' }, ctx, now);
  if (k.y === 0 && geo.caffChip && k.x >= geo.caffChip.x0 && k.x < geo.caffChip.x1) return reduceDash(ui0, { t: 'char', ch: 'K' }, ctx, now);
  if (k.y === geo.tabRow) {
    const t = geo.tabs.find((x) => k.x >= x.x0 && k.x < x.x1);
    if (!t || t.tab === ui0.tab) return t ? { ui: { ...ui, focus: 'list' }, action: null } : none;
    return { ui: goTab(ui, t.tab, ui0.tab), action: null };
  }
  // a click on an ACTIONS panel entry runs it, as the ? menu's entry would
  const act = inList ? geo.panel?.find((e) => e.y === by && k.x >= e.x0 && k.x < e.x1) : undefined;
  if (act) return runPanelEntry(ui0, act.value, ctx, now);
  if (inDetail) {
    const onGl = ui0.tab === 'gitlab';
    // a click in the log pane gives it the keys; anywhere else in the detail gives them back to the job cursor
    if (onGl && ui0.glLog && geo.log && by >= geo.log.y0) return { ui: { ...ui, focus: 'detail', glLog: takeKeys(ui0.glLog) }, action: null };
    const unfocusLog = onGl && ui0.glLog ? { glLog: { ...ui0.glLog, focus: false } } : {};
    const cell = onGl ? geo.detailCells?.find((x) => x.y === by && k.x >= x.x0 && k.x < x.x1) : undefined;
    const tk = onGl ? cell?.key ?? geo.detailKeys?.[by] ?? null : null;
    if (!tk) return { ui: { ...ui, focus: 'detail', ...unfocusLog }, action: null };
    // a second click on the line (or cell) under the cursor expands (or folds) its shard, as → / ← would
    if (ui0.focus === 'detail' && treeCursor(ui0, ctx) === tk && ctx.tree?.shards.includes(tk)) {
      const open = (ui0.glOpen ?? []).includes(ctx.tree.mrKey + ' ' + tk);
      return reduceDash({ ...ui0, ...unfocusLog }, { t: open ? 'left' : 'right' }, ctx, now);
    }
    return { ui: { ...ui, focus: 'detail', glTree: tk, ...unfocusLog }, action: null };
  }
  if (!inList) return none;

  // the Insights page: a click on a sub-tab or a period on its first line
  if (ui0.tab === 'insights' && geo.insights?.top && by === 0) {
    const iu = ui0.insights ?? INSIGHTS_DEFAULT;
    const v = geo.insights.strip.find((x) => k.x >= x.x0 && k.x < x.x1);
    if (v) return { ui: { ...ui, insights: { ...iu, view: v.view as InsightsView, sel: 0 }, listOff: 0 }, action: null };
    const p = geo.insights.periods.find((x) => k.x >= x.x0 && k.x < x.x1);
    if (p) return { ui: { ...ui, insights: { ...iu, days: p.days as Period } }, action: null };
    return none;
  }
  const id = geo.listKeys[by] ?? null;
  if (id === null) return { ui: { ...ui, focus: 'list' }, action: null };
  // the Board: a click selects the row, a click on the selected row goes there (enter)
  if (ui0.tab === 'board') return (ui0.boardSel ?? geo.listKeys.find((k) => k !== null)) === id ? key('enter') : { ui: { ...ui, boardSel: id, focus: 'list' }, action: null };
  const onGl = ui0.tab === 'gitlab';
  if ((onGl ? ui0.glSel : ui0.selectedId) === id) return key('enter');
  if (onGl) return { ui: { ...ui, glSel: id, glTree: null, focus: 'list', known: landOnGl(ui0.known, ctx.gl.find((t) => t.key === id)) }, action: null };
  const row = ctx.order.find((r) => r.s.id === id);
  return { ui: { ...ui, selectedId: id, focus: 'list', known: landOn(ui0.known, row) }, action: null };
}
