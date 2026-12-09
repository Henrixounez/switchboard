import type { ApiResult } from './glab.ts';

/**
 * Reads that do not depend on each other run side by side: at most this many GETs in flight at once (one place, so one number to tune).
 * Three keeps a watcher tick well under the API's rate budget while cutting a strictly sequential cycle to roughly a third.
 */
export const FETCH_CONCURRENCY = 3;
let concurrency = FETCH_CONCURRENCY;
export const fetchConcurrency = (): number => concurrency;
/** Tests only: run a cycle with another limit (1 = the strictly sequential order). Call with no argument to restore. */
export function setFetchConcurrency(n: number = FETCH_CONCURRENCY): void {
  concurrency = Math.max(1, Math.floor(n));
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Items are started in input order; once `shouldStop()` is true no new item
 * is started and the ones in flight finish. Returns the results IN INPUT ORDER for the items that were started (always a prefix of
 * the input: a result's index is its item's index). If a call throws, nothing new starts, the in-flight ones finish, and the error of
 * the lowest-index failure is thrown.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>, shouldStop?: () => boolean): Promise<R[]> {
  const results: R[] = [];
  const errors = new Map<number, unknown>();
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (errors.size > 0 || shouldStop?.()) return;
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        errors.set(i, e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, Math.floor(limit)), items.length) }, worker));
  if (errors.size > 0) throw errors.get(Math.min(...errors.keys()));
  results.length = Math.min(next, items.length);
  return results;
}

/** An answer that holds every further call: auth, or a rate limit. */
export const isStop = (r: ApiResult): boolean => r.status === 'auth' || r.status === 'rate-limited';

/** The stopping answer of a failed read (null for a read that worked, or that failed some other way). */
export const stopOf = (f: { value: unknown; result: ApiResult } | null | undefined): ApiResult | null => (f && !f.value && isStop(f.result) ? f.result : null);

/** What a unit's read can ask: `dropped()` is true once a unit BEFORE it in the plan answered a stop, so its own result will not be applied: a read of a chain that is still to start should not. */
export interface ReadCtx { dropped: () => boolean }

/**
 * One step of a cycle, split in two so the order of effects stays the sequential one: `read` is the network part (run concurrently with
 * the other units), `apply` is everything that touches the disk or the shared state (run afterwards, one unit at a time, in input order).
 * `stop` is the auth / rate-limit answer a read came back with. Applying a unit whose read stopped is skipped (what a sequential run
 * returns on before writing), unless `partial` (a unit made of several reads writes the ones before the stopping one).
 */
export interface Unit<R> {
  read: (ctx: ReadCtx) => Promise<R>;
  stop?: (r: R) => ApiResult | null;
  apply: (r: R) => void;
  partial?: boolean;
}
/** Types a unit by its own read; the list that holds them is heterogeneous. */
export const unit = <R>(u: Unit<R>): Unit<any> => u;

/**
 * Read every unit (limit FETCH_CONCURRENCY in flight, none started once a stop was seen), then apply their results in input order up to
 * and including the first stop, whose answer is returned. What a sequential run would have written is exactly what is written; a
 * read after the first stop that was already in flight is dropped.
 */
export async function runUnits(units: Array<Unit<any>>): Promise<ApiResult | null> {
  if (!units.length) return null;
  let stopAt = Infinity; // the plan index of the first stop seen so far
  const got = await mapLimit(units, concurrency, async (u, i) => {
    const r = await u.read({ dropped: () => stopAt < i });
    if (u.stop?.(r)) stopAt = Math.min(stopAt, i);
    return r;
  }, () => stopAt < Infinity);
  for (let i = 0; i < got.length; i++) {
    const u = units[i];
    const s = u.stop?.(got[i]) ?? null;
    if (!s || u.partial) u.apply(got[i]);
    if (s) return s;
  }
  return null;
}
