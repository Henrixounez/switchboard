import { loadConfig, type Config } from './config.ts';
import { liveSessions } from './gather.ts';
import { chooseBackend, type NotifyBackend } from './notify/backend.ts';
import { imageFor } from './notify/icons.ts';
import { claudeTitleFor } from './notify/titlefor.ts';
import { readPrefs } from './prefs.ts';
import { readGitFs, type GitFs } from './project/gitfs.ts';
import type { Session } from './state/model.ts';
import { readRuntime } from './state/runtime.ts';
import { listRecords, updateRecord } from './state/store.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';

export interface MergedDeps {
  adapter: TerminalAdapter;
  cfg?: Config;
  backend?: NotifyBackend;
  /** Replaced in tests. */
  sessions?: () => Promise<Session[]>;
  gitFs?: (cwd: string) => GitFs | null;
}

/**
 * The forge refresh just learned that a branch's merge request is merged: tell each live session on that branch, once,
 * that it can be archived. Only a suggestion: nothing is archived or closed. Returns the session ids notified.
 */
export async function notifyMerged(repoRoot: string, branch: string, deps: MergedDeps): Promise<string[]> {
  const cfg = deps.cfg ?? loadConfig();
  const git = deps.gitFs ?? readGitFs;
  const archived = new Set(readPrefs().archived);
  const due = listRecords().filter((r) => {
    if (r.state === 'ended' || r.phaseData?.mergedNotified || archived.has(r.sessionId)) return false;
    const g = git(r.cwd);
    return g?.repoRoot === repoRoot && g.branch === branch;
  });
  if (due.length === 0) return [];
  const quiet = readRuntime().quiet || !cfg.notifications.enabled;
  const sessions = quiet ? [] : await (deps.sessions ?? (() => liveSessions(deps.adapter, cfg, { agents: false })))();
  const backend = quiet ? null : deps.backend ?? chooseBackend(cfg.notifications.backend, cfg.notifications.icons !== false);
  const image = imageFor('merged', cfg);
  const done: string[] = [];
  for (const rec of due) {
    // claim the notification first: two refreshes finishing together must not post it twice
    let claimed = false;
    updateRecord(rec.sessionId, (r) => {
      if (!r || r.phaseData?.mergedNotified) return null;
      claimed = true;
      return { ...r, phaseData: { edits: false, sticky: null, ...r.phaseData, mergedNotified: true } };
    });
    if (!claimed) continue;
    done.push(rec.sessionId);
    if (!backend) continue;
    const s = sessions.find((x) => x.id === rec.sessionId);
    await backend.post({
      group: rec.sessionId,
      title: (s?.title ?? claudeTitleFor(rec)) + ' is merged',
      message: s ? 'merged — archive? sb archive ' + s.number : 'merged — archive? sb archive ' + rec.sessionId.slice(0, 8),
      persistent: false,
      ...(image ? { image } : {}),
    });
  }
  return done;
}
