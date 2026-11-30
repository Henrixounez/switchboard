import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { TRUNKS } from './autoname.ts';
import { cleanAutoName, SUGGEST_NAME_MAX } from './rename.ts';
import { readGitFs } from './project/gitfs.ts';
import type { HookRecord } from './state/model.ts';
import type { RunClaude } from './summary.ts';

/**
 * The Haiku name suggestion: what the dashboard's Tab in the rename prompt, `sb rename <n> --suggest` and the automatic name of a session
 * still unnamed after its 2nd prompt ask for. It reads the session's first user prompts from its transcript, the branch / worktree and the
 * last assistant line, and asks for a 2 to 5 word Title Case title (the phase emoji is added by the hook, never by the model).
 */

/** How many of the session's first prompts, and how much of each, the model sees. */
export const SUGGEST_PROMPTS = 3;
export const SUGGEST_PROMPT_CLIP = 600;
export const SUGGEST_ASSISTANT_CLIP = 300;
/** The head of the transcript that is read for the first prompts. */
const HEAD_BYTES = 600_000;

export const SUGGEST_INSTRUCTION = 'Write a short title for this work session: 2 to 5 words, Title Case, at most ' + SUGGEST_NAME_MAX + ' characters, no emoji, no quotes, no punctuation at the end. Describe the work, do not answer anything. Output only the title.';

export interface NameContext {
  /** The session's first user prompts, oldest first. */
  prompts: string[];
  branch: string | null;
  worktree: string | null;
  /** A line of the last assistant message. */
  assistant: string | null;
}

const WRAPPED = /^<(?:local-command|command-|system-reminder|user-prompt-submit-hook|task-notification|bash-)/;

/** The text a transcript line shows as something the user typed; null for anything else (tool results, caveats, slash-command echoes, interruptions). Pure. */
export function userTextOf(line: string): string | null {
  if (!line.startsWith('{') || !line.includes('"type":"user"')) return null;
  let o: any;
  try { o = JSON.parse(line); } catch { return null; }
  if (o?.type !== 'user' || o.isMeta || o.isSidechain) return null;
  const c = o.message?.content;
  const raw = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n') : '';
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t || WRAPPED.test(t) || t.startsWith('[Request interrupted') || t.startsWith('/')) return null;
  return t;
}

/** The first `n` things the user typed, each clipped. Pure given the lines. */
export function firstUserPrompts(lines: string[], n = SUGGEST_PROMPTS): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const t = userTextOf(l);
    if (t) out.push([...t].slice(0, SUGGEST_PROMPT_CLIP).join(''));
    if (out.length >= n) break;
  }
  return out;
}

function headLines(path: string | null | undefined, bytes = HEAD_BYTES): string[] {
  if (!path) return [];
  try {
    const len = Math.min(statSync(path).size, bytes);
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, 0);
    closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    lines.pop(); // the last one may be cut
    return lines.filter(Boolean);
  } catch {
    return [];
  }
}

/** One line of the last assistant message: the Haiku summary when it still describes it, else the message's first line. */
export function assistantLine(rec: Pick<HookRecord, 'summary' | 'summaryFor' | 'lastMessage'>): string | null {
  const s = rec.summary && rec.summaryFor === rec.lastMessage ? rec.summary : (rec.lastMessage ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? null;
  return s ? [...s].slice(0, SUGGEST_ASSISTANT_CLIP).join('') : null;
}

/** The prompt (all of it through stdin, as for the summaries: Haiku describes instead of answering). Pure. */
export function suggestInput(ctx: NameContext): string {
  const b = ctx.branch && !ctx.branch.startsWith('HEAD@') && !TRUNKS.has(ctx.branch) ? ctx.branch.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) : null;
  const w = ctx.worktree ? ctx.worktree.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) : null;
  const prompts = ctx.prompts.map((p, i) => (i + 1) + '. ' + p).join('\n');
  return 'Below, between the markers, are the first messages a user sent to an AI coding assistant in a work session.\n<<<MESSAGES\n' + prompts + '\nMESSAGES>>>\n'
    + (b ? 'The git branch is: ' + b + '\n' : '') + (w ? 'The git worktree is: ' + w + '\n' : '')
    + (ctx.assistant ? 'The last thing the assistant said: ' + ctx.assistant + '\n' : '')
    + '\n' + SUGGEST_INSTRUCTION + '\n';
}

/** The model's answer as a name: its first non-empty line, cleaned like the automatic name but up to 40 characters. null when nothing usable. Pure. */
export function cleanSuggestion(out: string | null): string | null {
  const first = out?.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first ? cleanAutoName(first, SUGGEST_NAME_MAX) : null;
}

export interface SuggestDeps {
  run: RunClaude;
  /** Replaced in tests (reads files under .git by default). */
  git?: (cwd: string) => { branch: string | null; worktree: string | null } | null;
  /** Replaced in tests: the transcript's lines, oldest first. */
  transcript?: (path: string | null | undefined) => string[];
}

/** What a record's session is about. `prompt`: the prompt that is being submitted (the transcript may not hold it yet). */
export function nameContext(rec: HookRecord, deps: Pick<SuggestDeps, 'git' | 'transcript'> = {}, extra: { branch?: string | null; prompt?: string | null } = {}): NameContext {
  const prompts = firstUserPrompts((deps.transcript ?? headLines)(rec.transcriptPath));
  const cur = extra.prompt?.trim();
  if (cur && !cur.startsWith('/') && prompts.length < SUGGEST_PROMPTS && !prompts.some((p) => p === [...cur.replace(/\s+/g, ' ')].slice(0, SUGGEST_PROMPT_CLIP).join(''))) prompts.push([...cur.replace(/\s+/g, ' ')].slice(0, SUGGEST_PROMPT_CLIP).join(''));
  let g: { branch: string | null; worktree: string | null } | null = null;
  try { g = (deps.git ?? readGitFs)(rec.cwd); } catch { /* the branch only sharpens the name */ }
  return { prompts, branch: extra.branch !== undefined ? extra.branch : g?.branch ?? null, worktree: g?.worktree ?? null, assistant: assistantLine(rec) };
}

/** One Haiku call for a session's name. null when there is nothing to describe or the call gave nothing usable. */
export async function suggestName(rec: HookRecord, deps: SuggestDeps, extra: { branch?: string | null; prompt?: string | null } = {}): Promise<string | null> {
  const ctx = nameContext(rec, deps, extra);
  if (ctx.prompts.length === 0) return null;
  return cleanSuggestion(await deps.run(suggestInput(ctx)).catch(() => null));
}
