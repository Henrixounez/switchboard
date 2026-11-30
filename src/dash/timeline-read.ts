/** The day timeline's reads: events.jsonl (re-read only when it changed), the fleet, merged.json and the default-branch pipelines, all cached files. */
import { statSync } from 'node:fs';
import { readEvents, type ReportEvent } from '../cost/report.ts';
import { readFleetCache } from '../gitlab/cache.ts';
import type { LinkIndex } from '../gitlab/links.ts';
import { readBeyond, readMerged } from '../gitlab/lot3-cache.ts';
import { eventsFile } from '../paths.ts';
import { timelineData, type TimelineData } from './timeline.ts';
import { readShips } from './shipping-store.ts';
import { titleFromTail, transcriptFor } from '../history/restore.ts';

/** An ended session is no longer in the live list: its name is the title its transcript carries (read once per session, a miss too). */
const titleCache = new Map<string, string | null>();
function transcriptTitle(id: string, cwd: string): string | null {
  if (!titleCache.has(id)) {
    let t: string | null = null;
    try { const p = transcriptFor(id, cwd); t = p ? titleFromTail(p) : null; } catch { /* no transcript */ }
    titleCache.set(id, t);
  }
  return titleCache.get(id) ?? null;
}

let evCache: { key: string; events: ReportEvent[] } | null = null;
let dataCache: { key: string; data: TimelineData } | null = null;

/** Never throws: a missing or unreadable file is an empty lane. `seq` (the dashboard's refresh count) keeps one build per refresh. */
export function readTimeline(i: { now: number; seq: number; sessions: Array<{ id: string; number: number; title: string; name?: string | null }>; links: LinkIndex }): TimelineData {
  let key = 'none';
  try { const st = statSync(eventsFile()); key = st.mtimeMs + ':' + st.size; } catch { /* no events yet */ }
  if (evCache?.key !== key) evCache = { key, events: key === 'none' ? [] : readEvents() };
  const ships = readShips();
  const dk = key + '|' + i.seq + '|' + Math.floor(i.now / 60_000) + '|' + ships.length + ':' + (ships[ships.length - 1]?.at ?? 0);
  if (dataCache?.key === dk) return dataCache.data;
  let fleet: ReturnType<typeof readFleetCache> = null;
  let merged: ReturnType<typeof readMerged> = {};
  let beyond: ReturnType<typeof readBeyond> = {};
  try { fleet = readFleetCache(); } catch { /* none */ }
  try { merged = readMerged(); } catch { /* none */ }
  try { beyond = readBeyond(); } catch { /* none */ }
  const master = Object.fromEntries(Object.entries(beyond).flatMap(([p, b]) => (b.master?.pipelines?.length ? [[p, b.master.pipelines] as const] : [])));
  const data = timelineData({ events: evCache.events, now: i.now, sessions: i.sessions, links: i.links, fleet: fleet?.fleet?.mrs ?? [], merged, master, ships, titleOf: transcriptTitle });
  dataCache = { key: dk, data };
  return data;
}
