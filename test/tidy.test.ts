import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commName, closeIdleTabs, findIdleTabs, parseTtyProcs, pickIdleTabs, shellOnly, tabLine } from '../src/tidy/tidy.ts';
import { runTidy } from '../src/tidy/cli.ts';
import { CLOSE_SCRIPT, NOT_RUNNING } from '../src/terminal/terminal-app.ts';
import { initialUi, menuEntries, reduceDash, toCtx } from '../src/dash/keys.ts';
import type { TabInfo } from '../src/reconcile.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import type { HookRecord } from '../src/state/model.ts';
import { T0 } from './helpers.ts';

// pid ppid tty tpgid pgid comm
const PS = [
  '  100     1 ttys001   101   100 /usr/bin/login',
  '  101   100 ttys001   101   101 -zsh',
  '  200     1 ttys002   201   200 /usr/bin/login',
  '  201   200 ttys002   201   201 /opt/homebrew/bin/fish',
  '  300     1 ttys003   302   300 /usr/bin/login',
  '  301   300 ttys003   302   301 -zsh',
  '  302   301 ttys003   302   302 node',
  '  400     1 ttys004   401   400 /usr/bin/login',
  '  401   400 ttys004   401   401 /Users/x/.local/bin/claude',
  '  500     1 ttys006   502   500 /usr/bin/login',
  '  501   500 ttys006   502   501 -bash',
  '  502   501 ttys006   502   502 /usr/bin/vim',
  '  600     1 ttys007   602   600 /usr/bin/login',
  '  601   600 ttys007   602   601 -zsh',
  '  602   601 ttys007   602   602 /bin/bash',
  '  999     1 ??       -1   999 /sbin/launchd',
].join('\n');

const tab = (tty: string, o: Partial<TabInfo> = {}): TabInfo => ({ windowId: 1, tabIndex: 1, tty, title: 'a tab', selected: false, windowFrontmost: false, appFrontmost: false, ...o });
const rec = (o: Partial<HookRecord>): HookRecord => ({ sessionId: 's', cwd: '/x', transcriptPath: null, pid: 401, tty: 'ttys004', name: null, state: 'working', reason: null, since: T0, lastEvent: 'x', lastEventAt: T0, startedAt: T0, turnStartedAt: null, workerIds: [], backgroundTasks: 0, lastMessage: null, seenAt: null, compactions: 0, endReason: null, healedBy: null, ...o });

test('ps by tty: processes grouped, the controlling-tty-less ones dropped, names without path or login dash', () => {
  const by = parseTtyProcs(PS);
  assert.deepEqual([...by.keys()], ['ttys001', 'ttys002', 'ttys003', 'ttys004', 'ttys006', 'ttys007']);
  assert.equal(by.get('ttys001')!.length, 2);
  assert.equal(commName('-zsh'), 'zsh');
  assert.equal(commName('/opt/homebrew/bin/fish'), 'fish');
  assert.equal(commName('/Users/x/.local/bin/claude'), 'claude');
  assert.equal(commName('/opt/zsh x/vim'), 'vim', 'the whole path is the name: a directory with a space in it is not a shell');
});

test('shellOnly: login + shells, or nothing at all; anything else (node, claude, vim) makes the tab busy', () => {
  const by = parseTtyProcs(PS);
  assert.equal(shellOnly(by.get('ttys001')), true);
  assert.equal(shellOnly(by.get('ttys002')), true);
  assert.equal(shellOnly(by.get('ttys003')), false, 'a node server behind the shell');
  assert.equal(shellOnly(by.get('ttys004')), false, 'claude');
  assert.equal(shellOnly(by.get('ttys006')), false, 'vim');
  assert.equal(shellOnly(by.get('ttys007')), false, 'a script in a sub-shell is in the foreground: bash deploy.sh');
  assert.equal(shellOnly(undefined), true, 'the shell exited: no process left on the tty');
});

test('pickIdleTabs: idle shells, exited shells and ended sessions; never busy tabs, the own tab or a live session', () => {
  const tabs = [tab('ttys001', { windowId: 2, tabIndex: 1, title: 'one' }), tab('ttys002', { title: 'fishy' }), tab('ttys003'), tab('ttys004'), tab('ttys005', { title: 'gone' }), tab('ttys006'), tab('ttys008', { windowId: 3 })];
  const records = [rec({ tty: 'ttys002', pid: 4000, state: 'ended' }), rec({ tty: 'ttys008', pid: 777 })];
  const alive = (pid: number) => pid === 777;
  const got = pickIdleTabs(tabs, parseTtyProcs(PS), records, 'ttys001', alive);
  assert.deepEqual(got.map((t) => [t.tty, t.reason]), [['ttys002', 'ended session'], ['ttys005', 'shell exited']], 'own tab ttys001 and busy 003/004/006 stay');
  const all = pickIdleTabs(tabs, parseTtyProcs(PS), [], null, alive);
  assert.deepEqual(all.map((t) => [t.tty, t.reason]), [['ttys002', 'idle shell'], ['ttys005', 'shell exited'], ['ttys001', 'idle shell'], ['ttys008', 'shell exited']], 'sorted by window then tab');
  assert.match(tabLine(got[0]), /ttys002 +window 1 tab 1 +fishy +\[ended session\]/);
});

function fakeAdapter(tabs: TabInfo[], closeOk: (tty: string) => boolean = () => true) {
  const closed: string[] = [];
  const a: TerminalAdapter = { name: 'fake', listTabs: async () => tabs, focusTab: async () => true, setTitle: async () => true, frontmostTty: async () => null, closeTab: async (tty) => { closed.push(tty); return closeOk(tty); } };
  return { a, closed };
}
const deps = (ps: string = PS) => ({ ps: () => ps, records: () => [] as HookRecord[], ownTty: () => 'ttys009', alive: () => false });

test('close: each tab is checked again right before it closes; a tab that got busy is left', async () => {
  const f = fakeAdapter([tab('ttys001'), tab('ttys002'), tab('ttys005')]);
  const listed = await findIdleTabs(f.a, deps());
  assert.equal(listed.length, 3);
  // by the time we close, something runs on ttys002
  const r = await closeIdleTabs(f.a, listed.map((t) => t.tty), deps(PS + '\n  900   201 ttys002   900   900 node'));
  assert.deepEqual(r.closed, ['ttys001', 'ttys005']);
  assert.deepEqual(r.skipped, ['ttys002']);
  assert.deepEqual(f.closed, ['ttys001', 'ttys005'], 'the busy one never reached the adapter');
  // the own tab is never closed, even when asked
  assert.deepEqual((await closeIdleTabs(f.a, ['ttys009'], deps())).skipped, ['ttys009']);
  // an adapter that cannot close
  const none = { ...f.a, closeTab: undefined };
  assert.deepEqual((await closeIdleTabs(none, ['ttys001'], deps())).skipped, ['ttys001']);
  // a tab that will not close is reported, not counted
  const stubborn = fakeAdapter([tab('ttys001')], () => false);
  assert.deepEqual((await closeIdleTabs(stubborn.a, ['ttys001'], deps())).skipped, ['ttys001']);
});

function io(answer = true, interactive = true) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { log: (s: string) => out.push(s), err: (s: string) => err.push(s), ask: async () => answer, interactive } };
}

test('sb tidy: nothing to do, --dry-run lists only, y closes, n leaves, no terminal needs --yes, --yes does not ask', async () => {
  const idle = () => fakeAdapter([tab('ttys001'), tab('ttys003')]);
  const none = io();
  assert.equal(await runTidy([], fakeAdapter([tab('ttys003')]).a, none.io, deps()), 0);
  assert.match(none.out[0], /no idle tab/);
  const dry = io(); const a1 = idle();
  assert.equal(await runTidy(['--dry-run'], a1.a, dry.io, deps()), 0);
  assert.match(dry.out.join('\n'), /1 idle tab:\n  ttys001/);
  assert.deepEqual(a1.closed, []);
  const no = io(false); const a2 = idle();
  assert.equal(await runTidy([], a2.a, no.io, deps()), 0);
  assert.deepEqual(a2.closed, []);
  assert.match(no.out.at(-1)!, /left as they are/);
  const yes = io(true); const a3 = idle();
  assert.equal(await runTidy([], a3.a, yes.io, deps()), 0);
  assert.deepEqual(a3.closed, ['ttys001']);
  assert.match(yes.out.at(-1)!, /closed 1$/);
  const pipe = io(true, false); const a4 = idle();
  assert.equal(await runTidy([], a4.a, pipe.io, deps()), 1);
  assert.match(pipe.err[0], /--yes/);
  assert.deepEqual(a4.closed, []);
  const force = io(false, false); const a5 = idle();
  assert.equal(await runTidy(['--yes'], a5.a, force.io, deps()), 0);
  assert.deepEqual(a5.closed, ['ttys001']);
  const cant = io();
  assert.equal(await runTidy([], { ...fakeAdapter([]).a, closeTab: undefined }, cant.io, deps()), 1);
});

test('the close script, like every other tab script, never launches Terminal', () => {
  assert.ok(CLOSE_SCRIPT.includes(NOT_RUNNING('"missing"')));
  assert.match(CLOSE_SCRIPT, /if tc is 1 then\n +close w/, 'a window of one tab closes as a window');
  assert.match(CLOSE_SCRIPT, /is not target then return "unsafe"[\s\S]*keystroke "w"/, 'a shared window: the keystroke only after the tab is verified to be the selected one');
  assert.doesNotMatch(CLOSE_SCRIPT, /close \(tab/, 'Terminal tabs do not understand close');
});

test('dash: the ? menu lists it and choosing it asks the runner to look (no key of its own)', () => {
  const ctx = toCtx([]);
  const e = menuEntries(initialUi(), ctx).find((m) => m.cmd === 'tidy');
  assert.ok(e && e.key === null);
  const r = reduceDash({ ...initialUi(), menu: { q: '', cmd: 'tidy' } }, { t: 'enter' }, ctx, T0);
  assert.deepEqual(r.action, { t: 'tidy-scan' });
});

test('a failed ps (no output) closes nothing: every tab would look like an exited shell', async () => {
  const f = fakeAdapter([tab('ttys001'), tab('ttys003'), tab('ttys004')]);
  assert.deepEqual(await findIdleTabs(f.a, deps('')), []);
  assert.deepEqual(await findIdleTabs(f.a, deps('   \n  garbage line\n')), []);
  const r = await closeIdleTabs(f.a, ['ttys001', 'ttys003'], deps(''));
  assert.deepEqual(r.skipped, ['ttys001', 'ttys003']);
  assert.deepEqual(f.closed, []);
});

test('each tab is looked at again right before it closes (closing takes seconds)', async () => {
  const f = fakeAdapter([tab('ttys001'), tab('ttys002')]);
  let calls = 0;
  const d = { ...deps(), ps: () => { calls++; return calls >= 2 ? PS + '\n  700   201 ttys002   700   700 /usr/bin/vim' : PS; } };
  const r = await closeIdleTabs(f.a, ['ttys001', 'ttys002'], d);
  assert.deepEqual(r.closed, ['ttys001']);
  assert.deepEqual(r.skipped, ['ttys002'], 'vim started on the second tab while the first was closing');
  assert.equal(calls, 2, 'one look per tab');
});
