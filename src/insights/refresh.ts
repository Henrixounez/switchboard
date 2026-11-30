/**
 * The hourly GitLab reads behind three views (CI health, MR lead time, release calendar). Everything is GET through src/gitlab/glab.ts
 * (read-only fence, injected in tests), each kind has a read budget and runs at most once an hour: the attempt is recorded on disk
 * (insights/reads.json) so a restarted dashboard, or a failing read, does not spend the budget again. Never throws.
 */
import { readCache, writeCache } from './store.ts';
import { refreshCi } from './ci.ts';
import { refreshLeadtime } from './leadtime.ts';
import { refreshReleases } from './releases.ts';
import type { InsightsView, RefreshCtx } from './types.ts';

export const READ_TTL_MS = 3600_000;
export type ReadKind = 'ci' | 'mrs' | 'releases';
/** The most reads one refresh of a kind may spend (paginated pipelines per project; MR notes / approvals; tags, deployments, compares). */
export const READ_BUDGET: Record<ReadKind, number> = { ci: 6, mrs: 8, releases: 8 };

export const kindOf = (view: InsightsView): ReadKind | null => (view === 'ci' ? 'ci' : view === 'leadtime' ? 'mrs' : view === 'releases' ? 'releases' : null);

interface Marks { [kind: string]: { at: number; reads: number } | undefined }
export const readMarks = (): Marks => readCache<Marks>('reads') ?? {};

/** True when the view's kind was not attempted in the last hour. */
export function refreshDue(view: InsightsView, now: number): boolean {
  const k = kindOf(view);
  if (!k) return false;
  const m = readMarks()[k];
  return !m || now - m.at >= READ_TTL_MS || m.at > now;
}

const RUN: Record<ReadKind, (c: RefreshCtx) => Promise<number>> = { ci: refreshCi, mrs: refreshLeadtime, releases: refreshReleases };

/** Runs the view's reads when due (or forced); returns how many GitLab reads it spent (0 = nothing due or nothing to read). */
export async function refreshInsights(view: InsightsView, ctx: Omit<RefreshCtx, 'maxReads'>, o: { force?: boolean } = {}): Promise<number> {
  const k = kindOf(view);
  if (!k || (!o.force && !refreshDue(view, ctx.now))) return 0;
  // the attempt is recorded first: a crash or a failure waits an hour too
  try { writeCache('reads', { ...readMarks(), [k]: { at: ctx.now, reads: 0 } }); } catch { /* unwritable state dir */ }
  let reads = 0;
  try { reads = await RUN[k]({ ...ctx, maxReads: READ_BUDGET[k] }); } catch { /* a failed read leaves the cache as it was */ }
  try { writeCache('reads', { ...readMarks(), [k]: { at: ctx.now, reads } }); } catch { /* ignore */ }
  return reads;
}
