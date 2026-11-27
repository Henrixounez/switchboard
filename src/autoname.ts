import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { claudeSessionsDir } from './paths.ts';
import type { GitInfo } from './project/git.ts';

export const TRUNKS = new Set(['master', 'main', 'develop', 'trunk', 'dev']);

/** A name for a session that has none: the linked worktree's name, else the branch without its type prefix; null on a trunk. Pure. */
export function autoTitle(g: Pick<GitInfo, 'worktree' | 'branch'> | null): string | null {
  if (!g) return null;
  if (g.worktree) return g.worktree;
  const b = g.branch;
  if (!b || b.startsWith('HEAD@') || TRUNKS.has(b)) return null;
  return b.replace(/^(feat|feature|fix|chore|claude|worktree)[/-]/, '') || null;
}

/** nameSource of the live session file ("user" once the user named it). null when unreadable. */
export function readNameSource(pid: number | null | undefined): string | null {
  if (!pid) return null;
  try {
    const j = JSON.parse(readFileSync(join(claudeSessionsDir(), pid + '.json'), 'utf8'));
    return typeof j.nameSource === 'string' ? j.nameSource : null;
  } catch {
    return null;
  }
}

/**
 * The SessionStart hook output that names the session (documented: hookSpecificOutput.sessionTitle, applied on startup,
 * resume and fork). Silent when a custom title already exists (payload.session_title) or the user named it. Pure.
 */
export function sessionStartTitleOutput(payload: Record<string, any>, g: Pick<GitInfo, 'worktree' | 'branch'> | null, cfg: Pick<Config, 'autoName'>, nameSource: string | null = null, phase: PhasePrefix | null = null): string | null {
  if (!wantsAutoTitle(payload, cfg, nameSource)) return null;
  const title = autoTitle(g);
  return title ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', sessionTitle: phasedTitle(title, phase) } }) : null;
}

/** The phase emoji (and the branch type's label, when the branch has one) put in front of an automatic name: "👷 Feat - name". Pure. */
export interface PhasePrefix { emoji: string; label: string | null }
export function phasedTitle(title: string, phase: PhasePrefix | null): string {
  if (!phase) return title;
  return phase.emoji + ' ' + (phase.label ? phase.label + ' - ' : '') + title;
}

/** Cheap gate in front of the git lookup: only an unnamed session at startup, resume or fork is named. */
export function wantsAutoTitle(payload: Record<string, any>, cfg: Pick<Config, 'autoName'>, nameSource: string | null): boolean {
  if (cfg.autoName === false) return false;
  if (!['startup', 'resume', 'fork'].includes(String(payload.source))) return false;
  if (typeof payload.session_title === 'string' && payload.session_title) return false;
  return nameSource !== 'user';
}

/** Merge two hook stdout JSON documents (e.g. a terminalSequence and a sessionTitle). Either may be null. */
export function mergeHookOutput(a: string | null, b: string | null): string | null {
  if (!a || !b) return a ?? b;
  try {
    const x = JSON.parse(a);
    const y = JSON.parse(b);
    return JSON.stringify({ ...x, ...y, hookSpecificOutput: { ...(x.hookSpecificOutput ?? {}), ...(y.hookSpecificOutput ?? {}) } });
  } catch {
    return a;
  }
}
