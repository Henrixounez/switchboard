import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addHooks, HOOK_SPECS, installHooksInFile, isOurs, titleOwned, TITLE_ENV, uninstallHooksInFile, withoutTitleEnv, withTitleEnv } from '../src/install/settings.ts';
import { artifactModules, runInstall, runUninstall, safeToRemove, statuslineCandidates, stopWatcher, type UninstallDeps } from '../src/install/commands.ts';
import { notificationsCheck, titleCheck } from '../src/install/doctor.ts';
import { handleHook } from '../src/hooks/handle.ts';
import { TerminalNotifierBackend, type PostArgs } from '../src/notify/backend.ts';
import { blockedWarning, NOTIFY_BLOCKED_WARNING, parseDiagnose, readNotifyHealth, writeNotifyHealth } from '../src/notify/health.ts';
import { readRecord, writeRecord } from '../src/state/store.ts';
import { titleSequence } from '../src/title.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'settings.real.json');
const STATUSLINE = join(import.meta.dirname, 'fixtures', 'statusline.real.sh');
const opts = { nodePath: '/n/node', scriptPath: '/r/switchboard/bin/sb.ts', ownTitle: true };
const real = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));

let dir = '';
beforeEach(() => {
  dir = tempDir();
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  process.env.SWITCHBOARD_CONFIG_DIR = join(dir, 'config');
  process.env.SWITCHBOARD_CLAUDE_DIR = join(dir, 'claude');
});
afterEach(() => {
  cleanup(dir);
  for (const k of ['SWITCHBOARD_STATE_DIR', 'SWITCHBOARD_CONFIG_DIR', 'SWITCHBOARD_CLAUDE_DIR']) delete process.env[k];
});

const settingsCopy = (extra: Record<string, unknown> = {}) => {
  const target = join(dir, 'settings.json');
  writeFileSync(target, JSON.stringify({ ...real(), ...extra }, null, 2) + '\n');
  return target;
};
const readJ = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const handlerOf = (s: any, event: string) => s.hooks[event].flatMap((g: any) => g.hooks).find((h: any) => isOurs(h));

/* ---------- B: tab title ownership ---------- */

test('ownTitle makes exactly the visible-state hooks synchronous; the default install stays as before', () => {
  const own = addHooks(real(), opts);
  const sync = (e: string) => handlerOf(own, e).async !== true;
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'PreToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure']) assert.ok(sync(e), e + ' should be sync');
  for (const e of ['SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd']) assert.ok(!sync(e), e + ' should stay async');
  assert.deepEqual(handlerOf(own, 'PostToolUse').args, ['/r/switchboard/bin/sb.ts', 'hook', 'PostToolUse', '--title', '--own']);
  assert.equal(handlerOf(own, 'PostToolUse').timeout, 5);
  const keep = addHooks(real(), { ...opts, ownTitle: false });
  assert.equal(handlerOf(keep, 'PostToolUse').async, true);
  assert.ok(!JSON.stringify(keep).includes('--own'));
  assert.equal(HOOK_SPECS.filter((s) => s.title).length, 5);
});

test('env add and remove: other env keys survive, idempotent, round-trips to the original', () => {
  assert.deepEqual(withTitleEnv({ env: { FOO: 'bar' } }).settings.env, { FOO: 'bar', [TITLE_ENV]: '1' });
  assert.equal(withTitleEnv({ env: { [TITLE_ENV]: '1' } }).added, false);
  assert.deepEqual(withoutTitleEnv({ env: { FOO: 'bar', [TITLE_ENV]: '1' } }), { env: { FOO: 'bar' } });
  assert.deepEqual(withoutTitleEnv({ env: { [TITLE_ENV]: '1' }, theme: 'dark' }), { theme: 'dark' });

  const target = settingsCopy({ env: { FOO: 'bar' } });
  const original = readJ(target);
  const a = installHooksInFile(target, opts, new Date('2026-11-26T14:00:00Z'));
  assert.equal(a.env, 'added');
  assert.deepEqual(readJ(target).env, { FOO: 'bar', [TITLE_ENV]: '1' });
  assert.ok(titleOwned());
  const again = installHooksInFile(target, opts, new Date('2026-11-26T14:05:00Z'));
  assert.equal(again.changed, false);
  assert.equal(again.backup, null);
  assert.equal(readdirSync(dir).filter((f) => f.includes('backup')).length, 1);
  const u = uninstallHooksInFile(target, new Date('2026-11-26T14:10:00Z'));
  assert.equal(u.env, 'removed');
  assert.deepEqual(readJ(target), original);
  assert.ok(!titleOwned());
});

test('a variable the user set themselves is never removed; a different value is restored', () => {
  const mine = settingsCopy({ env: { [TITLE_ENV]: '1' } });
  installHooksInFile(mine, opts);
  assert.equal(uninstallHooksInFile(mine).env, null);
  assert.equal(readJ(mine).env[TITLE_ENV], '1');

  const zero = join(dir, 'zero.json');
  writeFileSync(zero, JSON.stringify({ ...real(), env: { [TITLE_ENV]: '0' } }));
  installHooksInFile(zero, opts);
  assert.equal(readJ(zero).env[TITLE_ENV], '1');
  uninstallHooksInFile(zero);
  assert.equal(readJ(zero).env[TITLE_ENV], '0');
});

test('reinstalling with --keep-claude-title gives the title back and removes the variable we added', () => {
  const target = settingsCopy();
  installHooksInFile(target, opts);
  const r = installHooksInFile(target, { ...opts, ownTitle: false });
  assert.equal(r.env, 'removed');
  assert.equal(readJ(target).env, undefined);
  assert.equal(handlerOf(readJ(target), 'PostToolUse').async, true);
  assert.ok(!titleOwned());
});

test('titleSequence: own mode always sets "<glyph> <name>" or the plain name; default leaves Claude alone', () => {
  const idle = run([['SessionStart']]);
  assert.equal(titleSequence(idle, 'Reprise', false), null);
  assert.equal(titleSequence(idle, 'Reprise', true), '\x1b]0;Reprise\x07');
  const working = run([['SessionStart'], ['UserPromptSubmit']]);
  assert.equal(titleSequence(working, '✋ Reprise\x07', true), '\x1b]0;◐ Reprise\x07');
  const long = titleSequence(working, 'x'.repeat(200), true)!;
  assert.ok(long.length < 80 && long.includes('…'));
});

const payload = (extra: Record<string, any> = {}) => JSON.stringify({ session_id: 's1', cwd: '/w/p', transcript_path: '/t.jsonl', ...extra });
const live = { pid: process.pid, tty: 'ttys007' };
const quietDeps = (log: string[]) => ({
  now: () => T0,
  findClaude: () => { log.push('findClaude'); return live; },
  spawnNotify: () => { log.push('spawnNotify'); },
  env: {},
});
const eventLines = () => (existsSync(join(process.env.SWITCHBOARD_STATE_DIR!, 'events.jsonl')) ? readFileSync(join(process.env.SWITCHBOARD_STATE_DIR!, 'events.jsonl'), 'utf8').trim().split('\n').length : 0);

test('SessionStart sets the initial title to the session name; UserPromptSubmit sets the working glyph', () => {
  const log: string[] = [];
  const s = handleHook('SessionStart', payload({ session_title: 'Reprise occasion', source: 'startup' }), { title: true, own: true }, quietDeps(log));
  assert.equal(JSON.parse(s!).terminalSequence, '\x1b]0;🔍 Reprise occasion\x07');
  const u = handleHook('UserPromptSubmit', payload(), { title: true, own: true }, quietDeps(log));
  assert.equal(JSON.parse(u!).terminalSequence, '\x1b]0;◐ 🔍 Reprise occasion\x07');
});

test('PostToolUse fast path: nothing visible can change, so no ps, no event log, no notification run, no output', () => {
  const log: string[] = [];
  handleHook('UserPromptSubmit', payload(), { title: true, own: true }, quietDeps(log));
  log.length = 0;
  const before = eventLines();
  const out = handleHook('PostToolUse', payload({ tool_name: 'Read', tool_input: { file_path: '/x' } }), { title: true, own: true }, { ...quietDeps(log), now: () => T0 + 5000 });
  assert.equal(out, null);
  assert.deepEqual(log, []);
  assert.equal(eventLines(), before);
  assert.equal(readRecord('s1')!.lastEventAt, T0 + 5000, 'the heartbeat stuck detection reads is still kept');
  assert.equal(readRecord('s1')!.state, 'working');
});

test('PostToolUse after a permission resolves takes the full path: needs-you -> working sets the ◐ title', () => {
  const log: string[] = [];
  handleHook('UserPromptSubmit', payload(), { title: true, own: true }, quietDeps(log));
  const need = handleHook('PermissionRequest', payload({ tool_name: 'Bash', tool_input: { command: 'ls' } }), { title: true, own: true }, quietDeps(log));
  assert.ok(JSON.parse(need!).terminalSequence.startsWith('\x1b]0;✋ '));
  log.length = 0;
  const out = handleHook('PostToolUse', payload({ tool_name: 'Bash' }), { title: true, own: true }, quietDeps(log));
  assert.ok(JSON.parse(out!).terminalSequence.startsWith('\x1b]0;◐ '));
  assert.ok(log.includes('spawnNotify'));
  assert.equal(readRecord('s1')!.state, 'working');
  // PermissionDenied and PostToolUseFailure clear it the same way
  for (const ev of ['PermissionDenied', 'PostToolUseFailure']) {
    handleHook('PermissionRequest', payload({ tool_name: 'Edit', tool_input: { file_path: '/f' } }), { title: true, own: true }, quietDeps([]));
    const o = handleHook(ev, payload({ tool_name: 'Edit' }), { title: true, own: true }, quietDeps([]));
    assert.ok(JSON.parse(o!).terminalSequence.startsWith('\x1b]0;◐ '), ev);
  }
});

test('the fast path is not taken without a live pid (the process must be looked up) or in async mode', () => {
  const log: string[] = [];
  handleHook('UserPromptSubmit', payload(), { title: true, own: true }, quietDeps(log));
  const rec = readRecord('s1')!;
  writeRecord({ ...rec, pid: null });
  log.length = 0;
  handleHook('PostToolUse', payload({ tool_name: 'Read' }), { title: true, own: true }, quietDeps(log));
  assert.ok(log.includes('findClaude'));
  const n = eventLines();
  handleHook('PostToolUse', payload({ tool_name: 'Read' }), { title: false }, quietDeps([]));
  assert.equal(eventLines(), n + 1, 'async hooks keep their event log entry');
});

/* ---------- A: notification health ---------- */

test('terminal-notifier exit 3 records ok=false and falls back; the next success records ok=true', async () => {
  const posted: string[] = [];
  const fallback = { name: 'osascript' as const, post: async (a: PostArgs) => { posted.push(a.title); return {}; }, remove: async () => {} };
  let code = 3;
  const b = new TerminalNotifierBackend('/x/terminal-notifier', () => code, fallback);
  const args: PostArgs = { group: 'g', title: 'T', message: 'm', persistent: false };
  await b.post(args);
  assert.deepEqual(posted, ['T']);
  const h = readNotifyHealth()!;
  assert.equal(h.ok, false);
  assert.equal(h.backend, 'terminal-notifier');
  assert.match(h.reason!, /exit 3/);
  assert.equal(blockedWarning(), NOTIFY_BLOCKED_WARNING);
  code = 4; // no GUI session says nothing about permission
  await b.post(args);
  assert.equal(readNotifyHealth()!.ok, false);
  code = 0;
  await b.post(args);
  assert.equal(readNotifyHealth()!.ok, true);
  assert.equal(blockedWarning(), null);
});

test('health file: missing or malformed reads as unknown, never as blocked', () => {
  assert.equal(readNotifyHealth(), null);
  assert.equal(blockedWarning(), null);
  mkdirSync(process.env.SWITCHBOARD_STATE_DIR!, { recursive: true });
  writeFileSync(join(process.env.SWITCHBOARD_STATE_DIR!, 'notify-health.json'), '{oops');
  assert.equal(readNotifyHealth(), null);
  writeNotifyHealth({ ok: false, backend: 'terminal-notifier', reason: 'x', checkedAt: 7 });
  assert.deepEqual(readNotifyHealth(), { ok: false, backend: 'terminal-notifier', reason: 'x', checkedAt: 7 });
});

const DIAG_OK = 'terminal-notifier 3.1.0\n  bundle id           fr.julienxx.oss.terminal-notifier\n\n  authorization       authorized\n  alerts              enabled\n  alert style         banners\n  sounds              enabled\n';

test('parseDiagnose and the doctor check: blocked is a failure, banners are advice only for persistent alerts', () => {
  assert.deepEqual(parseDiagnose(DIAG_OK), { authorized: true, authorization: 'authorized', alertStyle: 'banners' });
  const denied = parseDiagnose(DIAG_OK.replace('authorized\n  alerts', 'denied\n  alerts'));
  assert.equal(denied.authorized, false);
  assert.equal(parseDiagnose('nothing useful').authorized, null);
  assert.equal(notificationsCheck(denied, false).level, 'fail');
  assert.match(notificationsCheck(denied, false).detail, /System Settings/);
  assert.equal(notificationsCheck(parseDiagnose(DIAG_OK), false).level, 'ok');
  const warn = notificationsCheck(parseDiagnose(DIAG_OK), true);
  assert.equal(warn.level, 'warn');
  assert.match(warn.detail, /Alert Style > Persistent/);
  assert.equal(notificationsCheck(parseDiagnose(DIAG_OK.replace('banners', 'alerts')), true).level, 'ok');
  assert.equal(notificationsCheck(null, false).level, 'warn');
});

test('doctor tab-title check reads the installed settings', () => {
  assert.equal(titleCheck(real()), null);
  assert.equal(titleCheck(addHooks({ ...real(), env: { [TITLE_ENV]: '1' } }, opts))!.level, 'ok');
  const stale = addHooks({ ...real(), env: { [TITLE_ENV]: '1' } }, { ...opts, ownTitle: false });
  assert.equal(titleCheck(stale)!.level, 'warn');
  assert.match(titleCheck(addHooks(real(), { ...opts, ownTitle: false }))!.detail, /keep-claude-title/);
});

/* ---------- C: install / uninstall / purge ---------- */

const capture = () => { const out: string[] = []; return { out, io: { log: (s: string) => out.push(s), err: (s: string) => out.push('ERR ' + s) } }; };

test('sb install --dry-run prints the plan and writes nothing, not even the state marker', async () => {
  const target = settingsCopy();
  const before = readFileSync(target, 'utf8');
  const c = capture();
  assert.equal(await runInstall(['--dry-run', '--settings', target], c.io), 0);
  const text = c.out.join('\n');
  assert.match(text, /PostToolUse\s+sync/);
  assert.match(text, /SubagentStart\s+async/);
  assert.match(text, /would be added to "env"/);
  assert.equal(readFileSync(target, 'utf8'), before);
  assert.equal(readdirSync(dir).filter((f) => f.includes('backup')).length, 0);
  assert.ok(!existsSync(process.env.SWITCHBOARD_STATE_DIR!));
});

test('install --keep-claude-title leaves env alone and keeps PostToolUse async', async () => {
  const target = settingsCopy();
  assert.equal(await runInstall(['--settings', target, '--keep-claude-title'], capture().io), 0);
  assert.equal(readJ(target).env, undefined);
  assert.equal(handlerOf(readJ(target), 'PostToolUse').async, true);
});

function fakeDeps(calls: string[]): Partial<UninstallDeps> {
  const state = process.env.SWITCHBOARD_STATE_DIR!;
  return {
    loadArtifacts: async () => ({ list: [{ id: 'menubar', describe: 'remove the SwiftBar plugin', remove: async () => { calls.push('artifact:menubar'); return { removed: true, detail: 'plugin file deleted' }; } }], problems: [] }),
    stopWatcher: async () => { calls.push('stopWatcher'); return 'no watcher was running'; },
    clearNotifications: async () => { calls.push('clearNotifications'); return 0; },
    resetTabs: async () => { calls.push('resetTabs'); return []; },
    confirm: async () => { calls.push('confirm'); return true; },
    removeDir: (p) => { calls.push('rm:' + (p === state ? 'state' : 'config')); },
  };
}

test('uninstall --purge: asks first, then hooks and env before watcher, tabs, artifacts and directories', async () => {
  const target = settingsCopy({ env: { FOO: 'bar' } });
  const original = readJ(target);
  const sl = join(dir, 'statusline.sh');
  copyFileSync(STATUSLINE, sl);
  await runInstall(['--settings', target, '--statusline', sl], capture().io);
  mkdirSync(process.env.SWITCHBOARD_CONFIG_DIR!, { recursive: true });
  const calls: string[] = [];
  const c = capture();
  const code = await runUninstall(['--settings', target, '--statusline', sl, '--purge'], c.io, { ...fakeDeps(calls), confirm: async () => { calls.push('confirm:settings-still-ours=' + (JSON.stringify(readJ(target)) !== JSON.stringify(original))); return true; } });
  assert.equal(code, 0);
  assert.deepEqual(calls, ['confirm:settings-still-ours=true', 'stopWatcher', 'clearNotifications', 'resetTabs', 'artifact:menubar', 'rm:state', 'rm:config']);
  assert.deepEqual(readJ(target), original);
  assert.equal(readFileSync(sl, 'utf8'), readFileSync(STATUSLINE, 'utf8'));
  const text = c.out.join('\n');
  assert.match(text, /remove the SwiftBar plugin/);
  assert.match(text, /\nremoved:\n/);
  assert.match(text, /\nleft:\n/);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('settings.json.switchboard-backup-')));
  assert.ok(readdirSync(dir).some((f) => f.startsWith('statusline.sh.switchboard-backup-')));
});

test('uninstall --purge declined or unconfirmed changes nothing; --yes skips the question', async () => {
  const target = settingsCopy();
  await runInstall(['--settings', target], capture().io);
  const installed = readFileSync(target, 'utf8');
  const calls: string[] = [];
  assert.equal(await runUninstall(['--settings', target, '--purge'], capture().io, { ...fakeDeps(calls), confirm: async () => false }), 1);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(target, 'utf8'), installed);
  assert.equal(await runUninstall(['--settings', target, '--purge', '--yes'], capture().io, fakeDeps(calls)), 0);
  assert.ok(!calls.includes('confirm'));
  assert.ok(calls.includes('rm:state'));
});

test('uninstall --purge --dry-run lists the plan and touches nothing; a malformed settings file stops the purge before any deletion', async () => {
  const target = settingsCopy();
  await runInstall(['--settings', target], capture().io);
  const installed = readFileSync(target, 'utf8');
  const calls: string[] = [];
  const c = capture();
  assert.equal(await runUninstall(['--settings', target, '--purge', '--dry-run'], c.io, fakeDeps(calls)), 0);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(target, 'utf8'), installed);
  assert.match(c.out.join('\n'), /delete the state dir/);
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{ nope');
  assert.equal(await runUninstall(['--settings', bad, '--purge', '--yes'], capture().io, fakeDeps(calls)), 1);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(bad, 'utf8'), '{ nope');
});

test('plain uninstall finds the statusline through the marker or the settings, and only edits a script that has our tee', async () => {
  const target = settingsCopy();
  const sl = join(dir, 'statusline-command.sh');
  copyFileSync(STATUSLINE, sl);
  const settings = { statusLine: { type: 'command', command: 'bash ' + sl } };
  assert.deepEqual(statuslineCandidates(settings, null, []), [], 'no tee yet: nothing to touch');
  await runInstall(['--settings', target, '--statusline', sl], capture().io);
  assert.deepEqual(statuslineCandidates(settings, null, []), [sl]);
  assert.deepEqual(statuslineCandidates({}, null, [sl]), [sl]);
  assert.equal(await runUninstall(['--settings', target, '--statusline', sl], capture().io), 0);
  assert.equal(readFileSync(sl, 'utf8'), readFileSync(STATUSLINE, 'utf8'));
  assert.ok(existsSync(process.env.SWITCHBOARD_STATE_DIR!), 'plain uninstall keeps the state dir');
});

test('a --settings rehearsal never derives a statusline script from its settings or the recorded state: only an explicit --statusline counts', async () => {
  const sl = join(dir, 'statusline-command.sh');
  copyFileSync(STATUSLINE, sl);
  const outside = '/Users/nobody-switchboard-test/.claude/statusline-command.sh';
  const target = settingsCopy({ statusLine: { type: 'command', command: 'bash ' + outside } });
  await runInstall(['--settings', target, '--statusline', sl], capture().io); // records sl in the install state
  const teed = readFileSync(sl, 'utf8');
  assert.notEqual(teed, readFileSync(STATUSLINE, 'utf8'), 'the tee is in');
  assert.ok(readJ(join(process.env.SWITCHBOARD_STATE_DIR!, 'install.json')).statuslines.includes(sl), 'and recorded');
  const c = capture();
  assert.equal(await runUninstall(['--settings', target], c.io), 0);
  assert.equal(readFileSync(sl, 'utf8'), teed, 'recorded state alone does not reach a script from a rehearsal');
  assert.ok(!c.out.join('\n').includes('statusline tee'), 'and the plan does not mention one');
  assert.ok(!existsSync(outside));
  const settingsAgain = settingsCopy({ statusLine: { type: 'command', command: 'bash ' + sl } });
  await runInstall(['--settings', settingsAgain], capture().io);
  assert.equal(await runUninstall(['--settings', settingsAgain], capture().io), 0);
  assert.equal(readFileSync(sl, 'utf8'), teed, 'nor does the statusLine of the rehearsal settings');
  assert.equal(await runUninstall(['--settings', settingsAgain, '--statusline', sl], capture().io), 0);
  assert.equal(readFileSync(sl, 'utf8'), readFileSync(STATUSLINE, 'utf8'), 'an explicit --statusline does');
});

test('safeToRemove refuses root, home, its parents and the directory holding the repo', () => {
  assert.equal(safeToRemove('/', '/Users/x', '/Users/x/code/sb/bin/sb.ts'), false);
  assert.equal(safeToRemove('/Users', '/Users/x', '/Users/x/code/sb/bin/sb.ts'), false);
  assert.equal(safeToRemove('/Users/x', '/Users/x', '/Users/x/code/sb/bin/sb.ts'), false);
  assert.equal(safeToRemove('/Users/x/code', '/Users/x', '/Users/x/code/sb/bin/sb.ts'), false);
  assert.equal(safeToRemove('/Users/x/.local/state/switchboard', '/Users/x', '/Users/x/code/sb/bin/sb.ts'), true);
});

test('artifactModules finds the files that call registerArtifact, whoever wrote them', () => {
  const src = join(dir, 'src');
  mkdirSync(join(src, 'menubar'), { recursive: true });
  writeFileSync(join(src, 'menubar', 'install.ts'), "import { registerArtifact } from '../install/artifacts.ts';\nregisterArtifact({ id: 'x' } as any);\n");
  writeFileSync(join(src, 'other.ts'), 'export const a = 1;\n');
  assert.deepEqual(artifactModules(src), [join(src, 'menubar', 'install.ts')]);
  assert.deepEqual(artifactModules(join(dir, 'missing')), []);
});

test('stopWatcher stops an "sb watch" it can identify and leaves any other process alone', async () => {
  mkdirSync(process.env.SWITCHBOARD_STATE_DIR!, { recursive: true });
  const pidFile = join(process.env.SWITCHBOARD_STATE_DIR!, 'watch.pid');
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const idle = ['-e', 'setTimeout(() => {}, 60000)', '--'];
  const watcher = spawn(process.execPath, [...idle, '/x/bin/sb.ts', 'watch', '--idle-exit'], { stdio: 'ignore' });
  const other = spawn(process.execPath, [...idle, '/x/other.js'], { stdio: 'ignore' });
  try {
    writeFileSync(pidFile, String(other.pid));
    assert.match(await stopWatcher(), /not an "sb watch"/);
    assert.ok(alive(other.pid!));
    writeFileSync(pidFile, String(watcher.pid));
    assert.match(await stopWatcher(), /stopped "sb watch"/);
    assert.ok(!alive(watcher.pid!));
    writeFileSync(pidFile, '99999999');
    assert.match(await stopWatcher(), /already gone/);
  } finally {
    watcher.kill();
    other.kill();
  }
});
