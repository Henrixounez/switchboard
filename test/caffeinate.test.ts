import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { spawn } from 'node:child_process';
import { CAFF_DURATIONS, caffChip, caffFlags, describeCaffeinate, durationWords, leftText, parseCaffeinate, parseDuration, readCaffeinate, startCaffeinate, stopCaffeinate, type CaffDeps, type CaffeinateState } from '../src/caffeinate/state.ts';
import { runCaffeinate } from '../src/caffeinate/cli.ts';
import { caffeinateChip, caffeinatePane } from '../src/dash/caffeinate-pane.ts';
import { initialUi, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { strWidth } from '../src/dash/text.ts';
import { artifacts } from '../src/install/artifacts.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
let file = '';
beforeEach(() => { dir = tempDir(); file = join(dir, 'caffeinate.json'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const MIN = 60_000;

/** A scripted machine: the processes that exist (pid → command line), what was spawned and what was signalled. */
function machine(procs: Record<number, string> = {}, opts: { noPid?: boolean } = {}) {
  const spawned: Array<{ cmd: string; argv: string[]; opts: Record<string, unknown> }> = [];
  const killed: number[] = [];
  let next = 5000;
  const deps: CaffDeps = {
    now: () => T0,
    alive: (pid) => pid in procs,
    command: (pid) => procs[pid] ?? null,
    lstart: (pid) => (pid in procs ? 'L' + pid : null),
    kill: (pid) => { killed.push(pid); delete procs[pid]; },
    file,
    muteFile: join(dir, 'caffeinate-mute.json'),
    spawnFn: ((cmd: string, argv: string[], o: Record<string, unknown>) => {
      spawned.push({ cmd, argv, opts: o });
      const pid = opts.noPid ? undefined : next++;
      if (pid) procs[pid] = 'caffeinate ' + argv.join(' ');
      return { pid, unref() {}, on() {} };
    }) as unknown as typeof spawn,
  };
  return { deps, spawned, killed, procs };
}

const run = (o: Partial<CaffeinateState> = {}): CaffeinateState => ({ pid: 4242, flags: '-ims', startedAt: T0 - 5 * MIN, until: null, by: 'manual', ...o });

test('flags: -ims keeps the system awake, -dims adds the display', () => {
  assert.equal(caffFlags(false), '-ims');
  assert.equal(caffFlags(true), '-dims');
});

test('parseDuration: units are required, 0 / forever mean until stopped, under a minute is refused', () => {
  assert.equal(parseDuration('90m'), 5400);
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(parseDuration(' 1H '), 3600);
  assert.equal(parseDuration('forever'), null);
  assert.equal(parseDuration('0'), null);
  assert.equal(parseDuration('2'), undefined, 'hours or minutes? it asks for a unit');
  assert.equal(parseDuration(''), undefined);
  assert.equal(parseDuration('soon'), undefined);
  assert.equal(parseDuration('0m'), undefined);
});

test('wording: time left, the chip, the status line, the duration', () => {
  assert.equal(leftText(72 * MIN), '1h12');
  assert.equal(leftText(125 * MIN), '2h05');
  assert.equal(leftText(40 * MIN), '40m');
  assert.equal(leftText(20_000), '1m', 'a part minute rounds up: it is still on');
  assert.equal(leftText(0), '<1m');
  assert.equal(leftText(-5), '<1m');
  assert.equal(caffChip(null, T0), null);
  assert.equal(caffChip(run(), T0), '☕ on');
  assert.equal(caffChip(run({ until: T0 + 72 * MIN }), T0), '☕ 1h12');
  assert.equal(describeCaffeinate(null, T0), 'off');
  assert.match(describeCaffeinate(run({ flags: '-dims', until: T0 + 40 * MIN }), T0), /on · caffeinate -dims · 40m left \(until \d\d:\d\d\)/);
  assert.match(describeCaffeinate(run(), T0), /until stopped/);
  assert.equal(durationWords(null), 'until stopped');
  assert.equal(durationWords(3600), '1 hour');
  assert.equal(durationWords(14400), '4 hours');
  assert.equal(durationWords(5400), '90 minutes');
});

test('parseCaffeinate drops anything that is not a run', () => {
  assert.deepEqual(parseCaffeinate({ pid: 7, flags: '-dims', startedAt: 1, until: 9 }), { pid: 7, flags: '-dims', startedAt: 1, until: 9, by: 'manual' });
  assert.equal(parseCaffeinate({ pid: 7, flags: '-dims', startedAt: 1 })!.until, null);
  assert.equal(parseCaffeinate(null), null);
  assert.equal(parseCaffeinate({ pid: 1, flags: '-ims', startedAt: 1 }), null, 'pid 1 is never ours');
  assert.equal(parseCaffeinate({ pid: 7, flags: '-x; rm -rf', startedAt: 1 }), null, 'only the two flag sets we write');
  assert.equal(parseCaffeinate({ pid: 7, flags: '-ims' }), null);
});

test('start: a detached caffeinate with the flags (and -t for a timed run), recorded in the file', () => {
  const m = machine();
  const r = startCaffeinate({ display: true, seconds: 7200 }, m.deps);
  assert.equal(r.ok, true);
  assert.equal(m.spawned.length, 1);
  assert.equal(m.spawned[0].cmd, 'caffeinate');
  assert.deepEqual(m.spawned[0].argv, ['-dims', '-t', '7200']);
  assert.equal(m.spawned[0].opts.detached, true);
  assert.equal(m.spawned[0].opts.stdio, 'ignore');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 5000, flags: '-dims', startedAt: T0, until: T0 + 7200_000, by: 'manual', lstart: 'L5000' });
  assert.deepEqual(r.state, { pid: 5000, flags: '-dims', startedAt: T0, until: T0 + 7200_000, by: 'manual', lstart: 'L5000' });
  assert.match(r.message, /caffeinate -dims, 2 hours/);
  const forever = startCaffeinate({ display: false, seconds: null }, machine().deps);
  assert.equal(forever.state!.until, null);
});

test('start with a run in progress replaces it: the old caffeinate is stopped first', () => {
  const m = machine({ 4242: 'caffeinate -ims' });
  writeFileSync(file, JSON.stringify(run()));
  const r = startCaffeinate({ display: true, seconds: null }, m.deps);
  assert.equal(r.ok, true);
  assert.deepEqual(m.killed, [4242]);
  assert.equal(readCaffeinate(m.deps)!.pid, 5000);
});

test('start says so when caffeinate cannot run (no pid: not macOS, or not on the PATH) and leaves no file', () => {
  const m = machine({}, { noPid: true });
  const r = startCaffeinate({ display: false, seconds: null }, m.deps);
  assert.equal(r.ok, false);
  assert.match(r.message, /could not start caffeinate/);
  assert.equal(existsSync(file), false);
});

test('a test run never spawns the real caffeinate', () => {
  const r = startCaffeinate({ display: false, seconds: null }, { file });
  assert.equal(r.ok, false);
  assert.match(r.message, /test run/);
  assert.equal(existsSync(file), false);
});

test('read: alive and a caffeinate, else nothing (ended timer, dead pid, a pid some other process reused)', () => {
  writeFileSync(file, JSON.stringify(run({ pid: 4301, until: T0 + MIN })));
  assert.equal(readCaffeinate({ ...machine({ 4301: '/usr/bin/caffeinate -ims -t 60' }).deps })!.pid, 4301);
  assert.equal(readCaffeinate({ ...machine({ 4301: '/usr/bin/caffeinate -ims -t 60' }).deps, now: () => T0 + MIN }), null, 'the timer ended');
  assert.equal(readCaffeinate(machine({}).deps), null, 'dead pid');
  writeFileSync(file, JSON.stringify(run({ pid: 4302 })));
  assert.equal(readCaffeinate(machine({ 4302: '/Applications/Safari.app/Contents/MacOS/Safari' }).deps), null, 'pid reuse after a reboot');
  assert.equal(readCaffeinate({ ...machine().deps, file: join(dir, 'nothing.json') }), null);
  writeFileSync(file, '{not json');
  assert.equal(readCaffeinate(machine().deps), null);
});

test('read asks ps once per run, not on every refresh', () => {
  writeFileSync(file, JSON.stringify(run({ pid: 4401 })));
  const m = machine({ 4401: 'caffeinate -ims' });
  let asked = 0;
  const deps = { ...m.deps, command: (pid: number) => { asked++; return m.procs[pid] ?? null; } };
  for (let i = 0; i < 5; i++) assert.ok(readCaffeinate(deps));
  assert.equal(asked, 1);
});

test('stop: signals the pid only while it still is a caffeinate; the file goes either way', () => {
  const m = machine({ 4242: 'caffeinate -ims' });
  writeFileSync(file, JSON.stringify(run()));
  const r = stopCaffeinate(m.deps);
  assert.equal(r.ok, true);
  assert.deepEqual(m.killed, [4242]);
  assert.equal(existsSync(file), false);
  assert.match(r.message, /stopped/);
  // a pid that was reused: never signalled
  const m2 = machine({ 4242: '/usr/bin/vim notes.md' });
  writeFileSync(file, JSON.stringify(run()));
  const r2 = stopCaffeinate(m2.deps);
  assert.deepEqual(m2.killed, []);
  assert.equal(existsSync(file), false);
  assert.match(r2.message, /was not running/);
  // nothing recorded
  assert.match(stopCaffeinate(machine().deps).message, /was not running/);
});

test('sb caffeinate: usage errors exit 2, status prints the state, off with nothing running is fine', () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = [(s: string) => out.push(s), (s: string) => err.push(s)] as const;
  assert.equal(runCaffeinate(['nonsense'], ...io), 2);
  assert.equal(runCaffeinate(['on', '--for', '2'], ...io), 2, 'a bare number is refused');
  assert.equal(runCaffeinate(['on', '--for'], ...io), 2);
  assert.match(err.join('\n'), /usage|duration with a unit/);
  assert.equal(runCaffeinate([], ...io), 0);
  assert.equal(out.at(-1), 'keep-awake: off');
  writeFileSync(file, JSON.stringify(run({ pid: process.pid })));
  // our own pid is alive but is not a caffeinate: status must not claim it runs
  assert.equal(runCaffeinate(['status'], ...io), 0);
  assert.equal(out.at(-1), 'keep-awake: off');
  writeFileSync(file, JSON.stringify(run({ pid: 999_999_999 })));
  assert.equal(runCaffeinate(['off'], ...io), 0);
  assert.equal(existsSync(file), false);
});

/* ---------- the dashboard ---------- */

const view = (state: CaffeinateState | null) => ({ state });
const ctxOf = (state: CaffeinateState | null = null): DashCtx => ({ ...toCtx([]), caffeinate: view(state) });
const inp = (ctx: DashCtx): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: T0, peek: [], hiddenArchived: 0, ctx });
const press = (ui: ReturnType<typeof initialUi>, ch: string, ctx: DashCtx) => reduceDash(ui, { t: 'char', ch }, ctx, T0);

test('K opens the overlay on every tab, the cursor on the mode that runs; esc closes', () => {
  for (const tab of ['agents', 'gitlab', 'board', 'day', 'insights'] as const) {
    assert.deepEqual(press({ ...initialUi(), tab }, 'K', ctxOf()).ui.caffeinate, { at: 0, dur: 0 }, tab);
  }
  assert.deepEqual(press(initialUi(), 'K', ctxOf(run({ flags: '-dims' }))).ui.caffeinate, { at: 1, dur: 0 });
  const open = press(initialUi(), 'K', ctxOf()).ui;
  assert.equal(reduceDash(open, { t: 'esc' }, ctxOf(), T0).ui.caffeinate, null);
  assert.equal(reduceDash(open, { t: 'char', ch: 'q' } as never, ctxOf(), T0).action?.t, 'quit');
});

test('overlay keys: ↑↓ choose, enter starts the chosen mode for the chosen duration, K / enter on stop stops', () => {
  const open = press(initialUi(), 'K', ctxOf()).ui;
  assert.deepEqual(reduceDash(open, { t: 'enter' }, ctxOf(), T0).action, { t: 'caffeinate', op: 'start', display: false, seconds: null });
  const down = reduceDash(open, { t: 'down' }, ctxOf(), T0).ui;
  assert.equal(down.caffeinate!.at, 1);
  assert.deepEqual(reduceDash(down, { t: 'enter' }, ctxOf(), T0).action, { t: 'caffeinate', op: 'start', display: true, seconds: null });
  const twoH = press(press(down, 't', ctxOf()).ui, 't', ctxOf()).ui;
  assert.equal(CAFF_DURATIONS[twoH.caffeinate!.dur], 7200);
  assert.deepEqual(reduceDash(twoH, { t: 'enter' }, ctxOf(), T0).action, { t: 'caffeinate', op: 'start', display: true, seconds: 7200 });
  assert.deepEqual(press(twoH, ' ', ctxOf()).action, { t: 'caffeinate', op: 'start', display: true, seconds: 7200 });
  // the duration wraps both ways
  assert.equal(CAFF_DURATIONS[press(open, '-', ctxOf()).ui.caffeinate!.dur], 28800);
  assert.equal(press(press(open, '-', ctxOf()).ui, '+', ctxOf()).ui.caffeinate!.dur, 0);
  // the cursor stays inside the three rows
  let ui = open;
  for (let i = 0; i < 6; i++) ui = reduceDash(ui, { t: 'down' }, ctxOf(), T0).ui;
  assert.equal(ui.caffeinate!.at, 2);
  assert.match(reduceDash(ui, { t: 'enter' }, ctxOf(), T0).ui.flash!, /nothing is running/);
  assert.deepEqual(reduceDash(ui, { t: 'enter' }, ctxOf(run()), T0).action, { t: 'caffeinate', op: 'stop' });
  // K inside: off when it runs, else on with the chosen mode
  assert.deepEqual(press(open, 'K', ctxOf(run())).action, { t: 'caffeinate', op: 'stop' });
  assert.deepEqual(press(down, 'K', ctxOf()).action, { t: 'caffeinate', op: 'start', display: true, seconds: null });
});

test('the overlay is listed in the ? menu and the ACTIONS panel', () => {
  assert.ok(panelEntries(initialUi(), ctxOf()).some((e) => e.key === 'K' && /keep awake/.test(e.short)));
  const running = panelEntries(initialUi(), ctxOf(run()));
  assert.ok(running.some((e) => e.key === 'K'));
});

test('header chip: "☕ 1h12" while a timed run goes, "☕ on" until stopped, nothing while off; it is not drawn when off', () => {
  const timed = ctxOf(run({ until: T0 + 72 * MIN }));
  assert.equal(caffeinateChip(timed.caffeinate, T0), '☕ 1h12');
  assert.match(layoutFrame(inp(timed), initialUi(), { cols: 100, rows: 20 }, false).lines[0], /☕ 1h12/);
  assert.match(layoutFrame(inp(ctxOf(run())), initialUi(), { cols: 100, rows: 20 }, false).lines[0], /☕ on/);
  assert.doesNotMatch(layoutFrame(inp(ctxOf()), initialUi(), { cols: 100, rows: 20 }, false).lines[0], /☕/);
  assert.equal(caffeinateChip(undefined, T0), null);
});

test('overlay: the status, three choices, the durations and the keys; geometry says overlay "caffeinate"', () => {
  const off = layoutFrame(inp(ctxOf()), { ...initialUi(), caffeinate: { at: 0, dur: 2 } }, { cols: 120, rows: 24 }, false);
  assert.equal(off.geo.overlay, 'caffeinate');
  const body = off.lines.join('\n');
  assert.match(body, /keep awake/);
  assert.match(body, /○ off/);
  assert.match(body, /▸ keep the Mac awake {10,}-ims/, 'the flags line up in a column');
  assert.match(body, /keep the Mac and the screen awake {2}-dims/);
  assert.match(body, /stop \(nothing is running\)/);
  assert.match(body, /\[2h\]/);
  assert.match(body, /2 hours/);
  assert.match(body, /enter go/);
  assert.match(body, /no idle, disk or system sleep/);
  const on = layoutFrame(inp(ctxOf(run({ flags: '-dims', until: T0 + 40 * MIN }))), { ...initialUi(), caffeinate: { at: 1, dur: 0 } }, { cols: 120, rows: 24 }, false).lines.join('\n');
  assert.match(on, /☕ on · caffeinate -dims · 40m left/);
  assert.match(on, /-dims +● running/);
  assert.doesNotMatch(on, /stop \(nothing is running\)/);
  const narrow = layoutFrame(inp(ctxOf()), { ...initialUi(), caffeinate: { at: 0, dur: 0 } }, { cols: 60, rows: 24 }, false).lines.join('\n');
  assert.match(narrow, /keep the Mac awake/);
  const pane = caffeinatePane({ at: 0, dur: 0 }, view(null), 80, 12, (_c, s) => s, T0);
  assert.equal(pane.lines.length, 12);
  assert.equal(pane.entries.length, 3);
});

test('mouse: a click on the chip is K; in the overlay a click selects a row, a second one runs it, the wheel moves', () => {
  const ctx = ctxOf(run({ until: T0 + 72 * MIN }));
  const f = layoutFrame(inp(ctx), initialUi(), { cols: 100, rows: 20 }, false);
  const chip = f.geo.caffChip!;
  assert.ok(chip);
  assert.equal(chip.x1 - chip.x0, strWidth('☕ 1h12'));
  assert.ok(f.lines[0].includes('☕ 1h12'));
  assert.deepEqual(reduceMouse(initialUi(), { t: 'mouse', kind: 'press', x: chip.x0, y: 0 }, ctx, f.geo, T0).ui.caffeinate, { at: 0, dur: 0 });
  assert.equal(reduceMouse(initialUi(), { t: 'mouse', kind: 'press', x: chip.x1 + 4, y: 0 }, ctx, f.geo, T0).ui.caffeinate ?? null, null);
  const ui = { ...initialUi(), caffeinate: { at: 0, dur: 0 } };
  const open = layoutFrame(inp(ctxOf()), ui, { cols: 100, rows: 20 }, false);
  const row = (i: number) => open.geo.bodyY + open.geo.entries[i].y;
  const sel = reduceMouse(ui, { t: 'mouse', kind: 'press', x: open.geo.detailX! + 3, y: row(1) }, ctxOf(), open.geo, T0);
  assert.equal(sel.ui.caffeinate!.at, 1);
  assert.equal(sel.action, null);
  const go = reduceMouse(sel.ui, { t: 'mouse', kind: 'press', x: open.geo.detailX! + 3, y: row(1) }, ctxOf(), open.geo, T0);
  assert.deepEqual(go.action, { t: 'caffeinate', op: 'start', display: true, seconds: null });
  assert.equal(reduceMouse(ui, { t: 'mouse', kind: 'wheel-down', x: open.geo.detailX! + 3, y: row(0) }, ctxOf(), open.geo, T0).ui.caffeinate!.at, 1);
});

test('sb uninstall --purge knows the keep-awake run: nothing running is reported as such, a stale file is dropped', async () => {
  const a = artifacts().find((x) => x.id === 'caffeinate');
  assert.ok(a, 'registered');
  writeFileSync(join(dir, 'caffeinate.json'), JSON.stringify(run({ pid: 999_999_999 })));
  const r = await a!.remove();
  assert.equal(r.removed, false);
  assert.match(r.detail, /no caffeinate was running/);
  assert.equal(existsSync(join(dir, 'caffeinate.json')), false);
});

test('identity: a run recorded with its start time is the same process only while the start time matches', () => {
  const m = machine({ 4242: 'caffeinate -ims' });
  writeFileSync(file, JSON.stringify(run({ lstart: 'L4242' })));
  assert.equal(readCaffeinate(m.deps)!.pid, 4242);
  // after a reboot the pid is another caffeinate (the user's own): not ours, never signalled
  const other = machine({ 4242: 'caffeinate -dims -w 123' });
  other.deps.lstart = () => 'Mon Jan  1 00:00:00 2026';
  writeFileSync(file, JSON.stringify(run({ pid: 4242, startedAt: T0 - 1, lstart: 'L4242' })));
  assert.equal(readCaffeinate(other.deps), null);
  const r = stopCaffeinate(other.deps);
  assert.deepEqual(other.killed, []);
  assert.match(r.message, /was not running/);
});

test('stop: a failed signal leaves the file (something can still stop it); a process that is already gone is just stopped', () => {
  const m = machine({ 4242: 'caffeinate -ims' });
  writeFileSync(file, JSON.stringify(run()));
  const denied = stopCaffeinate({ ...m.deps, kill: () => { const e: any = new Error('EPERM'); e.code = 'EPERM'; throw e; } });
  assert.equal(denied.ok, false);
  assert.equal(existsSync(file), true);
  const gone = stopCaffeinate({ ...m.deps, kill: () => { const e: any = new Error('ESRCH'); e.code = 'ESRCH'; throw e; } });
  assert.equal(gone.ok, true);
  assert.equal(existsSync(file), false);
});
