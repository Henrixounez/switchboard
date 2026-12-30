import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Config } from '../config.ts';
import { localDay } from '../cost/transcript.ts';
import { findTranscript, sessionCost, type CostIndex, type SessionCost } from '../cost/index.ts';
import { harvestQuota, project, readQuotaHistory, type Projection } from '../cost/quota.ts';
import { readStatusline } from '../cost/statusline.ts';
import { getProjectInfo } from '../project/index.ts';
import type { ProjectInfo } from '../project/types.ts';
import { readPrefs } from '../prefs.ts';
import type { Session } from '../state/model.ts';
import { dashSettings, type DashSettings } from './settings.ts';
import { buildRow, type DashRow } from './view.ts';
import type { CiEntry } from '../gitlab/rows.ts';
import type { RowLink } from '../gitlab/links.ts';
import type { ChannelInfo } from '../channel/state.ts';

export interface QuotaView { five: Projection | null; seven: Projection | null }

/** Pull new rate-limit readings out of the statusline files, then project from the last day of history. */
export function quotaView(now: number, lastHarvestMs: number): QuotaView {
  harvestQuota(lastHarvestMs, readStatusline);
  const hist = readQuotaHistory(now - 25 * 3600_000);
  return { five: project(hist, 'five', now), seven: project(hist, 'seven', now) };
}

interface InfoEntry { at: number; info: ProjectInfo | null; pending: boolean }

/** Per-session project info, fetched in the background and cached: a slow or failing lookup never blocks a redraw. */
export class InfoCache {
  private map = new Map<string, InfoEntry>();
  private ttlMs: number;
  private onChange: () => void;

  constructor(ttlMs = 30_000, onChange: () => void = () => {}) {
    this.ttlMs = ttlMs;
    this.onChange = onChange;
  }

  get(id: string): ProjectInfo | null {
    return this.map.get(id)?.info ?? null;
  }

  poke(sessions: Session[], now = Date.now()): void {
    for (const s of sessions) {
      const e = this.map.get(s.id);
      if (e && (e.pending || now - e.at < this.ttlMs)) continue;
      this.map.set(s.id, { at: now, info: e?.info ?? null, pending: true });
      Promise.resolve()
        .then(() => getProjectInfo(s, sessions))
        .then((info) => info ?? null, () => null)
        .then((info) => {
          const changed = JSON.stringify(info) !== JSON.stringify(this.map.get(s.id)?.info ?? null);
          this.map.set(s.id, { at: Date.now(), info, pending: false });
          if (changed) this.onChange();
        });
    }
  }
}

export interface EnrichDeps {
  /** null skips the transcript (no cost, no cold-cache, context from the statusline only). */
  idx: CostIndex | null;
  paths: Map<string, string | null>;
  info: (id: string) => ProjectInfo | null;
  cfg: Config;
  now: number;
  ci?: (id: string) => CiEntry | null;
  /** Train ETA (epoch ms) of the session's MR, when it rides a merge train. */
  eta?: (id: string) => number | null;
  /** The session's live switchboard channel. */
  channel?: (s: Session) => ChannelInfo | null;
  /** The MRs the session owns, most urgent first. */
  links?: (id: string) => RowLink[];
}

/**
 * A session's cost, kept while its transcript is unchanged: the key is the main transcript's mtime and size, the mtimes of its
 * sub-agent folders (a new sub-agent file) and the day (today's share). An unchanged key reuses the last SessionCost without
 * touching the index, so a refresh never re-reads (nor walks the sub-agent folders of) a transcript that did not move. A
 * sub-agent writing into an existing file is picked up at the main transcript's next write (its result lands there).
 */
const costMemo = new Map<string, { key: string; cost: SessionCost }>();
export function costOf(idx: CostIndex, id: string, path: string, now: number, compute: typeof sessionCost = sessionCost): SessionCost {
  let key: string | null = null;
  try {
    const st = statSync(path);
    key = path + ':' + st.mtimeMs + ':' + st.size + ':' + localDay(now);
    const sub = join(dirname(path), basename(path, '.jsonl'));
    for (const d of [sub, join(sub, 'subagents')]) { try { key += ':' + statSync(d).mtimeMs; } catch { key += ':-'; } }
  } catch { key = null; }
  const hit = costMemo.get(id);
  if (key !== null && hit?.key === key) return hit.cost;
  const cost = compute(idx, id, path, now);
  if (key !== null) costMemo.set(id, { key, cost });
  return cost;
}

/** Impure: read the statusline snapshot, the transcript cost and the prefs of every session into dashboard rows. */
export function enrichSessions(sessions: Session[], d: EnrichDeps): DashRow[] {
  const settings: DashSettings = dashSettings(d.cfg);
  const prefs = readPrefs();
  return sessions.map((s) => {
    const snap = readStatusline(s.id);
    let cost: SessionCost | null = null;
    if (d.idx) {
      let path = d.paths.get(s.id);
      if (path === undefined) {
        path = s.cloud ? null : findTranscript(s.id, { transcriptPath: s.transcriptPath, cwd: s.cwd });
        d.paths.set(s.id, path);
      }
      if (path) cost = costOf(d.idx, s.id, path, d.now);
    }
    return buildRow(s, { sl: snap?.data ?? null, slMtimeMs: snap?.mtimeMs, cost, info: d.info(s.id), pinned: prefs.pinned.includes(s.id), archived: prefs.archived.includes(s.id), settings, now: d.now, ci: d.ci?.(s.id) ?? null, etaAt: d.eta?.(s.id) ?? null, channel: d.channel?.(s) ?? null, links: d.links?.(s.id) ?? [] });
  });
}
