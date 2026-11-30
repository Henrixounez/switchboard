/**
 * The cockpit's pure rules: the unseen dot, the attention queue (space), the frozen re-sort and the GitLab staleness.
 * Everything here takes `now` and plain data, so each rule is unit-tested without a terminal.
 */
import { glLabel, tabTargets, type GlTarget } from './gltarget.ts';
import { glItems, glTargets, treeCtx, type GlItem, type GlTabData } from './gltab.ts';
import { graphBlocks, graphGrid } from './glgraph.ts';
import { laneTreeCtx, releaseLine } from './lane.ts';
import { mrRetry } from './retry-key.ts';
import { trainTreeCtx, trainViewOf } from './trainview.ts';
import { boardView } from './board.ts';
import type { DashCtx } from './keys.ts';
import type { SectionLine } from '../gitlab/lot3.ts';
import { IDLE_FOLD_OVER, itemKey, layoutItems, selectableRows, type DashRow, type Item } from './view.ts';
import type { ResumeEntry } from '../history/resume.ts';
import { resumeCollapsed, resumeItems, resumeLineCount, shownEntries } from './resume-view.ts';

export type Tab = 'board' | 'agents' | 'gitlab' | 'day' | 'insights';

/** After a key (or while a menu is open) the list keeps its order this long: a row never jumps under the cursor. */
export const FREEZE_MS = 3000;
/** An idle or done session with a handoff next step is "about to go cold" this close to its cache expiry. */
export const COLD_SOON_MS = 60_000;

// ---------- unseen ----------

/** What counts as a change for the unseen dot: the state, what a waiting session waits on, its merge request's tone. */
export function rowSig(r: DashRow): string {
  const why = r.s.state === 'needs-you' ? (r.s.reason?.kind ?? '') + ':' + (r.s.reason?.detail ?? '') : '';
  return r.s.state + '|' + why + '|' + (r.ci?.view.tone ?? r.pr?.tone ?? '');
}

/** First sight of a row records it as seen: a dashboard that just opened shows no dot. Returns the same map when nothing is new. */
export function observeRows(known: Record<string, string>, rows: DashRow[]): Record<string, string> {
  let out = known;
  for (const r of rows) {
    if (r.s.id in out) continue;
    if (out === known) out = { ...known };
    out[r.s.id] = rowSig(r);
  }
  return out;
}

/** The user landed on the row (a move key, space, a digit, enter, →): what it shows now is seen. */
export function landOn(known: Record<string, string>, r: DashRow | null | undefined): Record<string, string> {
  if (!r) return known;
  const sig = rowSig(r);
  return known[r.s.id] === sig ? known : { ...known, [r.s.id]: sig };
}

/** GitLab rows (MR lines carry a signature): first sight records them as seen, like observeRows. */
export function observeGl(known: Record<string, string>, targets: GlTarget[]): Record<string, string> {
  let out = known;
  for (const t of targets) {
    if (t.sig === undefined || t.key in out) continue;
    if (out === known) out = { ...known };
    out[t.key] = t.sig;
  }
  return out;
}

/** Landing on a GitLab line (a move, space, enter, →, a click): what it shows now is seen. */
export function landOnGl(known: Record<string, string>, t: GlTarget | null | undefined): Record<string, string> {
  if (!t || t.sig === undefined || known[t.key] === t.sig) return known;
  return { ...known, [t.key]: t.sig };
}

export function isUnseenGl(known: Record<string, string>, t: Pick<GlTarget, 'key' | 'sig'>): boolean {
  const k = known[t.key];
  return t.sig !== undefined && k !== undefined && k !== t.sig;
}

/** The dot: the row changed since the user last landed on it. A row never observed has no dot. */
export function isUnseen(known: Record<string, string>, r: DashRow): boolean {
  const k = known[r.s.id];
  return k !== undefined && k !== rowSig(r);
}

// ---------- attention queue ----------

export type AttentionKind = 'needs-you' | 'red-mr' | 'unseen-failed' | 'unseen-done' | 'cold' | 'red-master';
export interface AttentionEntry { kind: AttentionKind; tab: Tab; id: string; label: string }

const plainTitle = (r: DashRow) => r.s.number + ' ' + r.s.title;

/**
 * What space walks through, in this order: sessions that need you (oldest first), red pipelines of my merge requests
 * (pipeline status failed only: conflicts or requested changes are not a red pipeline; newest first; phase 1 lands on the
 * owning agent's row), failed or stuck sessions with an unseen dot, done sessions with an unseen dot (newest first), sessions
 * about to go cold with a handoff next step, then a red default branch (its line on the GitLab tab). A session appears once,
 * at its first kind. "Unseen" is the dashboard's own dot (isUnseen), so landing on a row drains it from the queue.
 */
export function attentionQueue(rows: DashRow[], known: Record<string, string>, gl: GlTarget[]): AttentionEntry[] {
  const out: AttentionEntry[] = [];
  const taken = new Set<string>();
  const push = (kind: AttentionKind, list: DashRow[], label: (r: DashRow) => string) => {
    for (const r of list) {
      if (taken.has(r.s.id)) continue;
      taken.add(r.s.id);
      out.push({ kind, tab: 'agents', id: r.s.id, label: label(r) });
    }
  };
  push('needs-you', rows.filter((r) => r.s.state === 'needs-you').sort((a, b) => a.s.since - b.s.since), (r) => 'needs you: ' + plainTitle(r));
  const redAt = (r: DashRow) => r.ci?.mr.pipeline?.finishedAt ?? r.ci?.mr.pipeline?.createdAt ?? 0;
  // with the GitLab tab's MR rows, a red MR pipeline lands on its row there (agent or not); else on the owning agent's row
  const glMrs = gl.filter((t) => t.mr);
  if (glMrs.length) {
    for (const t of glMrs.filter((x) => x.mr!.red && !x.mr!.snoozed).sort((a, b) => b.mr!.redAt - a.mr!.redAt)) out.push({ kind: 'red-mr', tab: 'gitlab', id: t.key, label: 'red pipeline ' + glLabel(t) });
  } else push('red-mr', rows.filter((r) => r.ci?.mr.pipeline?.status === 'failed' && !r.ci.snoozed).sort((a, b) => redAt(b) - redAt(a)), (r) => 'red pipeline ' + r.ci!.view.label);
  push('unseen-failed', rows.filter((r) => (r.s.state === 'failed' || r.s.state === 'stuck') && isUnseen(known, r)).sort((a, b) => b.s.since - a.s.since), (r) => r.s.state + ': ' + plainTitle(r));
  push('unseen-done', rows.filter((r) => r.s.state === 'done' && isUnseen(known, r)).sort((a, b) => b.s.since - a.s.since), (r) => 'done: ' + plainTitle(r));
  push('cold', rows.filter((r) => (r.s.state === 'idle' || r.s.state === 'done') && !!r.info?.handoff?.nextStep && r.coldInMs != null && r.coldInMs <= COLD_SOON_MS).sort((a, b) => (a.coldInMs ?? 0) - (b.coldInMs ?? 0)), (r) => 'going cold: ' + plainTitle(r));
  for (const t of gl) if (t.ref.kind === 'master' && t.tone === 'bad') out.push({ kind: 'red-master', tab: 'gitlab', id: t.key, label: t.releaseFailed ? (t.ref.id.split('/').pop() || t.ref.id) + ' release: ' + t.releaseFailed + ' failed' : 'red ' + (t.ref.id.split('/').pop() || t.ref.id) + ' master' });
  return out;
}

/** The entry after the cursor's own (wrapping), or the first when the cursor is on none. */
export function nextInQueue(queue: AttentionEntry[], tab: Tab, currentId: string | null): AttentionEntry | null {
  if (queue.length === 0) return null;
  const i = queue.findIndex((e) => e.tab === tab && e.id === currentId);
  return queue[(i + 1) % queue.length];
}

// ---------- the list and its frozen order ----------

export interface ListSnapshot { key: string; keys: string[] }

export interface ListState {
  group: 'state' | 'project';
  showArchived: boolean;
  idleOpen: boolean;
  filter: { q: string; editing: boolean } | null;
  lastKeyAt: number;
  menu: unknown;
}

export interface AgentsView {
  /** What the list draws, in order (headers, rows, folds). */
  items: Item[];
  /** Ids the cursor can stand on, in display order: session ids and "fold:IDLE". */
  nav: string[];
  /** Session rows the cursor can stand on, in display order. */
  order: DashRow[];
  /** Every visible session row, ignoring filter and fold: digits and space can reach them. */
  visible: DashRow[];
  /** The order is frozen and the live order differs: the header shows ↻. */
  pending: boolean;
  snap: ListSnapshot;
}

/** A filter matches a session's number, title, project or detail (case-insensitive). */
export function matchesFilter(r: DashRow, q: string): boolean {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return [String(r.s.number), r.s.title, r.s.project, r.groupLabel, r.s.reason?.detail ?? '', r.ci?.view.label ?? ''].some((x) => x.toLowerCase().includes(t));
}

function recount(items: Item[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== 'header') { out.push(it); continue; }
    let n = 0;
    for (let j = i + 1; j < items.length && items[j].kind === 'row'; j++) n++;
    if (n > 0) out.push({ ...it, count: n });
  }
  return out;
}

/**
 * Pure: the list as drawn. While frozen (a key less than FREEZE_MS ago, or a menu open) and the user changed nothing that
 * reshapes the list, rows keep the places they had in `prev`: a session that changed state stays where it was, a vanished one
 * goes, a new one is appended. `pending` says the live order differs.
 */
export function stableItems(fresh: Item[], prev: ListSnapshot | null, key: string, frozen: boolean): { items: Item[]; pending: boolean; snap: ListSnapshot } {
  const freshKeys = fresh.map(itemKey);
  if (!frozen || !prev || prev.key !== key) return { items: fresh, pending: false, snap: { key, keys: freshKeys } };
  const byKey = new Map(fresh.map((it) => [itemKey(it), it] as const));
  const used = new Set<string>();
  const out: Item[] = [];
  for (const k of prev.keys) {
    const it = byKey.get(k);
    if (it) { out.push(it); used.add(k); }
    else if (k.startsWith('h:')) out.push({ kind: 'header', label: k.slice(2), count: 0 });
  }
  for (const it of fresh) if (!used.has(itemKey(it))) out.push(it);
  // a header kept for its frozen rows must not appear twice
  const seen = new Set<string>();
  const items = recount(out.filter((it) => { const k = itemKey(it); if (seen.has(k)) return false; seen.add(k); return true; }));
  const keys = items.map(itemKey);
  return { items, pending: keys.join('\n') !== recount(fresh).map(itemKey).join('\n'), snap: { key, keys } };
}

export function isFrozen(ui: Pick<ListState, 'lastKeyAt' | 'menu'>, now: number): boolean {
  return ui.menu != null || (ui.lastKeyAt > 0 && now - ui.lastKeyAt < FREEZE_MS);
}

/** Pure: the Agents tab's list for this frame. */
export function agentsView(rows: DashRow[], ui: ListState, now: number, prev: ListSnapshot | null): AgentsView {
  const q = ui.filter?.q.trim() ?? '';
  const all = layoutItems(rows, ui.group, ui.showArchived);
  const visible = selectableRows(all);
  let fresh: Item[];
  if (q) {
    // a filter searches every row, folded ones included
    fresh = recount(all.filter((it) => it.kind !== 'row' || matchesFilter(it.row, q)));
  } else fresh = layoutItems(rows, ui.group, ui.showArchived, { foldIdle: !ui.idleOpen });
  const key = [ui.group, ui.showArchived, q, ui.idleOpen].join('|');
  const st = stableItems(fresh, prev, key, isFrozen(ui, now));
  const nav = st.items.flatMap((it) => (it.kind === 'header' ? [] : [itemKey(it)]));
  return { items: st.items, nav, order: selectableRows(st.items), visible, pending: st.pending, snap: st.snap };
}

// ---------- staleness ----------

export type Staleness = 'fresh' | 'stale' | 'dead';

/**
 * The watcher's data age: stale past 2x its poll interval, dead past 5 minutes (only once stale too: an idle watcher polls
 * every 5 minutes by design) or on an auth failure. Every GitLab glyph dims when not fresh.
 */
export function staleness(ageMs: number | null, intervalMs: number, authFailed: boolean): Staleness {
  if (authFailed) return 'dead';
  if (ageMs === null) return 'stale';
  if (ageMs <= 2 * intervalMs) return 'fresh';
  return ageMs > 5 * 60_000 ? 'dead' : 'stale';
}

// ---------- one frame ----------

export interface FrameState extends ListState { tab: Tab; known: Record<string, string> }

/**
 * The context a key acts on: the one the last draw() built, so a key never acts on a line other than the one drawn (a rebuild
 * with a later clock can unfreeze the order). Only before the first draw is a fresh one built.
 */
export function keyContext(drawn: DashCtx | null, rebuild: () => DashCtx): DashCtx {
  return drawn ?? rebuild();
}

/**
 * Pure: what one frame shows and what its keys act on (the same object for both, so a key never acts on a line not drawn).
 * The "/" filter belongs to the Agents list: the GitLab tab's targets are all its lines.
 */
export function buildFrame(rows: DashRow[], gitlab: SectionLine[] | undefined, ui: FrameState & { glOpen?: string[]; glSel?: string | null; glTree?: string | null; glGraph?: boolean; resumeOpen?: boolean; showDismissed?: boolean; listRoom?: number }, now: number, prev: ListSnapshot | null, glData?: GlTabData | null, resume?: ResumeEntry[]): { av: AgentsView; ctx: DashCtx; glItems: GlItem[] | null } {
  let av = agentsView(rows, ui, now, prev);
  // the pinned projects' release lines close the Agents list (not while a filter narrows it)
  const lanes = glData?.lanes;
  if (lanes && !ui.filter?.q.trim()) {
    const rel = (glData?.pinned ?? Object.keys(lanes)).filter((p) => lanes[p]).map((p): Item => ({ kind: 'release', project: p, ...releaseLine(lanes[p], now) }));
    if (rel.length) av = { ...av, items: [...av.items, { kind: 'header', label: 'RELEASES (pinned)', count: rel.length }, ...rel], nav: [...av.nav, ...rel.map(itemKey)] };
  }
  // the GitLab tab: MR rows, master, collapsed groups (glData from the runner); the flat section lines without it
  const items = glData ? glItems(glData, ui.glOpen ?? [], now) : null;
  const all = items ? glTargets(items) : tabTargets(gitlab);
  const selMr = items && ui.glSel ? items.find((it) => it.kind === 'mr' && it.key === ui.glSel) : undefined;
  // a pinned project's default-branch line: its release lane is the detail, and the cursor walks its lines
  const selLine = items && ui.glSel && !selMr ? items.find((it) => it.kind === 'line' && it.key === ui.glSel) : undefined;
  const laneRef = selLine?.kind === 'line' && (selLine.line.ref?.kind === 'master' || selLine.line.ref?.kind === 'project') ? selLine.line.ref.id : null;
  const lane = laneRef ? glData?.lanes?.[laneRef] : undefined;
  // a project's merge train: its detail is the cars (and the selected car's pipeline as columns when the frame drew them)
  const trainRef = selLine?.kind === 'line' && selLine.line.ref?.kind === 'train' ? selLine.line.ref.id : null;
  const tree = trainRef && glData ? trainTreeCtx(trainViewOf(trainRef, glData, now), glData, { graph: !!ui.glGraph, open: ui.glOpen ?? [], cursor: ui.glTree ?? null, now }) : selMr?.kind === 'mr' && glData ? { ...treeCtx(selMr.m, glData, ui.glOpen ?? [], now), grid: graphGrid(graphBlocks(selMr.m, glData, ui.glOpen ?? [], now)), retry: mrRetry(selMr.m, glData) } : lane ? laneTreeCtx(lane, now, { graph: !!ui.glGraph, d: glData ?? undefined, open: ui.glOpen ?? [] }) : null;
  // the TO RESUME group opens the list (after the frozen order is settled: its rows are not sessions); folded when the live list needs the room
  const res = shownEntries(resume, { showDismissed: ui.showDismissed, q: ui.filter?.q });
  const pending = (resume ?? []).filter((e) => !e.dismissed);
  const boardLive = boardView(av.visible, glData, now);
  const resCollapsed = resumeCollapsed(ui.resumeOpen, av.items.length, resumeLineCount(res, now), ui.listRoom);
  const boardCollapsed = resumeCollapsed(ui.resumeOpen, boardLive.rows.length + boardLive.releases.length + 4, resumeLineCount(res, now), ui.listRoom);
  if (res.length) {
    const ri = resumeItems(res, now, resCollapsed);
    av = { ...av, items: [...ri, ...av.items], nav: [...ri.flatMap((it) => (it.kind === 'header' ? [] : [itemKey(it)])), ...av.nav] };
  }
  const queue = attentionQueue(av.visible, ui.known, all);
  const idleFoldable = ui.group === 'state' && !ui.filter?.q.trim() && av.visible.filter((r) => r.s.state === 'idle' && !r.pinned).length > IDLE_FOLD_OVER;
  return { av, ctx: { order: av.order, nav: av.nav, visible: av.visible, gl: all, queue, idleFoldable, tree, board: boardView(av.visible, glData, now, res.length ? { entries: res, collapsed: boardCollapsed } : null), resume: res, resumePending: pending }, glItems: items };
}
