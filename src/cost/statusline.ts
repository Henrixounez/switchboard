import { join } from 'node:path';
import { statSync } from 'node:fs';
import { statuslineDir } from '../paths.ts';
import { readJson } from '../state/store.ts';

/**
 * The statusline JSON Claude Code pipes to the statusline script, as teed by "sb install --statusline" to
 * <stateDir>/statusline/<session_id>.json. Field names are the documented ones (statusline docs, "Available data");
 * every field may be absent, and context_window.current_usage / used_percentage may be null.
 */
export interface Statusline {
  session_id?: string;
  session_name?: string;
  model?: { id?: string; display_name?: string };
  cost?: { total_cost_usd?: number };
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    used_percentage?: number | null;
    current_usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | null;
  };
  exceeds_200k_tokens?: boolean;
  rate_limits?: {
    five_hour?: { used_percentage?: number; resets_at?: number };
    seven_day?: { used_percentage?: number; resets_at?: number };
  };
  prompt_cache?: { warm?: boolean; caching_observed?: boolean; ttl?: '5m' | '1h' | string; expires_at?: number | null; hit_ratio?: number | null };
  effort?: { level?: string };
  workspace?: { git_worktree?: string };
  pr?: { number?: number; url?: string; review_state?: string; kind?: string };
}

export interface StatuslineSnapshot { data: Statusline; mtimeMs: number }

export function statuslineFile(id: string): string {
  return join(statuslineDir(), id.replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
}

export function readStatusline(id: string): StatuslineSnapshot | null {
  const path = statuslineFile(id);
  const data = readJson<Statusline>(path);
  if (!data || typeof data !== 'object') return null;
  try {
    return { data, mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Tokens in the context window right now, or null when the snapshot says nothing about it.
 * current_usage is "null or all zeros after /compact until the next API call": that reads as 0, not as unknown.
 */
export function contextTokens(sl: Statusline): number | null {
  const cw = sl.context_window;
  if (!cw) return sl.exceeds_200k_tokens ? 200_000 : null;
  const u = cw.current_usage;
  if (u) return n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
  if (n(cw.total_input_tokens) > 0) return n(cw.total_input_tokens) + n(cw.total_output_tokens);
  if (typeof cw.used_percentage === 'number' && n(cw.context_window_size) > 0) return Math.round((cw.used_percentage * n(cw.context_window_size)) / 100);
  if (sl.exceeds_200k_tokens) return 200_000;
  return cw.used_percentage === null || cw.current_usage === null ? 0 : null;
}

/** Percent of the window used: the documented field, else tokens over the window size. */
export function contextPercent(sl: Statusline): number | null {
  const cw = sl.context_window;
  if (!cw) return null;
  if (typeof cw.used_percentage === 'number') return Math.round(cw.used_percentage);
  const tok = contextTokens(sl);
  if (tok !== null && n(cw.context_window_size) > 0) return Math.round((tok / n(cw.context_window_size)) * 100);
  return null;
}
