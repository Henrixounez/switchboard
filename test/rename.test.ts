import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_PHASES } from '../src/config.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { dropWord, ensureSelection, initialUi, menuEntries, parseKeys, reduceDash, toCtx, type Key, type UiState } from '../src/dash/keys.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { handleHook } from '../src/hooks/handle.ts';
import { installStateFile } from '../src/install/settings.ts';
import type { GitFs } from '../src/project/gitfs.ts';
import { reconcile, type Snapshot } from '../src/reconcile.ts';
import {
  AUTO_NAME_MAX, PROMPT_CLIP, autoNameInput, autoNameJobPath, cleanAutoName, cleanUserName, consumePending, isBranchTitle, renamePrefill, setPendingName, wantsHaikuName,
  type NameFacts,
} from '../src/rename.ts';
import { renameEnded, renameSession, runAutoName } from '../src/rename-run.ts';
import { titleFromTail } from '../src/history/restore.ts';
import { RESUME_PREFIX } from '../src/dash/view.ts';
import { readFileSync } from 'node:fs';
import type { HookRecord, Session } from '../src/state/model.ts';
import { readRecord, writeJsonAtomic, writeRecord } from '../src/state/store.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => {
  dir = tempDir('sb-rename-');
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  process.env.SWITCHBOARD_CLAUDE_DIR = join(dir, 'claude');
  process.env.SWITCHBOARD_CONFIG_DIR = join(dir, 'config');
  process.env.SWITCHBOARD_NO_SPAWN = '1';
});
afterEach(() => {
  cleanup(dir);
  for (const k of ['SWITCHBOARD_STATE_DIR', 'SWITCHBOARD_CLAUDE_DIR', 'SWITCHBOARD_CONFIG_DIR', 'SWITCHBOARD_NO_SPAWN']) delete process.env[k];
});

/* ---------- pure: user name, Haiku answer, prompt ---------- */

test('cleanUserName: one line, no control characters, no leading emoji (the phase emoji goes in front), capped', () => {
  assert.equal(cleanUserName('  Reprise   occasion \n'), 'Reprise occasion');
  assert.equal(cleanUserName('👷 Feat - login'), 'Feat - login', 'the phase emoji is the hook\'s to add');
  assert.equal(cleanUserName('a\x1b[31mb\x07'), 'a [31mb', 'no escape sequence reaches a tab title');
  assert.equal(cleanUserName('   '), null);
  assert.equal(cleanUserName('🔍'), null);
  assert.equal(cleanUserName('x'.repeat(100))!.length, 60);
  assert.equal(renamePrefill('🔍 Feat - Multi-agent'), 'Feat - Multi-agent');
  assert.equal(renamePrefill('lokki-caisse'), 'lokki-caisse');
});

test('cleanAutoName: single line, no emoji, no quotes or punctuation at the ends, never truncated', () => {
  const ok: Array<[string, string]> = [
    ['Fix Login Redirect', 'Fix Login Redirect'],
    ['"Fix Login Redirect"\n', 'Fix Login Redirect'],
    ["'Fix Login Redirect'.", 'Fix Login Redirect'],
    ['**Fix Login Redirect**', 'Fix Login Redirect'],
    ['Name: Fix Login Redirect', 'Fix Login Redirect'],
    ['🐛 Fix Login Redirect', 'Fix Login Redirect'],
    ['“Fix Login Redirect!”', 'Fix Login Redirect'],
    ['  Fix   Login\tRedirect  ', 'Fix Login Redirect'],
    ["Don't Panic Flow", "Don't Panic Flow"],
    ['x'.repeat(AUTO_NAME_MAX), 'x'.repeat(AUTO_NAME_MAX)],
  ];
  for (const [raw, want] of ok) assert.equal(cleanAutoName(raw), want, JSON.stringify(raw));
  for (const raw of ['', '   \n', '""', '🐛', '!!!', 'x'.repeat(AUTO_NAME_MAX + 1), 'Fix Login\nRedirect', 'Here is a name:\nFix Login Redirect']) assert.equal(cleanAutoName(raw), null, JSON.stringify(raw));
  assert.equal(cleanAutoName(null), null);
  assert.equal(cleanAutoName('Fix Login\x1b[31m Redirect'), 'Fix Login [31m Redirect', 'a control character becomes a space, it never survives');
});

test('autoNameInput: the first prompt clipped to 1500 characters between markers, the branch only when it says something', () => {
  const long = 'é'.repeat(PROMPT_CLIP + 500);
  const input = autoNameInput(long, 'feat/login-redirect');
  assert.equal([...input.slice(input.indexOf('<<<MESSAGE\n') + 11, input.indexOf('\nMESSAGE>>>'))].length, PROMPT_CLIP);
  assert.match(input, /The git branch is: feat\/login-redirect/);
  assert.match(input, /2 to 4 words, Title Case, at most 32 characters, no emoji, no quotes/);
  for (const b of [null, 'master', 'main', 'HEAD@abc123']) assert.doesNotMatch(autoNameInput('hello', b), /git branch/, String(b));
  assert.match(autoNameInput('  fix the bug  ', null), /<<<MESSAGE\nfix the bug\nMESSAGE>>>/);
});

/* ---------- pure: eligibility ---------- */

const rec = (over: Partial<NameFacts['rec'] & object> = {}): NameFacts['rec'] => ({ branchTitle: 'login-redirect', ...over });
const facts = (over: Partial<NameFacts> = {}): NameFacts => ({ rec: rec(), title: null, nameSource: null, prompt: 'fix the login redirect', ...over });
const HAIKU = { autoName: 'haiku' as const };

test('wantsHaikuName: only with autoName "haiku", once, and never over a name the user chose', () => {
  assert.equal(wantsHaikuName(HAIKU, facts()), true, 'unnamed session, first prompt');
  assert.equal(wantsHaikuName(HAIKU, facts({ title: '🔍 Feat - login-redirect' })), true, 'the name SessionStart gave from the branch, with phase emoji and type label');
  assert.equal(wantsHaikuName(HAIKU, facts({ title: 'login-redirect', nameSource: 'user' })), true, 'a hook title may be reported as nameSource user: the title tells it from a real /rename');
  for (const autoName of [true, false] as const) assert.equal(wantsHaikuName({ autoName }, facts()), false, 'autoName ' + autoName);
  assert.equal(wantsHaikuName(HAIKU, facts({ rec: rec({ haikuTriedAt: T0 }) })), false, 'one attempt per session');
  assert.equal(wantsHaikuName(HAIKU, facts({ title: 'My own name' })), false, 'a title that is not the branch one: /rename');
  assert.equal(wantsHaikuName(HAIKU, facts({ title: '🚀 My own name', nameSource: 'user' })), false);
  assert.equal(wantsHaikuName(HAIKU, facts({ nameSource: 'user' })), false, 'no title but nameSource user');
  assert.equal(wantsHaikuName(HAIKU, facts({ rec: rec({ nameBy: 'user' }) })), false, 'named in the dashboard');
  assert.equal(wantsHaikuName(HAIKU, facts({ rec: rec({ pendingName: { name: 'x', auto: false, at: T0 } }) })), false, 'a name is already waiting');
  assert.equal(wantsHaikuName(HAIKU, facts({ rec: null })), false);
  assert.equal(wantsHaikuName(HAIKU, facts({ prompt: '   ' })), false);
  assert.equal(wantsHaikuName(HAIKU, facts({ prompt: null })), false);
  assert.equal(wantsHaikuName(HAIKU, facts({ prompt: '/clear' })), false, 'a slash command describes nothing');
  assert.equal(wantsHaikuName(HAIKU, facts({ title: 'login-redirect', rec: rec({ branchTitle: undefined }) })), false, 'no branch title on record: cannot tell, so leave it');
  assert.equal(isBranchTitle('👷 Feat - login-redirect', 'login-redirect'), true);
  assert.equal(isBranchTitle('login-redirect v2', 'login-redirect'), false);
});

/* ---------- pure: the pending name in the hook output ---------- */

test('consumePending: the phase emoji goes in front, the entry is cleared, the name is remembered as the user\'s or Haiku\'s', () => {
  const base: HookRecord = { ...run([['SessionStart']]), phaseEmoji: '👷', phaseData: { edits: true, sticky: null, override: { emoji: '🚀', since: 1 } } };
  assert.equal(consumePending(base, true), null);
  const user = consumePending({ ...base, pendingName: { name: 'Reprise occasion', auto: false, at: T0 } }, true)!;
  assert.equal(user.title, '👷 Reprise occasion');
  assert.deepEqual([user.rec.pendingName, user.rec.nameBy, user.rec.name, user.rec.phaseData!.applied, user.rec.phaseData!.override], [null, 'user', '👷 Reprise occasion', '👷', null]);
  const auto = consumePending({ ...base, pendingName: { name: 'Fix Login', auto: true, at: T0 } }, true)!;
  assert.equal(auto.rec.nameBy, 'haiku');
  assert.equal(consumePending({ ...base, pendingName: { name: 'Fix Login', auto: true, at: T0 } }, false)!.title, 'Fix Login', 'phases off: no emoji');
  assert.equal(consumePending({ ...base, phaseEmoji: undefined, pendingName: { name: 'Fix Login', auto: true, at: T0 } }, true)!.title, 'Fix Login', 'no phase on the record');
});

/* ---------- the pending store ---------- */

test('setPendingName: a user name wins and marks the session; an automatic one never replaces a user name', () => {
  writeRecord({ ...run([['SessionStart']]), sessionId: 's1' });
  assert.equal(setPendingName('s1', 'Fix Login', true, T0).stored, true);
  assert.deepEqual(readRecord('s1')!.pendingName, { name: 'Fix Login', auto: true, at: T0 });
  assert.equal(readRecord('s1')!.nameBy, undefined, 'an automatic name does not mark the session');
  assert.equal(setPendingName('s1', 'Mine', false, T0 + 1).stored, true, 'the user replaces the automatic one');
  assert.deepEqual([readRecord('s1')!.pendingName!.name, readRecord('s1')!.nameBy], ['Mine', 'user']);
  assert.equal(setPendingName('s1', 'Fix Login', true, T0 + 2).stored, false);
  assert.equal(readRecord('s1')!.pendingName!.name, 'Mine');
  assert.equal(setPendingName('nope', 'x', false, T0).stored, false, 'no record, nothing to name');
});

/* ---------- the hook ---------- */

const payload = (extra: Record<string, any> = {}) => JSON.stringify({ session_id: 's1', cwd: '/r/wt', transcript_path: '/t.jsonl', hook_event_name: 'UserPromptSubmit', ...extra });
const gitFs = (branch: string | null, worktree: string | null = null): GitFs => ({ repoRoot: '/r/wt', mainRoot: '/r', worktree, branch, originUrl: 'git@gitlab.com:lokki-app/lokki-caisse.git' });
let clock = T0;
const spawned: Array<{ id: string; job: { prompt: string; branch: string | null } }> = [];
const deps = (autoName: boolean | 'haiku', over: Record<string, any> = {}) => ({
  now: () => (clock += 1000),
  findClaude: () => ({ pid: 4242, tty: 'ttys007' }),
  spawnNotify: () => {},
  spawnAutoName: (id: string, job: { prompt: string; branch: string | null }) => { spawned.push({ id, job: { ...job } }); },
  env: {},
  config: { autoName, phases: DEFAULT_PHASES, projects: {} },
  phase: { gitFs: () => gitFs('feat/login-redirect', 'login-redirect'), readForge: () => null, refresh: () => {} },
  gitInfo: () => ({ worktree: 'login-redirect', branch: 'feat/login-redirect' }),
  ...over,
});
const own = { title: true, own: true };
const hook = (event: string, extra: Record<string, any> = {}, autoName: boolean | 'haiku' = true, opts = own, over: Record<string, any> = {}) =>
  handleHook(event, payload({ hook_event_name: event, ...extra }), opts, deps(autoName, over));
const out = (s: string | null) => (s ? JSON.parse(s) : {});
const procFile = () => join(process.env.SWITCHBOARD_CLAUDE_DIR!, 'sessions', '4242.json');
const writeProc = (j: Record<string, unknown>) => { mkdirSync(join(procFile(), '..'), { recursive: true }); writeFileSync(procFile(), JSON.stringify({ sessionId: 's1', ...j })); };

test('hook: a name set from the dashboard shows at once and the next UserPromptSubmit hands it to Claude Code, then clears it', () => {
  hook('SessionStart', { source: 'startup' }, false);
  hook('UserPromptSubmit', { prompt: 'go', session_title: '🔍 Feat - login-redirect' }, false);
  const em = readRecord('s1')!.phaseEmoji!;
  assert.ok(em);
  setPendingName('s1', 'Reprise occasion', false, T0);
  const tab = out(hook('Stop', { last_assistant_message: 'done' }, false));
  assert.match(tab.terminalSequence, /Reprise occasion/, 'the tab shows the pending name before Claude Code has it');
  assert.ok(readRecord('s1')!.pendingName, 'only a prompt consumes it');
  const asyncPrompt = hook('UserPromptSubmit', { prompt: 'x', session_title: '🔍 Feat - login-redirect' }, false, { title: false, own: false });
  assert.equal(asyncPrompt, null, 'an async hook cannot print JSON');
  assert.ok(readRecord('s1')!.pendingName, 'and does not consume it');
  const o = out(hook('UserPromptSubmit', { prompt: 'again', session_title: '🔍 Feat - login-redirect' }, false));
  assert.deepEqual(o.hookSpecificOutput, { hookEventName: 'UserPromptSubmit', sessionTitle: em + ' Reprise occasion' });
  const r = readRecord('s1')!;
  assert.deepEqual([r.pendingName, r.nameBy, r.name], [null, 'user', em + ' Reprise occasion']);
  const next = out(hook('UserPromptSubmit', { prompt: 'once more', session_title: em + ' Reprise occasion' }, false));
  assert.equal(next.hookSpecificOutput, undefined, 'handed over once');
});

test('hook: a name chosen in the dashboard is never overwritten by the SessionStart auto-name', () => {
  hook('SessionStart', { source: 'startup' }, true);
  setPendingName('s1', 'Mine', false, T0);
  assert.equal(readRecord('s1')!.branchTitle, 'login-redirect', 'SessionStart remembers the branch name it gave');
  const again = out(hook('SessionStart', { source: 'resume' }, true));
  assert.equal(again.hookSpecificOutput, undefined);
});

test('hook: autoName "haiku" starts one background job on the first eligible prompt, never a second', () => {
  spawned.length = 0;
  hook('SessionStart', { source: 'startup' }, 'haiku');
  assert.equal(readRecord('s1')!.branchTitle, 'login-redirect');
  const first = hook('UserPromptSubmit', { prompt: 'fix the login redirect loop', session_title: '🔍 Feat - login-redirect' }, 'haiku');
  assert.ok(first, 'the hook still answers');
  assert.deepEqual(spawned, [{ id: 's1', job: { prompt: 'fix the login redirect loop', branch: 'feat/login-redirect' } }]);
  assert.ok(readRecord('s1')!.haikuTriedAt, 'the attempt is recorded');
  hook('UserPromptSubmit', { prompt: 'and another thing', session_title: '🔍 Feat - login-redirect' }, 'haiku');
  assert.equal(spawned.length, 1, 'one attempt per session, even though nothing came back');
});

test('hook: no Haiku job for autoName true or false, an async hook, a user name, a /rename, or a slash command', () => {
  const case1 = (name: string, setup: () => void, autoName: boolean | 'haiku', extra: Record<string, any>, opts = own) => {
    spawned.length = 0;
    hook('SessionStart', { source: 'startup' }, autoName);
    setup();
    hook('UserPromptSubmit', { prompt: 'fix the login redirect loop', session_title: '🔍 Feat - login-redirect', ...extra }, autoName, opts);
    assert.equal(spawned.length, 0, name);
  };
  case1('autoName true', () => {}, true, {});
  case1('autoName false', () => {}, false, {});
  case1('async hook: nobody could hand the name over', () => {}, 'haiku', {}, { title: false, own: false });
  case1('named in the dashboard', () => { setPendingName('s1', 'Mine', false, T0); }, 'haiku', {});
  case1('named with /rename', () => {}, 'haiku', { session_title: '🚀 My own name' });
  case1('slash command', () => {}, 'haiku', { prompt: '/clear' });
  case1('nameSource user on an unnamed session', () => { writeProc({ nameSource: 'user' }); }, 'haiku', { session_title: undefined });
});

/* ---------- the detached job ---------- */

test('runAutoName: Haiku answer sanitised and stored as an automatic pending name; the prompt file is consumed', async () => {
  writeRecord({ ...run([['SessionStart']]), sessionId: 's1', pid: 4242, tty: 'ttys007', branchTitle: 'login-redirect' });
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'fix the login redirect loop', branch: 'feat/login-redirect' });
  const sent: string[] = [];
  const r = await runAutoName('s1', { run: async (stdin) => { sent.push(stdin); return '"Fix Login Redirect Loop"\n'; }, now: T0 });
  assert.deepEqual(r, { ok: true, detail: 'Fix Login Redirect Loop' });
  assert.match(sent[0], /fix the login redirect loop/);
  assert.match(sent[0], /feat\/login-redirect/);
  assert.deepEqual(readRecord('s1')!.pendingName, { name: 'Fix Login Redirect Loop', auto: true, at: T0 });
  assert.equal((await runAutoName('s1', { run: async () => 'x' })).ok, false, 'the job file is gone: nothing to do twice');
});

test('runAutoName: an unusable answer, a user name set meanwhile, or a /rename meanwhile store nothing', async () => {
  const start = () => { writeRecord({ ...run([['SessionStart']]), sessionId: 's1', pid: 4242, branchTitle: 'login-redirect' }); writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'p', branch: null }); };
  start();
  assert.equal((await runAutoName('s1', { run: async () => 'I am sorry,\nI cannot do that' })).ok, false);
  assert.equal(readRecord('s1')!.pendingName ?? null, null);
  start();
  assert.equal((await runAutoName('s1', { run: async () => null })).ok, false, 'the call failed');
  start();
  setPendingName('s1', 'Mine', false, T0);
  const blocked = await runAutoName('s1', { run: async () => 'Fix Login' });
  assert.equal(blocked.ok, false);
  assert.equal(readRecord('s1')!.pendingName!.name, 'Mine');
  writeRecord({ ...run([['SessionStart']]), sessionId: 's1', pid: 4242, branchTitle: 'login-redirect' });
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'p', branch: null });
  writeProc({ nameSource: 'user', name: '🚀 My own name' });
  assert.equal((await runAutoName('s1', { run: async () => 'Fix Login' })).ok, false, '/rename while Haiku was thinking');
  assert.equal(readRecord('s1')!.pendingName ?? null, null);
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'p', branch: null });
  writeProc({ nameSource: 'user', name: '👷 Feat - login-redirect' });
  assert.equal((await runAutoName('s1', { run: async () => 'Fix Login' })).ok, true, 'our own branch title, reported as nameSource user, is still ours to replace');
});

test('runAutoName: without an injected runner nothing real is spawned under node --test', async () => {
  writeRecord({ ...run([['SessionStart']]), sessionId: 's1' });
  writeJsonAtomic(autoNameJobPath('s1'), { prompt: 'p', branch: null });
  const r = await runAutoName('s1');
  assert.deepEqual([r.ok, readRecord('s1')!.pendingName ?? null], [false, null]);
});

/* ---------- the dashboard ---------- */

const sess = (n: number, title: string, over: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: title, title, state: 'idle', reason: null, since: T0 - 60_000, ageMs: 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: T0, transcriptPath: null, startedAt: T0 - 3600_000, tab: null,
  sources: { hook: true, proc: true, agent: false }, healed: null, ...over,
});
const row = (s: Session): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: T0 }), ci: null });
const ch = (c: string): Key => ({ t: 'char', ch: c });

test('dashboard: n opens a one-line prompt prefilled with the name without its phase emoji; enter renames, esc cancels', () => {
  const rows = [row(sess(1, '🔍 Feat - Multi-agent')), row(sess(2, 'beta'))];
  const ui0 = ensureSelection(initialUi(), rows, 0);
  let r = reduceDash(ui0, ch('n'), rows, T0);
  assert.deepEqual(r.ui.prompt, { kind: 'rename', id: 'id-1', label: 'rename', buf: 'Feat - Multi-agent' });
  assert.equal(r.action, null);
  for (let i = 0; i < 5; i++) r = reduceDash(r.ui, { t: 'backspace' }, rows, T0);
  for (const c of 'agents') r = reduceDash(r.ui, ch(c), rows, T0);
  assert.equal(r.ui.prompt!.buf, 'Feat - Multi-agents');
  const done = reduceDash(r.ui, { t: 'enter' }, rows, T0);
  assert.deepEqual(done.action, { t: 'rename', id: 'id-1', name: 'Feat - Multi-agents' });
  assert.equal(done.ui.prompt, null);
  assert.equal(reduceDash(r.ui, { t: 'esc' }, rows, T0).action, null);
  assert.equal(reduceDash(reduceDash(r.ui, { t: 'esc' }, rows, T0).ui, ch('q'), rows, T0).action?.t, 'quit', 'esc closed the prompt, it did not quit');
  assert.equal(reduceDash(r.ui, ch('q'), rows, T0).action, null, 'while the prompt is open q is text');
});

test('dashboard: rename is in the ? menu with its key, refuses on a GitLab line and with no session', () => {
  const rows = [row(sess(1, 'alpha'))];
  const ui0 = ensureSelection(initialUi(), rows, 0);
  const e = menuEntries(ui0, toCtx(rows)).find((m) => m.cmd === 'rename')!;
  assert.deepEqual([e.key, /^rename…/.test(e.label)], ['n', true]);
  let ui: UiState = reduceDash(ui0, ch('?'), rows, T0).ui;
  for (const c of 'rename') ui = reduceDash(ui, ch(c), rows, T0).ui;
  const run1 = reduceDash(ui, { t: 'enter' }, rows, T0);
  assert.equal(run1.ui.prompt?.kind, 'rename');
  assert.match(reduceDash({ ...ui0, tab: 'gitlab' }, ch('n'), rows, T0).ui.flash ?? '', /sessions only/);
  assert.match(reduceDash(initialUi(), ch('n'), [], T0).ui.flash ?? '', /no session/);
});

test('renameSession: stores the user\'s name, retitles the tab at once when we own the title, flashes the promise; an empty name changes nothing', async () => {
  writeRecord({ ...run([['SessionStart']]), sessionId: 'id-1', pid: 101, tty: 'ttys001', phaseEmoji: '👷' });
  const set: Array<[string, string]> = [];
  const adapter: any = { setTitle: async (tty: string, t: string) => { set.push([tty, t]); return true; } };
  const sessions = async () => [sess(1, 'alpha', { id: 'id-1' })];
  const bad = await renameSession('id-1', '  🔍  ', { adapter, sessions, now: T0 });
  assert.deepEqual([bad.code, set.length, readRecord('id-1')!.pendingName ?? null], [2, 0, null]);
  const ok = await renameSession('id-1', 'Reprise occasion', { adapter, sessions, now: T0 });
  assert.deepEqual([ok.code, ok.message], [0, 'renamed — Claude Code picks it up on your next prompt']);
  assert.deepEqual(readRecord('id-1')!.pendingName, { name: 'Reprise occasion', auto: false, at: T0 });
  assert.equal(readRecord('id-1')!.nameBy, 'user');
  assert.equal(set.length, 0, 'Claude Code owns the tab title unless the installer took it over');
  mkdirSync(process.env.SWITCHBOARD_STATE_DIR!, { recursive: true });
  writeFileSync(installStateFile(), JSON.stringify({ settings: { '/x/settings.json': { ownTitle: true } }, statuslines: [] }));
  await renameSession('id-1', 'Second name', { adapter, sessions, now: T0 });
  assert.deepEqual(set, [['ttys001', '👷 Second name']], 'switchboard owns the tab title: it changes now, with the phase emoji');
  assert.equal((await renameSession('nope', 'x', { adapter, sessions, now: T0 })).code, 1);
});

test('reconcile: the dashboard shows the pending name at once', () => {
  const hook: HookRecord = { ...run([['UserPromptSubmit'], ['Stop', {}]]), name: '🔍 Feat - old', pendingName: { name: 'New name', auto: false, at: T0 } };
  const snap: Snapshot = { now: hook.lastEventAt + 1000, hooks: [hook], procs: [], agents: [], alivePids: new Set(), deadPids: new Set(), ttyByPid: new Map(), transcriptMtimes: new Map(), tabs: [] };
  assert.equal(reconcile(snap)[0].title, 'New name');
});


test('Option+Backspace (ESC DEL) and Ctrl-W delete a word in the rename prompt instead of closing it', () => {
  assert.deepEqual(parseKeys('\x1b\x7f'), [{ t: 'wordback' }]);
  assert.deepEqual(parseKeys('\x17'), [{ t: 'wordback' }]);
  assert.deepEqual(parseKeys('a\x1b\x7fb\x1b'), [{ t: 'char', ch: 'a' }, { t: 'wordback' }, { t: 'char', ch: 'b' }, { t: 'esc' }], 'a lone Esc is still Esc');
  assert.deepEqual([dropWord('Feat - Multi agent'), dropWord('Feat - Multi agent  '), dropWord('one'), dropWord('')], ['Feat - Multi ', 'Feat - Multi ', '', '']);
  const rows = [row(sess(1, '🔍 Feat - Multi agent'))];
  let r = reduceDash(ensureSelection(initialUi(), rows, 0), ch('n'), rows, T0);
  for (const k of parseKeys('\x1b\x7f')) r = reduceDash(r.ui, k, rows, T0);
  assert.equal(r.ui.prompt?.buf, 'Feat - Multi ', 'the prompt stays open, minus the last word');
  for (const k of parseKeys('\x1b\x7f\x1b\x7f\x1b\x7f\x1b\x7f')) r = reduceDash(r.ui, k, rows, T0);
  assert.equal(r.ui.prompt?.buf, '');
  // the filter and the ? menu take it too
  let f = reduceDash(initialUi(), ch('/'), rows, T0);
  for (const c of 'abc def') f = reduceDash(f.ui, ch(c), rows, T0);
  f = reduceDash(f.ui, { t: 'wordback' }, rows, T0);
  assert.deepEqual(f.ui.filter, { q: 'abc ', editing: true });
});

test('a TO RESUME row renames: n opens the prompt on its id, enter returns the rename action; the ? menu lists it', () => {
  const rows = [row(sess(1, 'alive'))];
  const entry: any = { id: 'ended-1', cwd: '/w/x', title: '🔍 Feat - Old name', phase: '🔍', dismissed: false, transcriptPath: '/t.jsonl', mrs: [], mr: null, signals: [] };
  const ctx = { ...toCtx(rows), resume: [entry] };
  const ui0: UiState = { ...initialUi(), selectedId: RESUME_PREFIX + 'ended-1' };
  const open = reduceDash(ui0, ch('n'), ctx, T0);
  assert.deepEqual(open.ui.prompt, { kind: 'rename', id: 'ended-1', label: 'rename', buf: 'Feat - Old name' });
  const done = reduceDash(reduceDash(open.ui, { t: 'wordback' }, ctx, T0).ui, { t: 'enter' }, ctx, T0);
  assert.deepEqual(done.action, { t: 'rename', id: 'ended-1', name: 'Feat - Old ' });
  assert.ok(menuEntries(ui0, ctx).some((m) => m.cmd === 'rename'));
  assert.deepEqual(reduceDash(ui0, ch('e'), ctx, T0).action, null, 'sanity: other session keys unchanged');
});

test('renameEnded: appends a custom-title line (phase emoji kept) that every transcript reader takes as the latest name; no transcript, nothing written', () => {
  const p = join(dir, 'ended.jsonl');
  writeFileSync(p, '{"type":"user","message":{"content":"hi"}}\n{"type":"custom-title","customTitle":"old","sessionId":"ended-1"}');
  const ok = renameEnded({ id: 'ended-1', phase: '🔍', transcriptPath: p }, '  Clean   release notes ');
  assert.equal(ok.code, 0);
  const lines = readFileSync(p, 'utf8').split('\n');
  assert.equal(lines.length, 4, 'the cut last line got its newline first');
  assert.deepEqual(JSON.parse(lines[2]), { type: 'custom-title', customTitle: '🔍 Clean release notes', sessionId: 'ended-1' });
  assert.equal(titleFromTail(p), '🔍 Clean release notes');
  assert.equal(renameEnded({ id: 'ended-1', phase: null, transcriptPath: p }, '🔍 ').code, 2);
  assert.equal(readFileSync(p, 'utf8').split('\n').length, 4, 'an empty name writes nothing');
  assert.equal(renameEnded({ id: 'x', phase: null, transcriptPath: null }, 'name').code, 1);
  assert.equal(renameEnded({ id: 'x', phase: null, transcriptPath: join(dir, 'missing.jsonl') }, 'name').code, 1);
});
