import type { Config } from '../config.ts';
import { titleOwned } from '../install/settings.ts';
import { claudeTitleFor } from '../notify/titlefor.ts';
import { displayPhase, tabEmoji } from '../phase.ts';
import { gatherFacts, type PhaseDeps } from '../phase-hook.ts';
import type { HookRecord } from '../state/model.ts';
import { updateRecord } from '../state/store.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { tabTitle } from '../title.ts';

/**
 * Rewrite a session's tab title when the watcher saw its phase change (red, conflicts, merged) between two hook events.
 * Terminal.app's custom title can be set from outside the session (the same call that drops our glyph after a look), but
 * only when switchboard owns the title: with Claude writing its own, only a hook may change it, and the next hook does.
 * Returns the title written, or null.
 */
function persistPhase(id: string, p: Pick<HookRecord, 'phase' | 'phaseEmoji' | 'phaseSince'>): void {
  updateRecord(id, (r) => (r ? { ...r, ...p } : null));
}

export async function refreshTabTitle(rec: HookRecord, deps: { adapter: TerminalAdapter; cfg: Partial<Pick<Config, 'phases' | 'projects' | 'forge'>>; now: number; owned?: boolean; phase?: PhaseDeps; persist?: (id: string, p: Pick<HookRecord, 'phase' | 'phaseEmoji' | 'phaseSince'>) => void }): Promise<string | null> {
  if (!rec.tty || rec.state === 'ended') return null;
  if (!(deps.owned ?? titleOwned())) return null;
  const { pc, facts } = gatherFacts(rec.cwd, deps.cfg, deps.now, deps.phase ?? {}, false);
  if (!pc.enabled) return null;
  const ph = displayPhase(pc, rec, facts, { state: rec.state, lastActivityAt: rec.lastEventAt, now: deps.now });
  if (ph.emoji === tabEmoji(rec)) return null;
  const t = tabTitle({ ...rec, phase: ph.id, phaseEmoji: ph.emoji, phaseSince: deps.now, phaseData: rec.phaseData ? { ...rec.phaseData, override: null } : rec.phaseData }, claudeTitleFor(rec), true);
  if (t === null) return null;
  if (!(await deps.adapter.setTitle(rec.tty, t))) return null;
  // stored, or the next transition back (red -> shipping) compares against the old emoji and leaves the tab red
  (deps.persist ?? persistPhase)(rec.sessionId, { phase: ph.id, phaseEmoji: ph.emoji, phaseSince: deps.now });
  return t;
}
