import type { QuotaView } from './data.ts';
import type { Projection } from '../cost/quota.ts';
import { cloudMark, detailOf, detailWithCi, displayTitle, formatAge, listGlyph } from '../render.ts';
import { stripLeadingEmoji } from '../phase.ts';
import type { UiState, DashCtx } from './keys.ts';
import { filterMenu, filterPhases, itemKeys, menuEntries, toCtx } from './keys.ts';
import { configPathLabel, fmtSetting, type SettingDef } from './config-edit.ts';
import { defsOf } from './keys.ts';
import { linkKey, whyText, type RowLink } from '../gitlab/links.ts';
import type { Geometry } from './mouse.ts';
import { renderMarkdown } from './markdown.ts';
import type { PeekItem } from './peek.ts';
import type { GlPeek } from './glpeek.ts';
import { refKey, tabTargets } from './gltarget.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import type { SectionLine } from '../gitlab/lot3.ts';
import { clipW, padW, stripSgr, strWidth, truncateVisible, visibleWidth, wrapText } from './text.ts';
import { isUnseen, isUnseenGl, type AttentionEntry, type Staleness, type Tab } from './cockpit.ts';
import { glanceStrip, jobTree, mrGlyph as mrRowGlyph, mrHead, mrSig, pipelineAge, stageStrip, type GlItem, type GlMr, type GlTabData, type TreeLine } from './gltab.ts';
import { treeCursor } from './keys.ts';
import { graphBlocks, graphView, GRAPH_MIN_W } from './glgraph.ts';
import { logPaneLines, type LogData } from './logpane.ts';
import { triageLines } from './gltab.ts';
import { resumeLine, resumeRow, RESUME_FOLD, RESUME_PREFIX } from './resume-view.ts';
import type { ResumeEntry } from '../history/resume.ts';
import { groupByDay } from '../history/resume.ts';
import { itemKey, RELEASE_PREFIX, rowGlyph, rowState, selectableRows, type DashRow, type Item, type Tone } from './view.ts';
import { SHIP_GLYPH } from './shipping.ts';
import { laneDetail, laneGraphDetail, type LaneView } from './lane.ts';
import { trainDetail, trainViewOf } from './trainview.ts';
import { lanePipeline } from './lanegraph.ts';
import { alignedRow, ccSplit, GLYPH_CODE as STATUS_CODE, headingLine, paintGlyphs, REF_W, ROW_FIXED } from './glrow.ts';
import { jobGridLines } from './jobgrid.ts';
import { boardLines } from './board.ts';
import { boardAs } from './board-keys.ts';
import { timelineLines, type TimelineData } from './timeline.ts';
import { dayLines, type Recap } from './recap.ts';
import { insightsFrame } from '../insights/index.ts';
import { INSIGHTS_DEFAULT } from '../insights/types.ts';
import { PANEL_MAX_ROWS, PANEL_MIN_ROWS, panelEntries, type PanelEntry } from './actions-panel.ts';
import { inboxCursor, type Toast } from './keys.ts';
import { updateChip, updatePane } from './update-pane.ts';
import { caffeinateChip, caffeinatePane } from './caffeinate-pane.ts';
import { servicesPane } from './services-pane.ts';
import { statusPane } from './status-pane.ts';
import { unreadCount, type InboxEntry } from '../notify/inbox.ts';

/** The lane of a GitLab tab line, when it is a pinned project's default-branch line (or its placeholder) with a release profile. */
function laneOf(d: GlTabData, l: SectionLine): LaneView | null {
  return l.ref && (l.ref.kind === 'master' || l.ref.kind === 'project') ? d.lanes?.[l.ref.id] ?? null : null;
}
import { CHANNEL_MARK, CHANNEL_UNCONFIRMED, canReply, channelLive, channelRequest } from './channel.ts';

/** GitLab facts for the header; null when the module is off. */
export interface GlHealth {
  master: { glyphs: string; tone: 'ok' | 'bad' | 'wait' } | null;
  /** Every project's default-branch strip, by short name (pinned first); two or more are drawn named, so none is mistaken for another. */
  masters?: Array<{ project: string; glyphs: string; tone: 'ok' | 'bad' | 'wait' }>;
  reviews: number;
  /** Age of the watcher's data; null before its first poll. */
  ageMs: number | null;
  stale: Staleness;
  auth: boolean;
}

export interface LayoutInput {
  /** The Agents list as drawn (frozen, filtered, folded). */
  items: Item[];
  quota: QuotaView;
  /** One-line warning under the header (notifications blocked), or null. */
  warning: string | null;
  quiet: boolean;
  now: number;
  /** The selected session's transcript tail. */
  peek: PeekItem[];
  /** Archived rows not shown, for the tab bar. */
  hiddenArchived: number;
  /** Last lines of the selected row's red job log (GitLab module), shown when the detail is focused. */
  ciLog?: string[];
  /** GitLab module: the GitLab tab's lines (default-branch health, reviews, todos ...); empty or absent = nothing to show. */
  gitlab?: SectionLine[];
  /** Details of the GitLab line the cursor is on (built from the watcher's caches). */
  glPeek?: GlPeek | null;
  /** The attention queue (space); its length shows as ⎵ n. */
  queue?: AttentionEntry[];
  /** The list's order is frozen and the live one differs: ↻ in the header. */
  pending?: boolean;
  health?: GlHealth | null;
  /** The reducer's view of the frame; built from `items` and `gitlab` when absent. */
  ctx?: DashCtx;
  /** The GitLab tab as MR rows, master and groups (the runner's caches); without it the tab lists the section lines. */
  glTab?: { items: GlItem[]; data: GlTabData } | null;
  /** The open log pane's data (the runner's latest read); absent while the first read is on its way. */
  glLog?: LogData | null;
  /** The job the log pane shows is still running. */
  glLogRunning?: boolean;
  /** The job the log pane shows has not started (created, pending, preparing…): no log yet, read again until there is one. */
  glLogWaiting?: boolean;
  /** The Day tab's timeline data, read by the runner while the tab is shown. */
  timeline?: TimelineData | null;
  /** The Day tab's end-of-day recap (recap.ts), read by the runner while the tab is shown. */
  recap?: Recap | null;
  /** The Insights tab's data for its shown sub-view (readInsights), read by the runner; null before the first read. */
  insights?: unknown;
  /** dashboard.actionsPanel: the ACTIONS panel under the list when it leaves room (default on). */
  actionsPanel?: boolean;
}

export interface Size { cols: number; rows: number }

type Paint = (code: string, s: string) => string;
const painter = (on: boolean): Paint => (code, s) => (on ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);

const ORANGE = '38;5;208';
const TONE_CODE: Record<Tone, string> = { ok: '32', bad: '31', wait: '33', none: '90' };
const CI_TONE: Record<string, string> = { ok: '32', bad: '31', wait: '33' };

/** Under this many columns the list and the detail share no screen: → shows the detail full width. */
export const SPLIT_MIN_COLS = 100;
export const LIST_MIN = 34;
export const LIST_MAX = 56;
/** The GitLab tab's list may grow wider: an MR row carries a title and a stage strip. */
export const GL_LIST_MAX = 72;

/**
 * The list's width beside the detail: the width its rows need (`need`: longest title + the fixed columns), within
 * [LIST_MIN, LIST_MAX] and never over 40% of the columns. The detail gets the rest.
 */
export function listWidth(cols: number, need = 0, max = LIST_MAX): number {
  return Math.min(Math.max(LIST_MIN, Math.min(max, need)), Math.floor(cols * 0.4));
}

/** What the drawn list needs to show every title whole: the row's columns (sized to these rows) + the longest title (Agents), or a cursor + the longest line (GitLab). */
export function listNeed(tab: 'agents' | 'gitlab', items: Item[], gitlab: SectionLine[] = [], glTab?: GlItem[] | null): number {
  if (tab === 'gitlab' && glTab) {
    const row = (ref: string, mid: string, strip: string) => ROW_FIXED + Math.max(REF_W, strWidth(ref)) + strWidth(mid) + (strip ? 2 + strWidth(strip) : 0);
    return glTab.reduce((m, it) => Math.max(m, it.kind === 'mr' ? row('!' + it.m.mr.iid, mrListTitle(it.m.mr.title), glanceStrip(it.m.mr.pipeline) ? '' : stageStrip(it.m.mr.pipeline)) : it.kind === 'line' ? (it.line.master ? row(it.line.master.ref, it.phrase ?? '', it.line.master.glyphs) : 5 + strWidth(it.line.text)) : it.kind === 'group' ? 14 + strWidth(it.label) : 0), 0);
  }
  if (tab === 'gitlab') return 3 + gitlab.reduce((m, l) => Math.max(m, strWidth(l.text)), 0);
  const rows = items.flatMap((it) => (it.kind === 'row' ? [it.row] : []));
  // a pinned project's release line wants its short form whole
  const rel = items.reduce((m, it) => (it.kind === 'release' ? Math.max(m, 4 + strWidth(it.short ?? it.text)) : m), 0);
  return Math.max(rel, rowFixed(rowCols(rows)) + rows.reduce((m, r) => Math.max(m, strWidth(listTitle(r))), 0));
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

export function fmtUsd(n: number): string {
  if (n >= 1000) return '$' + (n / 1000).toFixed(1) + 'k';
  if (n >= 100) return '$' + Math.round(n);
  return '$' + n.toFixed(2);
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** A 6-cell usage bar, like the statusline's. */
export function quotaBar(pct: number, cells = 6): string {
  const full = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return '▰'.repeat(full) + '▱'.repeat(cells - full);
}

/** When a window resets: "14:20" within the next 24 h, else "Sun 20:00". Accepts epoch seconds (statusline resets_at) or ms. */
export function resetText(at: number, now: number): string {
  const ms = at < 1e12 ? at * 1000 : at;
  if (ms - now < 24 * 3_600_000) return hhmm(ms);
  return new Date(ms).toLocaleDateString('en-GB', { weekday: 'short' }) + ' ' + hhmm(ms);
}

export function quotaText(q: QuotaView, c: Paint): string {
  const part = (label: string, p: Projection | null): string | null => {
    if (!p) return null;
    const pct = Math.round(p.pct);
    const col = pct >= 80 ? '31' : pct >= 50 ? '33' : '32';
    let t = label + ' ' + c(col, pct + '%');
    if (p.hitAt !== null) t += c('31', ' → limit ~' + hhmm(p.hitAt));
    return t;
  };
  return [part('5h', q.five), part('7d', q.seven)].filter((x): x is string => !!x).join(' · ');
}

// ---------- header ----------

export interface HeaderInput {
  rows: DashRow[];
  queue: number;
  pending: boolean;
  health: GlHealth | null;
  quota: QuotaView;
  now: number;
  /** Unread inbox entries: "✉ 3", never dropped. */
  unread?: number;
  /** The update chip (update-pane.ts): "⬆ 3" commits wait, or "⟳ updated · U" once the installed copy was replaced. Never dropped. */
  update?: { text: string; reload: boolean; warn: boolean } | null;
  /** The keep-awake chip ("☕ 1h12"), while caffeinate runs. */
  caffeinate?: string | null;
}

/**
 * The header, dropping parts until it fits, in this order: clock, 7d, reviews, the 5h projection, the 5h %, the
 * working/done counts, then the GitLab data age (a lone red "!" when stale). Needs-you, ⎵ and master are never dropped.
 */
export function headerLine(h: HeaderInput, cols: number, c: Paint): string {
  const n = (st: string) => h.rows.filter((r) => rowState(r) === st).length;
  const need = n('needs-you');
  const pctCol = (p: number) => (p >= 80 ? '31' : p >= 50 ? '33' : '32');
  const g = h.health;
  const notFresh = !!g && g.stale !== 'fresh';
  const build = (drop: number): string => {
    const waiting = [need ? c('1;33', '✋' + need + ' need you') : null, h.queue ? c('1', '⎵' + h.queue) : null].filter((x): x is string => x !== null);
    const left = (waiting.length ? waiting.join(' · ') : c('90', 'all clear')) + (h.pending ? c('36', ' ↻') : '') + (h.unread ? ' ' + c('1;36', '✉ ' + h.unread) : '') + (h.update ? ' ' + c(h.update.reload ? '1;32' : h.update.warn ? '33' : '36', h.update.text) : '') + (h.caffeinate ? ' ' + c('33', h.caffeinate) : '');
    const parts: string[] = [left];
    if ((g?.masters?.length ?? 0) > 1) parts.push(g!.masters!.map((m) => m.project + ' ' + paintGlyphs(drop < 4 ? m.glyphs : [...m.glyphs][0] ?? '', c, notFresh)).join('  '));
    else if (g?.master) parts.push('master ' + paintGlyphs(g.master.glyphs.replace(/\s+/g, ''), c, notFresh));
    if (drop < 6) {
      const bad = n('failed') + n('stuck');
      parts.push(c('32', '●') + n('working') + ' working ' + (n('shipping') ? c('36', SHIP_GLYPH) + n('shipping') + ' shipping ' : '') + '✓' + n('done') + ' done' + (bad ? ' ' + c('31', '!' + bad) : ''));
    }
    if (g && drop < 3) parts.push('reviews ' + g.reviews);
    if (g) {
      const code = g.stale === 'dead' ? '31' : g.stale === 'stale' ? '33' : '90';
      if (drop < 7) parts.push(c(code, g.auth ? 'gl auth!' : 'gl ' + (g.ageMs === null ? '…' : formatAge(g.ageMs))));
      else if (notFresh) parts.push(c('31', '!'));
    }
    const q: string[] = [];
    const five = h.quota.five;
    if (five && drop < 5) {
      const pct = Math.round(five.pct);
      q.push('5h ' + (drop < 3 ? c(pctCol(pct), quotaBar(pct)) + ' ' : '') + c(pctCol(pct), pct + '%') + (drop < 4 ? c('90', ' ↻' + resetText(five.resetsAt, h.now)) : '') + (five.hitAt !== null && drop < 4 ? c('31', ' → ~' + hhmm(five.hitAt)) : ''));
    }
    const seven = h.quota.seven;
    if (seven && drop < 2) {
      const pct = Math.round(seven.pct);
      q.push('7d ' + (drop < 1 ? c(pctCol(pct), quotaBar(pct)) + ' ' : '') + c(pctCol(pct), pct + '%') + c('90', ' ↻' + resetText(seven.resetsAt, h.now)) + (seven.hitAt !== null ? c('31', ' → ~' + resetText(seven.hitAt, h.now)) : ''));
    }
    if (q.length) parts.push(q.join(' · '));
    if (drop < 1) parts.push(hhmm(h.now));
    return ' ' + parts.join(c('90', ' │ '));
  };
  for (let drop = 0; drop <= 7; drop++) {
    const line = build(drop);
    if (visibleWidth(line) <= cols) return line;
  }
  return truncateVisible(build(7), cols);
}

// ---------- the Agents list ----------

export interface RowOpts { /** a detail pane sits beside the list: the title takes all the free width and the inline detail is dropped */ beside?: boolean; unseen?: boolean; attention?: boolean; stale?: boolean; now?: number; /** the frame's column widths (see rowCols); alone, the row sizes them to itself */ cols?: RowCols }

/** The widths of a list row's columns, computed once per frame over the rows shown so the columns line up and no blank cell is reserved. */
export interface RowCols { numW: number; glyphW: number; /** 0: phases are off, no cell and no separator */ phaseW: number; ageW: number; /** some row shown has a merge request */ mr: boolean; /** the MR cell's width: its glyph, then "!iid+N" for a session that owns MRs (1 when no row has a link) */ mrW?: number; /** the ship track column (ci tr ma st): some row has one and the list is wide enough */ track?: boolean; /** the cost column ("$4.12", right-aligned): some row's transcript was read and the list is wide enough */ cost?: boolean; costW?: number }

/** The ship track cell: four glyphs, two spaces apart ("✓  ✓  ✓  ⏸"), under the header "ci tr ma st". */
export const TRACK_W = 10;
export const TRACK_LABEL = 'ci tr ma st';
/** The title keeps at least this many columns: the track is dropped first when the list is narrow. */
const TRACK_TITLE_MIN = 16;

/** The row's track cell: its top MR's four stations, each measured into one column ("?" when wider). */
export function trackCell(r: DashRow, c: Paint, stale: boolean): string {
  const s = r.ship?.[0];
  if (!s) return ' '.repeat(TRACK_W);
  return s.track.map((x) => c(stale || x.tone === 'none' ? '90' : TONE_CODE[x.tone], cell(x.g, 1))).join('  ');
}

/**
 * Drops the emoji variation selector: "⚔️" (a text character + VS16) is two cells to strWidth but one to Terminal.app, which paints
 * it wide over the next cell and leaves the rest of the row one column short. Bare "⚔" is one cell everywhere and the cell pads it.
 */
export const narrowEmoji = (g: string): string => g.replace(/\u{FE0F}/gu, '');

/** A glyph in a cell of `w` columns: measured, and one wider than its cell becomes "?". */
function cell(g: string, w: number): string {
  g = narrowEmoji(g);
  return padW(strWidth(g) > w ? '?' : g, w);
}

/** The column widths for `rows`: digits of the longest number, widest state glyph (1, 2 with a ✋ row) and phase emoji (both capped at 2), widest age cell, MR column only if some row has an MR. */
export function rowCols(rows: DashRow[], now?: number): RowCols {
  const plainPaint: Paint = (_c, s) => s;
  const cols: RowCols = { numW: 1, glyphW: 1, phaseW: 0, ageW: 0, mr: false, mrW: 1 };
  for (const r of rows) {
    cols.numW = Math.max(cols.numW, String(r.s.number).length);
    cols.glyphW = Math.max(cols.glyphW, Math.min(2, strWidth(rowGlyph(r))));
    cols.phaseW = Math.max(cols.phaseW, Math.min(2, strWidth(narrowEmoji(r.s.phase?.emoji ?? ''))));
    cols.ageW = Math.max(cols.ageW, visibleWidth(ageCell(r, plainPaint, { now })));
    if ((r.ci ? r.ci.view.tone : r.pr ? r.pr.tone : null) || r.links?.length) cols.mr = true;
    cols.mrW = Math.max(cols.mrW ?? 1, visibleWidth(mrCell(r, plainPaint, false)));
    if (r.ship?.length) cols.track = true;
    if (r.costUsd != null) { cols.cost = true; cols.costW = Math.max(cols.costW ?? 0, fmtUsd(r.costUsd).length); }
  }
  return cols;
}

/** The columns of a row that are not its title: dot, cursor, number, glyph, phase cell, age, MR column, one separator each and a right margin. */
export function rowFixed(k: RowCols): number {
  return 7 + k.numW + k.glyphW + k.ageW + (k.phaseW ? 1 + k.phaseW : 0) + (k.mr ? 1 + (k.mrW ?? 1) : 0) + (k.track ? 1 + TRACK_W : 0) + (k.cost ? 1 + (k.costW ?? 0) : 0);
}

/** The MR column: ✗ red · ● running or waiting · ✓ green · ⇡ on a merge train. */
function mrGlyph(r: DashRow, c: Paint, stale: boolean): string {
  const tone: Tone | null = r.ci ? r.ci.view.tone : r.pr ? r.pr.tone : null;
  if (!tone) return ' ';
  const g = r.ci?.mr.train ? '⇡' : tone === 'bad' ? '✗' : tone === 'ok' ? '✓' : '●';
  return c(stale ? '90' : TONE_CODE[tone], g);
}

/**
 * The MR column: the most urgent owned MR's glyph (the branch MR's CI tone when that is the one), then "!iid" and "+N" for the
 * others it owns ("✗!231+1"). A row with no link keeps the bare glyph.
 */
function mrCell(r: DashRow, c: Paint, stale: boolean): string {
  const links = r.links ?? [];
  const top: RowLink | undefined = links[0];
  if (!top) return mrGlyph(r, c, stale);
  const sameAsCi = !!r.ci && top.key === linkKey(r.ci.mr.projectPath, r.ci.mr.iid);
  const g = sameAsCi ? mrGlyph(r, c, stale) : c(stale ? '90' : TONE_CODE[top.tone], top.glyph);
  return g + c(stale ? '90' : '', '!' + top.iid) + (links.length > 1 ? c('90', '+' + (links.length - 1)) : '');
}

/** The age cell, as wide as its text (the list pads it to the widest): train ETA "⇡11:42" > "4m❄" when the cache is cold or about to be > plain age. */
function ageCell(r: DashRow, c: Paint, o: RowOpts): string {
  if (r.etaAt != null && (r.ci?.mr.train || r.s.phase?.id === 'shipping')) {
    // past its ETA the car is late: a time that slides with the clock would promise a merge that is not coming
    return o.now !== undefined && r.etaAt <= o.now ? c('33', '⇡late') : c('36', '⇡' + hhmm(r.etaAt));
  }
  const raw = formatAge(r.s.ageMs);
  const idleish = r.s.state === 'idle' || r.s.state === 'done';
  const cold = idleish && (r.coldMin !== null || (r.coldInMs != null && r.coldInMs <= 60_000));
  if (cold) return raw + c(o.attention ? '1;36' : '2;36', '❄');
  const t = r.s.ageing === 'stale' ? c('31', raw) : r.s.ageing === 'aging' ? c('33', raw) : raw;
  return t;
}

const GLYPH_CODE: Record<string, string> = { 'needs-you': '33', working: '32', shipping: '36', failed: '31', stuck: '31', done: '90', idle: '90' };
/** A glyph cell of 2 columns: the glyph is measured, and one wider than its cell becomes "?". */
export function glyphCell(g: string): string {
  return cell(g, 2);
}

/** The list's title: the session's name without its leading emoji (the phase emoji has its own cell in the row). */
export function listTitle(r: DashRow): string {
  return (r.pinned ? '★ ' : '') + (channelLive(r) ? CHANNEL_MARK + ' ' : '') + cloudMark(r.s) + stripLeadingEmoji(r.s.title);
}

/**
 * One session line of the list, exactly `width` columns: "• ▸ 1 ✋ Reprise occasion    4m ✗ ". The column widths come from
 * `o.cols` (frame level, see rowCols), single spaces between columns and a space margin each side. The title takes all the
 * free width; the age is right-aligned before the MR column (present only if some row has an MR). With no detail pane beside the list (`o.beside`
 * unset) and from 60 columns, the row's detail (what it waits on, its CI line) follows the title, which keeps up to
 * 60% of the free width.
 */
export function rowLine(r: DashRow, selected: boolean, width: number, c: Paint, o: RowOpts = {}): string {
  const s = r.s;
  const dot = o.unseen ? c('1;36', '•') : ' ';
  const marker = selected ? c('1;36', '▸') : ' ';
  const k = o.cols ?? rowCols([r], o.now);
  const num = String(s.number).padStart(k.numW);
  const glyph = c(GLYPH_CODE[rowState(r)] ?? '', cell(rowGlyph(r), k.glyphW));
  // the lifecycle phase emoji, measured into its cell (no cell at all when phases are off)
  const phase = k.phaseW ? cell(s.phase?.emoji ?? '', k.phaseW) + ' ' : '';
  const right = ' ' + padW(ageCell(r, c, o), k.ageW, true) + (k.mr ? ' ' + padW(mrCell(r, c, !!o.stale), k.mrW ?? 1) : '') + (k.track ? ' ' + trackCell(r, c, !!o.stale) : '') + (k.cost ? ' ' + padW(r.costUsd != null ? c('90', fmtUsd(r.costUsd)) : '', k.costW ?? 0, true) : '') + ' ';
  const fixed = 3 + k.numW + 1 + k.glyphW + 1 + (k.phaseW ? k.phaseW + 1 : 0) + visibleWidth(right);
  const room = Math.max(4, width - fixed);
  let mid: string;
  const titleText = listTitle(r);
  if (width >= 60 && !o.beside) {
    const titleW = Math.max(8, Math.min(strWidth(titleText), Math.floor(room * 0.6)));
    const detailW = Math.max(0, room - titleW - 2);
    const title = padW(clipW(titleText, titleW), titleW);
    const d = clipW(rowDetail(r), detailW);
    const dc = s.state === 'needs-you' ? '33' : s.state === 'failed' || s.state === 'stuck' || r.ci?.view.tone === 'bad' ? '31' : '90';
    mid = (selected ? c('1', title) : r.archived ? c('90', title) : title) + '  ' + padW(d ? c(dc, d) : '', detailW);
  } else {
    const title = padW(clipW(titleText, room), room);
    mid = selected ? c('1', title) : r.archived ? c('90', title) : title;
  }
  return padW(truncateVisible(dot + marker + ' ' + num + ' ' + glyph + ' ' + phase + mid + right, width), width);
}

/** The row's detail text: what the session waits on first, then its merge request's CI line (or the other way round when nothing waits). */
export function rowDetail(r: DashRow): string {
  const d = detailWithCi(r.s, r.ci?.view.line);
  return sanitize(r.shipping ? r.shipping.label + (d ? ' · ' + d : '') : d);
}

function listLines(items: Item[], ui: UiState, width: number, c: Paint, o: { known: Record<string, string>; queue: Set<string>; stale: boolean; now: number; beside?: boolean }): { lines: string[]; sel: number; keys: Array<string | null> } {
  const lines: string[] = [];
  const keys: Array<string | null> = [];
  let sel = 0;
  const cols = rowCols(items.flatMap((it) => (it.kind === 'row' ? [it.row] : [])), o.now);
  // the track is the first column to go when the list is narrow
  if (cols.track && width - rowFixed(cols) < TRACK_TITLE_MIN) cols.track = false;
  // then the cost column
  if (cols.cost && width - rowFixed(cols) < TRACK_TITLE_MIN) cols.cost = false;
  let labelled = false;
  for (const it of items) {
    keys.push(it.kind === 'header' ? null : itemKey(it));
    if (it.kind === 'header') {
      const head = ' ' + c('1;90', clipW(it.label, width - 2));
      // the first group heading carries the track's column names, over the track
      if (cols.track && !labelled && it.label !== 'RELEASES (pinned)' && visibleWidth(head) + TRACK_LABEL.length + 2 <= width) {
        labelled = true;
        lines.push(padW(head, width - TRACK_LABEL.length) + c('90', TRACK_LABEL));
      } else lines.push(padW(head, width));
    } else if (it.kind === 'release') {
      const isSel = ui.selectedId === itemKey(it);
      if (isSel) sel = lines.length;
      const code = o.stale ? '90' : it.tone ? TONE_CODE[it.tone] : '';
      const text = clipW(strWidth(it.text) <= width - 4 || !it.short ? it.text : it.short, width - 4);
      lines.push(padW(truncateVisible(' ' + (isSel ? c('1;36', '▸') : ' ') + ' ' + (code ? c(code, text) : text), width), width));
    }
    else if (it.kind === 'resume') {
      const isSel = ui.selectedId === itemKey(it);
      if (isSel) sel = lines.length;
      lines.push(resumeLine(it.entry, isSel, width, c, o.now));
    }
    else if (it.kind === 'fold') {
      const isSel = ui.selectedId === itemKey(it);
      if (isSel) sel = lines.length;
      lines.push(padW(truncateVisible(' ' + (isSel ? c('1;36', '▸') : ' ') + ' ' + c('1;90', it.label + ' (' + it.count + ')') + c('90', itemKey(it) === RESUME_FOLD ? '  → expand' : '  → open'), width), width));
    } else {
      const isSel = it.row.s.id === ui.selectedId;
      if (isSel) sel = lines.length;
      lines.push(rowLine(it.row, isSel, width, c, { unseen: isUnseen(o.known, it.row), attention: o.queue.has(it.row.s.id), stale: o.stale, now: o.now, beside: o.beside, cols }));
    }
  }
  return { lines, sel, keys };
}

/**
 * The lines that fit in `h` rows with the selected one kept in view, and the key (session id, fold, GitLab line) of each.
 * Sticky: `prev` is the previous first row and it moves only when the selection leaves the viewport (just far enough, a group
 * header above the first row comes along), so a click does not slide the list under the cursor. Pure: the caller keeps `start`.
 */
export function scrollTo(lines: string[], keys: Array<string | null>, sel: number, h: number, prev = 0): { lines: string[]; keys: Array<string | null>; start: number } {
  if (lines.length <= h) return { lines, keys, start: 0 };
  let start = Math.max(0, Math.min(prev, lines.length - h));
  if (sel < start) {
    start = sel;
    while (start > 0 && keys[start - 1] === null) start--;
  } else {
    // a row's own lines (same key right under it: an MR's glance line) stay in view with it
    let end = sel;
    while (keys[sel] !== null && keys[end + 1] === keys[sel]) end++;
    if (end >= start + h) start = end - h + 1;
  }
  start = Math.max(0, Math.min(start, lines.length - h));
  return { lines: lines.slice(start, start + h), keys: keys.slice(start, start + h), start };
}

// ---------- the Agents detail ----------

function infoLines(r: DashRow): string[] {
  const i = r.info;
  if (!i) return [];
  const out: string[] = [];
  const where = [i.branch ? 'branch ' + i.branch : null, i.worktree ? 'worktree ' + i.worktree : null].filter(Boolean).join(' · ');
  if (where) out.push(where);
  if (i.merged) out.push('merged !' + i.merged.number + '  ' + i.merged.url);
  if (i.review && !r.ci) {
    const rv = i.review;
    out.push((rv.kind === 'mr' ? '!' : '#') + rv.number + '  pipeline ' + rv.pipeline + ' · review ' + rv.review + (rv.conflicts ? ' · conflicts' : '') + '  ' + rv.url);
  }
  if (i.collision && i.collision.otherSessionIds.length) out.push('⚠ same tree as ' + i.collision.otherSessionIds.length + ' other session(s)' + (i.collision.sharedFiles.length ? ': ' + i.collision.sharedFiles.slice(0, 3).join(', ') : ''));
  return out;
}

/** Transcript items as "Last from agent" lines: text only, a run of tool calls collapses to "⚙ N tool calls", never their input. */
export function lastFromAgent(items: PeekItem[], w: number, c: Paint, opts: { showPending?: boolean } = {}): string[] {
  // the runner hands back the same array until the transcript changes: markdown is rendered once per (items, width, colour), not every tick
  const memoKey = w + '|' + !!opts.showPending + '|' + c('1', 'x');
  const hit = lastMemo.get(items);
  if (hit && hit.key === memoKey) return hit.lines;
  const lines = lastFromAgentUncached(items, w, c, opts);
  lastMemo.set(items, { key: memoKey, lines });
  return lines;
}
const lastMemo = new WeakMap<PeekItem[], { key: string; lines: string[] }>();

function lastFromAgentUncached(items: PeekItem[], w: number, c: Paint, opts: { showPending?: boolean }): string[] {
  const out: string[] = [];
  let tools = 0;
  const flush = () => {
    if (tools) out.push(c('90', '⚙ ' + tools + ' tool call' + (tools === 1 ? '' : 's')));
    tools = 0;
  };
  for (const it of items) {
    // a call still running is one more tool call; a question waiting on the user shows in the Wants block instead
    if (it.k === 'tool' || (it.k === 'pending' && !opts.showPending)) { tools++; continue; }
    flush();
    if (it.k === 'assistant') out.push(...renderMarkdown(sanitize(it.text), w, c));
    else if (it.k === 'user') for (const l of renderMarkdown(sanitize(it.text), w - 2, c, '36').slice(0, 2)) out.push(c('36', '› ') + l);
    else for (const l of wrapText(sanitize(it.text), w - 2).slice(0, 4)) out.push(c('33', '⏳ ' + l));
  }
  flush();
  return out;
}

function meter(pct: number): string {
  const n = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return '▰'.repeat(n) + '▱'.repeat(10 - n);
}

/** The compact meters line: context, cost, cache, dev-stack ports. */
export function metersLine(r: DashRow, c: Paint): string {
  const bits: string[] = [];
  const ctxCode = r.ctxLevel === 'red' ? '1;31' : r.ctxLevel === 'ok' ? '' : ORANGE;
  if (r.ctxPct !== null) bits.push('ctx ' + c(ctxCode, meter(r.ctxPct) + ' ' + r.ctxPct + '%') + (r.ctxTokens !== null ? ' ' + fmtTokens(r.ctxTokens) : ''));
  else if (r.ctxTokens !== null) bits.push('ctx ' + c(ctxCode, fmtTokens(r.ctxTokens)));
  if (r.costUsd !== null) bits.push(fmtUsd(r.costUsd) + (r.costToday ? ' (today ' + fmtUsd(r.costToday) + ')' : '') + (r.tokens ? c('90', ' ' + fmtTokens(r.tokens.in) + ' tok in · ' + fmtTokens(r.tokens.out) + ' out') : ''));
  if (r.coldMin !== null) bits.push(c('36', '❄ cold ' + (r.coldMin >= 60 ? Math.floor(r.coldMin / 60) + 'h' : r.coldMin + 'm')));
  else if (r.coldInMs != null) bits.push('cache warm ' + Math.ceil(r.coldInMs / 60_000) + 'm');
  const ds = r.info?.devStack;
  if (ds) bits.push('ports ' + (Object.entries(ds.ports).map(([k, v]) => k + ' :' + v).join(', ') || 'none') + (ds.running ? '' : ' (stopped)'));
  return bits.join(c('90', ' · '));
}

/**
 * The MRs a session owns, one line each (glyph, !iid, title, state, why), most urgent first. A single MR that is the one the
 * CI line above already shows only gets its why.
 */
export function linkLines(r: DashRow, tw: number, c: Paint, focused: boolean, stale: boolean): string[] {
  const links = r.links ?? [];
  if (!links.length) return [];
  const why = (l: RowLink) => whyText(l.source, l.at);
  if (links.length === 1 && r.ci && links[0].key === linkKey(r.ci.mr.projectPath, r.ci.mr.iid)) return [c('90', clipW('!' + links[0].iid + ' ' + why(links[0]) + ' · m jumps to it', tw))];
  const out = [c('1;90', links.length + ' MR' + (links.length === 1 ? '' : 's') + ' · m jumps')];
  const shown = links.slice(0, focused ? 8 : 4);
  for (const l of shown) {
    const tail = ' · ' + l.state + ' · ' + why(l);
    const head = '!' + l.iid + ' ';
    const titleW = Math.max(4, tw - 2 - strWidth(head) - strWidth(tail));
    out.push(c(stale ? '90' : TONE_CODE[l.tone], l.glyph) + ' ' + c('1', head) + clipW(sanitize(l.title ?? l.projectPath).replace(/\s+/g, ' '), titleW) + c('90', tail));
  }
  if (links.length > shown.length) out.push(c('90', '+' + (links.length - shown.length) + ' more (→ shows up to 8)'));
  return out.map((l) => truncateVisible(l, tw));
}

/**
 * The SHIP block: one MR per entry, "!228 title (created by this session 15:41)" then its way out
 * ("merged 16:02 ▸ train ✓ ▸ master f0caaff3 ✓ ▸ staging ⏸ approve:staging waiting"). Up to 3 MRs, 8 when focused.
 */
export function shipLines(r: DashRow, tw: number, c: Paint, focused: boolean, stale: boolean): string[] {
  const ships = r.ship ?? [];
  if (!ships.length) return [];
  const links = new Map((r.links ?? []).map((l) => [l.key, l] as const));
  const out = [c('1;90', 'SHIP') + c('90', ' · m jumps to the MR')];
  const shown = ships.slice(0, focused ? 8 : 3);
  for (const s of shown) {
    const l = links.get(s.key);
    const why = l ? ' (' + whyText(l.source, l.at) + ')' : '';
    const head = '!' + s.iid + ' ';
    const titleW = Math.max(4, tw - strWidth(head) - strWidth(why));
    out.push(c('1', head) + clipW(sanitize(s.title).replace(/\s+/g, ' '), titleW) + c('90', why));
    const tone = s.track.some((x) => x.tone === 'bad') ? 'bad' : s.onProduction ? 'ok' : null;
    out.push('  ' + c(stale ? '90' : tone ? TONE_CODE[tone] : '', clipW(sanitize(s.text), tw - 2)));
  }
  if (ships.length > shown.length) out.push(c('90', '+' + (ships.length - shown.length) + ' more (→ shows up to 8)'));
  return out.map((l) => truncateVisible(l, tw));
}

/**
 * The detail of a session, in a fixed order: state line (the phase emoji shows here only) · Wants (needs-you) · Last from
 * agent (takes the remaining height) · MR strip (2 lines; every CI line and the red log tail when the detail is focused) ·
 * meters · handoff next step (idle / done).
 */
export function detailPane(r: DashRow | null, peek: PeekItem[], w: number, h: number, c: Paint, o: { focused?: boolean; ciLog?: string[]; stale?: boolean; resume?: ResumeEntry } = {}): string[] {
  if (!r) return [c('90', ' no session selected')];
  const s = r.s;
  const tw = Math.max(10, w - 2);
  const L = (t: string) => ' ' + t;
  const head: string[] = [];
  const phase = s.phase ? s.phase.emoji + ' ' + s.phase.id : null;
  const stateBits = [r.shipping ? c('36', SHIP_GLYPH + ' shipping') : c(GLYPH_CODE[s.state] ?? '', listGlyph(s) + ' ' + s.state), r.shipping ? c('36', r.shipping.detail) : null, phase, formatAge(s.ageMs), s.project, r.channel ? (channelLive(r) ? c('36', CHANNEL_MARK + ' channel') : c('90', CHANNEL_UNCONFIRMED)) : null].filter(Boolean).join(c('90', ' · '));
  head.push(L(c('1', clipW((s.state === 'ended' ? '' : s.number + ' ') + displayTitle(s), tw))));
  head.push(L(truncateVisible(stateBits, tw)));
  const rs = o.resume;
  if (rs) {
    // an ended session left unfinished (TO RESUME): when and how it ended, what it left, and the two keys
    const ended = new Date(rs.endedAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '');
    head.push(L(c('90', clipW('ended ' + ended + ' · ' + (rs.exited ? 'closed' : 'interrupted') + (rs.lastState ? ' · last state ' + rs.lastState : '') + (rs.dismissed ? ' · dismissed' : '') + ' · ' + rs.cwd, tw))));
    head.push(L(c('36', clipW('R reopen (claude --resume ' + rs.id.slice(0, 8) + '… in a new Terminal tab) · x ' + (rs.dismissed ? 'undismiss' : 'dismiss'), tw))));
  } else if (s.state === 'needs-you') {
    head.push(L(c('1;33', 'Wants')));
    const what = s.reason ? (s.reason.kind === 'unknown' ? '' : s.reason.kind + ': ') + s.reason.detail : 'your input';
    for (const l of wrapText(sanitize(what), tw).slice(0, 3)) head.push(L(c('33', l)));
    const pend = peek.filter((p) => p.k === 'pending');
    for (const p of pend.slice(-1)) for (const l of wrapText(sanitize(p.text), tw).slice(0, 4)) head.push(L(c('33', l)));
    // the channel's permission request (phase 3): a / d answer it, only once the detail is focused
    const req = channelRequest(r);
    if (req) {
      head.push(L(c('36', clipW(CHANNEL_MARK + ' ' + sanitize(req.tool_name) + ': ' + sanitize(req.description), tw))));
      for (const l of wrapText(sanitize(req.input_preview), tw).slice(0, 3)) head.push(L(c('90', l)));
      head.push(L(o.focused ? c('1', 'a allow · d deny · r reply') : c('90', '→ then a allow · d deny · r reply')));
    } else if (canReply(r)) head.push(L(c('90', o.focused ? 'r reply' : '→ then r reply')));
  } else {
    const d = detailOf(s);
    if (d) for (const l of wrapText(sanitize(d), tw).slice(0, 2)) head.push(L(c(s.state === 'failed' || s.state === 'stuck' ? '31' : '90', l)));
  }
  const tail: string[] = [];
  if (r.ci) {
    const v = r.ci.view;
    const code = o.stale ? '90' : CI_TONE[v.tone] ?? '';
    tail.push(L(c(code, clipW(v.label + ' ' + v.line, tw)) + (r.ci.snoozed ? c('90', ' · snoozed ' + r.ci.snoozed) : '')));
    const details = o.focused ? v.details.slice(0, 14) : v.details.slice(0, 1);
    for (const l of details) tail.push(L(c(l.dim || o.stale ? '90' : (l.tone && CI_TONE[l.tone]) || '', clipW(l.text, tw))));
    if (o.focused && o.ciLog?.length) {
      tail.push(L(c('90', 'log tail' + (r.ci.logPath ? ' (' + r.ci.logPath + ')' : '') + ':')));
      for (const l of o.ciLog.slice(-6)) tail.push(L(c('90', '│ ' + clipW(sanitize(l), tw - 2))));
    }
  }
  const ship = shipLines(r, tw, c, !!o.focused, !!o.stale);
  tail.push(...(ship.length ? ship : linkLines(r, tw, c, !!o.focused, !!o.stale)).map(L));
  if (rs?.mrs.length) {
    tail.push(L(c('1;90', rs.mrs.length + ' MR' + (rs.mrs.length === 1 ? '' : 's'))));
    for (const m of rs.mrs.slice(0, o.focused ? 8 : 3)) tail.push(L(c(o.stale ? '90' : TONE_CODE[m.tone], clipW(m.text, tw)) + c('90', clipW(m.title ? '  ' + sanitize(m.title).replace(/\s+/g, ' ') : '', Math.max(0, tw - strWidth(m.text))))));
  }
  if (rs) tail.push(L(c('36', clipW('next: ' + (rs.next ? sanitize(rs.next) : rs.signals.includes('state') ? '(no handoff) it ended while ' + rs.lastState : '(no handoff next step)'), tw))));
  for (const l of infoLines(r).slice(0, o.focused ? 4 : 2)) tail.push(L(c('90', clipW(l, tw))));
  if ((s.state === 'idle' || s.state === 'done') && r.info?.handoff) {
    const hd = r.info.handoff;
    tail.push(L(c('36', clipW('next: ' + (hd.nextStep ?? 'no next step') + ' (handoff ' + formatAge(hd.ageMs) + ' old' + (hd.stale ? ', stale' : '') + ')', tw))));
  }
  const m = metersLine(r, c);
  if (m) tail.push(L(truncateVisible(m, tw)));
  // "Last from agent" takes every remaining row, anchored to the bottom (blank rows go above its heading); the meters stay on the last row
  const room = h - head.length - tail.length - 1;
  let mid: string[] = [];
  if (room > 0) {
    const last = lastFromAgent(peek, tw, c);
    const text = last.length === 0 ? [L(c('90', s.cloud ? 'the conversation is on claude.ai: enter opens it' : '(no transcript yet)'))] : last.slice(-Math.max(1, room - 1)).map(L);
    mid = [L(c('1;90', 'Last from agent')), ...text];
    mid = [...Array<string>(Math.max(0, room - mid.length)).fill(''), ...mid].slice(-room);
  }
  return [...head, ...mid, ...(room >= 0 ? [''] : []), ...tail].slice(0, h);
}

// ---------- the GitLab tab ----------

function glListLines(lines: SectionLine[], sel: string | null, width: number, c: Paint, stale: boolean): { lines: string[]; sel: number; keys: Array<string | null> } {
  const out: string[] = [];
  const keys: Array<string | null> = [];
  let at = 0;
  for (const l of lines) {
    keys.push(l.ref ? refKey(l.ref) : null);
    const isSel = !!l.ref && refKey(l.ref) === sel;
    if (isSel) at = out.length;
    const code = l.dim || stale ? '90' : CI_TONE[l.tone ?? ''] ?? '';
    const text = clipW(l.text, width - 3);
    out.push(padW(truncateVisible(' ' + (isSel ? c('1;36', '▸') : ' ') + ' ' + (code ? c(code, text) : text), width), width));
  }
  if (out.length === 0) { out.push(c('90', ' nothing from GitLab (module off, or nothing to show)')); keys.push(null); }
  return { lines: out, sel: at, keys };
}

export function glDetail(p: GlPeek | null | undefined, w: number, h: number, c: Paint): string[] {
  if (!p) return [c('90', ' no GitLab line selected')];
  const tw = Math.max(10, w - 2);
  const out: string[] = [' ' + c('1', clipW(p.title, tw))];
  for (const l of p.lines) {
    const code = l.dim ? '90' : (l.tone && CI_TONE[l.tone]) || '';
    for (const t of l.wrap ? wrapText(l.text, tw).slice(0, 4) : [clipW(l.text, tw)]) out.push(' ' + (code ? c(code, t) : t));
  }
  return out.length > h ? [...out.slice(0, Math.max(0, h - 1)), c('90', ' …')] : out;
}

// ---------- the GitLab tab (MR rows, master, groups) ----------

/** The columns of an MR row that are not its ref, title or strip (glrow.ts ROW_FIXED). */
export const MR_ROW_FIXED = ROW_FIXED;

/** One MR line of the GitLab tab, exactly `width` columns: "•▸✗ !227    rebalance the e2e shards…  lint ✓ test 4/12   14m" (the conventional-commit prefix left to the detail). */
export function mrRowLine(m: GlMr, selected: boolean, width: number, c: Paint, o: { unseen?: boolean; stale?: boolean; now: number; restart?: string; /** The pipeline has its own glance line under the row (mrGlanceLine): the stage strip is not repeated here. */ glance?: boolean }): string {
  const { mr } = m;
  const g = mrRowGlyph(mr);
  // a car on a merge train says so (and where it rides) before its stage strip; behind a running car, the dim restart hint too when the row has the room
  const stripOf = (hint: string) => sanitize([mr.train ? 'train ' + mr.train.position : '', hint, o.glance ? '' : stageStrip(mr.pipeline)].filter(Boolean).join('  '));
  const room = width - ROW_FIXED - Math.max(REF_W, strWidth('!' + mr.iid));
  const withHint = o.restart ? stripOf(o.restart) : '';
  const strip = withHint && room - strWidth(withHint) - 2 >= 16 ? withHint : stripOf('');
  return alignedRow({
    dot: o.unseen ? c('1;36', '•') : ' ', cursor: selected ? c('1;36', '▸') : ' ', glyph: c(o.stale ? '90' : STATUS_CODE[g.glyph] ?? TONE_CODE[g.tone], g.glyph),
    ref: '!' + mr.iid, mid: mrListTitle(mr.title), midPaint: selected ? (s) => c('1', s) : undefined,
    strip, stripPaint: (s) => paintGlyphs(s, c, !!o.stale, '90'), age: pipelineAge(mr.pipeline, o.now), width, c,
  });
}

/**
 * The line under a running or red MR's row: its whole pipeline at a glance (gltab.ts glanceStrip), under the ref column, so a long
 * pipeline and the other MRs' pipelines can be read without opening them. null when there is nothing to show.
 */
export function mrGlanceLine(m: GlMr, width: number, c: Paint, o: { stale?: boolean }): string | null {
  const strip = sanitize(glanceStrip(m.mr.pipeline));
  if (!strip) return null;
  return padW(truncateVisible('    ' + paintGlyphs(clipW(strip, Math.max(4, width - 5)), c, !!o.stale, '90'), width), width);
}

/** An MR title as the list shows it: one line, its conventional-commit prefix dropped (the detail keeps the whole title). */
export const mrListTitle = (title: string): string => ccSplit(sanitize(title).replace(/\s+/g, ' ')).rest;

/** A project's default-branch row, aligned with the MR rows: "⏸ master  waits on approve:staging · 30 not in prod   ⏸⏸⏸⏸⏸  12m". */
export function masterRowLine(l: SectionLine, phrase: string, selected: boolean, width: number, c: Paint, o: { stale?: boolean; now: number }): string {
  const f = l.master!;
  const head = [...f.glyphs][0] ?? '?';
  const stale = !!o.stale;
  return alignedRow({
    dot: ' ', cursor: selected ? c('1;36', '▸') : ' ', glyph: c(stale ? '90' : STATUS_CODE[head] ?? '', head), ref: f.ref,
    mid: sanitize(phrase), midPaint: (s) => paintGlyphs(s, c, stale),
    strip: f.glyphs, stripPaint: (s) => paintGlyphs(s, c, stale), age: f.at !== null ? formatAge(Math.max(0, o.now - f.at)) : '', width, c, minMid: phrase ? 12 : 0,
  });
}

function glTabLines(items: GlItem[], ui: UiState, width: number, c: Paint, o: { stale: boolean; now: number; known: Record<string, string> }): { lines: string[]; sel: number; keys: Array<string | null> } {
  const lines: string[] = [];
  const keys: Array<string | null> = [];
  let sel = 0;
  for (const it of items) {
    const key = it.kind === 'header' ? null : it.key;
    const isSel = key !== null && key === ui.glSel;
    if (isSel) sel = lines.length;
    keys.push(key);
    const mark = isSel ? c('1;36', '▸') : ' ';
    if (it.kind === 'header') {
      // a blank line between projects: it holds no key, the cursor and the mouse skip it
      if (lines.length) { lines.push(' '.repeat(width)); keys.splice(keys.length - 1, 0, null); }
      if (isSel) sel = lines.length;
      lines.push(headingLine(it.label, !!it.pinned, width, c));
    }
    else if (it.kind === 'mr') {
      const glance = mrGlanceLine(it.m, width, c, { stale: o.stale });
      lines.push(mrRowLine(it.m, isSel, width, c, { unseen: isUnseenGl(o.known, { key: it.key, sig: mrSig(it.m.mr) }), stale: o.stale, now: o.now, glance: glance !== null, ...(it.restart ? { restart: it.restart } : {}) }));
      // the glance line belongs to its MR: same key (a click on it selects the MR), and scrollTo keeps it in view with the row
      if (glance !== null) { lines.push(glance); keys.push(key); }
    }
    else if (it.kind === 'group') lines.push(padW(truncateVisible('  ' + mark + ' ' + c('1;90', it.label + ' (' + it.count + ')') + c('90', it.open ? '  ← fold' : '  → open'), width), width));
    else if (it.line.master) lines.push(masterRowLine(it.line, it.phrase ?? '', isSel, width, c, { stale: o.stale, now: o.now }));
    else {
      const l = it.line;
      const code = l.dim || o.stale ? '90' : CI_TONE[l.tone ?? ''] ?? '';
      const room = width - (it.parent ? 6 : 4);
      const text = clipW(l.short && strWidth(l.text) > room ? l.short : l.text, room);
      lines.push(padW(truncateVisible((it.parent ? '    ' : '  ') + mark + ' ' + (code ? c(code, text) : text), width), width));
    }
  }
  return { lines, sel, keys };
}

const paintTree = (l: TreeLine, t: string, c: Paint, stale: boolean): string => {
  const code = l.dim || stale ? '90' : [l.bold ? '1' : '', (l.tone && CI_TONE[l.tone]) || ''].filter(Boolean).join(';');
  return code ? c(code, t) : t;
};

/**
 * The detail of one MR: its head (title, branch facts, agent, train, pipeline header), then the job tree. The tree opens at
 * the failing job (its triage block under it); while the detail is focused it follows the cursor (▸). `keys` gives the tree
 * line key of each row, for the mouse.
 */
export function glMrDetail(m: GlMr, d: GlTabData, ui: UiState, ctx: DashCtx, w: number, h: number, c: Paint, o: { now: number; stale: boolean }): { lines: string[]; keys: Array<string | null>; cells: Array<{ y: number; x0: number; x1: number; key: string }>; graph: boolean } {
  const tw = Math.max(10, w - 2);
  const head = mrHead(m, d, o.now);
  const lines: string[] = head.map((l) => ' ' + paintTree(l, clipW(l.text, tw), c, o.stale));
  const keys: Array<string | null> = head.map(() => null);
  const focused = ui.focus === 'detail';
  const cur = focused && ctx.tree?.mrKey === m.mr.key ? treeCursor(ui, ctx) : null;
  if (w >= GRAPH_MIN_W) {
    // wide: stage columns (glgraph.ts), then the triage block of a red pipeline with the rows left
    lines.push('');
    keys.push(null);
    const g = graphView(graphBlocks(m, d, ui.glOpen ?? [], o.now), { w: w - 1, h: Math.max(1, h - lines.length), cursor: cur, c, stale: o.stale });
    const y0 = lines.length;
    for (const l of g.lines) { lines.push(' ' + l); keys.push(null); }
    const cells = g.cells.map((x) => ({ ...x, y: x.y + y0, x0: x.x0 + 1, x1: x.x1 + 1 }));
    const triage = m.ci?.view.red ? triageLines(m, d.masterReports[m.mr.projectPath] === true) : [];
    const left = h - lines.length - 1;
    if (triage.length && left >= 2) {
      lines.push('');
      keys.push(null);
      for (const t of triage.slice(0, left)) { lines.push(' ' + paintTree(t, clipW(sanitize(t.text).replace(/\n/g, ' '), tw), c, o.stale)); keys.push(null); }
    }
    return { lines: lines.slice(0, h), keys: keys.slice(0, h), cells: cells.filter((x) => x.y < h), graph: true };
  }
  const tree = jobTree(m, d, ui.glOpen ?? [], o.now);
  const room = Math.max(0, h - lines.length - 1);
  const curIdx = cur ? tree.lines.findIndex((l) => l.key === cur) : -1;
  const at = curIdx >= 0 ? curIdx : tree.anchor ?? 0;
  // the failing job opens one line below the top (its stage above it) so its triage block shows; a moved cursor sits a third down
  const lead = curIdx >= 0 && curIdx !== tree.anchor ? Math.floor(room / 3) : 1;
  const start = Math.max(0, Math.min(at - lead, tree.lines.length - room));
  lines.push(start > 0 ? c('90', '  ↑ ' + start + ' more') : '');
  keys.push(null);
  for (const l of tree.lines.slice(start, start + room)) {
    const isCur = !!l.key && l.key === cur;
    lines.push(' ' + (isCur ? c('1;36', '▸') : ' ') + paintTree(l, clipW(l.text, tw - 1), c, o.stale));
    keys.push(l.key);
  }
  return { lines: lines.slice(0, h), keys: keys.slice(0, h), cells: [], graph: false };
}

/** A group's detail: its lines in full (folded or not); enter or → opens it in the list. */
function glGroupDetail(it: GlItem & { kind: 'group' }, d: GlTabData, w: number, h: number, c: Paint): string[] {
  const tw = Math.max(10, w - 2);
  const kids = d.lines.filter((l) => (it.key === 'grp:reviews' ? l.ref?.kind === 'todo' : l.ref?.kind === 'todos'));
  const out = [' ' + c('1', clipW(it.label + ' (' + it.count + ')', tw)), ' ' + c('90', clipW(it.open ? '← folds it · enter opens the selected line in the browser' : '→ or enter opens it', tw))];
  for (const l of kids) for (const t of wrapText(l.text, tw).slice(0, 3)) out.push(' ' + c(CI_TONE[l.tone ?? ''] ?? '', t));
  return out.slice(0, h);
}

// ---------- menu and footer ----------

const GLOBAL_KEYS = [
  '↑↓/jk move · →/l detail · ←/h back · enter go there · space next attention',
  'tab switch tab · / filter · ? this menu · esc back · q quit · 1-9 focus a session · m session ↔ MR (again: back) · T Day tab (timeline + recap) · N inbox',
];

/** The GitLab tab's glyphs, in the ? menu (the list rows carry no inline legend). */
export const GITLAB_LEGEND = '✓ green · ✗ red · ● running · ⇡ merge train · ⏸ green, stopped on a manual job (a gate such as approve:staging or release): healthy · ○ other';

/** A pane line that is a clickable entry: its row inside the pane and the value it stands for (a Cmd, or a phase argument). */
interface Entry { y: number; value: string }
interface Pane { lines: string[]; entries: Entry[] }

/** The entries of a windowed list, the highlighted one kept in view. */
function entryWindow(count: number, at: number, room: number): { start: number; end: number } {
  const start = Math.max(0, Math.min(at - Math.floor(room / 2), count - room));
  return { start, end: Math.min(count, start + room) };
}

function menuPane(ui: UiState, ctx: DashCtx, w: number, h: number, c: Paint): Pane {
  const m = ui.menu!;
  const list = filterMenu(menuEntries(ui, ctx), m.q);
  const tw = Math.max(10, w - 2);
  const out: string[] = [' ' + c('1', 'actions & keys') + c('90', '  type to filter · enter run · esc close'), ' ' + c('36', '› ') + m.q + c('36', '▏')];
  const foot = ['', ...(ui.tab === 'gitlab' ? [GITLAB_LEGEND] : []), ...GLOBAL_KEYS].map((g) => (g ? ' ' + c('90', clipW(g, tw)) : ''));
  const room = Math.max(1, h - out.length - foot.length);
  const idx = Math.max(0, list.findIndex((e) => e.cmd === m.cmd));
  const entries: Entry[] = [];
  const { start, end } = entryWindow(list.length, idx, room);
  for (let i = start; i < end; i++) {
    const e = list[i];
    const k = e.key ?? '';
    const label = clipW(e.label, Math.max(4, tw - 2 - strWidth(k) - 2));
    const line = (i === idx ? c('1;36', '▸ ') : '  ') + padW(i === idx ? c('1', label) : label, tw - 2 - strWidth(k)) + c('36', k);
    entries.push({ y: out.length, value: e.cmd });
    out.push(' ' + line);
  }
  if (list.length === 0) out.push(c('90', '   no action matches'));
  const lines = [...out, ...foot].slice(0, h);
  return { lines, entries: entries.filter((e) => e.y < h) };
}

/** The phase picker: the session, a filter line, then one line per phase with its emoji. */
function pickerPane(ui: UiState, ctx: DashCtx, w: number, h: number, c: Paint): Pane {
  const p = ui.picker!;
  const row = ctx.order.find((r) => r.s.id === p.id);
  const tw = Math.max(10, w - 2);
  const list = filterPhases(ui.phases, p.q);
  const out: string[] = [
    ' ' + c('1', 'set phase') + (row ? c('90', '  ' + clipW(row.s.number + ' ' + listTitle(row), Math.max(4, tw - 12))) : ''),
    ' ' + c('90', clipW('type to filter · ↑↓ move · enter set · esc close', tw)),
    ' ' + c('36', '› ') + p.q + c('36', '▏'),
  ];
  const room = Math.max(1, h - out.length);
  const idx = Math.max(0, list.findIndex((e) => e.arg === p.at));
  const entries: Entry[] = [];
  const { start, end } = entryWindow(list.length, idx, room);
  for (let i = start; i < end; i++) {
    const e = list[i];
    const label = clipW(e.label, Math.max(4, tw - 6));
    entries.push({ y: out.length, value: e.arg });
    out.push(' ' + (i === idx ? c('1;36', '▸ ') : '  ') + glyphCell(e.emoji) + ' ' + (i === idx ? c('1', label) : label));
  }
  if (list.length === 0) out.push(c('90', '   no phase matches'));
  return { lines: out.slice(0, h), entries: entries.filter((e) => e.y < h) };
}

/**
 * The settings screen: one line per curated setting (name, value, a `*` when it differs from the default, what it does), the
 * highlighted one explained under the list. Full width; each setting line is a clickable entry (its id).
 */
const INBOX_GLYPH: Record<string, { g: string; code: string }> = {
  'needs-you': { g: '✋', code: '33' }, escalation: { g: '✋', code: '1;33' }, done: { g: '✓', code: '32' }, failed: { g: '✗', code: '31' },
  'ci-failed': { g: '✗', code: '31' }, 'release-failed': { g: '✗', code: '31' }, 'train-dropped': { g: '✗', code: '31' }, 'train-jam': { g: '✗', code: '1;31' }, 'train-slow': { g: '⏱', code: '33' },
  merged: { g: '✓', code: '32' }, release: { g: '🚀', code: '32' }, review: { g: '👀', code: '36' }, todo: { g: '•', code: '36' }, update: { g: '⬆', code: '36' },
};

/** "14:02" today, else "3d". */
function inboxAge(at: number, now: number): string {
  return now - at < 20 * 3600_000 ? hhmm(at) : Math.max(1, Math.floor((now - at) / 86_400_000)) + 'd';
}

/** The toast: "● caisse-refund needs you · permission Bash: pnpm test…   ⏎ go  esc ✕", one line, coloured by kind. */
export function toastLine(t: Toast, cols: number, c: Paint): string {
  const tone = INBOX_GLYPH[t.kind]?.code ?? '36';
  const keys = c('90', '  ' + (t.session || t.url ? '⏎ go  ' : '') + 'esc ✕');
  const room = Math.max(8, cols - 2 - visibleWidth(keys));
  const text = sanitize(t.title + (t.body ? ' · ' + t.body : '')).replace(/\s+/g, ' ');
  return ' ' + c(tone, '● ') + c('1', clipW(text, room - 2)) + keys;
}

/**
 * The inbox (N): every notification, newest first, unread in bold, the one under the cursor explained at the bottom.
 * Full width; each line is a clickable entry (its id).
 */
export function inboxPane(ui: UiState, list: readonly InboxEntry[], w: number, h: number, c: Paint, now: number): Pane {
  const tw = Math.max(10, w - 2);
  const cur = ui.inbox ? inboxCursor(ui.inbox, { inbox: [...list] }) : null;
  const unread = unreadCount(list);
  const head = [
    ' ' + c('1', 'inbox') + c('90', '  ' + list.length + ' notification' + (list.length === 1 ? '' : 's') + (unread ? ' · ' : '')) + (unread ? c('1;36', unread + ' unread') : ''),
    ' ' + c('90', clipW('↑↓ move · enter go there (marks it read) · a mark all read · esc / N close', tw)),
  ];
  const foot = cur ? ['', ' ' + c('90', clipW(sanitize(cur.body || cur.title).replace(/\s+/g, ' '), tw)), ' ' + c('90', clipW(cur.session ? 'enter focuses its session' : cur.url ? 'enter opens ' + cur.url : 'nothing to open', tw))] : [];
  const lines = [...head];
  const entries: Entry[] = [];
  if (!list.length) lines.push(' ' + c('90', 'no notification yet'));
  const at = cur ? list.indexOf(cur) : 0;
  const room = Math.max(1, h - head.length - foot.length);
  const { start, end } = entryWindow(list.length, Math.max(0, at), room);
  for (let k = start; k < end; k++) {
    const e = list[k];
    const gl = INBOX_GLYPH[e.kind] ?? { g: '•', code: '90' };
    const sel = k === at;
    const age = padW(inboxAge(e.at, now), 5);
    const title = sanitize(e.title).replace(/\s+/g, ' ');
    const bodyW = Math.max(0, tw - 4 - 6 - 3 - strWidth(title) - 3);
    entries.push({ y: lines.length, value: e.id });
    lines.push(' ' + (sel ? c('1;36', '▸ ') : '  ') + c('90', age) + ' ' + c(gl.code, padW(gl.g, 2)) + ' ' + (e.read ? title : c('1', title)) + (bodyW > 6 && e.body ? c('90', ' · ' + clipW(sanitize(e.body).replace(/\s+/g, ' '), bodyW)) : ''));
  }
  while (lines.length < h - foot.length) lines.push('');
  return { lines: [...lines, ...foot].slice(0, h), entries: entries.filter((x) => x.y < h) };
}

function settingsPane(ui: UiState, w: number, h: number, c: Paint): Pane {
  const defs = defsOf(ui);
  const at = Math.max(0, defs.findIndex((d) => d.id === ui.settings?.at));
  const sel = defs[at];
  const tw = Math.max(10, w - 2);
  const values = ui.settingValues ?? {};
  const nameOf = (d: SettingDef) => d.label ?? d.id;
  const nameW = Math.max(...defs.map((d) => strWidth(nameOf(d))));
  const valueW = Math.max(6, ...defs.map((d) => fmtSetting(values[d.id] ?? d.def).length));
  const head = [
    ' ' + c('1', 'settings') + c('90', '  ' + clipW(configPathLabel(), Math.max(10, tw - 12))),
    ' ' + c('90', clipW('↑↓ move · enter / space change · r reset to the default · esc back · * differs from the default', tw)),
  ];
  const cur = values[sel.id] ?? sel.def;
  const foot = [
    '',
    ' ' + c('1', clipW(nameOf(sel), tw)) + c('90', '  ' + clipW(sel.desc, Math.max(4, tw - strWidth(nameOf(sel)) - 2))),
    ' ' + c('90', clipW('default ' + fmtSetting(sel.def) + (sel.options ? ' · values ' + sel.options.map(fmtSetting).join(' | ') : sel.min !== undefined ? ' · ' + sel.min + ' to ' + sel.max : '') + (cur !== sel.def ? ' · now ' + fmtSetting(cur) : ''), tw)),
    ...(sel.note ? [' ' + c('90', clipW(sel.note, tw))] : []),
  ];
  // a section ("Projects") gets a heading row above its first setting
  const rowsAll: Array<{ i: number } | { head: string }> = [];
  defs.forEach((d, i) => { if (d.section) rowsAll.push({ head: d.section }); rowsAll.push({ i }); });
  const selRow = Math.max(0, rowsAll.findIndex((r) => 'i' in r && r.i === at));
  const room = Math.max(1, h - head.length - foot.length);
  const { start, end } = entryWindow(rowsAll.length, selRow, room);
  const lines = [...head];
  const entries: Entry[] = [];
  for (let k = start; k < end; k++) {
    const row = rowsAll[k];
    if ('head' in row) { lines.push(' ' + c('1;90', clipW(row.head, tw))); continue; }
    const i = row.i;
    const d = defs[i];
    const v = values[d.id] ?? d.def;
    const changed = v !== d.def;
    const name = padW(nameOf(d), nameW);
    const value = padW(fmtSetting(v), valueW);
    const descW = Math.max(0, tw - 2 - nameW - 1 - valueW - 2);
    entries.push({ y: lines.length, value: d.id });
    lines.push(' ' + (i === at ? c('1;36', '▸ ') : '  ') + (i === at ? c('1', name) : name) + ' ' + (changed ? c('33', value) : value) + ' ' + (changed ? c('33', '*') : ' ') + (descW > 4 ? ' ' + c('90', clipW(d.desc, descW - 1)) : ''));
  }
  while (lines.length < h - foot.length) lines.push('');
  return { lines: [...lines, ...foot].slice(0, h), entries: entries.filter((e) => e.y < h) };
}

/** The MR picker (m on a session that owns several open MRs): one line per MR, most urgent first; a digit or enter goes. */
function mrPickPane(ui: UiState, ctx: DashCtx, w: number, h: number, c: Paint): Pane {
  const p = ui.mrPick!;
  const row = ctx.order.find((r) => r.s.id === p.id) ?? ctx.visible.find((r) => r.s.id === p.id);
  const tw = Math.max(10, w - 2);
  const out: string[] = [
    ' ' + c('1', 'jump to MR') + (row ? c('90', '  ' + clipW(row.s.number + ' ' + listTitle(row), Math.max(4, tw - 13))) : ''),
    ' ' + c('90', clipW('↑↓ move · 1-9 or enter go · esc / m close', tw)),
  ];
  const entries: Entry[] = [];
  const keys = p.keys.filter((k) => ctx.gl.some((t) => t.key === k));
  keys.forEach((k, i) => {
    const t = ctx.gl.find((x) => x.key === k)!;
    const l = row?.links?.find((x) => x.key === t.ref.id.toLowerCase());
    const text = (i < 9 ? String(i + 1) + ' ' : '  ') + (l ? l.glyph + ' ' : '') + clipW(t.text, Math.max(4, tw - 8 - (l ? strWidth(l.state) + 3 : 0))) + (l ? c('90', ' · ' + l.state) : '');
    entries.push({ y: out.length, value: k });
    out.push(' ' + (k === p.at ? c('1;36', '▸ ') : '  ') + (k === p.at ? c('1', text) : text));
  });
  return { lines: out.slice(0, h).map((l) => truncateVisible(l, w)), entries: entries.filter((e) => e.y < h) };
}

/** A flash is built from CI text (job names, commands): no escape, control or newline may reach the footer. */
const oneLineSafe = (s: string): string => sanitize(s).replace(/\s+/g, ' ').trim();

function footerLine(ui: UiState, ctx: DashCtx, cols: number, c: Paint): string {
  // a refused value (settings prompt) says why on the prompt's own line
  if (ui.prompt) {
    const p = ui.prompt;
    // a token is never drawn: dots, and how many characters were typed
    const shown = p.kind === 'slacktoken' ? '•'.repeat(Math.min(p.buf.length, 24)) + (p.buf.length ? c('90', ' (' + p.buf.length + ' characters)') : c('90', 'paste the xoxp- token')) : p.buf.slice(0, Math.min(p.cur ?? p.buf.length, p.buf.length)) + c('36', '▏') + p.buf.slice(Math.min(p.cur ?? p.buf.length, p.buf.length));
    const hint = p.busy ? '   esc cancel' : p.kind === 'slacktoken' ? '   enter store in the Keychain · esc cancel' : p.kind === 'rename' ? '   enter ok · tab ✨ haiku name · esc cancel' : p.kind === 'status' ? '   enter set · ←→ ⌥←→ ^A ^E move · esc cancel' : '   enter ok · esc cancel';
    return ' ' + c('33', p.label.endsWith('@') ? p.label : p.label + ' ') + (p.busy ? c('35', '✨ asking haiku…') : p.kind === 'slacktoken' ? shown + c('36', '▏') : shown) + (ui.flash ? '   ' + c('31', oneLineSafe(ui.flash)) : c('90', hint));
  }
  if (ui.confirm) return ' ' + c('33', oneLineSafe(ui.confirm.text)) + c('1', '  [y/N]');
  if (ui.settings || ui.inbox || ui.update || ui.caffeinate || ui.services || ui.status) {
    const left = ' ' + (ui.flash ? c('33', oneLineSafe(ui.flash)) : '');
    const right = c('90', 'esc back  q quit ');
    return cols - visibleWidth(left) - visibleWidth(right) >= 2 ? left + ' '.repeat(cols - visibleWidth(left) - visibleWidth(right)) + right : left;
  }
  const right = c('90', 'space next  ? actions  q quit ');
  let left: string;
  if (ui.filter?.editing) left = c('36', '/') + ui.filter.q + c('36', '▏') + c('90', '  enter keep · esc clear');
  else if (ui.flash) left = c('33', oneLineSafe(ui.flash));
  else if (ui.digitBuf) left = c('33', ui.digitBuf + '…');
  else left = itemKeys(ui, ctx).map((k) => c('1', k.key) + ' ' + k.label).join('  ');
  if (ui.tab === 'agents' && !ui.filter?.editing && ui.filter?.q) left = c('36', '/' + ui.filter.q) + (left ? '  ' + left : '');
  left = ' ' + left;
  const gap = cols - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? left + ' '.repeat(gap) + right : left;
}

// ---------- the actions panel ----------

/** A clickable spot of the panel: its row inside the box, its column span on screen, what it runs. */
interface PanelSpot { y: number; x0: number; x1: number; value: string }

/**
 * The ACTIONS box for the bottom of the left column (`room` free rows at most): a dim rounded border titled "actions", the entries
 * that have a key ("e  set phase", short words: the ? menu keeps the explanations), two columns when the width allows, each group
 * under a dim heading when there is room, and one dim line of global keys ("T timeline · space next · tab switch · ? all").
 * At most PANEL_MAX_ROWS tall; entries that do not fit end in "… N more · ? all". Empty below PANEL_MIN_ROWS.
 */
export function actionsPanelLines(list: PanelEntry[], w: number, room: number, c: Paint): { lines: string[]; spots: PanelSpot[] } {
  const max = Math.min(room, PANEL_MAX_ROWS);
  if (max < PANEL_MIN_ROWS || w < 24) return { lines: [], spots: [] };
  const bw = Math.min(w - 1, 96); // box width, from column 1
  const iw = bw - 4; // inside, one space of padding each side
  const keyed = list.filter((e) => e.key && e.group !== 'Keys');
  const globals = list.filter((e) => e.group === 'Keys');
  const kw = Math.min(5, Math.max(1, ...keyed.map((e) => strWidth(e.key))));
  const cols = iw >= 2 * 26 + 2 ? 2 : 1;
  const cw = cols === 2 ? Math.floor((iw - 2) / 2) : iw;
  const body = max - 2 - 1; // the borders and the global keys line
  type Cell = { e: PanelEntry } | { head: string };
  const build = (heads: boolean): Cell[][] => {
    const rows: Cell[][] = [];
    let g = '';
    let cur: Cell[] = [];
    for (const e of keyed) {
      if (e.group !== g) {
        g = e.group;
        if (cur.length) { rows.push(cur); cur = []; }
        if (heads) rows.push([{ head: g }]);
      }
      cur.push({ e });
      if (cur.length === cols) { rows.push(cur); cur = []; }
    }
    if (cur.length) rows.push(cur);
    return rows;
  };
  let rows = build(true);
  if (rows.length > body) rows = build(false);
  let more = 0;
  if (rows.length > body) {
    const kept = rows.slice(0, body - 1);
    more = keyed.length - kept.flat().filter((x) => 'e' in x).length;
    rows = kept;
  }
  const x0 = 3; // screen column of the box's inside: " │ "
  const spots: PanelSpot[] = [];
  const dim = (s: string) => c('90', s);
  const line = (inner: string) => ' ' + dim('│') + ' ' + padW(inner, iw) + ' ' + dim('│');
  const title = ' actions ';
  const out: string[] = [' ' + dim('╭─' + title + '─'.repeat(Math.max(0, bw - 3 - strWidth(title))) + '╮')];
  const cellText = (e: PanelEntry) => {
    const why = e.disabled ? ' (off)' : '';
    const t = padW(e.key, kw) + '  ' + clipW(e.short, Math.max(3, cw - kw - 2 - strWidth(why))) + why;
    return e.disabled ? dim(t) : c('36', padW(e.key, kw)) + '  ' + clipW(e.short, Math.max(3, cw - kw - 2));
  };
  for (const r of rows) {
    const y = out.length;
    if ('head' in r[0]) { out.push(line(dim(r[0].head))); continue; }
    const parts = r.map((cell, i) => {
      const e = (cell as { e: PanelEntry }).e;
      spots.push({ y, x0: x0 + i * (cw + 2), x1: x0 + i * (cw + 2) + cw, value: e.value });
      return padW(cellText(e), cw);
    });
    out.push(line(parts.join('  ')));
  }
  if (more) { spots.push({ y: out.length, x0, x1: x0 + iw, value: 'key:?' }); out.push(line(dim('… ' + more + ' more · ? all'))); }
  // the global keys: one dim line, each "key word" clickable
  // too narrow for them all: the first ones go, "? all" stays
  let shown = globals;
  const width = (l: PanelEntry[]) => l.reduce((n, e) => n + strWidth(e.key + ' ' + e.short), 0) + 3 * Math.max(0, l.length - 1);
  while (shown.length > 1 && width(shown) > iw) shown = shown.slice(1);
  let gx = x0;
  const segs: string[] = [];
  for (const e of shown) {
    const s = e.key + ' ' + e.short;
    if (gx - x0 + strWidth(s) > iw) break;
    spots.push({ y: out.length, x0: gx, x1: gx + strWidth(s), value: e.value });
    segs.push(s);
    gx += strWidth(s) + 3;
  }
  out.push(line(dim(segs.join(' · '))));
  out.push(' ' + dim('╰' + '─'.repeat(bw - 2) + '╯'));
  return { lines: out, spots };
}

// ---------- the frame ----------

/** Pure: one frame, exactly `size.rows` lines or fewer, none wider than `size.cols`. */
/** The detail of the folded TO RESUME line: what it holds, by day. */
function resumeFoldDetail(entries: ResumeEntry[], w: number, h: number, c: Paint, now: number): string[] {
  const tw = Math.max(10, w - 2);
  const out = [' ' + c('1', 'TO RESUME (' + entries.length + ')'), ' ' + c('90', clipW('sessions of the last working day that ended with work left: a handoff next step, an MR not shipped, or a question / failure left open', tw)), ' ' + c('36', '→ / enter expand · R reopens a row · x dismisses one'), ''];
  for (const d of groupByDay(entries, now)) {
    out.push(' ' + c('1;90', d.label + ' (' + d.entries.length + ')'));
    for (const e of d.entries) out.push(resumeLine(e, false, w, c, now));
  }
  return out.slice(0, h);
}

export function renderDashboard(inp: LayoutInput, ui: UiState, size: Size, color = true): string[] {
  return layoutFrame(inp, ui, size, color).lines;
}

/**
 * Pure: the frame and the geometry it was drawn with. The mouse is hit-tested against `geo`, never against a recomputed
 * layout: what is under the pointer is what was drawn.
 */
export function layoutFrame(inp: LayoutInput, ui: UiState, size: Size, color = true): { lines: string[]; geo: Geometry; listOff: number } {
  const c = painter(color);
  const { cols, rows } = size;
  const ctx = inp.ctx ?? toCtx(selectableRows(inp.items), tabTargets(inp.gitlab));
  const queue = inp.queue ?? ctx.queue;
  const health = inp.health ?? null;
  const stale = !!health && health.stale !== 'fresh';
  const allRows = ctx.visible.length ? ctx.visible : selectableRows(inp.items);

  const top: string[] = [headerLine({ rows: allRows, queue: queue.length, pending: !!inp.pending, health, quota: inp.quota, now: inp.now, unread: unreadCount(ctx.inbox ?? []), update: updateChip(ctx.update), caffeinate: caffeinateChip(ctx.caffeinate, inp.now) }, cols, c)];
  if (inp.warning) top.push(' ' + c('33', inp.warning));
  if (ui.toast && inp.now < ui.toast.until && !ui.inbox && !ui.update && !ui.caffeinate && !ui.services) top.push(toastLine(ui.toast, cols, c));
  const tabNames: Array<{ tab: Tab; text: string }> = [{ tab: 'board', text: 'Board' }, { tab: 'agents', text: 'Agents' }, { tab: 'gitlab', text: 'GitLab' }, { tab: 'day', text: 'Day' }, { tab: 'insights', text: 'Insights' }];
  const tabPos: Geometry['tabs'] = [];
  let tabsText = '';
  let tx = 1;
  for (const t of tabNames) {
    const on = ui.tab === t.tab;
    const wTab = strWidth(t.text) + (on ? 2 : 0);
    tabPos.push({ tab: t.tab, x0: tx, x1: tx + wTab });
    tabsText += (tabsText ? '  ' : '') + (on ? c('1;7', ' ' + t.text + ' ') : c('90', t.text));
    tx += wTab + 2;
  }
  const extras = [inp.quiet ? 'quiet' : null, inp.hiddenArchived ? inp.hiddenArchived + ' archived' : null, ui.group === 'project' ? 'by project' : null].filter(Boolean).join(' · ');
  const tabLine = ' ' + tabsText;
  top.push(extras ? tabLine + ' '.repeat(Math.max(2, cols - visibleWidth(tabLine) - visibleWidth(extras) - 1)) + c('90', extras) : tabLine);

  const footer = [footerLine(ui, ctx, cols, c)];
  const h = Math.max(1, rows - top.length - footer.length);
  // the Board and the Day tab are full width
  const split = cols >= SPLIT_MIN_COLS && ui.tab !== 'board' && ui.tab !== 'day' && ui.tab !== 'insights';
  const glTab = inp.glTab ?? null;
  // the Agents list takes the GitLab list's width (owner, 2026-11-30: names were cut at 56 while GitLab had 72); still 40% of the screen at most
  const lw = split ? (ui.tab === 'agents' ? listWidth(cols, GL_LIST_MAX, GL_LIST_MAX) : listWidth(cols, listNeed(ui.tab as 'agents' | 'gitlab', inp.items, inp.gitlab, glTab?.items), ui.tab === 'gitlab' && glTab ? GL_LIST_MAX : LIST_MAX)) : cols;
  const dw = split ? cols - lw - 1 : cols;

  const qset = new Set(queue.filter((e) => e.tab === 'agents').map((e) => e.id));
  const sel = ui.tab === 'agents' ? ctx.order.find((r) => r.s.id === ui.selectedId) ?? null : null;
  const resSel = ui.tab === 'agents' && ui.selectedId?.startsWith(RESUME_PREFIX) ? ctx.resume?.find((e) => RESUME_PREFIX + e.id === ui.selectedId) ?? null : null;
  const resFold = ui.tab === 'agents' && ui.selectedId === RESUME_FOLD;
  const relLane = ui.tab === 'agents' && ui.selectedId?.startsWith(RELEASE_PREFIX) ? inp.glTab?.data.lanes?.[ui.selectedId.slice(RELEASE_PREFIX.length)] ?? null : null;
  const insightsPage = ui.tab === 'insights' ? insightsFrame(inp.insights ?? null, ui.insights ?? INSIGHTS_DEFAULT, { w: cols, h, now: inp.now, c }) : null;
  const list = insightsPage
    ? { lines: insightsPage.lines, sel: 0, keys: insightsPage.lines.map(() => null) as Array<string | null> }
    : ui.tab === 'day'
    ? (() => { const tl = dayLines(inp.timeline ?? null, inp.recap ?? null, { w: cols, now: inp.now, zoom: ui.timeline?.zoom ?? 'day', endAt: ui.timeline?.endAt ?? null, c }); return { lines: tl, sel: 0, keys: tl.map(() => null) as Array<string | null> }; })()
    : ui.tab === 'board'
    ? boardLines(ctx.board ?? { rows: [], releases: [], keys: [] }, ui.boardSel ?? null, cols, c, { now: inp.now, stale })
    : ui.tab === 'agents'
    ? (inp.items.length === 0 ? { lines: [c('90', ' no Claude Code sessions found')], sel: 0, keys: [null] as Array<string | null> } : listLines(inp.items, ui, lw, c, { known: ui.known, queue: qset, stale, now: inp.now, beside: split }))
    : glTab
    ? glTabLines(glTab.items, ui, lw, c, { stale, now: inp.now, known: ui.known })
    : glListLines(inp.gitlab ?? [], ui.glSel, lw, c, stale);
  const glItem = ui.tab === 'gitlab' && glTab ? glTab.items.find((it) => it.kind !== 'header' && it.key === ui.glSel) ?? null : null;
  let detailKeys: Array<string | null> = [];
  let detailCells: NonNullable<Geometry['detailCells']> = [];
  let graph = false;
  // the log pane (v) takes the bottom 40% of the GitLab detail
  const logH = ui.tab === 'gitlab' && ui.glLog ? Math.max(Math.min(h - 1, 4), Math.round(h * 0.4)) : 0;
  const upH = h - logH;
  const glDetailPane = (w: number): string[] => {
    let up: string[];
    // H: the job history grid of this default-branch line (jobgrid.ts) instead of its lane / peek
    const gridOf = ui.glGrid && glItem?.kind === 'line' && (glItem.line.ref?.kind === 'master' || glItem.line.ref?.kind === 'project') && glItem.line.ref.id === ui.glGrid ? ui.glGrid : null;
    if (gridOf && glTab) up = jobGridLines(glTab.data.grids?.[gridOf] ?? { project: gridOf, ref: 'master', runs: [], history: [] }, { w, h: upH, c });
    else if (glItem?.kind === 'mr' && glTab) {
      const dd = glMrDetail(glItem.m, glTab.data, ui, ctx, w, upH, c, { now: inp.now, stale });
      detailKeys = dd.keys;
      detailCells = dd.cells;
      graph = dd.graph;
      up = dd.lines;
    } else if (glItem?.kind === 'group' && glTab) up = glGroupDetail(glItem, glTab.data, w, upH, c);
    else if (glItem?.kind === 'line' && glTab && glItem.line.ref?.kind === 'train') {
      // a project's merge train: the cars, the selected car's pipeline as stage columns, ready to board, history (trainview.ts)
      const project = glItem.line.ref.id;
      const dd = trainDetail(trainViewOf(project, glTab.data, inp.now), glTab.data, { w, h: upH, cursor: ctx.tree?.train === project ? treeCursor(ui, ctx) : null, c, now: inp.now, stale, open: ui.glOpen ?? [], focused: ui.focus === 'detail' });
      detailKeys = dd.keys;
      detailCells = dd.cells;
      graph = dd.graph;
      up = dd.lines;
    }
    else if (glItem?.kind === 'line' && glTab && laneOf(glTab.data, glItem.line)) {
      const lv = laneOf(glTab.data, glItem.line)!;
      const o = { w, h: upH, cursor: ui.focus === 'detail' && ctx.tree?.lane === lv.project ? treeCursor(ui, ctx) : null, c, now: inp.now, stale, hint: ui.focus === 'detail' ? undefined : '→ walks the lane · o opens the pipeline' };
      // wide: the pipeline that matters (the release in flight, else the latest default-branch one) as stage columns, the lane under it
      const lp = w >= GRAPH_MIN_W ? lanePipeline(lv) : null;
      if (lp) {
        const dd = laneGraphDetail(lv, lp, glTab.data, { ...o, open: ui.glOpen ?? [] });
        detailKeys = dd.keys;
        detailCells = dd.cells;
        graph = true;
        up = dd.lines;
      } else {
        const dd = laneDetail(lv, o);
        detailKeys = dd.keys;
        up = dd.lines;
      }
    }
    else up = glDetail(inp.glPeek, w, upH, c);
    if (!logH || !ui.glLog) return up;
    while (up.length < upH) up.push('');
    while (detailKeys.length < upH) detailKeys.push(null);
    const data: LogData = inp.glLog ?? { lines: [], totalBytes: 0, truncated: false, fetchedAt: null, error: null, loading: true };
    return [...up.slice(0, upH), ...logPaneLines(ui.glLog, data, w, logH, inp.now, c, { running: !!inp.glLogRunning, waiting: !!inp.glLogWaiting })];
  };
  const overlay: Geometry['overlay'] = ui.inbox ? 'inbox' : ui.update ? 'update' : ui.caffeinate ? 'caffeinate' : ui.services ? 'services' : ui.status ? 'status' : ui.menu ? 'menu' : ui.picker ? 'picker' : ui.mrPick ? 'mrpick' : ui.settings ? 'settings' : null;
  const detail = (w: number): Pane => ui.update
    ? updatePane(ui.update.at, ctx.update, w, h, c, inp.now)
    : ui.caffeinate
    ? caffeinatePane(ui.caffeinate, ctx.caffeinate, w, h, c, inp.now)
    : ui.services
    ? servicesPane(ui.services, ctx.services && ctx.services.root === ui.services.root ? ctx.services : undefined, w, h, c, inp.now)
    : ui.status
    ? statusPane(ui.status, ctx.slack, w, h, c, inp.now)
    : ui.menu
    ? menuPane(ui.tab === 'board' ? boardAs(ui, ctx) : ui, ctx, w, h, c)
    : ui.picker
    ? pickerPane(ui, ctx, w, h, c)
    : ui.mrPick
    ? mrPickPane(ui, ctx, w, h, c)
    : { lines: ui.tab === 'agents' ? (resSel ? detailPane(resumeRow(resSel, inp.now), inp.peek, w, h, c, { focused: ui.focus === 'detail', stale, resume: resSel }) : resFold ? resumeFoldDetail(ctx.resume ?? [], w, h, c, inp.now) : relLane ? laneDetail(relLane, { w, h, cursor: null, c, now: inp.now, stale, hint: 'm / enter: this lane in the GitLab tab (o, y, m act there)' }).lines : detailPane(sel, inp.peek, w, h, c, { focused: ui.focus === 'detail', ciLog: inp.ciLog, stale })) : glDetailPane(w), entries: [] };

  const geo: Geometry = { cols, rows, tabRow: top.length - 1, tabs: tabPos, bodyY: top.length, bodyH: h, listW: null, detailX: null, listKeys: [], entries: [], overlay };
  // the update chip's span on the header row (a click on it is U)
  const chip = updateChip(ctx.update);
  if (chip) {
    const plain = stripSgr(top[0]);
    const at = plain.indexOf(chip.text);
    if (at >= 0) geo.updateChip = { x0: strWidth(plain.slice(0, at)), x1: strWidth(plain.slice(0, at)) + strWidth(chip.text) };
  }
  // the keep-awake chip's span (a click on it is K)
  const cchip = caffeinateChip(ctx.caffeinate, inp.now);
  if (cchip) {
    const plain = stripSgr(top[0]);
    const at = plain.indexOf(cchip);
    if (at >= 0) geo.caffChip = { x0: strWidth(plain.slice(0, at)), x1: strWidth(plain.slice(0, at)) + strWidth(cchip) };
  }
  // the ACTIONS box sits at the bottom of the left column, blank rows between it and the list (not over the timeline, nor
  // while the settings screen is up)
  const panelOn = inp.actionsPanel !== false && ui.tab !== 'day' && overlay !== 'settings' && overlay !== 'inbox';
  const withPanel = (v: { lines: string[]; keys: Array<string | null>; start: number }, w: number) => {
    if (!panelOn || v.lines.length >= h) return v;
    const p = actionsPanelLines(panelEntries(ui, ctx), w, h - v.lines.length - 1, c);
    if (!p.lines.length) return v;
    const y0 = h - p.lines.length;
    const gap = y0 - v.lines.length;
    geo.panel = p.spots.map((e) => ({ ...e, y: y0 + e.y }));
    return { ...v, lines: [...v.lines, ...Array<string>(gap).fill(''), ...p.lines], keys: [...v.keys, ...Array<string | null>(gap + p.lines.length).fill(null)] };
  };
  let body: string[];
  let listOff = ui.listOff ?? 0;
  if (overlay === 'inbox') {
    const d = inboxPane(ui, ctx.inbox ?? [], cols, h, c, inp.now);
    body = d.lines;
    geo.detailX = 0;
    geo.entries = d.entries;
  } else if (overlay === 'settings') {
    const d = settingsPane(ui, cols, h, c);
    body = d.lines;
    geo.detailX = 0;
    geo.entries = d.entries;
  } else if (!split) {
    if (overlay || (ui.focus === 'detail' && ui.tab !== 'day' && ui.tab !== 'board' && ui.tab !== 'insights')) {
      const d = detail(cols);
      body = d.lines;
      geo.detailX = 0;
      geo.entries = d.entries;
      geo.detailKeys = overlay ? [] : detailKeys;
      geo.detailCells = overlay ? [] : detailCells;
      geo.graph = !overlay && graph;
      geo.log = !overlay && logH ? { y0: upH, h: logH } : null;
    } else if (ui.tab === 'insights' && insightsPage) {
      // the Insights tab is one page: it takes the ACTIONS box under it when it fits, else ↑↓ scroll it (listOff, clamped here)
      geo.listW = cols;
      geo.insights = { strip: insightsPage.strip, periods: insightsPage.periods, count: insightsPage.count ?? 0, top: listOff === 0, links: insightsPage.links };
      if (list.lines.length + PANEL_MIN_ROWS + 1 <= h) {
        const v = withPanel({ lines: list.lines, keys: list.keys, start: 0 }, cols);
        listOff = 0;
        body = v.lines;
        geo.listKeys = v.keys;
      } else {
        // the picked row (lead time) stays in view: the page follows it with a row of margin
        const at = insightsPage.selLine;
        if (at !== undefined) { if ((ui.insights?.sel ?? 0) === 0) listOff = 0; else if (at < listOff + 1) listOff = at - 1; else if (at > listOff + h - 3) listOff = at - h + 3; }
        listOff = Math.max(0, Math.min(listOff, list.lines.length - h));
        body = list.lines.slice(listOff, listOff + h);
        geo.listKeys = body.map(() => null);
        geo.insights.top = listOff === 0;
      }
    } else if (ui.tab === 'day') {
      // the Day tab scrolls as one page (↑↓ move listOff): clamped here, the runner keeps what was drawn
      listOff = Math.max(0, Math.min(listOff, list.lines.length - h));
      body = list.lines.slice(listOff, listOff + h);
      geo.listW = cols;
      geo.listKeys = body.map(() => null);
    } else {
      const v = withPanel(scrollTo(list.lines, list.keys, list.sel, h, listOff), cols);
      listOff = v.start;
      body = v.lines;
      geo.listW = cols;
      geo.listKeys = v.keys;
    }
  } else {
    const left = withPanel(scrollTo(list.lines, list.keys, list.sel, h, listOff), lw);
    listOff = left.start;
    const right = detail(dw);
    const bar = c(ui.focus === 'detail' || overlay ? '36' : '90', '│');
    body = [];
    for (let i = 0; i < h; i++) body.push(padW(truncateVisible(left.lines[i] ?? '', lw), lw) + bar + truncateVisible(right.lines[i] ?? '', dw));
    geo.listW = lw;
    geo.detailX = lw + 1;
    geo.listKeys = left.keys;
    geo.entries = right.entries;
    geo.detailKeys = overlay ? [] : detailKeys;
    geo.detailCells = overlay ? [] : detailCells.map((x) => ({ ...x, x0: x.x0 + lw + 1, x1: x.x1 + lw + 1 }));
    geo.graph = !overlay && graph;
    geo.log = !overlay && logH ? { y0: upH, h: logH } : null;
  }
  while (body.length < h) body.push('');
  const out = [...top, ...body.slice(0, h), ...footer].slice(0, rows).map((l) => truncateVisible(l, cols));
  return { lines: color ? out : out.map(stripSgr), geo, listOff };
}
