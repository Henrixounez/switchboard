/**
 * The recap's reads (recap.ts), from what is already on disk: events.jsonl, the link ledger, the fleet, merged.json, the
 * watcher's events, todos, the TO RESUME rules, the transcripts' cost. Never a GitLab call. Never throws: a missing file is an
 * empty section.
 */
import { existsSync } from 'node:fs';
import type { Config } from '../config.ts';
import { leaderboard, type CostIndex } from '../cost/index.ts';
import { readEvents } from '../cost/report.ts';
import { localDay } from '../cost/transcript.ts';
import { readFleetCache, readFleetEvents } from '../gitlab/cache.ts';
import { foldLinks, readLinks, rowLinks, type LinkIndex } from '../gitlab/links.ts';
import { readMerged, readTodos } from '../gitlab/lot3-cache.ts';
import { reviewRequests, visibleTodos } from '../gitlab/rules.ts';
import { titleFromTail, transcriptFor } from '../history/restore.ts';
import { mrStatus, type ResumeEntry } from '../history/resume.ts';
import { buildRecap, type Recap } from './recap.ts';
import { readShips } from './shipping-store.ts';
import { ResumeReader } from './resume-read.ts';

const safe = <T>(f: () => T, d: T): T => { try { return f(); } catch { return d; } };

export interface RecapReadOpts {
  now: number;
  /** Local midnight of the day to recap (today when absent). */
  dayStart?: number;
  cfg: Config;
  /** Live sessions (the dashboard's list): their names, and what is still open. */
  sessions: Array<{ id: string; title: string; state: string; cwd?: string }>;
  links?: LinkIndex;
  /** The TO RESUME entries already read (the dashboard's); read here when absent. */
  resume?: ResumeEntry[];
  /** The cost index to read the day's transcripts with (the dashboard's in-memory one, or CostIndex.load()). */
  idx: CostIndex;
  /** Live sessions' handoff next steps, when known. */
  nextOf?: (id: string) => string | null;
}

const titles = new Map<string, string | null>();

/** The recap of one day from the caches. */
export function readRecap(o: RecapReadOpts): Recap {
  const start = o.dayStart ?? new Date(new Date(o.now).setHours(0, 0, 0, 0)).getTime();
  const next = new Date(start);
  next.setDate(next.getDate() + 1);
  const until = Math.min(o.now, next.getTime());
  const today = o.now < next.getTime();
  const fc = safe(() => readFleetCache(), null);
  const fleet = fc?.fleet?.mrs ?? [];
  const merged = safe(() => readMerged(), {});
  const links = o.links ?? safe(() => foldLinks(readLinks()), foldLinks([]));
  const events = safe(() => readEvents(), []);
  const live = new Map(o.sessions.map((s) => [s.id, s] as const));
  const titleOf = (id: string): string | null => {
    const s = live.get(id);
    if (s) return s.title;
    if (!titles.has(id)) {
      const cwd = [...events].reverse().find((e) => e.session === id && e.cwd)?.cwd ?? '';
      const p = cwd ? safe(() => transcriptFor(id, cwd), null) : null;
      titles.set(id, p ? safe(() => titleFromTail(p), null) : null);
    }
    return titles.get(id) ?? null;
  };
  const resume = o.resume ?? safe(() => new ResumeReader(0).read(o.now, {
    liveIds: new Set(o.sessions.map((s) => s.id)),
    mrs: (id) => rowLinks([...(links.bySession.get(id) ?? [])], fleet, merged).map((l) => mrStatus(l, null)),
    handoffPath: o.cfg.handoff?.path ?? '.claude/HANDOFF.md',
  }), [] as ResumeEntry[]);
  // the day's cost: every transcript written that day (only today's files are opened for today), each session's share
  const day = localDay(start);
  const board = safe(() => leaderboard(o.idx, { now: until, onlyToday: today }), null);
  const bySession: Record<string, number> = {};
  for (const r of board?.rows ?? []) if (r.byDay[day]) bySession[r.id] = r.byDay[day];
  const reviewsForMe = safe(() => reviewRequests(visibleTodos(readTodos()?.todos ?? [], o.cfg.gitlab?.todos ?? 'own', fc?.fleet?.username ?? '')), []);
  return buildRecap({
    dayStart: start,
    until,
    events,
    titleOf,
    links,
    fleet,
    merged,
    fleetEvents: safe(() => readFleetEvents(), []),
    reviewsForMe,
    resume,
    ships: safe(() => readShips(), []),
    live: today ? o.sessions.filter((s) => s.state !== 'ended' && (!s.cwd || existsSync(s.cwd))).map((s) => ({ id: s.id, title: s.title, state: s.state, next: o.nextOf?.(s.id) ?? null })) : [],
    cost: { totalUsd: board ? Object.values(bySession).reduce((a, b) => a + b, 0) : null, bySession },
  });
}
