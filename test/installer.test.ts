import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { addHooks, addStatuslineTee, assertTestSafePath, HOOK_SPECS, installedEvents, installHooksInFile, isOurs, removeHooks, removeStatuslineTee, statuslineTeeInFile, uninstallHooksInFile } from '../src/install/settings.ts';
import { hooksCheck, nodeSupportsStripping } from '../src/install/doctor.ts';
import { cleanup, tempDir } from './helpers.ts';

// installHooksInFile records what it added in the state dir: keep that off the real machine
let stateTmp = '';
beforeEach(() => { stateTmp = tempDir(); process.env.SWITCHBOARD_STATE_DIR = stateTmp; });
afterEach(() => { cleanup(stateTmp); delete process.env.SWITCHBOARD_STATE_DIR; });

const FIXTURE = join(import.meta.dirname, 'fixtures', 'settings.real.json');
const STATUSLINE = join(import.meta.dirname, 'fixtures', 'statusline.real.sh');
const opts = { nodePath: '/Users/x/.nvm/versions/node/v24/bin/node', scriptPath: '/Users/x/code/switchboard/bin/sb.ts' };
const real = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));

const flatCommands = (s: any) => Object.values<any>(s.hooks).flatMap((groups) => groups.flatMap((g: any) => g.hooks.map((h: any) => h.command + ' ' + (h.args ?? []).join(' '))));

test('install keeps every existing key and every existing hook, verbatim', () => {
  const before = real();
  const after = addHooks(before, opts);
  for (const k of Object.keys(before)) if (k !== 'hooks') assert.deepEqual(after[k], before[k], k);
  const mine = (h: any) => isOurs(h);
  for (const [event, groups] of Object.entries<any>(before.hooks)) {
    const kept = after.hooks[event].filter((g: any) => !g.hooks.every(mine));
    assert.deepEqual(kept, groups, event);
  }
  const cmds = flatCommands(after);
  for (const needle of ['rtk hook claude', '~/.claude/hooks/discovery-nudge', '~/.claude/hooks/seam-gate', '~/.claude/hooks/handoff-reminder']) {
    assert.ok(cmds.some((c) => c.includes(needle)), needle);
  }
});

test('install does not mutate its input and preserves key order', () => {
  const before = real();
  const snapshot = JSON.stringify(before);
  const after = addHooks(before, opts);
  assert.equal(JSON.stringify(before), snapshot);
  assert.deepEqual(Object.keys(after), Object.keys(before));
});

test('install registers every event with absolute node and script paths', () => {
  const after = addHooks(real(), opts);
  assert.deepEqual(installedEvents(after).sort(), HOOK_SPECS.map((s) => s.event).sort());
  const stop = after.hooks.Stop.at(-1).hooks[0];
  assert.equal(stop.command, opts.nodePath);
  assert.deepEqual(stop.args, [opts.scriptPath, 'hook', 'Stop', '--title']);
  assert.equal(stop.async, undefined);
  const post = after.hooks.PostToolUse.at(-1).hooks[0];
  assert.equal(post.async, true);
  assert.ok(post.args[0].startsWith('/'));
  const pre = after.hooks.PreToolUse.at(-1);
  assert.equal(pre.matcher, 'AskUserQuestion|ExitPlanMode');
});

test('install is idempotent: twice gives the same settings, one handler per event', () => {
  const once = addHooks(real(), opts);
  const twice = addHooks(once, opts);
  assert.deepEqual(twice, once);
  for (const event of installedEvents(twice)) assert.equal(twice.hooks[event].flatMap((g: any) => g.hooks).filter(isOurs).length, 1, event);
});

test('reinstall with another path replaces ours without touching theirs', () => {
  const once = addHooks(real(), opts);
  const moved = addHooks(once, { ...opts, scriptPath: '/elsewhere/switchboard/bin/sb.ts' });
  assert.ok(!JSON.stringify(moved).includes('/Users/x/code/switchboard'));
  assert.equal(flatCommands(moved).filter((c) => c.includes('rtk hook claude')).length, 1);
});

test('uninstall restores the original settings exactly', () => {
  const before = real();
  assert.deepEqual(removeHooks(addHooks(before, opts)), before);
});

test('sync-all makes every hook synchronous with --title', () => {
  const after = addHooks(real(), { ...opts, syncAll: true });
  for (const event of installedEvents(after)) {
    const h = after.hooks[event].flatMap((g: any) => g.hooks).find(isOurs);
    assert.equal(h.async, undefined, event);
    assert.ok(h.args.includes('--title'), event);
  }
});

test('shell-string form is recognised as ours too', () => {
  assert.equal(isOurs({ type: 'command', command: "'/n/node' '/r/bin/sb.ts' hook Stop" }), true);
  assert.equal(isOurs({ type: 'command', command: 'rtk hook claude' }), false);
});

test('file install writes a timestamped backup of the original and changes nothing on a repeat', () => {
  const dir = tempDir();
  try {
    const target = join(dir, 'settings.json');
    copyFileSync(FIXTURE, target);
    const original = readFileSync(target, 'utf8');
    const r1 = installHooksInFile(target, opts, new Date('2026-11-26T14:00:00Z'));
    assert.equal(r1.changed, true);
    assert.match(r1.backup!, /settings\.json\.switchboard-backup-20261126-140000$/);
    assert.equal(readFileSync(r1.backup!, 'utf8'), original);
    const afterFirst = readFileSync(target, 'utf8');
    const r2 = installHooksInFile(target, opts, new Date('2026-11-26T14:05:00Z'));
    assert.equal(r2.changed, false);
    assert.equal(r2.backup, null);
    assert.equal(readFileSync(target, 'utf8'), afterFirst);
    assert.equal(readdirSync(dir).filter((f) => f.includes('backup')).length, 1);
    const u = uninstallHooksInFile(target, new Date('2026-11-26T14:10:00Z'));
    assert.equal(u.changed, true);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), real());
  } finally {
    cleanup(dir);
  }
});

test('two backups in the same second never overwrite each other', () => {
  const dir = tempDir();
  try {
    const target = join(dir, 'settings.json');
    copyFileSync(FIXTURE, target);
    const original = readFileSync(target, 'utf8');
    const same = new Date('2026-11-26T14:00:00Z');
    const a = installHooksInFile(target, opts, same);
    const b = uninstallHooksInFile(target, same);
    assert.notEqual(a.backup, b.backup);
    assert.equal(readFileSync(a.backup!, 'utf8'), original);
  } finally {
    cleanup(dir);
  }
});

test('a malformed settings.json is never overwritten', () => {
  const dir = tempDir();
  try {
    const target = join(dir, 'settings.json');
    writeFileSync(target, '{ not json');
    assert.throws(() => installHooksInFile(target, opts));
    assert.equal(readFileSync(target, 'utf8'), '{ not json');
    assert.equal(readdirSync(dir).length, 1);
  } finally {
    cleanup(dir);
  }
});

test('a missing settings.json is created without a backup', () => {
  const dir = tempDir();
  try {
    const target = join(dir, 'new', 'settings.json');
    const r = installHooksInFile(target, opts);
    assert.equal(r.changed, true);
    assert.equal(r.backup, null);
    assert.ok(existsSync(target));
  } finally {
    cleanup(dir);
  }
});

test('statusline tee goes right after input=$(cat), is idempotent and removable', () => {
  const script = readFileSync(STATUSLINE, 'utf8');
  const withTee = addStatuslineTee(script);
  const lines = withTee.split('\n');
  const i = lines.findIndex((l) => l.trim() === 'input=$(cat)');
  assert.ok(lines[i + 1].includes('# switchboard-tee'));
  assert.ok(lines[i + 1].includes('statusline'));
  assert.equal(addStatuslineTee(withTee), withTee);
  assert.equal(removeStatuslineTee(withTee), script);
  assert.throws(() => addStatuslineTee('echo hi\n'));
});

test('statusline tee on a temp copy keeps a backup', () => {
  const dir = tempDir();
  try {
    const target = join(dir, 'statusline.sh');
    copyFileSync(STATUSLINE, target);
    const r = statuslineTeeInFile(target, false, new Date('2026-11-26T14:00:00Z'));
    assert.equal(r.changed, true);
    assert.equal(readFileSync(r.backup!, 'utf8'), readFileSync(STATUSLINE, 'utf8'));
    assert.equal(statuslineTeeInFile(target, false).changed, false);
    assert.equal(statuslineTeeInFile(target, true).changed, true);
    assert.equal(readFileSync(target, 'utf8'), readFileSync(STATUSLINE, 'utf8'));
  } finally {
    cleanup(dir);
  }
});

test('under node --test the tee refuses any path outside the temp dirs, before reading it, and follows a symlinked temp dir', () => {
  // a path that does not exist: if the guard ever stops refusing, the failure is an ENOENT, never an edit of a real script
  const home = join(homedir(), '.claude', 'switchboard-guard-probe-does-not-exist.sh');
  assert.throws(() => statuslineTeeInFile(home, true), /test tried to write a real file/);
  assert.throws(() => assertTestSafePath('/etc/hosts'), /real file/);
  assert.throws(() => assertTestSafePath(join(tmpdir(), '../../../../../etc/escape.sh')), /real file/, 'a .. out of the temp dir is outside it');
  const dir = tempDir();
  try {
    assert.doesNotThrow(() => assertTestSafePath(join(dir, 'a.sh')));
    assert.doesNotThrow(() => assertTestSafePath(join(dir, 'not', 'yet', 'created.sh')));
    const link = join(dir, 'link');
    symlinkSync(homedir(), link);
    assert.throws(() => assertTestSafePath(join(link, '.claude', 'statusline-command.sh')), /real file/, 'a symlink inside temp that leads home is home');
  } finally {
    cleanup(dir);
  }
});

test('doctor: hooks check reports none / partial / complete; node version gate', () => {
  assert.equal(hooksCheck(real()).level, 'fail');
  assert.equal(hooksCheck(addHooks(real(), opts)).level, 'ok');
  const partial = addHooks(real(), opts);
  delete partial.hooks.Stop;
  assert.equal(hooksCheck(partial).level, 'warn');
  assert.equal(nodeSupportsStripping('v24.21.0'), true);
  assert.equal(nodeSupportsStripping('v22.12.0'), false);
  assert.equal(nodeSupportsStripping('v22.18.1'), true);
  assert.equal(nodeSupportsStripping('v20.19.0'), false);
});
