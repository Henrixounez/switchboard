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

export interface PhaseDeps { adapter: TerminalAdapter; cfg: Config; sessions: () => Promise<Session[]>; now?: number }

/**
 * Set a session's phase by hand (the whole of `sb phase`, and what the dashboard's phase picker calls): resolve the session, parse
 * the phase, write the record, retitle the tab. Prints nothing: `code` is the exit code and `message` what to say (stderr when code is not 0).
 */
export async function setSessionPhase(ref: string, arg: string, deps: PhaseDeps): Promise<{ code: number; message: string }> {
  const now = deps.now ?? Date.now();
  const s = resolveRef(ref, await deps.sessions(), now);
  const rec = s ? readRecord(s.id) : null;
  if (!s || !rec) return { code: 1, message: 'no session with a hook record matches "' + ref + '"' };
  const { pc, facts } = gatherFacts(rec.cwd, deps.cfg, now);
  const want = parsePhaseArg(pc, arg);
  if (!want) return { code: 2, message: 'not a phase or an emoji: "' + arg + '"\n' + PHASE_USAGE };
  const next = updateRecord(s.id, (r) => (r ? { ...r, ...setManualPhase(pc, r, want === 'auto' ? null : want, facts, now) } : null));
  if (!next) return { code: 1, message: 'the session record is gone' };
  if (next.tty && titleOwned()) {
    const t = tabTitle(next, next.pendingName?.name ?? next.name ?? s.title, true);
    if (t) await deps.adapter.setTitle(next.tty, t).catch(() => false);
  }
  return { code: 0, message: s.number + ' ' + (next.phaseEmoji ?? '') + ' ' + (want === 'auto' ? 'automatic again (' + next.phase + ')' : next.phase + ' until the next detected transition') + '; the name follows at the next prompt' };
}

/**
 * "sb phase <n> <emoji|name>": force a phase by hand. It holds until the automatic phase changes (the next detected transition);
 * "auto" gives control back at once. The name follows at the next prompt (a hook can only rename then); the tab title changes now.
 */
export async function cmdPhase(args: string[], deps: PhaseDeps): Promise<number> {
  const [ref, ...rest] = args;
  const arg = rest.join(' ');
  if (!ref || !arg) { console.error(PHASE_USAGE); return 2; }
  const r = await setSessionPhase(ref, arg, deps);
  (r.code === 0 ? console.log : console.error)(r.message);
  return r.code;
}
