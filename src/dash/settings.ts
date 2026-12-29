import type { Config } from '../config.ts';

/** Dashboard and cost settings: the "dashboard" key of config.json, deep-merged over these defaults (src/config.ts keeps unknown keys). */
export interface DashSettings {
  refreshMs: number;
  /** Context size where the row turns orange (the "seam" worth compacting at). */
  contextWarnTokens: number;
  /** Context size where the row turns red. */
  contextRedTokens: number;
  /** Idle minutes after which the prompt cache is assumed cold when the cache lifetime is unknown. */
  coldCacheMinutes: number;
  /** Use the real cache lifetime (statusline prompt_cache, else the transcript's cache writes) instead of coldCacheMinutes. */
  coldCacheUseTtl: boolean;
  /** Tint the Terminal.app tab background per state. Off by default. */
  tabTint: boolean;
  /** 0..1: how much of the state colour is mixed into the tab's own background. */
  tintStrength: number;
  grouping: 'state' | 'project';
  /** The interface: today's tabs, or Patchbay (src/ui). Changing it takes effect at once, in the same window. */
  look: 'classic' | 'patchbay';
  /** Patchbay leaves its ground to the terminal, so a see-through Terminal profile stays see-through. */
  seeThrough: boolean;
  /** The tab the dashboard opens on. */
  landingTab: 'agents' | 'board' | 'gitlab' | 'day' | 'insights';
  /** The ACTIONS panel under the list (every action for the selection, clickable). */
  actionsPanel: boolean;
  /** The TO RESUME group on top of the Agents list and the Board: sessions of the last working day left unfinished. */
  resumeSection: boolean;
  /** The derived SHIPPING state: a done or idle session whose MR is still in CI, in review, on the merge train or on master's pipeline (list group, ⇡ glyph, header count, Day timeline, recap). */
  shippingState: boolean;
  /** Confetti when a merge request merges (or a release reaches production), a train crossing the screen when a car joins the merge train. */
  celebrate: boolean;
}

export const DASH_DEFAULTS: DashSettings = {
  refreshMs: 1000,
  contextWarnTokens: 250_000,
  contextRedTokens: 600_000,
  coldCacheMinutes: 5,
  coldCacheUseTtl: true,
  tabTint: false,
  tintStrength: 0.18,
  grouping: 'state',
  look: 'classic',
  seeThrough: false,
  landingTab: 'agents',
  actionsPanel: true,
  resumeSection: true,
  shippingState: true,
  celebrate: true,
};

export function dashSettings(cfg: Config | (Config & { dashboard?: Partial<DashSettings> }) | undefined): DashSettings {
  const over = ((cfg as { dashboard?: Partial<DashSettings> } | undefined)?.dashboard ?? {}) as Partial<DashSettings>;
  const out: DashSettings = { ...DASH_DEFAULTS };
  for (const k of Object.keys(DASH_DEFAULTS) as Array<keyof DashSettings>) {
    const v = over[k];
    if (v !== undefined && typeof v === typeof DASH_DEFAULTS[k]) (out as unknown as Record<string, unknown>)[k] = v;
  }
  if (out.grouping !== 'state' && out.grouping !== 'project') out.grouping = 'state';
  if (out.look !== 'classic' && out.look !== 'patchbay') out.look = 'classic';
  if (!['agents', 'board', 'gitlab', 'day', 'insights'].includes(out.landingTab)) out.landingTab = 'agents';
  return out;
}
