/**
 * The mouse, pure: what a click or a wheel turn does, decided against the geometry the frame was drawn with (layoutFrame returns
 * it), never against a recomputed layout. Click a row to select it, click the selected row to go to its tab, click a tab name to
 * switch, click the detail to focus it, click a menu or picker entry to run it; the wheel moves the list (or the open menu).
 */
import { landOn, landOnGl, type Tab } from './cockpit.ts';
import { reduceDash, treeCursor, type DashCtx, type MouseKey, type Reduced, type UiState } from './keys.ts';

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
  overlay: 'menu' | 'picker' | 'settings' | null;
  /** GitLab tab: the job-tree line key of each drawn detail row, by body row (null on a heading, the triage block, a blank). */
  detailKeys?: Array<string | null>;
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
  if (geo.overlay) {
    if (!inDetail || (geo.overlay === 'menu' ? !ui0.menu : !ui0.picker)) return none;
    if (k.kind === 'wheel-up') return key('up');
    if (k.kind === 'wheel-down') return key('down');
    const hit = geo.entries.find((e) => e.y === by);
    if (!hit) return none;
    // select the entry, then run it exactly as enter would
    if (geo.overlay === 'menu') return reduceDash({ ...ui0, menu: { ...ui0.menu!, cmd: hit.value as never } }, { t: 'enter' }, ctx, now);
    return reduceDash({ ...ui0, picker: { ...ui0.picker!, at: hit.value } }, { t: 'enter' }, ctx, now);
  }

  if (k.kind === 'wheel-up' || k.kind === 'wheel-down') return inList ? key(k.kind === 'wheel-up' ? 'up' : 'down') : none;

  if (k.y === geo.tabRow) {
    const t = geo.tabs.find((x) => k.x >= x.x0 && k.x < x.x1);
    return t ? { ui: { ...ui, tab: t.tab, focus: 'list' }, action: null } : none;
  }
  if (inDetail) {
    const tk = ui0.tab === 'gitlab' ? geo.detailKeys?.[by] ?? null : null;
    if (!tk) return { ui: { ...ui, focus: 'detail' }, action: null };
    // a second click on the tree line under the cursor expands (or folds) its shard, as → / ← would
    if (ui0.focus === 'detail' && treeCursor(ui0, ctx) === tk && ctx.tree?.shards.includes(tk)) {
      const open = (ui0.glOpen ?? []).includes(ctx.tree.mrKey + ' ' + tk);
      return reduceDash(ui0, { t: open ? 'left' : 'right' }, ctx, now);
    }
    return { ui: { ...ui, focus: 'detail', glTree: tk }, action: null };
  }
  if (!inList) return none;

  const id = geo.listKeys[by] ?? null;
  if (id === null) return { ui: { ...ui, focus: 'list' }, action: null };
  const onGl = ui0.tab === 'gitlab';
  if ((onGl ? ui0.glSel : ui0.selectedId) === id) return key('enter');
  if (onGl) return { ui: { ...ui, glSel: id, glTree: null, focus: 'list', known: landOnGl(ui0.known, ctx.gl.find((t) => t.key === id)) }, action: null };
  const row = ctx.order.find((r) => r.s.id === id);
  return { ui: { ...ui, selectedId: id, focus: 'list', known: landOn(ui0.known, row) }, action: null };
}
