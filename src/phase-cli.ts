import type { Config } from './config.ts';
import { resolveRef } from './focus.ts';
import { titleOwned } from './install/settings.ts';
import { gatherFacts } from './phase-hook.ts';
import { parsePhaseArg, setManualPhase } from './phase.ts';
import type { Session } from './state/model.ts';
import { readRecord, updateRecord } from './state/store.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';
import { tabTitle } from './title.ts';

export const PHASE_USAGE = 'usage: sb phase <n|id> <emoji|exploring|building|harden|accept|shipping|red|conflicts|merged|parked|auto>';

/**
 * "sb phase <n> <emoji|name>": force a phase by hand. It holds until the automatic phase changes (the next detected transition);
 * "auto" gives control back at once. The name follows at the next prompt (a hook can only rename then); the tab title changes now.
 */
export async function cmdPhase(args: string[], deps: { adapter: TerminalAdapter; cfg: Config; sessions: () => Promise<Session[]>; now?: number }): Promise<number> {
  const [ref, ...rest] = args;
  const arg = rest.join(' ');
  if (!ref || !arg) { console.error(PHASE_USAGE); return 2; }
  const now = deps.now ?? Date.now();
  const s = resolveRef(ref, await deps.sessions(), now);
  const rec = s ? readRecord(s.id) : null;
  if (!s || !rec) { console.error('no session with a hook record matches "' + ref + '"'); return 1; }
  const { pc, facts } = gatherFacts(rec.cwd, deps.cfg, now);
  const want = parsePhaseArg(pc, arg);
  if (!want) { console.error('not a phase or an emoji: "' + arg + '"\n' + PHASE_USAGE); return 2; }
  const next = updateRecord(s.id, (r) => (r ? { ...r, ...setManualPhase(pc, r, want === 'auto' ? null : want, facts, now) } : null));
  if (!next) return 1;
  if (next.tty && titleOwned()) {
    const t = tabTitle(next, next.name ?? s.title, true);
    if (t) await deps.adapter.setTitle(next.tty, t).catch(() => false);
  }
  console.log(s.number + ' ' + (next.phaseEmoji ?? '') + ' ' + (want === 'auto' ? 'automatic again (' + next.phase + ')' : next.phase + ' until the next detected transition') + '; the name follows at the next prompt');
  return 0;
}
