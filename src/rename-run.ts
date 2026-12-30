import { appendFileSync, closeSync, openSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRef } from './focus.ts';
import { titleOwned } from './install/settings.ts';
import { claudeSessionsDir } from './paths.ts';
import { phasedTitle } from './autoname.ts';
import { AUTO_NAME_ACCEPT_MAX, autoNameInput, autoNameJobPath, cleanAutoName, cleanUserName, displayName, isBranchTitle, setPendingName, type AutoNameJob } from './rename.ts';
import type { HookRecord, Session } from './state/model.ts';
import type { ResumeEntry } from './history/resume.ts';
import { readJson, readRecord } from './state/store.ts';
import { cleanSuggestion, nameContext, suggestInput, suggestName, type SuggestDeps } from './suggest.ts';
import { haikuFailure, runClaudeHaiku, runClaudeHaikuQuick, type RunClaude } from './summary.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';
import { tabTitle } from './title.ts';

/** The I/O half of the rename and the Haiku auto-name (rename.ts stays light: every hook process loads it). */

async function retitle(rec: HookRecord, adapter: TerminalAdapter): Promise<void> {
  if (!rec.tty || !titleOwned()) return;
  const t = tabTitle(rec, displayName(rec) ?? '', true);
  if (t) await adapter.setTitle(rec.tty, t).catch(() => false);
}

export const CLOUD_NO_RENAME = 'a cloud session is renamed on claude.ai, not from sb';
export const RENAMED = 'renamed — Claude Code picks it up on your next prompt';

export interface RenameDeps { adapter: TerminalAdapter; sessions: () => Promise<Session[]>; now?: number }

/** What the dashboard's rename calls: resolve the session, store the name as the user's, retitle the tab now. Prints nothing; `message` is the flash. */
export async function renameSession(ref: string, raw: string, deps: RenameDeps): Promise<{ code: number; message: string }> {
  const now = deps.now ?? Date.now();
  const name = cleanUserName(raw);
  if (!name) return { code: 2, message: 'empty name: nothing changed' };
  const s = resolveRef(ref, await deps.sessions(), now);
  if (s?.cloud) return { code: 1, message: CLOUD_NO_RENAME };
  if (!s || !readRecord(s.id)) return { code: 1, message: 'no session with a hook record matches "' + ref + '"' };
  const r = setPendingName(s.id, name, false, now);
  if (!r.rec) return { code: 1, message: 'the session record is gone' };
  await retitle(r.rec, deps.adapter);
  return { code: 0, message: RENAMED };
}

export const RENAMED_ENDED = 'renamed — written to its transcript: claude --resume shows it';

/**
 * Rename a session that is no longer running (a TO RESUME row): nobody is left to hand a hook name to, so the name goes where Claude Code
 * itself writes /rename: a "custom-title" line at the end of the transcript, which every reader (claude --resume, the dashboard, history) takes
 * as the latest name. The row's phase emoji stays in front, as the hooks would put it. Never over a transcript that is missing.
 */
export function renameEnded(e: Pick<ResumeEntry, 'id' | 'phase' | 'transcriptPath'>, raw: string): { code: number; message: string } {
  const name = cleanUserName(raw);
  if (!name) return { code: 2, message: 'empty name: nothing changed' };
  if (!e.transcriptPath) return { code: 1, message: 'no transcript for this session: nothing renamed' };
  try {
    const size = statSync(e.transcriptPath).size;
    let needsNewline = false;
    if (size > 0) {
      const fd = openSync(e.transcriptPath, 'r');
      const b = Buffer.alloc(1);
      readSync(fd, b, 0, 1, size - 1);
      closeSync(fd);
      needsNewline = b[0] !== 10;
    }
    const title = phasedTitle(name, e.phase ? { emoji: e.phase, label: null } : null);
    appendFileSync(e.transcriptPath, (needsNewline ? '\n' : '') + JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: e.id }) + '\n');
    return { code: 0, message: RENAMED_ENDED };
  } catch (err) {
    return { code: 1, message: 'could not write the transcript: ' + (err as Error).message };
  }
}

/** Claude Code's own record of the live session: its current name and who set it. */
function readProcNaming(pid: number | null | undefined): { name: string | null; nameSource: string | null } | null {
  if (!pid) return null;
  try {
    const j = JSON.parse(readFileSync(join(claudeSessionsDir(), pid + '.json'), 'utf8'));
    return { name: typeof j.name === 'string' && j.name ? j.name : null, nameSource: typeof j.nameSource === 'string' ? j.nameSource : null };
  } catch {
    return null;
  }
}

/** The Haiku call: refused under node --test unless a runner is injected, so no test ever spawns the real binary. */
const guardedHaiku: RunClaude = (stdin) => (process.env.NODE_TEST_CONTEXT ? Promise.resolve(null) : runClaudeHaiku(stdin));
const guardedQuick: RunClaude = (stdin) => (process.env.NODE_TEST_CONTEXT ? Promise.resolve(null) : runClaudeHaikuQuick(stdin));

export interface AutoNameRun { run?: RunClaude; adapter?: TerminalAdapter; now?: number }

/** sb autoname <id>: one Haiku call from the stored first prompt; the answer becomes an automatic pending name. */
export async function runAutoName(sessionId: string, deps: AutoNameRun = {}): Promise<{ ok: boolean; detail: string }> {
  const path = autoNameJobPath(sessionId);
  const job = readJson<AutoNameJob>(path);
  try { unlinkSync(path); } catch { /* already gone */ }
  if (!job || typeof job.prompt !== 'string') return { ok: false, detail: 'no stored prompt for ' + sessionId };
  const run = deps.run ?? guardedHaiku;
  // a still unnamed session (2nd prompt): the first prompts, the branch and the last line; the first-prompt mode: the one prompt
  const rich = job.rich ? readRecord(sessionId) : null;
  if (job.rich && !rich) return { ok: false, detail: 'no record for ' + sessionId };
  const name = rich
    ? cleanSuggestion(await run(suggestInput(nameContext(rich, {}, { branch: job.branch ?? null, prompt: job.prompt }))).catch(() => null))
    : cleanAutoName(await run(autoNameInput(job.prompt, job.branch ?? null)), AUTO_NAME_ACCEPT_MAX);
  if (!name) return { ok: false, detail: 'the model call produced no usable name' + (haikuFailure() ? ' (' + haikuFailure() + ')' : ' (answer empty, on several lines or too long)') };
  // the user may have named it while Haiku was thinking
  const rec0 = readRecord(sessionId);
  const proc = readProcNaming(rec0?.pid);
  if (proc?.nameSource === 'user' && !(proc.name && isBranchTitle(proc.name, rec0?.branchTitle))) return { ok: false, detail: 'the user named the session meanwhile' };
  const r = setPendingName(sessionId, name, true, deps.now ?? Date.now());
  if (!r.rec) return { ok: false, detail: 'a name chosen by the user is waiting or set' };
  if (deps.adapter) await retitle(r.rec, deps.adapter);
  return { ok: true, detail: name };
}

export interface SuggestRun { sessions: () => Promise<Session[]>; /** A TO RESUME row: no live session, the transcript is all there is. */ ended?: Pick<ResumeEntry, 'id' | 'cwd' | 'transcriptPath'> | null; run?: RunClaude; now?: number; git?: SuggestDeps['git']; transcript?: SuggestDeps['transcript'] }

/** The dashboard's Tab in the rename prompt and sb rename <n> --suggest: one Haiku call from the session's first prompts. Never stores anything: the caller shows it, the user decides. */
export async function suggestForSession(ref: string, deps: SuggestRun): Promise<{ code: number; name: string | null; message: string }> {
  const now = deps.now ?? Date.now();
  const s = resolveRef(ref, await deps.sessions(), now);
  if (s?.cloud) return { code: 1, name: null, message: CLOUD_NO_RENAME };
  const ended = !s && deps.ended?.id === ref ? deps.ended : null;
  // an ended session may keep its hook record; when it does not, the transcript path and the folder are enough to name it
  const rec = s ? readRecord(s.id) : ended ? readRecord(ended.id) ?? ({ sessionId: ended.id, cwd: ended.cwd, transcriptPath: ended.transcriptPath } as HookRecord) : null;
  if ((!s && !ended) || !rec) return { code: 1, name: null, message: 'no session with a hook record matches "' + ref + '"' };
  const prompts = nameContext(rec, { git: deps.git, transcript: deps.transcript }).prompts.length;
  if (prompts === 0) return { code: 1, name: null, message: 'nothing to name yet: no message of yours in the transcript (type a name)' };
  const name = await suggestName(rec, { run: deps.run ?? guardedQuick, git: deps.git, transcript: deps.transcript });
  const why = haikuFailure();
  return name ? { code: 0, name, message: 'haiku suggests: ' + name } : { code: 1, name: null, message: 'haiku gave no usable name (' + (why ?? 'its answer was empty, on several lines or too long') + '): type one' };
}
