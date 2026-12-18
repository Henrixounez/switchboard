import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { eventsFile, sbScriptPath, stateDir } from './paths.ts';
import { claudeBin } from './terminal/open-tab.ts';
import type { HookRecord } from './state/model.ts';
import { readRecord, updateRecord } from './state/store.ts';

export const SUMMARY_INSTRUCTION = 'Write ONE plain line (max 100 characters) that says what that message reports, decided or asks. Do not address the user, do not reply to the message. Output only that line.';

/** The whole prompt goes through stdin: a short argument next to the text made Haiku answer the message instead of describing it. */
export function summaryInput(message: string): string {
  return 'Below, between the markers, is the last message an AI coding assistant wrote to its user.\n<<<MESSAGE\n' + message + '\nMESSAGE>>>\n\n' + SUMMARY_INSTRUCTION + '\n';
}

/** Working directory of the headless summariser: no CLAUDE.md above it, and gather.ts recognises its transient session file by this path. */
export function summarizerDir(): string {
  return join(stateDir(), 'summarizer');
}

/** Settings overlay that turns every hook off for the child (documented: disableAllHooks), so it never re-enters switchboard. */
export const NO_HOOKS_SETTINGS = '{"disableAllHooks":true}';

export function summaryArgs(): string[] {
  return ['-p', '--model', 'haiku', '--no-session-persistence', '--settings', NO_HOOKS_SETTINGS, '--tools', ''];
}

/** First non-empty line, quotes and bullets stripped, capped. */
export function cleanSummary(out: string): string | null {
  const line = out.split('\n').map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  const t = line.replace(/^[-*>\s]+/, '').replace(/^["'`]+|["'`]+$/g, '').trim();
  return t ? (t.length > 140 ? t.slice(0, 139) + '…' : t) : null;
}

/** Seconds since the last UserPromptSubmit of this session before `stopAt`, from events.jsonl. null when unknown. */
export function turnSeconds(sessionId: string, stopAt: number, eventLines: string[]): number | null {
  for (let i = eventLines.length - 1; i >= 0; i--) {
    let e: any;
    try { e = JSON.parse(eventLines[i]); } catch { continue; }
    if (e.session === sessionId && e.event === 'UserPromptSubmit' && typeof e.t === 'number' && e.t <= stopAt) return (stopAt - e.t) / 1000;
  }
  return null;
}

function tailLines(path: string, bytes = 400_000): string[] {
  try {
    const size = statSync(path).size;
    const len = Math.min(size, bytes);
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    return buf.toString('utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Should a finished turn get a summary? Pure given the event lines. */
export function summaryDue(rec: Pick<HookRecord, 'sessionId' | 'lastEvent' | 'lastEventAt' | 'lastMessage' | 'summaryFor'>, cfg: Pick<Config, 'summaries' | 'summaryMinTurnSeconds'>, eventLines: string[]): boolean {
  if (!cfg.summaries || rec.lastEvent !== 'Stop' || !rec.lastMessage || rec.summaryFor === rec.lastMessage) return false;
  const secs = turnSeconds(rec.sessionId, rec.lastEventAt, eventLines);
  return secs !== null && secs > (cfg.summaryMinTurnSeconds ?? 60);
}

/** Called from the detached notify run: spawn the summariser and return at once. */
export function maybeSummarize(rec: HookRecord, cfg: Config, eventLines: string[] = tailLines(eventsFile())): boolean {
  if (process.env.SWITCHBOARD_DISABLE === '1' || process.env.SWITCHBOARD_NO_SPAWN === '1') return false;
  if (!summaryDue(rec, cfg, eventLines)) return false;
  try {
    spawn(process.execPath, [sbScriptPath(), 'summarize', rec.sessionId], { detached: true, stdio: 'ignore', env: { ...process.env, SWITCHBOARD_DISABLE: '1' } }).unref();
    return true;
  } catch {
    return false;
  }
}

export type RunClaude = (stdin: string) => Promise<string | null>;

/**
 * The headless Haiku call: hooks disabled (summaryArgs' --settings overlay + SWITCHBOARD_DISABLE=1, so the child never re-enters switchboard),
 * no session saved, no tools, run in summarizerDir() (a temp-like dir under the state dir: gather.ts hides its transient session file),
 * stdin written then closed, killed after `timeoutMs`. null on any failure.
 */
/** Why the last headless call gave nothing ("timeout after 30s", "exit 1: <stderr tail>", "cannot start claude: …"); null after a success. The runners return null on any failure, this says which. */
let lastFailure: string | null = null;
export function haikuFailure(): string | null { return lastFailure; }

interface Attempt { out: string | null; fail: string | null; retry: boolean }

function attemptHaiku(stdin: string, timeoutMs: number, extraArgs: readonly string[] = []): Promise<Attempt> {
  return new Promise((resolve) => {
    mkdirSync(summarizerDir(), { recursive: true });
    const child = spawn(claudeBin(), [...summaryArgs(), ...extraArgs], { cwd: summarizerDir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SWITCHBOARD_DISABLE: '1' } });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    // claude prints a harmless "Warning: …" line on every headless call: only what follows it says why the call failed
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); resolve({ out: null, fail: 'cannot start claude: ' + e.message, retry: false }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ out: null, fail: 'timeout after ' + Math.round(timeoutMs / 1000) + 's', retry: false });
      if (code === 0) return resolve({ out, fail: null, retry: false });
      const tail = err.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Warning:')).join(' ').slice(-160);
      resolve({ out: null, fail: 'exit ' + code + (tail ? ': ' + tail : ''), retry: true });
    });
    child.stdin.on('error', () => { /* the child died before reading: its exit says why */ });
    child.stdin.end(stdin);
  });
}

/** One retry after a non-zero exit (a rate-limit blip, a claude that was still updating): never after a timeout, nobody should wait twice as long. */
export const RETRY_DELAY_MS = 800;

export const makeHaikuRunner = (timeoutMs: number, extraArgs: readonly string[] = []): RunClaude => async (stdin) => {
  let a = await attemptHaiku(stdin, timeoutMs, extraArgs);
  if (a.retry) {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    a = await attemptHaiku(stdin, timeoutMs, extraArgs);
  }
  lastFailure = a.fail;
  return a.out;
};

export const runClaudeHaiku: RunClaude = makeHaikuRunner(90_000);
/** Somebody is waiting for the answer (the dashboard's Tab, sb rename --suggest): give up sooner. */
export const SUGGEST_TIMEOUT_MS = 30_000;
export const runClaudeHaikuQuick: RunClaude = makeHaikuRunner(SUGGEST_TIMEOUT_MS);

/** The final assistant text of a transcript (up to 4000 chars), read from its tail. */
export function lastAssistantText(path: string | null): string | null {
  if (!path) return null;
  const lines = tailLines(path, 1_500_000);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{') || !lines[i].includes('"type":"assistant"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o.type !== 'assistant' || o.isSidechain) continue;
      const text = (o.message?.content ?? []).filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n').trim();
      if (text) return text.slice(0, 4000);
    } catch { /* cut line */ }
  }
  return null;
}

/** sb summarize <id>: one Haiku call, stored on the hook record as summary + summaryFor (the message it describes). */
export async function runSummarize(sessionId: string, run: RunClaude = runClaudeHaiku): Promise<{ ok: boolean; detail: string }> {
  const rec = readRecord(sessionId);
  if (!rec) return { ok: false, detail: 'no record for ' + sessionId };
  const message = lastAssistantText(rec.transcriptPath) ?? rec.lastMessage;
  if (!message) return { ok: false, detail: 'no assistant message to summarize' };
  const out = await run(summaryInput(message));
  const summary = out ? cleanSummary(out) : null;
  if (!summary) return { ok: false, detail: 'the model call produced no summary' };
  // re-read just before writing: hooks write this record too, and a newer turn must not get an old summary
  const written = updateRecord(sessionId, (fresh) => (!fresh || fresh.lastMessage !== rec.lastMessage ? null : { ...fresh, summary, summaryFor: fresh.lastMessage }));
  if (!written) return { ok: false, detail: 'the turn moved on; summary dropped' };
  return { ok: true, detail: summary };
}
