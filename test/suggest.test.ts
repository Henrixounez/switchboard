import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG, DEFAULT_PHASES } from '../src/config.ts';
import { applySuggestion, ensureSelection, initialUi, menuEntries, reduceDash, toCtx, type Key, type UiState } from '../src/dash/keys.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { handleHook } from '../src/hooks/handle.ts';
import type { GitFs } from '../src/project/gitfs.ts';
import { autoNameJobPath, wantsAutoHaiku, wantsLateName, type AutoNameJob } from '../src/rename.ts';
import { runAutoName, suggestForSession } from '../src/rename-run.ts';
import { assistantLine, cleanSuggestion, firstUserPrompts, nameContext, suggestInput, suggestName, userTextOf, SUGGEST_INSTRUCTION, SUGGEST_PROMPT_CLIP } from '../src/suggest.ts';
import { haikuFailure, makeHaikuRunner, NO_HOOKS_SETTINGS, SUGGEST_TIMEOUT_MS, summaryArgs } from '../src/summary.ts';
import type { HookRecord, Session } from '../src/state/model.ts';
import { readRecord, removeRecord, writeJsonAtomic, writeRecord } from '../src/state/store.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => {
  dir = tempDir('sb-suggest-');
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  process.env.SWITCHBOARD_CLAUDE_DIR = join(dir, 'claude');
  process.env.SWITCHBOARD_CONFIG_DIR = join(dir, 'config');
  process.env.SWITCHBOARD_NO_SPAWN = '1';
});
afterEach(() => {
  cleanup(dir);
  for (const k of ['SWITCHBOARD_STATE_DIR', 'SWITCHBOARD_CLAUDE_DIR', 'SWITCHBOARD_CONFIG_DIR', 'SWITCHBOARD_NO_SPAWN']) delete process.env[k];
});

/* ---------- the transcript ---------- */

const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (text: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('userTextOf: only what the user typed; caveats, bare command echoes, tool results, sidechains and interruptions are not', () => {
  assert.equal(userTextOf(user('  fix the  login\nredirect ')), 'fix the login redirect');
  assert.equal(userTextOf(user([{ type: 'text', text: 'add a retry' }, { type: 'image', source: {} }])), 'add a retry');
  assert.equal(userTextOf(user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }])), null, 'a tool result');
  assert.equal(userTextOf(user('<local-command-caveat>The command below</local-command-caveat>', { isMeta: true })), null, 'meta');
  assert.equal(userTextOf(user('Plain text the harness injected', { isMeta: true })), null, 'meta, whatever it says');
  assert.equal(userTextOf(user('<command-name>/model</command-name>')), null, 'a slash command echo');
  assert.equal(userTextOf(user('<local-command-stdout>Set model</local-command-stdout>')), null);
  assert.equal(userTextOf(user('/clear')), null, 'a bare slash command');
  assert.equal(userTextOf(user('/Users/me/app/a.ts crashes on save')), '/Users/me/app/a.ts crashes on save', 'a path is not a command');
  assert.equal(userTextOf(user('/worktree fix the failing CI')), 'fix the failing CI', 'a raw slash command: its arguments are the brief');
  // observed 2026-12-14: a session opened with /worktree <brief> got "nothing to name yet: no message of yours in the transcript"
  const wt = '<command-message>worktree</command-message>\n<command-name>/worktree</command-name>\n<command-args>Can you create a worktree\nand fix the failing CI</command-args>';
  assert.equal(userTextOf(user(wt)), 'Can you create a worktree and fix the failing CI', 'a slash command stored with its arguments');
  assert.equal(userTextOf(user('<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args></command-args>')), null, 'no arguments, nothing said');
  // a message typed while Claude was working is no user line but an attachment
  const queued = (a: Record<string, unknown>) => JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, ...a } });
  assert.equal(userTextOf(queued({ prompt: 'https://gitlab.com/x/-/merge_requests/282' })), 'https://gitlab.com/x/-/merge_requests/282', 'typed mid-turn');
  assert.equal(userTextOf(queued({ prompt: '<task-notification>done</task-notification>', origin: { kind: 'task-notification' } })), null, 'not typed by the user');
  assert.equal(userTextOf(queued({ prompt: 'ls', commandMode: 'bash' })), null, 'a bash command');
  assert.equal(userTextOf(JSON.stringify({ type: 'attachment', attachment: { type: 'date', date: 'x' } })), null);
  assert.equal(userTextOf(user('[Request interrupted by user]')), null);
  assert.equal(userTextOf(user('from a sub-agent', { isSidechain: true })), null);
  assert.equal(userTextOf(assistant('hello')), null);
  assert.equal(userTextOf('not json {"type":"user"'), null);
});

test('firstUserPrompts: the first three real prompts, oldest first, each clipped', () => {
  const lines = [user('<command-name>/model</command-name>'), user('first'), assistant('ok'), user('second', { }), user('x'.repeat(SUGGEST_PROMPT_CLIP + 50)), user('fourth')];
  const p = firstUserPrompts(lines);
  assert.equal(p.length, 3);
  assert.deepEqual(p.slice(0, 2), ['first', 'second']);
  assert.equal(p[2].length, SUGGEST_PROMPT_CLIP);
  assert.deepEqual(firstUserPrompts(lines, 1), ['first']);
  assert.deepEqual(firstUserPrompts([]), []);
  const opened = [user('<command-name>/worktree</command-name><command-args>fix the CI</command-args>'), user('<command-name>/clear</command-name>'), JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'and the lint' } })];
  assert.deepEqual(firstUserPrompts(opened), ['fix the CI', 'and the lint'], 'a session opened with a slash command and a message typed mid-turn');
});

/* ---------- the prompt and the answer ---------- */

test('suggestInput: the prompts, the branch and worktree (never a trunk), never the last assistant line (it named the current step), then the Type - Subject instruction', () => {
  const s = suggestInput({ prompts: ['fix the release notes', 'use openai'], branch: 'feat/release-notes-openai', worktree: 'release-notes-openai', assistant: 'Done: switched to gpt' });
  assert.match(s, /1\. fix the release notes\n2\. use openai/);
  assert.match(s, /The git branch is: feat\/release-notes-openai/);
  assert.match(s, /The git worktree is: release-notes-openai/);
  assert.doesNotMatch(s, /switched to gpt/, 'the last assistant line pulled names toward the current step ("Merge train watch for !236")');
  assert.ok(s.trim().endsWith(SUGGEST_INSTRUCTION));
  assert.match(SUGGEST_INSTRUCTION, /"Type - Subject".*Feat, Fix.*the goal, not the current step.*merge request numbers.*40 characters.*no emoji/);
  assert.doesNotMatch(suggestInput({ prompts: ['x'], branch: 'master', worktree: null, assistant: null }), /branch|worktree|assistant said/, 'a trunk says nothing about the work');
  assert.doesNotMatch(suggestInput({ prompts: ['x'], branch: 'HEAD@abc123', worktree: null, assistant: null }), /branch/);
});

test('cleanSuggestion: first line, no emoji, no quotes, up to 52 characters (40 asked), never truncated', () => {
  assert.equal(cleanSuggestion('"Feat - Release Notes With OpenAI"\n'), 'Feat - Release Notes With OpenAI');
  assert.equal(cleanSuggestion('🚀 Fix - Login Redirect\n\nThis names the session after...'), 'Fix - Login Redirect', 'a chatty tail is ignored');
  assert.equal(cleanSuggestion('Title: fix: Login.'), 'Fix - Login', 'the type word in house form');
  assert.equal(cleanSuggestion('Release Notes With OpenAI'), 'Feat - Release Notes With OpenAI', 'no type: Feat');
  assert.equal(cleanSuggestion('Feat - Login Redirect', 'fix/login-redirect'), 'Fix - Login Redirect', 'the branch type wins over the model');
  assert.equal(cleanSuggestion('Docs - KB Refresh', 'feat/kb-refresh'), 'Docs - KB Refresh', 'feat/ is the generic prefix: the model\'s type stands');
  assert.equal(cleanSuggestion('Fix - Login Redirect', 'feat/login'), 'Fix - Login Redirect');
  assert.equal(cleanSuggestion('KB Refresh', 'feat/kb-refresh'), 'Feat - KB Refresh', 'no type from the model: the branch\'s');
  assert.equal(cleanSuggestion('Docs - KB Refresh', 'chore/kb'), 'Chore - KB Refresh', 'a specific branch type still wins');
  assert.equal(cleanSuggestion('Investigate - Monday Flaky Specs', 'master'), 'Investigate - Monday Flaky Specs', 'a verb type on a trunk is kept');
  assert.equal(cleanSuggestion('Feat - ' + 'A'.repeat(33)), 'Feat - ' + 'A'.repeat(33));
  assert.equal(cleanSuggestion('Feat - Reimmatriculation Marquage Occasion'), 'Feat - Reimmatriculation Marquage Occasion', '41 characters (asked for 40) is a name, not a failure');
  assert.equal(cleanSuggestion('A'.repeat(53)), null, 'far too long: dropped, not cut');
  assert.equal(cleanSuggestion(''), null);
  assert.equal(cleanSuggestion(null), null);
  assert.equal(cleanSuggestion('🚀'), null);
});

test('the child claude: hooks off, no session, no tools, 30 s', () => {
  const a = summaryArgs();
  assert.deepEqual(a.slice(a.indexOf('--settings'), a.indexOf('--settings') + 2), ['--settings', NO_HOOKS_SETTINGS]);
  assert.ok(a.includes('--no-session-persistence') && a.includes('-p'));
  assert.deepEqual(a.slice(a.indexOf('--tools')), ['--tools', '']);
  assert.equal(JSON.parse(NO_HOOKS_SETTINGS).disableAllHooks, true);
  assert.equal(SUGGEST_TIMEOUT_MS, 30_000);
});

/* ---------- suggesting ---------- */

const transcript = (lines: string[]) => { const p = join(dir, 't.jsonl'); writeFileSync(p, lines.join('\n') + '\n'); return p; };
const rec = (over: Partial<HookRecord> = {}): HookRecord => ({ ...run([['SessionStart']]), sessionId: 's1', cwd: '/r/wt', ...over });
const git = () => ({ branch: 'feat/release-notes-openai', worktree: 'release-notes-openai' });

test('nameContext: transcript prompts, the git of the record\'s cwd, the last assistant summary line; the prompt being submitted completes a short transcript', () => {
  const p = transcript([user('write release notes'), assistant('ok')]);
  const r = rec({ transcriptPath: p, lastMessage: 'First line\nsecond', summary: 'Wrote the notes', summaryFor: 'First line\nsecond' });
  const c = nameContext(r, { git }, { prompt: 'now use openai' });
  assert.deepEqual(c, { prompts: ['write release notes', 'now use openai'], branch: 'feat/release-notes-openai', worktree: 'release-notes-openai', assistant: 'Wrote the notes' });
  assert.equal(nameContext(r, { git }, { prompt: 'write release notes' }).prompts.length, 1, 'not twice');
  assert.equal(nameContext(r, { git }, { branch: null }).branch, null, 'a branch given by the caller wins');
  assert.equal(assistantLine({ summary: 'stale', summaryFor: 'older', lastMessage: '\n  Real first line\nx' }), 'Real first line');
  assert.equal(assistantLine({ lastMessage: null }), null);
  assert.deepEqual(nameContext(rec({ transcriptPath: join(dir, 'missing.jsonl') }), { git }).prompts, [], 'an unreadable transcript is no prompt');
});

test('suggestName: one call with the context, the cleaned answer; nothing to describe means no call', async () => {
  const sent: string[] = [];
  const p = transcript([user('write release notes'), user('use openai')]);
  const name = await suggestName(rec({ transcriptPath: p }), { git, run: async (s) => { sent.push(s); return '"Release Notes With OpenAI"\n'; } });
  assert.equal(name, 'Feat - Release Notes With OpenAI');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /1\. write release notes\n2\. use openai/);
  let calls = 0;
  assert.equal(await suggestName(rec({ transcriptPath: null }), { git, run: async () => { calls++; return 'Anything'; } }), null);
  assert.equal(calls, 0, 'nothing to describe: no model call');
  assert.equal(await suggestName(rec({ transcriptPath: p }), { git, run: async () => { throw new Error('boom'); } }), null, 'a failed call is no name');
  assert.equal(await suggestName(rec({ transcriptPath: p }), { git, run: async () => 'line one\nline two that is not a name at all, it is far too long' }), 'Feat - line one', 'first line only');
});

const sess = (n: number, title: string, over: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: title, title, state: 'idle', reason: null, since: T0 - 60_000, ageMs: 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: T0, transcriptPath: null, startedAt: T0 - 3600_000, tab: null,
  sources: { hook: true, proc: true, agent: false }, healed: null, ...over,
});

test('suggestForSession: resolves the session, asks once, stores nothing; says why when it cannot', async () => {
  const p = transcript([user('write release notes')]);
  writeRecord({ ...rec({ transcriptPath: p }), sessionId: 'id-1' });
  const sessions = async () => [sess(1, 'lokki-caisse-27', { id: 'id-1' })];
  const ok = await suggestForSession('id-1', { sessions, git, run: async () => 'Release Notes' });
  assert.deepEqual([ok.code, ok.name], [0, 'Feat - Release Notes']);
  assert.equal(readRecord('id-1')!.pendingName ?? null, null, 'only the user\'s enter stores a name');
  const none = await suggestForSession('id-1', { sessions, git, run: async () => null });
  assert.deepEqual([none.code, none.name], [1, null]);
  assert.match(none.message, /type one/);
  assert.equal((await suggestForSession('nope', { sessions, git, run: async () => 'x' })).code, 1);
  // under node --test the default runner never spawns claude
  assert.equal((await suggestForSession('id-1', { sessions, git })).name, null);
});

test('suggestForSession: no message of the user in the transcript says so instead of blaming the call', async () => {
  const p = transcript([]);
  writeRecord({ ...rec({ transcriptPath: p }), sessionId: 'id-1' });
  let called = false;
  const r = await suggestForSession('id-1', { sessions: async () => [sess(1, 'x', { id: 'id-1' })], git, run: async () => { called = true; return 'X'; } });
  assert.equal(r.code, 1);
  assert.match(r.message, /nothing to name yet/);
  assert.equal(called, false, 'no call for nothing to describe');
});

test('runAutoName: a name a few characters over 32 is kept; a far too long one says why', async () => {
  const job = (prompt: string) => { writeRecord({ ...run([['SessionStart']]), sessionId: 's1', pid: 4242 }); writeJsonAtomic(autoNameJobPath('s1'), { prompt, branch: null }); };
  job('p');
  const r = await runAutoName('s1', { run: async () => 'Claude CLI Multi-Session Workflow', now: T0 });
  assert.deepEqual(r, { ok: true, detail: 'Claude CLI Multi-Session Workflow' }, '33 characters, was refused');
  job('p');
  const bad = await runAutoName('s1', { run: async () => 'x'.repeat(60) });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /too long/);
});

/* ---------- the headless runner: why a call failed, one retry ---------- */

function fakeClaude(script: string): { counter: string; restore: () => void } {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const counter = join(dir, 'count');
  writeFileSync(counter, '');
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncat >/dev/null\necho x >> "' + counter + '"\nn=$(wc -l < "' + counter + '")\n' + script + '\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const old = process.env.PATH;
  process.env.PATH = bin + ':' + old;
  return { counter, restore: () => { process.env.PATH = old; } };
}
const calls = (f: { counter: string }) => readFileSync(f.counter, 'utf8').split('\n').filter(Boolean).length;

test('makeHaikuRunner: a non-zero exit is retried once, then reports the stderr (the harmless Warning line dropped)', async () => {
  const f = fakeClaude('if [ "$n" -lt 2 ]; then echo "Warning: Code Mode" >&2; echo "rate limited" >&2; exit 1; fi; echo "Fix Login"');
  try {
    assert.equal(await makeHaikuRunner(5000)('in'), 'Fix Login\n', 'the 2nd attempt answered');
    assert.equal(calls(f), 2);
    assert.equal(haikuFailure(), null, 'a success clears the reason');
  } finally { f.restore(); }
  const g = fakeClaude('echo "Warning: Code Mode" >&2; echo "boom" >&2; exit 3');
  try {
    assert.equal(await makeHaikuRunner(5000)('in'), null);
    assert.equal(calls(g), 2, 'one retry, not more');
    assert.equal(haikuFailure(), 'exit 3: boom');
  } finally { g.restore(); }
});

test('makeHaikuRunner: a timeout is reported and never retried', async () => {
  const f = fakeClaude('exec sleep 5');
  try {
    assert.equal(await makeHaikuRunner(300)('in'), null);
    assert.equal(calls(f), 1);
    assert.match(haikuFailure() ?? '', /^timeout after/);
  } finally { f.restore(); }
});

/* ---------- the gates ---------- */

const cwdRec = (over: Record<string, unknown> = {}) => ({ nameBy: undefined, pendingName: null, branchTitle: undefined, nameCwd: '/r/main', cwd: '/r/wt', ...over }) as any;

test('wantsLateName: an unnamed or auto-named session whose cwd moved; never a user, Haiku or waiting name; never the same cwd', () => {
  const cfg = { autoName: true as const };
  const f = (over: Record<string, unknown> = {}, title: string | null = null, nameSource: string | null = 'derived') => ({ rec: cwdRec(over), title, nameSource });
  assert.equal(wantsLateName(cfg, f()), true, 'the observed session: derived name, moved into a worktree');
  assert.equal(wantsLateName(cfg, f({ nameCwd: undefined })), true, 'a record from before this check');
  assert.equal(wantsLateName(cfg, f({ nameCwd: '/r/wt' })), false, 'cwd did not move: no git lookup');
  assert.equal(wantsLateName({ autoName: false }, f()), false);
  assert.equal(wantsLateName({ autoName: 'haiku' }, f()), true);
  assert.equal(wantsLateName(cfg, f({ nameBy: 'user' })), false, 'named in the dashboard');
  assert.equal(wantsLateName(cfg, f({ nameBy: 'haiku' })), false, 'named by Haiku');
  assert.equal(wantsLateName(cfg, f({ pendingName: { name: 'x', auto: true, at: T0 } })), false);
  assert.equal(wantsLateName(cfg, f({}, 'My own name', 'user')), false, '/rename');
  assert.equal(wantsLateName(cfg, f({}, null, 'user')), false, 'nameSource user and no title: cannot tell');
  assert.equal(wantsLateName(cfg, f({ branchTitle: 'old-branch' }, '👷 Feat - old-branch', 'user')), true, 'our own branch title (reported as user) follows the branch');
  assert.equal(wantsLateName(cfg, f({}, 'lokki-caisse-27', 'derived')), true, 'Claude\'s derived name is no name');
  assert.equal(wantsLateName(cfg, f({}, 'Some title', null)), false, 'a title and no way to know who set it');
  assert.equal(wantsLateName(cfg, f({}, '📦 Feat - Switchboard upgrades', 'hook')), false, 'the user\'s own name re-prefixed by the phase hook is reported as hook: kept');
});

test('wantsAutoHaiku: from the 2nd prompt, only a session still unnamed, once, never over a user name', () => {
  const cfg = { autoName: true as const, autoNameHaiku: true };
  const f = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ rec: { promptCount: 2, ...over } as any, title: null, nameSource: 'derived', prompt: 'and now the footer', ...extra });
  assert.equal(wantsAutoHaiku(cfg, f()), true);
  assert.equal(wantsAutoHaiku(cfg, f({ promptCount: 1 })), false, 'not before the 2nd prompt');
  assert.equal(wantsAutoHaiku(cfg, f({ promptCount: undefined })), false);
  assert.equal(wantsAutoHaiku({ ...cfg, autoNameHaiku: false }, f()), false, 'switched off');
  assert.equal(wantsAutoHaiku({ autoName: true }, f()), true, 'on by default');
  assert.equal(wantsAutoHaiku({ autoName: false, autoNameHaiku: true }, f()), false, 'autoName false: no automatic naming at all');
  assert.equal(wantsAutoHaiku(cfg, f({ haikuTriedAt: T0 })), false, 'once per session');
  assert.equal(wantsAutoHaiku(cfg, f({ nameBy: 'user' })), false);
  assert.equal(wantsAutoHaiku(cfg, f({ pendingName: { name: 'x', auto: false, at: T0 } })), false);
  assert.equal(wantsAutoHaiku(cfg, f({ branchTitle: 'login' })), false, 'the branch already named it');
  assert.equal(wantsAutoHaiku(cfg, f({}, { nameSource: 'user' })), false, '/rename');
  assert.equal(wantsAutoHaiku(cfg, f({}, { title: 'A name', nameSource: null })), false, 'a title nobody can attribute');
  // observed 2026-11-30: a /rename name the phase hook re-prefixed came back as nameSource 'hook' and Haiku replaced it
  assert.equal(wantsAutoHaiku(cfg, f({}, { title: '📦 Feat - Switchboard upgrades', nameSource: 'hook' })), false, 'a hook-reported name is the user\'s');
  assert.equal(wantsAutoHaiku(cfg, f({}, { title: 'lokki-caisse-27', nameSource: 'derived' })), true, 'Claude\'s derived name is no name');
  assert.equal(wantsAutoHaiku(cfg, f({}, { prompt: '/clear' })), false);
  assert.equal(wantsAutoHaiku(cfg, f({}, { prompt: '/worktree fix the CI' })), true, 'a slash command with arguments is a prompt');
  assert.equal(wantsAutoHaiku(cfg, { ...f(), rec: null }), false);
  assert.equal(DEFAULT_CONFIG.autoNameHaiku, true);
  assert.ok(SETTINGS.some((d) => d.id === 'autoNameHaiku' && d.kind === 'bool' && d.def === true), 'in the settings screen');
});

/* ---------- the hook ---------- */

const gitFs = (branch: string | null, worktree: string | null = null): GitFs => ({ repoRoot: '/r/wt', mainRoot: '/r', worktree, branch, originUrl: 'git@gitlab.com:lokki-app/lokki-caisse.git' });
let clock = T0;
let gitCalls: string[] = [];
let spawned: Array<{ id: string; job: AutoNameJob }> = [];
let where: { worktree: string | null; branch: string | null } = { worktree: null, branch: 'master' };
const deps = (cfg: Record<string, unknown> = {}) => ({
  now: () => (clock += 1000),
  findClaude: () => ({ pid: 4242, tty: 'ttys007' }),
  spawnNotify: () => {},
  spawnAutoName: (id: string, job: AutoNameJob) => { spawned.push({ id, job: { ...job } }); },
  env: {},
  config: { autoName: true as boolean | 'haiku', autoNameHaiku: true, phases: DEFAULT_PHASES, projects: {}, ...cfg },
  phase: { gitFs: () => gitFs(where.branch, where.worktree), readForge: () => null, refresh: () => {} },
  gitInfo: (cwd: string) => { gitCalls.push(cwd); return { ...where, repoRoot: '/r/wt', mainRoot: '/r' }; },
});
const hook = (event: string, extra: Record<string, any> = {}, cfg: Record<string, unknown> = {}) =>
  handleHook(event, JSON.stringify({ session_id: 's1', cwd: '/r/main', transcript_path: '/t.jsonl', hook_event_name: event, ...extra }), { title: true, own: true }, deps(cfg));
const out = (s: string | null) => (s ? JSON.parse(s) : {});
const procFile = () => join(process.env.SWITCHBOARD_CLAUDE_DIR!, 'sessions', '4242.json');
const writeProc = (j: Record<string, unknown>) => { mkdirSync(join(procFile(), '..'), { recursive: true }); writeFileSync(procFile(), JSON.stringify({ sessionId: 's1', ...j })); };
const reset = () => { removeRecord('s1'); clock = T0; gitCalls = []; spawned = []; where = { worktree: null, branch: 'master' }; };

test('hook: a session started on master and moved into a worktree is named at its next prompt (the observed lokki-caisse-27 bug)', () => {
  reset();
  writeProc({ name: 'lokki-caisse-27', nameSource: 'derived' });
  assert.equal(out(hook('SessionStart', { source: 'startup' })).hookSpecificOutput, undefined, 'a trunk gives no name');
  assert.equal(readRecord('s1')!.nameCwd, '/r/main', 'the cwd the (absent) name was read from is remembered');
  assert.equal(readRecord('s1')!.name, null);
  hook('UserPromptSubmit', { prompt: 'first', cwd: '/r/main' });
  assert.deepEqual(gitCalls, ['/r/main'], 'only SessionStart read git: the cwd did not move');
  // EnterWorktree: the next hooks carry the worktree as cwd
  where = { worktree: 'release-notes-openai', branch: 'feat/release-notes-openai' };
  hook('PostToolUse', { tool_name: 'EnterWorktree', cwd: '/r/wt' });
  const o = out(hook('UserPromptSubmit', { prompt: 'second', cwd: '/r/wt' }));
  const em = readRecord('s1')!.phaseEmoji;
  assert.equal(o.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(o.hookSpecificOutput.sessionTitle, /release-notes-openai$/);
  if (em) assert.ok(o.hookSpecificOutput.sessionTitle.startsWith(em + ' '), 'the phase prefix as SessionStart gives it');
  assert.deepEqual(gitCalls, ['/r/main', '/r/wt'], 'one lookup, for the new cwd');
  const r = readRecord('s1')!;
  assert.deepEqual([r.branchTitle, r.nameCwd, r.name], ['release-notes-openai', '/r/wt', o.hookSpecificOutput.sessionTitle]);
  assert.match(out(hook('Stop', { last_assistant_message: 'x', cwd: '/r/wt' })).terminalSequence ?? '', /release-notes-openai/, 'the tab shows it at once');
  // cheap: the same cwd again costs no git lookup and prints no second title
  const calls = gitCalls.length;
  writeProc({ name: r.name, nameSource: 'user' });
  const again = out(hook('UserPromptSubmit', { prompt: 'third', cwd: '/r/wt', session_title: r.name }));
  assert.equal(again.hookSpecificOutput, undefined);
  assert.equal(gitCalls.length, calls, 'git is read again only when the cwd changed');
});

test('hook: the late auto-name never overwrites a name the user chose (/rename, the dashboard) or Haiku gave, and ignores a trunk', () => {
  const scenario = (name: string, setup: () => void, extra: Record<string, any> = {}) => {
    reset();
    writeProc({ name: 'lokki-caisse-27', nameSource: 'derived' });
    hook('SessionStart', { source: 'startup' });
    setup();
    where = { worktree: 'release-notes-openai', branch: 'feat/release-notes-openai' };
    const o = out(hook('UserPromptSubmit', { prompt: 'p', cwd: '/r/wt', ...extra }));
    // (the phase emoji may still be put in front of a name: it is the branch name that must not appear)
    assert.doesNotMatch(o.hookSpecificOutput?.sessionTitle ?? '', /release-notes-openai/, name);
    assert.equal(readRecord('s1')!.branchTitle, undefined, name);
  };
  scenario('/rename', () => writeProc({ name: 'Mine', nameSource: 'user' }), { session_title: 'Mine' });
  scenario('named in the dashboard', () => writeRecord({ ...readRecord('s1')!, nameBy: 'user' }));
  scenario('named by Haiku', () => writeRecord({ ...readRecord('s1')!, nameBy: 'haiku' }));
  reset();
  writeProc({ name: 'lokki-caisse-27', nameSource: 'derived' });
  hook('SessionStart', { source: 'startup' });
  const trunk = out(hook('UserPromptSubmit', { prompt: 'p', cwd: '/r/other' }));
  assert.equal(trunk.hookSpecificOutput, undefined, 'another trunk checkout: still no name');
  assert.equal(readRecord('s1')!.nameCwd, '/r/other');
  reset();
  hook('SessionStart', { source: 'startup' }, { autoName: false });
  where = { worktree: 'wt', branch: 'feat/wt' };
  assert.equal(out(hook('UserPromptSubmit', { prompt: 'p', cwd: '/r/wt' }, { autoName: false })).hookSpecificOutput, undefined, 'autoName false');
});

test('hook: a still unnamed session gets one background Haiku job on its 2nd prompt, never a second, never a user-named one', () => {
  reset();
  writeProc({ name: 'lokki-caisse-27', nameSource: 'derived' });
  hook('SessionStart', { source: 'startup' });
  hook('UserPromptSubmit', { prompt: 'first prompt' });
  assert.equal(spawned.length, 0, 'not on the 1st');
  hook('UserPromptSubmit', { prompt: '/clear' });
  assert.equal(spawned.length, 0, 'a bare slash command is not a prompt');
  hook('UserPromptSubmit', { prompt: 'second prompt' });
  assert.deepEqual(spawned, [{ id: 's1', job: { prompt: 'second prompt', branch: 'master', rich: true } }]);
  assert.ok(readRecord('s1')!.haikuTriedAt);
  assert.equal(readRecord('s1')!.promptCount, 2);
  hook('UserPromptSubmit', { prompt: 'third prompt' });
  assert.equal(spawned.length, 1, 'once per session');
  // off, or a user-chosen name
  reset();
  hook('SessionStart', { source: 'startup' }, { autoNameHaiku: false });
  hook('UserPromptSubmit', { prompt: 'a' }, { autoNameHaiku: false });
  hook('UserPromptSubmit', { prompt: 'b' }, { autoNameHaiku: false });
  assert.equal(spawned.length, 0, 'autoNameHaiku false');
  reset();
  writeProc({ name: 'Mine', nameSource: 'user' });
  hook('SessionStart', { source: 'resume', session_title: 'Mine' });
  hook('UserPromptSubmit', { prompt: 'a', session_title: 'Mine' });
  hook('UserPromptSubmit', { prompt: 'b', session_title: 'Mine' });
  assert.equal(spawned.length, 0, '/rename');
});

test('runAutoName (rich job): Haiku sees the transcript\'s first prompts, the answer is an automatic pending name; a /rename meanwhile wins', async () => {
  const p = transcript([user('write release notes'), assistant('ok'), user('use openai')]);
  writeRecord({ ...rec({ transcriptPath: p, pid: 4242 }), sessionId: 's1' });
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'use openai', branch: 'master', rich: true });
  const sent: string[] = [];
  const r = await runAutoName('s1', { run: async (s) => { sent.push(s); return 'Release Notes With OpenAI'; }, now: T0 });
  assert.deepEqual(r, { ok: true, detail: 'Feat - Release Notes With OpenAI' });
  assert.match(sent[0], /1\. write release notes\n2\. use openai/);
  assert.doesNotMatch(sent[0], /branch is/, 'master is no information');
  assert.deepEqual(readRecord('s1')!.pendingName, { name: 'Feat - Release Notes With OpenAI', auto: true, at: T0 });
  // meanwhile /rename
  writeRecord({ ...rec({ transcriptPath: p, pid: 4242 }), sessionId: 's1' });
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'use openai', branch: null, rich: true });
  writeProc({ name: 'Mine', nameSource: 'user' });
  assert.equal((await runAutoName('s1', { run: async () => 'Release Notes' })).ok, false);
  assert.equal(readRecord('s1')!.pendingName ?? null, null);
});

/* ---------- the dashboard ---------- */

const row = (s: Session): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: T0 }), ci: null });
const ch = (c: string): Key => ({ t: 'char', ch: c });

test('dashboard: Tab in the rename prompt asks for a suggestion (the prompt waits), the answer fills it, enter accepts as usual', () => {
  const rows = [row(sess(1, 'lokki-caisse-27'))];
  const ui0 = ensureSelection(initialUi(), rows, 0);
  const open = reduceDash(ui0, ch('n'), rows, T0);
  assert.equal(open.ui.prompt?.busy, undefined);
  const asked = reduceDash(open.ui, { t: 'tab' }, rows, T0);
  assert.deepEqual(asked.action, { t: 'suggest-name', id: 'id-1' });
  assert.deepEqual(asked.ui.prompt, { kind: 'rename', id: 'id-1', label: 'rename', buf: '', busy: true });
  assert.equal(asked.ui.tab, ui0.tab, 'tab did not switch tabs');
  assert.equal(reduceDash(asked.ui, { t: 'tab' }, rows, T0).action, null, 'one call at a time');
  assert.match(reduceDash(asked.ui, { t: 'enter' }, rows, T0).ui.flash ?? '', /asking haiku/, 'enter while it thinks submits nothing');
  assert.equal(reduceDash(asked.ui, { t: 'enter' }, rows, T0).action, null);
  const filled = applySuggestion(asked.ui, 'id-1', 'Release Notes With OpenAI');
  assert.deepEqual(filled.prompt, { kind: 'rename', id: 'id-1', label: 'rename', buf: 'Release Notes With OpenAI', busy: false });
  const done = reduceDash(filled, { t: 'enter' }, rows, T0);
  assert.deepEqual(done.action, { t: 'rename', id: 'id-1', name: 'Release Notes With OpenAI' });
  // no answer: the prompt stays, empty, with the reason
  const none = applySuggestion(asked.ui, 'id-1', null, 'haiku gave no usable name');
  assert.deepEqual([none.prompt?.busy, none.prompt?.buf, none.flash], [false, '', 'haiku gave no usable name']);
  // the answer is dropped when the user typed, cancelled, or the prompt is another session's
  const typed = reduceDash(asked.ui, ch('M'), rows, T0).ui;
  assert.deepEqual([typed.prompt?.buf, typed.prompt?.busy], ['M', undefined]);
  assert.equal(applySuggestion(typed, 'id-1', 'Late Answer'), typed);
  assert.equal(applySuggestion(reduceDash(asked.ui, { t: 'esc' }, rows, T0).ui, 'id-1', 'Late Answer').prompt, null);
  assert.equal(applySuggestion(asked.ui, 'id-2', 'Other'), asked.ui);
  // other prompts ignore tab
  const reply: UiState = { ...ui0, prompt: { kind: 'link', id: 'id-1', label: 'link MR !', buf: '' } };
  assert.equal(reduceDash(reply, { t: 'tab' }, rows, T0).action, null);
});

test('dashboard: "suggest a name (haiku)" is in the ? menu and the ACTIONS panel, and goes straight to a waiting prompt', () => {
  const rows = [row(sess(1, 'lokki-caisse-27'))];
  const ui0 = ensureSelection(initialUi(), rows, 0);
  const e = menuEntries(ui0, toCtx(rows)).find((m) => m.cmd === 'suggest');
  assert.ok(e && /^suggest a name \(haiku\)/.test(e.label));
  assert.ok(panelEntries(ui0, toCtx(rows)).some((p) => p.value === 'cmd:suggest' && p.short === 'suggest name (haiku)' && p.group === 'Session'));
  let ui: UiState = reduceDash(ui0, ch('?'), rows, T0).ui;
  for (const c of 'suggest') ui = reduceDash(ui, ch(c), rows, T0).ui;
  const r = reduceDash(ui, { t: 'enter' }, rows, T0);
  assert.deepEqual(r.action, { t: 'suggest-name', id: 'id-1' });
  assert.deepEqual(r.ui.prompt, { kind: 'rename', id: 'id-1', label: 'rename', buf: '', busy: true });
  assert.ok(!panelEntries({ ...ui0, tab: 'gitlab' }, toCtx(rows)).some((p) => p.value === 'cmd:suggest'), 'a session action: not offered on a GitLab line');
});
