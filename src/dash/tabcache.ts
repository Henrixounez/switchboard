import type { TabInfo } from '../reconcile.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { frontmostOf } from '../terminal/terminal-app.ts';

/** How long the dashboard reuses one listTabs answer: each call spawns an osascript, and Terminal titles the tab after it. */
export const TABS_TTL_MS = 5000;

export interface CachedTabs extends TerminalAdapter {
  /** The next listTabs reads the terminal again (after a focus, a title change). */
  invalidate(): void;
}

/**
 * The terminal adapter with listTabs read at most once per `ttlMs` (concurrent callers share one read). A focus or a title
 * change invalidates the cache, so the frame after an enter sees the tab in front. Everything else goes straight through.
 */
export function cachedTabs(inner: TerminalAdapter, ttlMs = TABS_TTL_MS, clock: () => number = Date.now): CachedTabs {
  let cache: { at: number; tabs: TabInfo[] } | null = null;
  let inflight: Promise<TabInfo[]> | null = null;
  let gen = 0;
  const listTabs = (): Promise<TabInfo[]> => {
    if (cache && clock() - cache.at < ttlMs) return Promise.resolve(cache.tabs);
    if (inflight) return inflight;
    const mine = gen;
    const p = inner.listTabs().then((tabs) => {
      // an invalidate() while this read ran: its answer may predate the focus, so it is not cached
      if (mine === gen) cache = { at: clock(), tabs };
      return tabs;
    }).finally(() => { if (inflight === p) inflight = null; });
    inflight = p;
    return p;
  };
  const invalidate = () => { cache = null; inflight = null; gen++; };
  const out: CachedTabs = {
    name: inner.name,
    listTabs,
    invalidate,
    focusTab: async (tty) => { try { return await inner.focusTab(tty); } finally { invalidate(); } },
    setTitle: async (tty, title) => { try { return await inner.setTitle(tty, title); } finally { invalidate(); } },
    frontmostTty: async () => frontmostOf(await listTabs()),
  };
  if (inner.setTitleSync) out.setTitleSync = (tty, title) => inner.setTitleSync!(tty, title);
  if (inner.getBackground) out.getBackground = (tty) => inner.getBackground!(tty);
  if (inner.setBackground) out.setBackground = (tty, rgb) => inner.setBackground!(tty, rgb);
  return out;
}
