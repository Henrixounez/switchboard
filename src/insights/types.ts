/**
 * The Insights tab's shared contract (the 5th tab, `I`; `sb insights` prints the same text). Six sub-views, each a pure pair:
 * a reader that gathers its data from what is already on disk (never throws, never reaches GitLab: the hourly reads live in
 * refresh.ts) and a renderer that turns that data into plain lines for a width. Colour only on glyphs.
 */
import type { Config } from '../config.ts';
import type { GlabDeps } from '../gitlab/glab.ts';
import type { LinkIndex } from '../gitlab/links.ts';
import type { Paint } from '../dash/timeline.ts';

export type InsightsView = 'heatmap' | 'leadtime' | 'ci' | 'cost' | 'swimlane' | 'releases' | 'burn';

export interface ViewInfo { id: InsightsView; label: string; /** What the sub-tab strip shows. */ short: string }
/** The sub-views in the order ←→ / [ ] walk them. */
export const VIEWS: ViewInfo[] = [
  { id: 'heatmap', label: 'Week heatmap', short: 'Heatmap' },
  { id: 'leadtime', label: 'MR lead-time flow', short: 'Lead time' },
  { id: 'ci', label: 'CI health', short: 'CI' },
  { id: 'cost', label: 'Cost & usage', short: 'Cost' },
  { id: 'swimlane', label: 'Session swimlanes', short: 'Swimlanes' },
  { id: 'releases', label: 'Release calendar', short: 'Releases' },
  { id: 'burn', label: 'Token burn', short: 'Burn' },
];
export const VIEW_IDS: InsightsView[] = VIEWS.map((v) => v.id);

/** The periods + / − cycle through. Each view maps it to its own window (the release calendar shows 4, 5 or 6 weeks). */
export const PERIODS = [7, 14, 30] as const;
export type Period = (typeof PERIODS)[number];

/** What the Insights tab remembers between keys (UiState.insights). */
export interface InsightsUi {
  view: InsightsView;
  days: Period;
  /** Heatmap: m flips sessions working concurrently / time sessions waited on you; Burn: tokens / cost. */
  mode: 'working' | 'waiting';
  /** Swimlanes: the picked session; Burn: the picked window (0 = the current 5h one); an index into that view's list (↑↓). */
  sel: number;
}
export const INSIGHTS_DEFAULT: InsightsUi = { view: 'heatmap', days: 7, mode: 'working', sel: 0 };

/** What every reader is given. */
export interface ReadDeps {
  now: number;
  /** The period in days (7 / 14 / 30). */
  days: number;
  /** The dashboard's sessions (names for the lanes); empty for the CLI, which then names a session by its directory. */
  sessions: Array<{ id: string; number?: number; title: string; name?: string | null }>;
  links: LinkIndex;
  /** The pinned GitLab projects (paths). */
  pinned: string[];
  cfg?: Config;
}

/** What a refresher is given: an injected glab (tests never reach the real one), the clock, the pinned projects and a read budget. */
export interface RefreshCtx {
  glab: GlabDeps;
  now: number;
  pinned: string[];
  /** The period in days, so a refresher reads no further back than the view shows. */
  days: number;
  /** Most GitLab reads this refresh may spend (the hourly budget of its kind). */
  maxReads: number;
}

/** What every renderer is given. */
export interface ViewOpts {
  /** Width in cells and the room in rows (a view may draw more: the tab scrolls). */
  w: number;
  h: number;
  now: number;
  days: number;
  c: Paint;
  mode: 'working' | 'waiting';
  sel: number;
}
export interface ViewOut {
  lines: string[];
  /** The one-line legend under the strip. */
  legend: string;
  /** Swimlanes, Burn and Lead time: how many entries ↑↓ can pick. */
  count?: number;
  /** Lead time: the line (in `lines`) of the picked row, so the page can scroll it into view. */
  selLine?: number;
  /** Lead time: what enter / o and r open for each pickable row, in pick order. */
  links?: ViewLink[];
}
/** A page the picked row can open: its merge request and the release it rode. */
export interface ViewLink { mr: { url: string; label: string } | null; release: { url: string; label: string } | null }

export const isView = (s: unknown): s is InsightsView => typeof s === 'string' && (VIEW_IDS as string[]).includes(s);
