import type { HookRecord, SessionState } from './state/model.ts';
import { effectiveState, isUnseen } from './state/machine.ts';
import { stripLeadingEmoji, tabEmoji } from './phase.ts';

/**
 * The tab title is "[marker ]<phase emoji> <name without its leading emoji>". The phase emoji says where the work is;
 * the marker, a small non-emoji prefix, only shows when the state matters: ✋ needs you, ◐ working, • done and not yet looked at.
 */
export const GLYPH = { needsYou: '✋', working: '◐', done: '•', failed: '✗' } as const;
// ◐ is also Claude's own working glyph: ours is only recognised in front of an emoji, which is how the phase emoji follows it
const OURS = /^(?:(?:✋|✗|•|●|✅|❌)\s+|◐\s+(?=\p{Extended_Pictographic}))/u;
const DONE_MARK = /^(?:•|✗|✅|❌)\s/u;

/**
 * Marker for a state, or null when the tab should look plain.
 * ✋ needs you · ◐ working · • done and not yet looked at · ✗ failed and not yet looked at.
 */
export function glyphFor(state: SessionState, unseen: boolean): string | null {
  if (state === 'needs-you') return GLYPH.needsYou;
  if (state === 'working') return GLYPH.working;
  if (state === 'done' && unseen) return GLYPH.done;
  if (state === 'failed' && unseen) return GLYPH.failed;
  return null;
}

export function stripOurGlyph(title: string): string {
  return title.replace(OURS, '');
}

/** Does this tab title carry the "finished, not looked at" marker (ours, current or from before phases)? */
export function hasDoneMarker(title: string): boolean {
  return DONE_MARK.test(title);
}

const MAX_NAME = 60;

/**
 * The tab title text. Default: null for "leave Claude's title alone" when there is no marker.
 * `own` (Claude's own title is switched off): always set the full title, with or without a marker.
 */
export function tabTitle(rec: HookRecord, displayName: string, own = false): string | null {
  const eff = effectiveState(rec);
  const marker = glyphFor(eff.state, isUnseen(rec));
  if (!marker && !own) return null;
  const emoji = tabEmoji(rec);
  let name = stripOurGlyph(displayName.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
  if (emoji) name = stripLeadingEmoji(name);
  if (name.length > MAX_NAME) name = name.slice(0, MAX_NAME - 1) + '…';
  return [marker, emoji, name].filter(Boolean).join(' ');
}

/** The OSC 0 sequence a hook returns as `terminalSequence` (allowed: OSC 0/1/2/9/99/777 and BEL). */
export function titleSequence(rec: HookRecord, displayName: string, own = false): string | null {
  const t = tabTitle(rec, displayName, own);
  return t === null ? null : '\x1b]0;' + t + '\x07';
}
