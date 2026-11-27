/**
 * Reads for the TO RESUME group (history/resume.ts rules): events.jsonl folded once per change, transcript titles and paths
 * cached per session, handoffs per checkout. Recomputed at most every everyMs (and at once after R or x); a session that turned
 * live leaves the group on the next frame without waiting.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { eventsFile } from '../paths.ts';
import { readPrefs } from '../prefs.ts';
import { extractNextStep, handoffCandidates } from '../project/handoff.ts';
import { foldEvents, readEventLines, readRestored, titleFromTail, transcriptFor, type EventSummary } from '../history/restore.ts';
import { eventTimes, lastWorkday, unfinishedSessions, type ResumeEntry, type ResumeMr, type Workday } from '../history/resume.ts';

/** The checkout a session folder belongs to: the worktree root above .claude/worktrees/<name>/…, else the folder. */
export function worktreeRoot(cwd: string): string {
  const m = /^(.*\/\.claude\/worktrees\/[^/]+)/.exec(cwd);
  return m ? m[1] : cwd;
}

/** The handoff of a checkout (session folder first, then its worktree root): next step and mtime. */
export function readHandoff(cwd: string, path: string): { nextStep: string | null; mtimeMs: number } | null {
  for (const file of handoffCandidates([cwd, worktreeRoot(cwd)], path)) {
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      return { nextStep: extractNextStep(readFileSync(file, 'utf8')), mtimeMs: st.mtimeMs };
    } catch {
      /* the next candidate */
    }
  }
  return null;
}

export interface ResumeDeps {
  liveIds: Set<string>;
  /** The owned MRs of a session with their status (link ledger, fleet, merged.json, ship track). */
  mrs: (id: string) => ResumeMr[];
  handoffPath: string;
}

export class ResumeReader {
  private evKey = '';
  private events: EventSummary[] = [];
  private times: number[] = [];
  workday: Workday = { day: null, sinceMs: 0 };
  private paths = new Map<string, string | null>();
  private titles = new Map<string, { key: string; title: string | null }>();
  private at = 0;
  private last: ResumeEntry[] = [];
  private everyMs: number;
  constructor(everyMs = 10_000) { this.everyMs = everyMs; }

  /** The next read recomputes (after a reopen, a dismiss). */
  invalidate(): void { this.at = 0; }

  read(now: number, d: ResumeDeps): ResumeEntry[] {
    if (this.at && now - this.at < this.everyMs) return this.last.filter((e) => !d.liveIds.has(e.id));
    this.at = now;
    let key = '';
    try { const st = statSync(eventsFile()); key = st.mtimeMs + ':' + st.size; } catch { /* no events yet */ }
    if (key !== this.evKey) {
      const lines = readEventLines();
      this.events = foldEvents(lines);
      this.times = eventTimes(lines);
      this.evKey = key;
    }
    this.workday = lastWorkday(this.times, now);
    const prefs = readPrefs();
    const handoffs = new Map<string, ReturnType<typeof readHandoff>>();
    this.last = unfinishedSessions({
      events: this.events,
      sinceMs: this.workday.sinceMs,
      liveIds: d.liveIds,
      archived: new Set(prefs.archived),
      dismissed: new Set(prefs.dismissed),
      restored: readRestored(),
      transcriptFor: (id, cwd) => {
        if (!this.paths.has(id) || !this.paths.get(id)) this.paths.set(id, transcriptFor(id, cwd));
        return this.paths.get(id) ?? null;
      },
      dirExists: existsSync,
      titleFor: (id, _cwd, path) => {
        let k = '';
        try { const st = statSync(path); k = st.mtimeMs + ':' + st.size; } catch { return null; }
        const hit = this.titles.get(id);
        if (hit?.key === k) return hit.title;
        const title = titleFromTail(path);
        this.titles.set(id, { key: k, title });
        return title;
      },
      handoff: (cwd) => {
        if (!handoffs.has(cwd)) handoffs.set(cwd, readHandoff(cwd, d.handoffPath));
        return handoffs.get(cwd) ?? null;
      },
      mrs: d.mrs,
    });
    return this.last;
  }
}
