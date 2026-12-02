import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveConfig } from '../src/config.ts';
import { afterLook } from '../src/focus.ts';
import { handleHook } from '../src/hooks/handle.ts';
import { appDir, bakedNodePaths, defaultSelfUpdateDeps, ensureLauncher, isOurLauncher, launcherNode, launcherPath, launcherText, looksLikeApp, parseRsyncChanges, selfUpdate, type SelfUpdateDeps } from '../src/install/app.ts';
import { artifacts } from '../src/install/artifacts.ts';
import { artifactModules, runInstall, runUninstall } from '../src/install/commands.ts';
import { accessibilityCheck, launcherCheck, nodePathCheck } from '../src/install/doctor.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import { runNotify } from '../src/notify/run.ts';
import { claimWatcher, dropDeadAlerts, ensureWatcher } from '../src/notify/watch.ts';
import { dropStaleWorkers, reconcile, type ProcFile, type Snapshot, type TabInfo } from '../src/reconcile.ts';
import { applyEvent, effectiveState } from '../src/state/machine.ts';
import { withFileLock } from '../src/state/lock.ts';
import type { HookRecord } from '../src/state/model.ts';
import { readRecent, readShown, updateShown } from '../src/state/runtime.ts';
import { readRecord, updateRecord, writeRecord } from '../src/state/store.ts';
import { ACCESSIBILITY_HINT, FOCUS_SCRIPT, GET_BG_SCRIPT, isAccessibilityError, LIST_SCRIPT, SET_BG_SCRIPT, SET_TITLE_SCRIPT } from '../src/terminal/terminal-app.ts';
import { openOutcome, OPEN_TAB_SCRIPT } from '../src/terminal/open-tab.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { cleanup, ev, run, T0, tempDir } from './helpers.ts';

const pexec = promisify(execFile);
const ENV_KEYS = ['SWITCHBOARD_STATE_DIR', 'SWITCHBOARD_CLAUDE_DIR', 'SWITCHBOARD_CONFIG_DIR', 'SWITCHBOARD_APP_DIR', 'SWITCHBOARD_BIN_DIR'];
let dirs: string[] = [];
let dir = '';
beforeEach(() => {
  dirs = ENV_KEYS.map((k) => tempDir('sb-fix-'));
  ENV_KEYS.forEach((k, i) => { process.env[k] = dirs[i]; });
  dir = dirs[0];
});
afterEach(() => { dirs.forEach(cleanup); ENV_KEYS.forEach((k) => delete process.env[k]); });

const SRC = (f: string) => new URL('../src/' + f, import.meta.url).href;
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid!;

/* ---------- F1: a lost SubagentStop must not keep a finished session "working" ---------- */

test('F1 machine: Stop with background_tasks drops the SubagentStart list (a lost SubagentStop)', () => {
  const r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['Stop', { background_tasks: [] }]]);
  assert.deepEqual(r.workerIds, []);
  assert.equal(effectiveState(r).state, 'done');
});

test('F1 machine: a background subagent that Stop reports still counts, as a background task', () => {
  const r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['Stop', { background_tasks: [{ id: 'b', type: 'subagent', status: 'running' }] }]]);
  assert.deepEqual(r.workerIds, []);
  assert.equal(r.backgroundTasks, 1);
  assert.equal(effectiveState(r).state, 'working');
});

test('F1 machine: Stop without the background_tasks field (registry unreachable) leaves the worker list alone', () => {
  const r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['Stop', {}]]);
  assert.deepEqual(r.workerIds, ['a1']);
});

test('F1 machine: UserPromptSubmit starts a turn with no workers', () => {
  const r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['Stop', {}], ['UserPromptSubmit']]);
  assert.deepEqual(r.workerIds, []);
});

const NOW = T0 + 10 * 60_000;
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({ now: NOW, hooks: [], procs: [], agents: [], alivePids: new Set([100]), deadPids: new Set(), ttyByPid: new Map([[100, 'ttys002']]), transcriptMtimes: new Map(), tabs: [], ...over });
const proc = (over: Partial<ProcFile> = {}): ProcFile => ({ pid: 100, sessionId: 's1', cwd: '/work/proj', name: 'x', status: 'idle', statusUpdatedAt: T0, updatedAt: T0, ...over });
const withPid = (r: HookRecord): HookRecord => ({ ...r, pid: 100, tty: 'ttys002' });
const stuckWorker = () => withPid(run([['UserPromptSubmit', {}, T0], ['SubagentStart', { agent_id: 'a1' }, T0 + 1000], ['Stop', {}, T0 + 2000]]));

test('F1 reconcile: workers are dropped once the process has said idle for over 30 s and the hooks were quiet', () => {
  const s = reconcile(snap({ hooks: [stuckWorker()], procs: [proc({ status: 'idle', statusUpdatedAt: NOW - 31_000 })] }))[0];
  assert.equal(s.state, 'done');
  assert.equal(s.workers, 0);
  assert.equal(s.healed, 'workers-idle');
});

test('F1 reconcile: not before 30 s, not while the process is busy, not right after a hook event', () => {
  const h = stuckWorker();
  assert.equal(reconcile(snap({ hooks: [h], procs: [proc({ status: 'idle', statusUpdatedAt: NOW - 20_000 })] }))[0].state, 'working');
  assert.equal(reconcile(snap({ hooks: [h], procs: [proc({ status: 'busy', statusUpdatedAt: NOW - 120_000 })] }))[0].state, 'working');
  const recent = { ...h, lastEventAt: NOW - 5000 };
  assert.equal(reconcile(snap({ hooks: [recent], procs: [proc({ status: 'idle', statusUpdatedAt: NOW - 120_000 })] }))[0].workers, 1);
  assert.equal(dropStaleWorkers(h, null, NOW), h, 'no process file: nothing to go on');
});

test('F1 reconcile: a working record whose only evidence of work was a lost worker heals to idle', () => {
  const h = withPid(run([['UserPromptSubmit', {}, T0], ['SubagentStart', { agent_id: 'a1' }, T0 + 1000]]));
  const s = reconcile(snap({ hooks: [h], procs: [proc({ status: 'idle', statusUpdatedAt: NOW - 60_000 })] }))[0];
  assert.equal(s.state, 'idle');
});

/* ---------- F3: SessionStart source ---------- */

test('F3 machine: SessionStart(compact) mid-turn keeps state, workers and startedAt; only the transcript path moves', () => {
  const before = run([['SessionStart', { source: 'startup' }], ['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }]]);
  const after = applyEvent(before, ev('SessionStart', { source: 'compact', transcript_path: '/t/new.jsonl' }, T0 + 60_000));
  assert.equal(after.state, 'working');
  assert.equal(after.since, before.since);
  assert.equal(after.turnStartedAt, before.turnStartedAt);
  assert.deepEqual(after.workerIds, ['a1']);
  assert.equal(after.startedAt, before.startedAt);
  assert.equal(after.transcriptPath, '/t/new.jsonl');
  const done = run([['UserPromptSubmit'], ['Stop', {}]]);
  const d2 = applyEvent(done, ev('SessionStart', { source: 'compact' }, T0 + 90_000));
  assert.equal(d2.state, 'done');
  assert.equal(d2.seenAt, done.seenAt);
});

test('F3 machine: resume, fork and clear start a conversation with nothing running: idle, no workers, a new turn clock', () => {
  const before = run([['SessionStart', { source: 'startup' }], ['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }]]);
  for (const source of ['resume', 'fork', 'clear']) {
    const after = applyEvent(before, ev('SessionStart', { source }, T0 + 60_000));
    assert.equal(after.state, 'idle', source);
    assert.deepEqual(after.workerIds, [], source);
    assert.equal(after.turnStartedAt, null, source);
  }
});

test('F3 machine: SessionStart(compact) on an ended or unknown record is a fresh start, not an inherited end', () => {
  assert.equal(applyEvent(null, ev('SessionStart', { source: 'compact' })).state, 'idle');
  const ended = run([['UserPromptSubmit'], ['SessionEnd', {}]]);
  assert.equal(applyEvent(ended, ev('SessionStart', { source: 'compact' }, T0 + 99_000)).state, 'idle');
});

/* ---------- F2: notifications.json and the record are shared between sessions ---------- */

class RacyBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  during: () => void = () => {};
  posts: PostArgs[] = [];
  removes: string[] = [];
  async post(a: PostArgs) { this.during(); this.posts.push(a); return {}; }
  async remove(g: string) { this.during(); this.removes.push(g); }
}
const fakeAdapter = (tabs: TabInfo[]): TerminalAdapter & { titles: string[][] } => ({
  name: 'fake', titles: [],
  async listTabs() { return tabs; },
  async focusTab() { return true; },
  async setTitle(t: string, title: string) { this.titles.push([t, title]); return true; },
  async frontmostTty() { return null; },
});
const tabOf = (over: Partial<TabInfo> = {}): TabInfo => ({ windowId: 1, tabIndex: 1, tty: 'ttys002', title: '✳ x', selected: true, windowFrontmost: false, appFrontmost: true, ...over });
const notifyDeps = (b: NotifyBackend, a: TerminalAdapter) => ({ adapter: a, backend: b, cfg: resolveConfig({ notifications: { settleSeconds: 0 } }), sleep: async () => {}, sound: () => {} });
const entry = (since = 1) => ({ kind: 'done' as const, since, backend: 'x', postedAt: 1 });
const writeShownRaw = (m: Record<string, unknown>) => writeFileSync(join(dir, 'notifications.json'), JSON.stringify(m));

test('F2 runNotify post: an entry another session wrote while the backend was posting survives', async () => {
  const r = { ...run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }]]), pid: 1, tty: 'ttys002' };
  writeRecord(r);
  const b = new RacyBackend();
  b.during = () => writeShownRaw({ other: entry() });
  await runNotify('s1', r.since, notifyDeps(b, fakeAdapter([tabOf()])));
  assert.deepEqual(Object.keys(readShown()).sort(), ['other', 's1']);
});

test('F2 runNotify remove: only this session\'s key goes, entries written meanwhile stay', async () => {
  const r = { ...run([['UserPromptSubmit']]), pid: 1, tty: 'ttys002' };
  writeRecord(r);
  writeShownRaw({ s1: { ...entry(5), kind: 'needs-you' }, s2: entry() });
  const b = new RacyBackend();
  b.during = () => writeShownRaw({ s1: { ...entry(5), kind: 'needs-you' }, s2: entry(), s3: entry() });
  await runNotify('s1', r.since, notifyDeps(b, fakeAdapter([tabOf()])));
  assert.deepEqual(b.removes, ['s1']);
  assert.deepEqual(Object.keys(readShown()).sort(), ['s2', 's3']);
});

test('F2 afterLook: clearing its alert keeps the other sessions\' entries, even ones written during the removal', async () => {
  writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), pid: 1, tty: 'ttys002' });
  writeShownRaw({ s1: entry(), s2: entry() });
  const b = new RacyBackend();
  b.during = () => writeShownRaw({ s1: entry(), s2: entry(), s3: entry() });
  await afterLook({ id: 's1', title: 't', tty: null }, { adapter: fakeAdapter([]), backend: b, now: Date.now() });
  assert.deepEqual(Object.keys(readShown()).sort(), ['s2', 's3']);
  assert.ok(readRecord('s1')!.seenAt! > 0);
});

test('F2 lock: processes updating the same file in parallel lose nothing', async () => {
  const code = `const { updateShown } = await import(${JSON.stringify(SRC('state/runtime.ts'))}); for (let i = 0; i < 6; i++) updateShown((m) => { m[process.argv[1] + '-' + i] = { kind: 'done', since: 1, backend: 'x', postedAt: 1 }; });`;
  await Promise.all(Array.from({ length: 8 }, (_, n) => pexec(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code, 'p' + n], { env: process.env })));
  assert.equal(Object.keys(readShown()).length, 48);
});

test('F2 lock: a crashed holder\'s old lock file is taken over; a live one makes a waiter run unlocked after the timeout; errors release', () => {
  const lock = join(dir, 'x.lock');
  writeFileSync(lock, 'dead');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.equal(withFileLock(lock, () => 'ran', { staleMs: 3000, timeoutMs: 4000 }), 'ran');
  assert.equal(existsSync(lock), false, 'released');
  writeFileSync(lock, 'live');
  const t = Date.now();
  assert.equal(withFileLock(lock, () => 'ran', { staleMs: 60_000, timeoutMs: 60 }), 'ran');
  assert.ok(Date.now() - t >= 50, 'waited for the holder first');
  assert.equal(readFileSync(lock, 'utf8'), 'live', 'a lock it never held is left alone');
  unlinkIfExists(lock);
  assert.throws(() => withFileLock(lock, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lock), false);
  updateShown((m) => { m.a = entry(); });
  assert.deepEqual(Object.keys(readShown()), ['a']);
  assert.equal(statSync(join(dir, 'notifications.json')).isFile(), true);
});
function unlinkIfExists(p: string) { try { spawnSync('rm', ['-f', p]); } catch { /* none */ } }

/* ---------- F4: Terminal must not be launched by a poll; one watcher; dead alerts forgotten ---------- */

test('F4 every Terminal script that only reads or edits tabs checks that Terminal is running before it talks to it', () => {
  for (const [name, script] of Object.entries({ LIST_SCRIPT, FOCUS_SCRIPT, SET_TITLE_SCRIPT, GET_BG_SCRIPT, SET_BG_SCRIPT })) {
    const guard = script.indexOf('if application "Terminal" is not running then return');
    const tell = script.indexOf('tell application "Terminal"');
    assert.ok(guard >= 0 && tell > guard, name + ' must guard before it tells Terminal anything');
  }
  assert.match(LIST_SCRIPT, /not running then return ""/, 'no tabs');
  assert.match(FOCUS_SCRIPT, /not running then return "missing"/);
});

test('F4 dropDeadAlerts forgets entries whose alert process is gone, keeps live ones and entries without a pid', () => {
  writeShownRaw({ gone: { ...entry(), pid: deadPid() }, live: { ...entry(), pid: process.pid }, banner: entry() });
  assert.deepEqual(dropDeadAlerts(), ['gone']);
  assert.deepEqual(Object.keys(readShown()).sort(), ['banner', 'live']);
  assert.deepEqual(dropDeadAlerts(), []);
});

test('F4 claimWatcher: exclusive while its holder lives, taken over from a dead one, parent placeholder replaced', () => {
  const pidFile = join(dir, 'watch.pid');
  assert.equal(claimWatcher(process.pid), true);
  assert.equal(readFileSync(pidFile, 'utf8').trim(), String(process.pid));
  assert.equal(claimWatcher(process.pid), true, 'idempotent for the holder');
  assert.equal(claimWatcher(process.pid + 1), false, 'a live holder keeps it');
  writeFileSync(pidFile, String(deadPid()) + '\n');
  assert.equal(claimWatcher(4242), true, 'stale holder');
  assert.equal(readFileSync(pidFile, 'utf8').trim(), '4242');
  assert.equal(claimWatcher(7, { parent: 4242 }), true, 'the spawning parent parked its pid there');
  assert.equal(readFileSync(pidFile, 'utf8').trim(), '7');
});

test('F4 ensureWatcher: concurrent callers start exactly one watcher', async () => {
  const log = join(dir, 'spawns.log');
  const code = `const { ensureWatcher } = await import(${JSON.stringify(SRC('notify/watch.ts'))}); const fs = await import('node:fs'); ensureWatcher({ spawnWatcher: () => { fs.appendFileSync(${JSON.stringify(log)}, 'x\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); return process.ppid; } });`;
  await Promise.all(Array.from({ length: 6 }, () => pexec(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { env: { ...process.env, SWITCHBOARD_NO_SPAWN: '1' } })));
  assert.equal(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0, 1);
  ensureWatcher({ spawnWatcher: () => { throw new Error('a watcher already runs'); } });
});

/* ---------- F5: the process lookup happens before the record is read, and the write is tight ---------- */

const hookPayload = (extra: Record<string, any> = {}) => JSON.stringify({ session_id: 's1', cwd: '/w/p', transcript_path: '/t.jsonl', ...extra });
const hookDeps = (over: Record<string, any> = {}) => ({ now: () => T0, findClaude: () => ({ pid: 4242, tty: 'ttys007' }), spawnNotify: () => {}, env: {}, ...over });

test('F5 handleHook: a change another process makes to the record during the slow process lookup is not overwritten', () => {
  handleHook('UserPromptSubmit', hookPayload(), { title: false }, hookDeps());
  handleHook('PreCompact', hookPayload(), { title: false }, hookDeps({
    findClaude: () => {
      updateRecord('s1', (r) => ({ ...r!, lastMessage: 'written meanwhile' }));
      return { pid: 4242, tty: 'ttys007' };
    },
  }));
  const rec = readRecord('s1')!;
  assert.equal(rec.lastMessage, 'written meanwhile');
  assert.equal(rec.compactions, 1);
});

test('F5 handleHook: concurrent hooks of one session each leave their mark', async () => {
  const code = `const { handleHook } = await import(${JSON.stringify(SRC('hooks/handle.ts'))}); const id = process.argv[1]; for (let i = 0; i < 5; i++) handleHook('SubagentStart', JSON.stringify({ session_id: 's1', cwd: '/w', agent_id: id + '-' + i }), { title: false }, { findClaude: () => ({ pid: process.ppid, tty: null }), spawnNotify: () => {}, env: {} });`;
  await Promise.all(Array.from({ length: 5 }, (_, n) => pexec(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code, 'p' + n], { env: process.env })));
  assert.equal(readRecord('s1')!.workerIds.length, 25);
});

/* ---------- F6: the turn ended in the tab the user is looking at ---------- */

test('F6 runNotify: a Stop in the frontmost tab is seen at once: marked seen, glyph taken off the title, no alert', async () => {
  const r = { ...run([['UserPromptSubmit'], ['Stop', { last_assistant_message: 'done!' }]]), pid: 1, tty: 'ttys002' };
  writeRecord(r);
  const b = new RacyBackend();
  const a = fakeAdapter([tabOf({ windowFrontmost: true, title: '✅ x' })]);
  await runNotify('s1', r.since, notifyDeps(b, a));
  assert.equal(b.posts.length, 0);
  assert.ok(readRecord('s1')!.seenAt! >= r.since, 'never marked seen before this fix');
  assert.deepEqual(a.titles, [['ttys002', '✳ x']]);
  assert.equal(readRecent()[0].id, 's1');
});

test('F6 runNotify: a working session in the frontmost tab is left alone (nothing to look at yet)', async () => {
  const r = { ...run([['UserPromptSubmit']]), pid: 1, tty: 'ttys002' };
  writeRecord(r);
  const a = fakeAdapter([tabOf({ windowFrontmost: true, title: '● x' })]);
  await runNotify('s1', r.since, notifyDeps(new RacyBackend(), a));
  assert.equal(readRecord('s1')!.seenAt, null);
  assert.deepEqual(a.titles, []);
});

/* ---------- G1: auto-naming at SessionStart ---------- */

const ownTitle = { title: true, own: true };
const git = (worktree: string | null, branch: string | null) => () => ({ worktree, branch });

test('G1 SessionStart names an unnamed session after its worktree, merged with the tab title sequence', () => {
  const out = JSON.parse(handleHook('SessionStart', hookPayload({ source: 'startup' }), ownTitle, hookDeps({ config: { autoName: true }, gitInfo: git('film-hebdo-w47', 'x') }))!);
  assert.deepEqual(out.hookSpecificOutput, { hookEventName: 'SessionStart', sessionTitle: '🔍 film-hebdo-w47' }, 'the phase emoji leads the automatic name');
  assert.equal(out.terminalSequence, '\x1b]0;🔍 film-hebdo-w47\x07', 'the tab shows the name the session is about to get');
});

test('G1 no auto-name when the user named the session, a title exists, it is a compact, autoName is off, or the hook is not sync', () => {
  const calls: string[] = [];
  const g = () => { calls.push('git'); return { worktree: 'wt', branch: 'b' }; };
  const start = (payload: Record<string, any>, deps: Record<string, any> = {}, opts = ownTitle) => handleHook('SessionStart', hookPayload(payload), opts, hookDeps({ config: { autoName: true }, gitInfo: g, ...deps }));
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  const procFile = join(process.env.SWITCHBOARD_CLAUDE_DIR!, 'sessions', '4242.json');
  mkdirSync(join(procFile, '..'), { recursive: true });
  writeFileSync(procFile, JSON.stringify({ sessionId: 's1', nameSource: 'user', name: 'mine' }));
  assert.equal(JSON.parse(start({ source: 'startup' })!).hookSpecificOutput, undefined, 'nameSource user');
  unlinkIfExists(procFile);
  assert.equal(JSON.parse(start({ source: 'startup', session_title: 'T' })!).hookSpecificOutput, undefined);
  assert.equal(JSON.parse(start({ source: 'compact' })!).hookSpecificOutput, undefined);
  assert.equal(JSON.parse(start({ source: 'startup' }, { config: { autoName: false } })!).hookSpecificOutput, undefined);
  assert.equal(start({ source: 'startup' }, {}, { title: false, own: false }), null);
  assert.equal(calls.length, 0, 'git is only asked when a name could be set');
  assert.ok(JSON.parse(start({ source: 'resume' })!).hookSpecificOutput.sessionTitle);
  assert.equal(start({ source: 'startup' }, { gitInfo: git(null, 'master') }, { title: true, own: false }), null, 'a trunk gets no name and, without own, no title');
});

/* ---------- G2: a new tab, a window when Accessibility is missing ---------- */

test('G2 the new-tab script presses Cmd-T through System Events in Terminal and runs the command in the tab that appeared', () => {
  assert.match(OPEN_TAB_SCRIPT, /keystroke "t" using command down/);
  assert.match(OPEN_TAB_SCRIPT, /do script cmd in selected tab of front window/);
  assert.match(OPEN_TAB_SCRIPT, /if application "Terminal" is not running then/);
});

test('G2 openOutcome: a tab, the window fallback with the Accessibility hint, a keystroke that did nothing, both failing', () => {
  const denied = { code: 1, stdout: '', stderr: 'execution error: System Events got an error: osascript is not allowed to send keystrokes. (1002)' };
  assert.ok(isAccessibilityError(denied.stderr));
  assert.ok(isAccessibilityError('osascript is not allowed assistive access. (-25211)'));
  assert.equal(isAccessibilityError('syntax error'), false);
  assert.deepEqual(openOutcome({ code: 0, stdout: 'tab\n', stderr: '' }, null, '/w'), { ok: true, detail: 'opened a new Terminal tab in /w' });
  const fb = openOutcome(denied, { code: 0, stderr: '' }, '/w');
  assert.equal(fb.ok, true);
  assert.match(fb.detail, /opened a Terminal window in \/w/);
  assert.ok(fb.detail.includes(ACCESSIBILITY_HINT));
  assert.match(openOutcome({ code: 0, stdout: 'notab', stderr: '' }, { code: 0, stderr: '' }, '/w').detail, /keystroke had no effect/);
  assert.equal(openOutcome(denied, { code: 1, stderr: 'boom' }, '/w').ok, false);
});

test('G2 doctor reports the missing Accessibility grant with the exact path to the setting, and a granted one as ok', () => {
  const c = accessibilityCheck({ ok: false, denied: true, detail: 'not granted — ' + ACCESSIBILITY_HINT });
  assert.equal(c.level, 'warn');
  assert.equal(c.name + ': ' + c.detail.split(' (sb new')[0], 'Accessibility for new tabs: not granted — System Settings › Privacy & Security › Accessibility › add Terminal (or the app running sb)');
  assert.equal(accessibilityCheck({ ok: true, denied: false, detail: 'granted' }).level, 'ok');
});

/* ---------- G3: launcher, self-update, purge ---------- */

const REAL_LAUNCHER = '#!/bin/sh\n# switchboard launcher (installed build; sb uninstall --purge removes it)\nexec /Users/claude/.local/share/nvm/v24.21.0/bin/node /Users/claude/.local/share/switchboard/app/bin/sb.ts "$@"\n';

test('G3 launcherText reproduces the installed wrapper byte for byte and carries the marker', () => {
  assert.equal(launcherText('/Users/claude/.local/share/nvm/v24.21.0/bin/node', '/Users/claude/.local/share/switchboard/app/bin/sb.ts'), REAL_LAUNCHER);
  assert.ok(isOurLauncher(REAL_LAUNCHER));
  assert.equal(launcherNode(REAL_LAUNCHER), '/Users/claude/.local/share/nvm/v24.21.0/bin/node');
  assert.equal(launcherNode(launcherText('/a b/node', '/x/sb.ts')), '/a b/node');
  assert.equal(isOurLauncher('#!/bin/sh\nexec foo\n'), false);
});

test('G3 ensureLauncher: creates, is idempotent, re-pins a changed node, never touches a file that is not ours', () => {
  const r1 = ensureLauncher('/n/node', '/app/bin/sb.ts');
  assert.equal(r1.action, 'created');
  assert.equal(r1.path, launcherPath());
  assert.equal(readFileSync(launcherPath(), 'utf8'), launcherText('/n/node', '/app/bin/sb.ts'));
  assert.equal(statSync(launcherPath()).mode & 0o111, 0o111, 'executable');
  assert.equal(ensureLauncher('/n/node', '/app/bin/sb.ts').action, 'unchanged');
  assert.equal(ensureLauncher('/n2/node', '/app/bin/sb.ts').action, 'updated');
  writeFileSync(launcherPath(), '#!/bin/sh\necho mine\n');
  assert.equal(ensureLauncher('/n/node', '/app/bin/sb.ts').action, 'foreign');
  assert.equal(readFileSync(launcherPath(), 'utf8'), '#!/bin/sh\necho mine\n');
});

const capture = () => { const out: string[] = []; return { out, io: { log: (s: string) => out.push(s), err: (s: string) => out.push('ERR ' + s) } }; };

test('G3 sb install creates the launcher when absent and stays idempotent; a rehearsal on another settings file never touches it', async () => {
  const c1 = capture();
  assert.equal(await runInstall([], c1.io), 0);
  assert.ok(existsSync(launcherPath()), c1.out.join('\n'));
  assert.ok(c1.out.some((l) => l.includes('created')));
  const before = readFileSync(launcherPath(), 'utf8');
  const c2 = capture();
  assert.equal(await runInstall([], c2.io), 0);
  assert.ok(c2.out.some((l) => l.includes('already up to date') && l.includes(launcherPath())), c2.out.join('\n'));
  assert.equal(readFileSync(launcherPath(), 'utf8'), before);
  unlinkIfExists(launcherPath());
  assert.equal(await runInstall(['--settings', join(dir, 'other.json')], capture().io), 0);
  assert.equal(existsSync(launcherPath()), false);
  assert.equal(await runInstall(['--no-launcher'], capture().io), 0);
  assert.equal(existsSync(launcherPath()), false);
});

function fakeRepo(root: string): string {
  const repo = join(root, 'repo');
  for (const f of ['package.json', 'bin/sb.ts', 'src/a.ts', 'src/b.ts', 'test/a.test.ts', '.git/HEAD', 'node_modules/m/i.js', 'README.md']) {
    mkdirSync(join(repo, f, '..'), { recursive: true });
    writeFileSync(join(repo, f), f === 'package.json' ? '{"name":"switchboard"}' : 'v1 ' + f);
  }
  return repo;
}
const sut = (args: string[], deps: SelfUpdateDeps, repo: string, dest: string) => { const out: string[] = []; const code = selfUpdate(args, (s) => out.push(s), (s) => out.push('ERR ' + s), deps, repo, dest); return { code, out: out.join('\n') }; };
const green: SelfUpdateDeps = { runTests: () => ({ code: 0, tail: '' }), rsync: (s, d, dry) => { rsyncCalls.push(dry); return { code: 0, out: '' }; } };
let rsyncCalls: boolean[] = [];

test('G3 self-update refuses on a red suite unless --force, and says why without copying', () => {
  rsyncCalls = [];
  const repo = fakeRepo(dirs[1]);
  const red: SelfUpdateDeps = { runTests: () => ({ code: 1, tail: 'not ok 7 - something' }), rsync: green.rsync };
  assert.equal(sut([], red, repo, join(dirs[2], 'a', 'app')).code, 0, 'no --tests: the suite does not run, the copy does');
  rsyncCalls = [];
  const refused = sut(['--tests'], red, repo, join(dirs[2], 'a', 'app'));
  assert.equal(refused.code, 1);
  assert.match(refused.out, /not ok 7/);
  assert.match(refused.out, /tests fail/);
  assert.deepEqual(rsyncCalls, []);
  const forced = sut(['--tests', '--force'], red, repo, join(dirs[2], 'a', 'app'));
  assert.equal(forced.code, 0);
  assert.deepEqual(rsyncCalls, [false]);
  mkdirSync(join(dirs[2], 'a', 'app'), { recursive: true });
  const dry = sut(['--tests', '--dry-run'], red, repo, join(dirs[2], 'a', 'app'));
  assert.equal(dry.code, 0, 'a dry run does not run the tests');
  assert.deepEqual(rsyncCalls, [false, true]);
});

test('G3 self-update refuses to overwrite the repo itself, a directory that is not a switchboard copy, or home', () => {
  const repo = fakeRepo(dirs[1]);
  assert.match(sut([], green, repo, repo).out, /refused.*this checkout/);
  const foreign = join(dirs[2], 'x', 'stuff');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'precious.txt'), 'x');
  assert.match(sut([], green, repo, foreign).out, /not an installed switchboard copy/);
  assert.match(sut([], green, repo, join(repo, 'inside')).out, /must not contain each other/);
  assert.match(sut([], green, repo, '/Users').out, /not a directory switchboard may overwrite/);
});

test('G3 self-update with the real rsync: copies the repo without .git, node_modules and test, reports changes, then nothing', () => {
  if (spawnSync('rsync', ['--version']).status !== 0) return;
  const repo = fakeRepo(dirs[1]);
  const dest = join(dirs[2], 'share', 'app');
  const deps: SelfUpdateDeps = { runTests: green.runTests, rsync: defaultSelfUpdateDeps.rsync };
  const first = sut([], deps, repo, dest);
  assert.equal(first.code, 0, first.out);
  assert.doesNotMatch(first.out, /running the tests/, 'no --tests: no suite');
  for (const f of ['package.json', 'bin/sb.ts', 'src/a.ts', 'README.md']) assert.ok(existsSync(join(dest, f)), f);
  for (const f of ['.git', 'node_modules', 'test']) assert.equal(existsSync(join(dest, f)), false, f);
  assert.match(first.out, /\+ src\/a\.ts/);
  assert.ok(looksLikeApp(dest));
  assert.match(sut([], deps, repo, dest).out, /nothing \(already up to date\)/);
  writeFileSync(join(repo, 'src', 'a.ts'), 'v2 changed, and longer');
  unlinkIfExists(join(repo, 'src', 'b.ts'));
  const third = sut([], deps, repo, dest);
  assert.match(third.out, /1 changed, 1 deleted/);
  assert.match(third.out, /~ src\/a\.ts/);
  assert.match(third.out, /- src\/b\.ts/);
  assert.equal(existsSync(join(dest, 'src', 'b.ts')), false);
  const dry = sut(['--dry-run'], deps, repo, dest);
  assert.match(dry.out, /nothing was copied/);
  assert.match(sut(['--dry-run'], deps, repo, join(dirs[2], 'fresh', 'app')).out, /does not exist yet/);
});

test('G3 parseRsyncChanges keeps files and ignores directory lines', () => {
  const c = parseRsyncChanges('cd+++++++++ src/\n>f+++++++++ src/new.ts\n>f.st...... src/old.ts\n.d..t...... ./\n*deleting   gone.ts\n*deleting   gonedir/\n');
  assert.deepEqual(c, { added: ['src/new.ts'], changed: ['src/old.ts'], deleted: ['gone.ts'] });
});

test('G3 purge removes the installed copy and our launcher through the registered artifacts, and nothing else', async () => {
  assert.ok(artifactModules().some((f) => f.endsWith('install/app.ts')), 'the purge loader finds the module that registers them');
  const repo = fakeRepo(dirs[1]);
  const app = appDir();
  assert.equal(sut([], { runTests: green.runTests, rsync: defaultSelfUpdateDeps.rsync }, repo, app).code, 0);
  ensureLauncher('/n/node', join(app, 'bin', 'sb.ts'));
  const settings = join(dir, 'settings.json');
  writeFileSync(settings, '{}');
  const calls: string[] = [];
  const c = capture();
  const code = await runUninstall(['--settings', settings, '--purge', '--yes'], c.io, {
    loadArtifacts: async () => ({ list: artifacts(), problems: [] }),
    stopWatcher: async () => 'no watcher',
    resetTabs: async () => [],
    clearNotifications: async () => 0,
    confirm: async () => true,
    removeDir: (p) => calls.push(p),
  });
  assert.equal(code, 0, c.out.join('\n'));
  assert.equal(existsSync(app), false, 'app copy gone');
  assert.equal(existsSync(launcherPath()), false, 'launcher gone');
  assert.ok(existsSync(repo), 'the repo is untouched');
});

test('G3 the app-copy artifact leaves a git checkout alone; the launcher artifact leaves a foreign wrapper alone', async () => {
  const app = appDir();
  mkdirSync(join(app, '.git'), { recursive: true });
  mkdirSync(join(app, 'bin'), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"name":"switchboard"}');
  writeFileSync(join(app, 'bin', 'sb.ts'), '');
  writeFileSync(launcherPath(), '#!/bin/sh\necho not switchboard\n');
  const res: Record<string, { removed: boolean; detail: string }> = {};
  for (const a of artifacts()) if (a.id === 'app-copy' || a.id === 'launcher') res[a.id] = await a.remove();
  assert.equal(res['app-copy'].removed, false);
  assert.ok(existsSync(app));
  assert.equal(res['launcher'].removed, false);
  assert.ok(existsSync(launcherPath()));
  assert.equal(looksLikeApp(app), false);
});

/* ---------- G4: doctor and the node path baked into the hooks ---------- */

const hooksWith = (command: string, args?: string[]) => ({ hooks: { Stop: [{ hooks: [args ? { type: 'command', command, args } : { type: 'command', command }] }] } });

test('G4 doctor warns when the node path in the hooks no longer exists, and says "sb install" re-pins it', () => {
  const gone = hooksWith('/old/nvm/v22/bin/node', ['/x/switchboard/bin/sb.ts', 'hook', 'Stop']);
  const c = nodePathCheck(gone, () => false, '/new/node')!;
  assert.equal(c.level, 'warn');
  assert.match(c.detail, /\/old\/nvm\/v22\/bin\/node no longer exists/);
  assert.match(c.detail, /"sb install" re-pins them to \/new\/node/);
  assert.equal(nodePathCheck(gone, () => true)!.level, 'ok');
  assert.equal(nodePathCheck({}, () => false), null);
  assert.equal(nodePathCheck(hooksWith('/other/tool', ['x']), () => false), null, 'hooks that are not ours are not our business');
  assert.deepEqual(bakedNodePaths(hooksWith("'/a b/node' /x/switchboard/bin/sb.ts hook Stop")), ['/a b/node']);
  assert.deepEqual(bakedNodePaths(hooksWith('/a/node /x/switchboard/bin/sb.ts hook Stop')), ['/a/node']);
});

test('G4 launcherCheck: missing launcher, a launcher whose node is gone, and a healthy one', () => {
  assert.equal(launcherCheck(launcherPath()).level, 'warn');
  ensureLauncher('/n/node', '/app/bin/sb.ts');
  const gone = launcherCheck(launcherPath(), () => false);
  assert.equal(gone.level, 'warn');
  assert.match(gone.detail, /"sb install" re-pins/);
  assert.equal(launcherCheck(launcherPath(), () => true).level, 'ok');
  writeFileSync(launcherPath(), '#!/bin/sh\necho x\n');
  assert.equal(launcherCheck(launcherPath(), () => false).level, 'ok');
});
