import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { TRUNKS } from './autoname.ts';
import { cleanAutoName, promptText, SUGGEST_NAME_MAX } from './rename.ts';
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
// pasted screenshots ride inside the first prompts as base64 (one line can weigh several MB): read far enough to get past them
const HEAD_BYTES = 12_000_000;

/** The type words a name starts with ("Feat - Till e2e shards"): the branch types' labels plus a few verbs for work that is not a branch. */
export const NAME_TYPES = ['Feat', 'Fix', 'Chore', 'Refactor', 'Test', 'Docs', 'CI', 'Perf', 'Review', 'Investigate', 'Ops'];

export const SUGGEST_INSTRUCTION = 'Name this work session as "Type - Subject". Type is exactly one of: ' + NAME_TYPES.join(', ') + ' (what kind of work the user asked for). Subject is 2 to 4 words in Title Case naming the feature, area or problem the session is about, taken from the first messages: the goal, not the current step. Never put merge request numbers, pipelines, merge trains, CI watching, reviews or tool names in the subject unless that is the goal itself. At most ' + SUGGEST_NAME_MAX + ' characters in all, no emoji, no quotes. Examples: "Feat - Shop Snapshot Clone", "Fix - Refund Payment Method", "Test - Till E2E Shards", "Investigate - Monday Flaky Specs". Output only the name.';

export interface NameContext {
  /** The session's first user prompts, oldest first. */
  prompts: string[];
  branch: string | null;
  worktree: string | null;
  /** A line of the last assistant message. */
  assistant: string | null;
}

const WRAPPED = /^<(?:local-command|command-|system-reminder|user-prompt-submit-hook|task-notification|bash-)/;

const textOfContent = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n') : '');

/**
 * The text a transcript line shows as something the user typed; null for anything else (tool results, caveats, bare slash-command echoes,
 * interruptions). Three shapes count: a plain user line; a slash command that carries arguments (stored as <command-name>…<command-args>,
 * the arguments are the brief: "/worktree fix the failing CI"); and a message typed while Claude was working, which is no user line but an
 * attachment of type queued_command. Pure.
 */
export function userTextOf(line: string): string | null {
  if (!line.startsWith('{')) return null;
  const queued = line.includes('"queued_command"');
  if (!queued && !line.includes('"type":"user"')) return null;
  let o: any;
  try { o = JSON.parse(line); } catch { return null; }
  let raw: string;
  if (o?.type === 'user') {
    if (o.isMeta || o.isSidechain) return null;
    raw = textOfContent(o.message?.content);
  } else if (o?.type === 'attachment' && o.attachment?.type === 'queued_command') {
    const a = o.attachment;
    if ((a.commandMode && a.commandMode !== 'prompt') || (a.origin?.kind && a.origin.kind !== 'human')) return null;
    raw = textOfContent(a.prompt);
  } else return null;
  const cmd = raw.trim().startsWith('<command-') ? raw.match(/^\s*<command-(?:message|name)>[\s\S]*<command-args>([\s\S]*?)<\/command-args>/) : null;
  const t = (cmd ? cmd[1] : WRAPPED.test(raw.trim()) ? '' : promptText(raw) ?? '').replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('[Request interrupted')) return null;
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
    + '\n' + SUGGEST_INSTRUCTION + '\n';
}

/** What the model may answer: it is asked for SUGGEST_NAME_MAX, but a name 1 or 2 characters over is still a good name (benchmark: "Feat - Reimmatriculation Marquage Occasion", 41, got no name at all). */
export const SUGGEST_ACCEPT_MAX = SUGGEST_NAME_MAX + 12;

/** The model's answer as a name: its first non-empty line, cleaned like the automatic name but up to 52 characters. null when nothing usable. Pure. */
export function cleanSuggestion(out: string | null, branch: string | null = null): string | null {
  const first = out?.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  const clean = first ? cleanAutoName(first, SUGGEST_ACCEPT_MAX) : null;
  return clean ? typedName(clean, branch) : null;
}

/** The branch's own type, when it has one (feat/… → Feat). */
export function branchTypeLabel(branch: string | null): string | null {
  const m = branch?.match(/^(feat|feature|fix|hotfix|chore|refactor|test|tests|docs|ci|perf)[/-]/i);
  if (!m) return null;
  const k = m[1].toLowerCase();
  return k === 'feature' ? 'Feat' : k === 'hotfix' ? 'Fix' : k === 'tests' ? 'Test' : k === 'ci' ? 'CI' : k[0].toUpperCase() + k.slice(1);
}

/**
 * "type - subject" in the house form: a known type word, " - ", the subject. A specific branch type (fix/, chore/, docs/ …) wins over the model;
 * feat/ does not, it is the generic prefix (benchmark: Docs for a knowledge-base refresh on a feat/ branch was overwritten with Feat). A name
 * without a known type gets the branch's, else Feat. Pure.
 */
export function typedName(name: string, branch: string | null): string {
  const m = name.match(/^([A-Za-z]+)\s*[-–—:]\s*(.+)$/);
  const known = m ? NAME_TYPES.find((t) => t.toLowerCase() === m[1].toLowerCase()) ?? null : null;
  const subject = (known ? m![2] : name).trim();
  const byBranch = branchTypeLabel(branch);
  const type = byBranch && (byBranch !== 'Feat' || !known) ? byBranch : known ?? 'Feat';
  // never cut: the model was asked for at most SUGGEST_NAME_MAX; a type added here may run a few characters past it
  return type + ' - ' + subject;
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
  const cur = promptText(extra.prompt);
  if (cur && prompts.length < SUGGEST_PROMPTS && !prompts.some((p) => p === [...cur.replace(/\s+/g, ' ')].slice(0, SUGGEST_PROMPT_CLIP).join(''))) prompts.push([...cur.replace(/\s+/g, ' ')].slice(0, SUGGEST_PROMPT_CLIP).join(''));
  let g: { branch: string | null; worktree: string | null } | null = null;
  try { g = (deps.git ?? readGitFs)(rec.cwd); } catch { /* the branch only sharpens the name */ }
  return { prompts, branch: extra.branch !== undefined ? extra.branch : g?.branch ?? null, worktree: g?.worktree ?? null, assistant: assistantLine(rec) };
}

/** One Haiku call for a session's name. null when there is nothing to describe or the call gave nothing usable. */
export async function suggestName(rec: HookRecord, deps: SuggestDeps, extra: { branch?: string | null; prompt?: string | null } = {}): Promise<string | null> {
  const ctx = nameContext(rec, deps, extra);
  if (ctx.prompts.length === 0) return null;
  return cleanSuggestion(await deps.run(suggestInput(ctx)).catch(() => null), ctx.branch);
}
