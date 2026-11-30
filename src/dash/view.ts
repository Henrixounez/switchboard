import type { ProjectInfo } from '../project/types.ts';
import { coldMinutes, contextLevel, type ColdInput, type ContextLevel } from '../cost/warnings.ts';
import { contextPercent, contextTokens, type Statusline } from '../cost/statusline.ts';
import type { SessionCost } from '../cost/index.ts';
import type { Session, SessionState } from '../state/model.ts';
import type { DashSettings } from './settings.ts';
import type { CiEntry } from '../gitlab/rows.ts';
import type { ChannelInfo } from '../channel/state.ts';
import type { RowLink } from '../gitlab/links.ts';
import type { Ship } from './ship.ts';
import type { ResumeEntry } from '../history/resume.ts';
import { SHIP_GLYPH, type Shipping } from './shipping.ts';
import { listGlyph } from '../render.ts';

export type Tone = 'ok' | 'bad' | 'wait' | 'none';

/** A session plus everything the dashboard shows about it that is not in the Session itself. */
export interface DashRow {
  s: Session;
  pinned: boolean;
  archived: boolean;
  ctxTokens: number | null;
  ctxPct: number | null;
  ctxLevel: ContextLevel;
  /** Estimated USD from the transcript (sub-agents included), null until it has been read. */
  costUsd: number | null;
  /** Of which today (local day). */
  costToday?: number | null;
  /** Tokens of the whole session: sent (input, cache reads and writes) and generated. */
  tokens?: { in: number; out: number } | null;
  /** Minutes since the last assistant turn when the prompt cache is cold. */
  coldMin: number | null;
  /** Review badge: "!8812" for a merge request, "#12" for a pull request. */
  pr: { label: string; tone: Tone } | null;
  info: ProjectInfo | null;
  groupKey: string;
  groupLabel: string;
  /** GitLab module: the session's merge request as the watcher last saw it. */
  ci?: CiEntry | null;
  /** Milliseconds until the prompt cache goes cold, while it is still warm; null when cold, working or unknown. */
  coldInMs?: number | null;
  /** Epoch ms the merge train is expected to merge the session's MR, when it rides one and history allows an estimate. */
  etaAt?: number | null;
  /** The session's live switchboard channel (sb channel), when it was started with it. */
  channel?: ChannelInfo | null;
  /** Every MR the session owns (link ledger, then the live branch match), most urgent first. */
  links?: RowLink[];
  /** The ship track of each owned MR (ship.ts), in the links' order; merged MRs leave it a day after reaching production. */
  ship?: Ship[];
  /** The derived SHIPPING state (shipping.ts): the turn is over but an owned MR is still on its way out. Absent / null: the session's own state shows. */
  shipping?: Shipping | null;
}

/** The state the list shows: the session's own, or the derived 'shipping' (display only: Session.state is never 'shipping'). */
export type RowState = SessionState | 'shipping';
export const rowState = (r: Pick<DashRow, 's' | 'shipping'>): RowState => (r.shipping ? 'shipping' : r.s.state);
/** The list glyph of a row: ⇡ for a shipping session, else the state's. */
export const rowGlyph = (r: Pick<DashRow, 's' | 'shipping'>): string => (r.shipping ? SHIP_GLYPH : listGlyph(r.s));

export interface RowInputs {
  sl: Statusline | null;
  slMtimeMs?: number;
  cost: SessionCost | null;
  info: ProjectInfo | null;
  pinned: boolean;
  archived: boolean;
  settings: DashSettings;
  now: number;
  ci?: CiEntry | null;
  etaAt?: number | null;
  channel?: ChannelInfo | null;
  links?: RowLink[];
}

/** Pure: how long the prompt cache stays warm, by the same rules as coldMinutes; null once it is cold (or when nothing says). */
export function msUntilCold(i: ColdInput): number | null {
  if (i.state === 'working' || i.state === 'ended' || i.lastAssistantAt === null) return null;
  const idle = i.now - i.lastAssistantAt;
  if (idle < 0) return null;
  const left = (ttlMs: number) => (ttlMs - idle > 0 ? ttlMs - idle : null);
  const pc = i.promptCache;
  if (i.settings.coldCacheUseTtl) {
    if (pc && typeof pc.expires_at === 'number') return pc.expires_at * 1000 - i.now > 0 ? pc.expires_at * 1000 - i.now : null;
    if (pc && pc.warm === false && pc.caching_observed) return null;
    const ttl = (pc?.ttl as string | undefined) ?? i.transcriptTtl ?? null;
    if (ttl === '1h') return left(3_600_000);
    if (ttl === '5m') return left(300_000);
  }
  return left(i.settings.coldCacheMinutes * 60_000);
}

function prBadge(info: ProjectInfo | null, sl: Statusline | null): DashRow['pr'] {
  const r = info?.review;
  if (r) {
    const tone: Tone = r.pipeline === 'failed' || r.review === 'changes' || r.conflicts ? 'bad' : r.pipeline === 'success' && r.review !== 'pending' ? 'ok' : 'wait';
    return { label: (r.kind === 'mr' ? '!' : '#') + r.number, tone };
  }
  const pr = sl?.pr;
  if (pr && typeof pr.number === 'number') {
    const tone: Tone = pr.review_state === 'approved' ? 'ok' : pr.review_state === 'changes_requested' ? 'bad' : 'wait';
    return { label: (pr.kind === 'mr' ? '!' : '#') + pr.number, tone };
  }
  return null;
}

/** The repo a session belongs to: the project info's repo root, else the folder above .claude/worktrees/<name>, else the cwd. */
export function projectKey(s: Pick<Session, 'cwd' | 'project'>, info: ProjectInfo | null): { key: string; label: string } {
  const key = info?.repoRoot ?? (s.cwd.includes('/.claude/worktrees/') ? s.cwd.split('/.claude/worktrees/')[0] : s.cwd) ?? '';
  const label = key.split('/').filter(Boolean).pop() || s.project || '?';
  return { key: key || s.project, label };
}

/** Pure: one Session and its inputs to one dashboard row. */
export function buildRow(s: Session, i: RowInputs): DashRow {
  const sl = i.sl;
  // the statusline is the live number; the transcript's last response is the fallback when there is no snapshot or it is older than the transcript
  const slFresh = !!sl && (i.cost?.lastAssistantAt == null || (i.slMtimeMs ?? 0) >= i.cost.lastAssistantAt - 120_000);
  const tokens = slFresh && sl ? contextTokens(sl) : (i.cost?.lastContextTokens ?? null);
  const pct = slFresh && sl ? contextPercent(sl) : null;
  const { key, label } = projectKey(s, i.info);
  const cold: ColdInput = { state: s.state, now: i.now, lastAssistantAt: i.cost?.lastAssistantAt ?? null, promptCache: sl?.prompt_cache ?? null, transcriptTtl: i.cost?.lastTtl ?? null, settings: i.settings };
  return {
    s,
    pinned: i.pinned,
    archived: i.archived,
    ctxTokens: tokens,
    ctxPct: pct,
    ctxLevel: contextLevel(tokens, i.settings),
    costUsd: i.cost ? i.cost.totalUsd : null,
    costToday: i.cost ? i.cost.todayUsd : null,
    tokens: i.cost ? Object.values(i.cost.models ?? {}).reduce((a, t) => ({ in: a.in + t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h, out: a.out + t.output }), { in: 0, out: 0 }) : null,
    coldMin: coldMinutes(cold),
    coldInMs: msUntilCold(cold),
    pr: i.ci ? { label: i.ci.view.label, tone: i.ci.view.tone } : prBadge(i.info, sl),
    info: i.info,
    groupKey: key,
    groupLabel: label,
    ci: i.ci ?? null,
    etaAt: i.etaAt ?? null,
    channel: i.channel ?? null,
    links: i.links ?? [],
  };
}

/** A fold is a collapsed group (IDLE with more than IDLE_FOLD_OVER rows): one selectable line, → / enter opens it. */
export type Item = { kind: 'header'; label: string; count: number } | { kind: 'row'; row: DashRow } | { kind: 'fold'; label: string; count: number }
  /** A pinned project's release line under the list (RELEASES); m / enter jump to its lane in the GitLab tab. */
  | { kind: 'release'; project: string; text: string; short?: string; tone?: Tone }
  /** A session left unfinished (the TO RESUME group, resume-view.ts): R reopens it, x dismisses it. */
  | { kind: 'resume'; entry: ResumeEntry };

/** The Agents cursor id of a pinned project's release line. */
export const RELEASE_PREFIX = 'rel:';
/** The Agents cursor id of a TO RESUME row. */
export const RESUME_PREFIX = 'res:';

export const IDLE_FOLD_OVER = 3;

/** The identity of a list line across frames: the session id, or the group's label. */
export function itemKey(it: Item): string {
  return it.kind === 'row' ? it.row.s.id : it.kind === 'fold' ? 'fold:' + it.label : it.kind === 'release' ? RELEASE_PREFIX + it.project : it.kind === 'resume' ? RESUME_PREFIX + it.entry.id : 'h:' + it.label;
}

const STATE_GROUPS: Array<{ states: RowState[]; label: string }> = [
  { states: ['needs-you'], label: 'NEEDS YOU' },
  { states: ['failed'], label: 'FAILED' },
  { states: ['stuck'], label: 'STUCK' },
  { states: ['working'], label: 'WORKING' },
  { states: ['shipping'], label: 'SHIPPING' },
  { states: ['done'], label: 'DONE' },
  { states: ['idle'], label: 'IDLE' },
];
const URGENCY: Record<RowState, number> = { 'needs-you': 0, failed: 1, stuck: 2, working: 3, shipping: 4, done: 5, idle: 6, ended: 7 };

/**
 * Visible rows in display order, with group headers. Ended sessions never show. Archived rows are hidden unless
 * `showArchived`, except while they need you or failed (an archived session must not hide a prompt). Pinned rows form a first group.
 * Row numbers are the Session numbers ("sb list" order), so they do not follow the grouping.
 */
export function layoutItems(rows: DashRow[], grouping: 'state' | 'project', showArchived: boolean, opts: { foldIdle?: boolean } = {}): Item[] {
  const visible = rows.filter((r) => r.s.state !== 'ended' && (showArchived || !r.archived || r.s.state === 'needs-you' || r.s.state === 'failed'));
  const byNumber = (a: DashRow, b: DashRow) => a.s.number - b.s.number;
  const items: Item[] = [];
  const add = (label: string, list: DashRow[]) => {
    if (list.length === 0) return;
    if (opts.foldIdle && grouping === 'state' && label === 'IDLE' && list.length > IDLE_FOLD_OVER) {
      items.push({ kind: 'fold', label, count: list.length });
      return;
    }
    items.push({ kind: 'header', label, count: list.length });
    for (const r of [...list].sort(byNumber)) items.push({ kind: 'row', row: r });
  };
  add('PINNED', visible.filter((r) => r.pinned));
  const rest = visible.filter((r) => !r.pinned);
  if (grouping === 'state') {
    for (const g of STATE_GROUPS) add(g.label, rest.filter((r) => g.states.includes(rowState(r))));
  } else {
    const groups = new Map<string, DashRow[]>();
    for (const r of rest) {
      const g = groups.get(r.groupKey) ?? [];
      g.push(r);
      groups.set(r.groupKey, g);
    }
    const ordered = [...groups.values()].sort((a, b) => Math.min(...a.map((r) => URGENCY[rowState(r)])) - Math.min(...b.map((r) => URGENCY[r.s.state])) || a[0].groupLabel.localeCompare(b[0].groupLabel));
    for (const g of ordered) add(g[0].groupLabel, g);
  }
  return items;
}

export function selectableRows(items: Item[]): DashRow[] {
  return items.flatMap((i) => (i.kind === 'row' ? [i.row] : []));
}
