/**
 * The notify watcher's side of the shipping record: from the files alone (hook records, link ledger, fleet cache, merged.json, the
 * default-branch pipelines) it derives each live session's shipping state (shipping.ts) and appends the changes (shipping-store.ts).
 * The dashboard derives the same from its own frame; both write only on a change, so whichever runs records it.
 */
import { dashSettings } from './settings.ts';
import type { Config } from '../config.ts';
import { readFleetCache } from '../gitlab/cache.ts';
import { foldLinks, readLinks, rowLinks } from '../gitlab/links.ts';
import { readBeyond, readMerged } from '../gitlab/lot3-cache.ts';
import { listRecords } from '../state/store.ts';
import { indexFleet, indexMerged, shippingOf, type Shipping } from './shipping.ts';
import { recordShipping, type ShipRecord } from './shipping-store.ts';

/** Every live (not ended) session's shipping state, from the hook records and the caches. Never throws. */
export function collectShipping(now: number): Map<string, Shipping | null> {
  const out = new Map<string, Shipping | null>();
  try {
    const links = foldLinks(readLinks());
    const fc = readFleetCache();
    // no fleet read yet (GitLab off, first run): every open MR would look gone and close every stretch
    if (!fc?.fleet) return out;
    const fleet = indexFleet(fc.fleet.mrs);
    const merged = readMerged();
    const mergedIdx = indexMerged(merged);
    const beyond = readBeyond();
    const fleetArr = [...fleet.values()];
    for (const rec of listRecords()) {
      if (rec.state === 'ended') continue;
      const own = links.bySession.get(rec.sessionId) ?? [];
      out.set(rec.sessionId, own.length
        ? shippingOf({ state: rec.state, workers: rec.workerIds.length, backgroundTasks: rec.backgroundTasks, links: rowLinks([...own], fleetArr, merged), fleet, merged: mergedIdx, master: (p) => beyond[p]?.master?.pipelines ?? null, now })
        : null);
    }
  } catch { /* unreadable caches: nothing is recorded this tick */ return new Map(); }
  return out;
}

/** One watcher tick: derive and record. Off with dashboard.shippingState false. Returns what it wrote. */
export function shippingTick(cfg: Config, now: number = Date.now(), deps: { collect?: (now: number) => Map<string, Shipping | null>; record?: typeof recordShipping } = {}): ShipRecord[] {
  if (!dashSettings(cfg).shippingState) return [];
  const cur = (deps.collect ?? collectShipping)(now);
  // an empty read (no records, or the caches failed) must not close every open stretch
  if (cur.size === 0) return [];
  return (deps.record ?? recordShipping)(cur, now);
}
