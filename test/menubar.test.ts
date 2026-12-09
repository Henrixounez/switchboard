import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../src/state/model.ts';
import { artifacts } from '../src/install/artifacts.ts';
import { clean, installMenubar, menubarTitle, PLUGIN_NAME, pluginScript, pluginSourcePath, removeSwiftbarSetup, renderMenubar, uninstallMenubar, type SwiftBarEnv } from '../src/menubar.ts';
import { readInstallState, writeInstallState } from '../src/install/settings.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { buildRow } from '../src/dash/view.ts';
import { cleanup, tempDir } from './helpers.ts';

const NOW = 1_795_700_000_000;
function sess(n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + title, project: title, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
  };
}
const row = (s: Session) => buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW });
const OPTS = { node: '/nvm/bin/node', sb: '/code/switchboard/bin/sb.ts' };

/** A SwiftBar that lives in memory: nothing here reaches defaults, pgrep or open. */
function fakeSwiftBar(init: { pref?: string | null; installed?: boolean; running?: boolean; failWrite?: boolean } = {}) {
  const calls: string[] = [];
  const s = { pref: init.pref ?? null, installed: init.installed ?? true, running: init.running ?? false };
  const env: SwiftBarEnv = {
    readPref: async () => s.pref,
    writePref: async (p) => { calls.push('write ' + p); if (init.failWrite) throw new Error('boom'); s.pref = p; },
    deletePref: async () => { calls.push('delete'); s.pref = null; },
    appInstalled: () => s.installed,
    isRunning: async () => s.running,
    open: async (a) => { calls.push('open ' + a.join(' ')); },
  };
  return { env, calls, s };
}

test('menubar title counts what needs attention and takes the colour of the most urgent state', () => {
  assert.deepEqual(menubarTitle([sess(1, 'a', 'needs-you'), sess(2, 'b', 'working'), sess(3, 'c', 'working'), sess(4, 'd', 'working')]), { text: '✋1 ●3', color: '#d70015,#ff453a' });
  assert.equal(menubarTitle([sess(1, 'a', 'working')]).color, '#0a60ff,#64a8ff');
  assert.deepEqual(menubarTitle([sess(1, 'a', 'idle')]), { text: '○', color: '#6e6e73,#98989d' });
  assert.equal(menubarTitle([sess(1, 'a', 'done', { unseen: true })]).text, '✅1');
  assert.equal(menubarTitle([sess(1, 'a', 'done', { unseen: false })]).text, '✅1');
  assert.equal(menubarTitle([sess(1, 'a', 'stuck'), sess(2, 'b', 'working')]).color, '#c93400,#ff9f0a');
});

test('menubar output: title, ---, rows with absolute node and sb, param per argument, terminal=false', () => {
  const out = renderMenubar([row(sess(1, 'alpha', 'needs-you', { reason: { kind: 'permission', detail: 'Bash a | b' } })), row(sess(2, 'beta', 'working'))], { ...OPTS, quota: 'Quota 5h 34% → limit ~16:40', warning: '⚠ notifications blocked — System Settings › Notifications › terminal-notifier (sb doctor)' });
  const lines = out.trimEnd().split('\n');
  assert.equal(lines[0], '✋1 ●1 | color=#d70015,#ff453a');
  assert.equal(lines[1], '---');
  assert.match(lines[2], /^⚠ notifications blocked — System Settings › Notifications › terminal-notifier \(sb doctor\) \| color=/);
  assert.match(lines[3], /^Quota 5h 34% → limit ~16:40 \| /);
  const focus = lines.find((l) => l.startsWith('1 ✋ alpha'))!;
  assert.match(focus, /^1 ✋ alpha — permission: Bash a ¦ b 4m \| bash=\/nvm\/bin\/node param1=\/code\/switchboard\/bin\/sb\.ts param2=focus param3=id-1 terminal=false refresh=true color=/);
  assert.ok(lines.includes('Needs you | disabled=true size=11'));
  assert.ok(lines.includes('Working | disabled=true size=11'));
  assert.ok(lines.some((l) => /^Open dashboard \| bash=\/nvm\/bin\/node param1=\/code\/switchboard\/bin\/sb\.ts param2=dash terminal=true$/.test(l)));
  // every dropdown line has at most one parameter separator
  for (const l of lines) assert.ok(l.split(' | ').length <= 2, l);
});

test('menubar output with no session and no warning', () => {
  assert.equal(renderMenubar([], OPTS).split('\n')[0], '○ | color=#6e6e73,#98989d');
  assert.match(renderMenubar([], OPTS), /no Claude Code sessions/);
  assert.equal(clean('a | b\n c'), 'a ¦ b c');
});

test('menubar install: symlinks a generated script with absolute paths into the plugin folder, idempotent, never overwrites a foreign file', async () => {
  const dir = tempDir();
  const plugins = join(dir, 'plugins');
  mkdirSync(plugins);
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  const { env, calls } = fakeSwiftBar({ pref: plugins });
  try {
    const dry = await installMenubar({ env, dir: plugins, dryRun: true, ...OPTS });
    assert.equal(dry.code, 0);
    assert.equal(existsSync(join(plugins, PLUGIN_NAME)), false, 'a dry run writes nothing');
    const r = await installMenubar({ env, dir: plugins, ...OPTS });
    assert.equal(r.code, 0);
    const target = join(plugins, PLUGIN_NAME);
    assert.equal(lstatSync(target).isSymbolicLink(), true);
    assert.equal(readlinkSync(target), pluginSourcePath());
    assert.equal(readFileSync(target, 'utf8'), pluginScript(OPTS.node, OPTS.sb));
    assert.equal(statSync(target).mode & 0o111, 0o111, 'executable');
    assert.match(readFileSync(target, 'utf8'), /^exec '\/nvm\/bin\/node' --disable-warning=ExperimentalWarning '\/code\/switchboard\/bin\/sb\.ts' menubar/m);
    assert.match((await installMenubar({ env, dir: plugins, ...OPTS })).lines[0], /already linked/);
    // a pre-existing file of someone else
    writeFileSync(join(plugins, 'other.5s.sh'), '#!/bin/sh\n');
    const un = await uninstallMenubar({ dir: plugins });
    assert.equal(un.removed, true);
    assert.equal(existsSync(target), false);
    writeFileSync(target, 'mine');
    const foreign = await installMenubar({ env, dir: plugins, ...OPTS });
    assert.equal(foreign.code, 1);
    assert.equal(readFileSync(target, 'utf8'), 'mine');
    assert.equal((await uninstallMenubar({ dir: plugins })).removed, false, 'a file that is not our link is left alone');
    // a symlink to somewhere else is also foreign
    const dir2 = join(dir, 'p2');
    mkdirSync(dir2);
    symlinkSync('/etc/hosts', join(dir2, PLUGIN_NAME));
    assert.equal((await installMenubar({ env, dir: dir2, ...OPTS })).code, 1);
    assert.equal((await uninstallMenubar({ dir: dir2 })).removed, false, 'a link to somewhere else is not ours to remove');
    assert.equal(lstatSync(join(dir2, PLUGIN_NAME)).isSymbolicLink(), true);
    assert.deepEqual(calls, ['open -g -a SwiftBar'], 'only the first link asks SwiftBar to start, and --dir never touches the preference');
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
    cleanup(dir);
  }
});

test('menubar install: a missing folder is refused and uninstall without a folder does nothing', async () => {
  const missing = await installMenubar({ dir: '/definitely/not/here', env: fakeSwiftBar().env, ...OPTS });
  assert.equal(missing.code, 1);
  assert.match(missing.lines[0], /does not exist/);
  assert.equal((await uninstallMenubar({ env: fakeSwiftBar().env })).removed, false);
});

test('the SwiftBar plugin registers itself for "sb uninstall --purge"', () => {
  assert.ok(artifacts().some((a) => a.id === 'swiftbar-plugin'));
});

/** State and config dirs in a temp tree, restored afterwards. */
async function withDirs(fn: (d: { root: string; cfg: string; state: string }) => Promise<void>): Promise<void> {
  const root = tempDir();
  const prev = { s: process.env.SWITCHBOARD_STATE_DIR, c: process.env.SWITCHBOARD_CONFIG_DIR };
  process.env.SWITCHBOARD_STATE_DIR = join(root, 'state');
  process.env.SWITCHBOARD_CONFIG_DIR = join(root, 'config');
  try {
    await fn({ root, cfg: join(root, 'config'), state: join(root, 'state') });
  } finally {
    if (prev.s === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev.s;
    if (prev.c === undefined) delete process.env.SWITCHBOARD_CONFIG_DIR; else process.env.SWITCHBOARD_CONFIG_DIR = prev.c;
    cleanup(root);
  }
}

test('menubar install with SwiftBar\'s folder UNSET: creates the folder, writes the preference, links, reloads a running SwiftBar, and records both', async () => {
  await withDirs(async ({ cfg }) => {
    const sw = fakeSwiftBar({ pref: null, running: true });
    const folder = join(cfg, 'swiftbar');
    const r = await installMenubar({ env: sw.env, ...OPTS });
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.deepEqual(sw.calls, ['write ' + folder, 'open -g swiftbar://refreshallplugins']);
    assert.equal(lstatSync(join(folder, PLUGIN_NAME)).isSymbolicLink(), true);
    assert.deepEqual(readInstallState().swiftbar, { folderCreated: folder, prefSet: folder });
    // the preference is now set: a second run touches nothing
    const again = await installMenubar({ env: sw.env, ...OPTS });
    assert.equal(again.code, 0);
    assert.deepEqual(sw.calls, ['write ' + folder, 'open -g swiftbar://refreshallplugins'], 'no second write, no second reload');
    assert.deepEqual(readInstallState().swiftbar, { folderCreated: folder, prefSet: folder });
  });
});

test('menubar install with SwiftBar not running starts it instead of asking it to reload', async () => {
  await withDirs(async () => {
    const sw = fakeSwiftBar({ pref: null, running: false });
    assert.equal((await installMenubar({ env: sw.env, ...OPTS })).code, 0);
    assert.equal(sw.calls.at(-1), 'open -g -a SwiftBar');
  });
});

test('menubar install with a folder ALREADY set never writes the preference, creates no folder and records nothing', async () => {
  await withDirs(async ({ root, cfg }) => {
    const theirs = join(root, 'their-plugins');
    mkdirSync(theirs);
    const sw = fakeSwiftBar({ pref: theirs, running: true });
    const r = await installMenubar({ env: sw.env, ...OPTS });
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.equal(sw.calls.some((c) => c.startsWith('write') || c === 'delete'), false, sw.calls.join(','));
    assert.equal(sw.s.pref, theirs);
    assert.equal(existsSync(join(cfg, 'swiftbar')), false, 'no folder of ours');
    assert.equal(readInstallState().swiftbar, undefined);
    assert.equal(lstatSync(join(theirs, PLUGIN_NAME)).isSymbolicLink(), true);
  });
});

test('menubar install without SwiftBar.app prints the brew command and changes nothing; a dry run on an unset folder writes nothing', async () => {
  await withDirs(async ({ cfg }) => {
    const sw = fakeSwiftBar({ pref: null, installed: false });
    const r = await installMenubar({ env: sw.env, ...OPTS });
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /brew install --cask swiftbar/);
    assert.deepEqual(sw.calls, []);
    assert.equal(existsSync(cfg), false);
    const dry = await installMenubar({ env: fakeSwiftBar({ pref: null }).env, dryRun: true, ...OPTS });
    assert.equal(dry.code, 0);
    assert.match(dry.lines[0], /would create .*swiftbar.* defaults write com\.ameba\.SwiftBar PluginDirectory/);
    assert.equal(existsSync(cfg), false);
    assert.equal(readInstallState().swiftbar, undefined);
  });
});

test('a refused preference write leaves the preference unset and records only the folder; purge then removes just that empty folder', async () => {
  await withDirs(async ({ cfg }) => {
    const sw = fakeSwiftBar({ pref: null, failWrite: true });
    const r = await installMenubar({ env: sw.env, ...OPTS });
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /Cmd\+Shift\+G/);
    assert.equal(sw.s.pref, null);
    assert.deepEqual(readInstallState().swiftbar, { folderCreated: join(cfg, 'swiftbar') });
    const un = await removeSwiftbarSetup({ env: sw.env });
    assert.equal(un.removed, true);
    assert.equal(existsSync(join(cfg, 'swiftbar')), false);
    assert.equal(sw.calls.includes('delete'), false, 'a preference we never wrote is never deleted');
  });
});

test('purge undoes only what was recorded: the preference when it still holds our folder, the folder when empty', async () => {
  await withDirs(async ({ root, cfg }) => {
    const folder = join(cfg, 'swiftbar');
    // 1. nothing recorded (the owner set the preference by hand): nothing is deleted
    const hand = fakeSwiftBar({ pref: folder });
    mkdirSync(folder, { recursive: true });
    const none = await removeSwiftbarSetup({ env: hand.env });
    assert.equal(none.removed, false);
    assert.deepEqual(hand.calls, []);
    assert.equal(existsSync(folder), true, 'a folder we did not create stays');
    assert.equal(hand.s.pref, folder);
    // 2. recorded and still ours: preference deleted, empty folder removed, record cleared
    writeInstallState({ ...readInstallState(), swiftbar: { prefSet: folder, folderCreated: folder } });
    const ours = fakeSwiftBar({ pref: folder });
    const done = await removeSwiftbarSetup({ env: ours.env });
    assert.equal(done.removed, true, done.detail);
    assert.deepEqual(ours.calls, ['delete']);
    assert.equal(existsSync(folder), false);
    assert.equal(readInstallState().swiftbar, undefined);
    // 3. recorded, but the owner has since chosen another folder: the preference stays; a folder with files in it stays
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'mine.sh'), '#!/bin/sh\n');
    writeInstallState({ ...readInstallState(), swiftbar: { prefSet: folder, folderCreated: folder } });
    const moved = fakeSwiftBar({ pref: join(root, 'elsewhere') });
    const left = await removeSwiftbarSetup({ env: moved.env });
    assert.equal(left.removed, false);
    assert.deepEqual(moved.calls, []);
    assert.equal(moved.s.pref, join(root, 'elsewhere'));
    assert.equal(existsSync(join(folder, 'mine.sh')), true);
    assert.match(left.detail, /not the one we set/);
    assert.match(left.detail, /not empty/);
  });
});

test('the purge removes the link before the preference that finds it', () => {
  const ids = artifacts().map((a) => a.id);
  assert.ok(ids.includes('swiftbar-pref'));
  assert.ok(ids.indexOf('swiftbar-plugin') < ids.indexOf('swiftbar-pref'));
});

test('the real SwiftBar environment refuses to write or open under node --test', async () => {
  const { defaultSwiftBarEnv } = await import('../src/menubar.ts');
  await assert.rejects(defaultSwiftBarEnv.writePref('/x'), /refused under node --test/);
  await assert.rejects(defaultSwiftBarEnv.deletePref(), /refused under node --test/);
  await assert.rejects(defaultSwiftBarEnv.open(['-g', '-a', 'SwiftBar']), /refused under node --test/);
});
