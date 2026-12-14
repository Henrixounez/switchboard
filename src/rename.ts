import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { phasedTitle, TRUNKS, type PhasePrefix } from './autoname.ts';
import type { Config } from './config.ts';
import { sbScriptPath, stateDir } from './paths.ts';
import { stripLeadingEmoji } from './phase.ts';
import type { HookRecord, PendingName } from './state/model.ts';
import { safeId, updateRecord, writeJsonAtomic } from './state/store.ts';

/**
 * Names a session did not get from /rename. Claude Code lets a hook set the session name only on SessionStart and
 * UserPromptSubmit (hookSpecificOutput.sessionTitle), so a name chosen elsewhere (the dashboard, the Haiku auto-name)
 * waits on the hook record as `pendingName`: the tab and the dashboard show it at once, and the session's next
 * UserPromptSubmit hands it to Claude Code (phase emoji in front) and clears it.
 */

/**
 * What a typed prompt says about the work. The text itself; for a slash command ("/worktree fix the CI", "/feature-dev:feature-dev add X")
 * only its arguments, because the command name says nothing and the arguments are often the whole brief of a session; null for a bare
 * command ("/clear"). A path ("/Users/x/a.ts is broken") is not a command. Pure.
 */
export function promptText(raw: string | null | undefined): string | null {
  const t = (raw ?? '').trim();
  if (!t) return null;
  const m = t.match(/^\/[\w:.-]+(?:\s+([\s\S]*))?$/);
  if (!m) return t;
  return m[1]?.trim() || null;
}

export const AUTO_NAME_MAX = 32;
/** The longest name the dashboard's / CLI's Haiku suggestion may have (the automatic one keeps AUTO_NAME_MAX). */
export const SUGGEST_NAME_MAX = 40;
export const USER_NAME_MAX = 60;
/** What the automatic name accepts: it is asked for AUTO_NAME_MAX, but a name a few characters over is still a good name (a 33-character answer used to get no name at all). */
export const AUTO_NAME_ACCEPT_MAX = AUTO_NAME_MAX + 12;
/** How much of the first prompt the auto-name sees. */
export const PROMPT_CLIP = 1500;

/** The name to show: a name waiting for its next prompt wins over the one Claude Code still has. */
export function displayName(rec: Pick<HookRecord, 'name' | 'pendingName'>): string | null {
  return rec.pendingName?.name ?? rec.name;
}

const CONTROL = /[\x00-\x1f\x7f]/g;

/** What the user typed in the dashboard: one line, no control characters, no leading emoji (the phase emoji is added in front). null when nothing is left. */
export function cleanUserName(raw: string): string | null {
  const t = stripLeadingEmoji(raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()).trim();
  if (!t) return null;
  return t.length > USER_NAME_MAX ? t.slice(0, USER_NAME_MAX - 1) + '…' : t;
}

/** The prompt's starting text: the current name without its phase emoji. */
export function renamePrefill(title: string): string {
  return stripLeadingEmoji(title.replace(CONTROL, ' ').trim());
}

/* ---------- Haiku auto-name ---------- */

export const AUTO_NAME_INSTRUCTION = 'Write a short name for this work session: 2 to 4 words, Title Case, at most 32 characters, no emoji, no quotes, no punctuation at the end. Do not answer the message. Output only the name.';

/** The whole prompt goes through stdin (as for the summaries): Haiku describes the message instead of answering it. */
export function autoNameInput(prompt: string, branch: string | null): string {
  const clipped = [...prompt.trim()].slice(0, PROMPT_CLIP).join('');
  const b = branch && !branch.startsWith('HEAD@') && !TRUNKS.has(branch) ? branch.replace(CONTROL, ' ').slice(0, 100) : null;
  return 'Below, between the markers, is the first message a user sent to an AI coding assistant to start a work session.\n<<<MESSAGE\n' + clipped + '\nMESSAGE>>>\n'
    + (b ? 'The git branch is: ' + b + '\n' : '') + '\n' + AUTO_NAME_INSTRUCTION + '\n';
}

const EDGE = /^[\s"'`“”‘’«»*_#.,;:!?\-–—()[\]]+|[\s"'`“”‘’«»*_#.,;:!?\-–—()[\]]+$/gu;

/** Haiku's answer as a name: one line, no emoji, no quotes or punctuation at the ends. null (never truncated) when empty, on several lines or over 32 characters. Pure. */
export function cleanAutoName(out: string | null, max = AUTO_NAME_MAX): string | null {
  if (!out) return null;
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  const t = lines[0]
    .replace(/^(?:session\s+)?(?:name|title)\s*:\s*/i, '')
    .replace(/[\p{Extended_Pictographic}\u{200d}\u{fe0f}\u{20e3}]/gu, '')
    .replace(CONTROL, ' ')
    .replace(EDGE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t && t.length <= max ? t : null;
}

/** Is this title the one SessionStart gave from the branch or worktree (with or without the phase emoji and the branch type label)? */
export function isBranchTitle(title: string, branchTitle: string | undefined | null): boolean {
  if (!branchTitle) return false;
  const t = stripLeadingEmoji(title.trim()).trim();
  return t === branchTitle || t.endsWith(' - ' + branchTitle);
}

export interface NameFacts {
  rec: Pick<HookRecord, 'nameBy' | 'haikuTriedAt' | 'pendingName' | 'branchTitle'> | null;
  /** payload.session_title of this prompt. */
  title: string | null;
  /** nameSource of Claude's live session file ("user" once the user named it). */
  nameSource: string | null;
  /** The prompt text. */
  prompt: string | null;
}

/**
 * Should this UserPromptSubmit start the Haiku auto-name? Only with autoName "haiku", once per session (the attempt is recorded),
 * and never over a name the user chose: with /rename (nameSource user and a title that is not our branch title) or in the dashboard.
 * A session with no title at all, or the one SessionStart gave from the branch, is fair game. Pure.
 */
export function wantsHaikuName(cfg: Pick<Config, 'autoName'>, f: NameFacts): boolean {
  if (cfg.autoName !== 'haiku' || !f.rec) return false;
  const p = f.prompt?.trim() ?? '';
  // a bare slash command is not a description of the work, and it does not use up the one attempt
  if (!promptText(p)) return false;
  if (f.rec.haikuTriedAt || f.rec.nameBy === 'user' || f.rec.pendingName) return false;
  const title = f.title?.trim() ?? '';
  if (!title) return f.nameSource !== 'user';
  return isBranchTitle(title, f.rec.branchTitle);
}

export interface LateNameFacts {
  rec: Pick<HookRecord, 'nameBy' | 'pendingName' | 'branchTitle' | 'nameCwd' | 'cwd'>;
  /** payload.session_title of this prompt. */
  title: string | null;
  /** nameSource of Claude's live session file ("user" once the user named it, which a hook's sessionTitle also does). */
  nameSource: string | null;
}

/**
 * Cheap gate in front of the git lookup of the late auto-name (UserPromptSubmit): the session is still unnamed or carries the
 * automatic name (Claude Code's own "derived" one, or the branch title we gave), and its cwd moved since the name was last read from git
 * (a session started on master that EnterWorktree moved into a worktree). Never over a name the user chose (/rename, the dashboard) or Haiku gave. Pure.
 */
export function wantsLateName(cfg: Pick<Config, 'autoName'>, f: LateNameFacts): boolean {
  if (cfg.autoName === false) return false;
  const r = f.rec;
  if (r.nameBy || r.pendingName) return false;
  if (r.nameCwd === r.cwd) return false;
  const title = f.title?.trim() ?? '';
  // a hook's sessionTitle also marks the name "user": only the branch title we gave ourselves is still ours to replace
  if (f.nameSource === 'user') return !!title && isBranchTitle(title, r.branchTitle);
  if (!title) return true;
  // only Claude Code's own derived name or our branch title: a 'hook' name may be the user's name re-prefixed by the phase hook
  return f.nameSource === 'derived' || isBranchTitle(title, r.branchTitle);
}

export interface AutoHaikuFacts {
  rec: Pick<HookRecord, 'nameBy' | 'haikuTriedAt' | 'pendingName' | 'branchTitle' | 'promptCount'> | null;
  title: string | null;
  nameSource: string | null;
  prompt: string | null;
}

/**
 * Should this UserPromptSubmit start the automatic Haiku name of a session that is still unnamed (the worktree or branch gave none: it
 * is on master)? From its 2nd real prompt, once per session (haikuTriedAt), never over a name the user chose or one waiting. Pure.
 */
export function wantsAutoHaiku(cfg: Pick<Config, 'autoName' | 'autoNameHaiku'>, f: AutoHaikuFacts): boolean {
  if (cfg.autoName === false || cfg.autoNameHaiku === false || !f.rec) return false;
  if (!promptText(f.prompt)) return false;
  const r = f.rec;
  if ((r.promptCount ?? 0) < 2 || r.haikuTriedAt || r.nameBy || r.pendingName || r.branchTitle) return false;
  if (f.nameSource === 'user') return false;
  // a 'hook' name may be the user's own name re-prefixed by the phase hook (Claude Code then records 'hook', not 'user'): leave it
  return !f.title?.trim() || f.nameSource === 'derived';
}

/* ---------- the pending name ---------- */

/**
 * UserPromptSubmit: hand the pending name to Claude Code. Returns the sessionTitle to print (phase emoji in front, as phasedTitle does)
 * and the record without the pending entry, the name remembered as chosen by the user (dashboard) or by Haiku. null when nothing is pending.
 */
export function consumePending(rec: HookRecord, phasesOn: boolean): { rec: HookRecord; title: string } | null {
  const p = rec.pendingName;
  if (!p) return null;
  const phase: PhasePrefix | null = phasesOn && rec.phaseEmoji ? { emoji: rec.phaseEmoji, label: null } : null;
  const title = phasedTitle(p.name, phase);
  const next: HookRecord = { ...rec, name: title, nameBy: p.auto ? 'haiku' : 'user', pendingName: null };
  if (phase) next.phaseData = { ...(rec.phaseData ?? { edits: false, sticky: null }), applied: phase.emoji, override: null };
  return { rec: next, title };
}

/**
 * Store a pending name under the record's lock. A user name (auto false) always wins and marks the session as named by the user;
 * an automatic one never replaces a user name, nor one waiting from the dashboard. Returns whether it was stored.
 */
export function setPendingName(sessionId: string, name: string, auto: boolean, now: number): { rec: HookRecord | null; stored: boolean } {
  let stored = false;
  const rec = updateRecord(sessionId, (r) => {
    if (!r) return null;
    if (auto && (r.nameBy === 'user' || (r.pendingName && !r.pendingName.auto))) return null;
    stored = true;
    const pending: PendingName = { name, auto, at: now };
    return { ...r, pendingName: pending, ...(auto ? {} : { nameBy: 'user' as const }) };
  });
  return { rec: stored ? rec : null, stored };
}

/* ---------- the detached job ---------- */

/** rich: the 2nd-prompt job of a still unnamed session, which reads the first prompts from the transcript (suggest.ts) instead of the one prompt alone. */
export interface AutoNameJob { prompt: string; branch: string | null; rich?: boolean }

export function autoNameJobPath(sessionId: string): string {
  return join(stateDir(), 'autoname', safeId(sessionId) + '.json');
}

/** Start `sb autoname <id>` detached with the first prompt left in a file (a pipe could be cut when the hook exits). Never throws, never under tests. */
export function spawnAutoName(sessionId: string, job: AutoNameJob): void {
  if (process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1' || process.env.SWITCHBOARD_DISABLE === '1') return;
  try {
    mkdirSync(join(stateDir(), 'autoname'), { recursive: true });
    writeJsonAtomic(autoNameJobPath(sessionId), job);
    spawn(process.execPath, [sbScriptPath(), 'autoname', sessionId], { detached: true, stdio: 'ignore', env: { ...process.env, SWITCHBOARD_DISABLE: '1' } }).unref();
  } catch {
    /* no name is better than a failing hook */
  }
}
