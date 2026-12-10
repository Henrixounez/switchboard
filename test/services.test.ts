import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectConfig, ServiceDef } from '../src/config.ts';
import { commandText, liveRun, logFile, nodeBinFor, recordedRun, startService, stateFile, stopService, tailLog, validName, type SvcDeps } from '../src/services/state.ts';
import { rowOf, serviceRows } from '../src/services/status.ts';
import { namesOf, restartNamed, startNamed, stopNamed, summarize } from '../src/services/control.ts';
import { listLines, runServices } from '../src/services/cli.ts';
import { agoShort, servicesPane, type ServicesView } from '../src/dash/services-pane.ts';
import { initialUi, menuEntries, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
let root = '';
beforeEach(() => { dir = tempDir(); root = join(dir, 'checkout'); mkdirSync(root, { recursive: true }); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

/** A scripted machine: processes (pid → start time), what was spawned and signalled; a SIGTERM ends a process unless it `ignores` it. */
function machine(opts: { ignoreTerm?: boolean; noPid?: boolean } = {}) {
  const procs = new Map<number, string>();
  const spawned: Array<{ cmd: string; argv: string[]; o: Record<string, any> }> = [];
  const signals: Array<[number, string]> = [];
  const clock = { t: T0 };
  let next = 7000;
  const deps: SvcDeps = {
    dir: join(dir, 'services'),
    env: { KEEP: 'yes', PATH: '/bin' },
    nvmVersions: join(dir, 'no-nvm'),
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    alive: (pid) => procs.has(pid),
    lstart: (pid) => procs.get(pid) ?? null,
    killGroup: (pid, sig) => { signals.push([pid, sig]); if (!procs.has(pid)) { const e: any = new Error('no'); e.code = 'ESRCH'; throw e; } if (sig === 'SIGKILL' || !opts.ignoreTerm) procs.delete(pid); },
    spawnFn: ((cmd: string, argv: string[], o: Record<string, any>) => {
      spawned.push({ cmd, argv, o });
      const pid = opts.noPid ? undefined : next++;
      if (pid) procs.set(pid, 'started-' + pid);
      return { pid, unref() {}, on() {} };
    }) as unknown as typeof spawn,
  };
  return { deps, procs, spawned, signals, clock };
}

test('names, command text, file names', () => {
  assert.equal(validName('api'), true);
  assert.equal(validName('web-2.dev_x'), true);
  assert.equal(validName('a/b'), false);
  assert.equal(validName(''), false);
  assert.equal(commandText(['yarn', 'dev']), 'yarn dev');
  assert.notEqual(stateFile('/a', 'api'), stateFile('/b', 'api'), 'the same name in two worktrees never clashes');
  assert.match(logFile('/a', 'api'), /services\/[0-9a-f]{8}-api\.log$/);
});

test('start: a string runs through sh -c, an argv directly; detached, output to the log, env merged, run recorded', () => {
  const m = machine();
  const r = startService(root, 'api', { command: 'yarn dev:api --port 3001', env: { EXTRA: '1' } }, m.deps);
  assert.equal(r.ok, true);
  assert.equal(m.spawned[0].cmd, 'sh');
  assert.deepEqual(m.spawned[0].argv, ['-c', 'yarn dev:api --port 3001']);
  assert.equal(m.spawned[0].o.detached, true);
  assert.equal(m.spawned[0].o.cwd, root);
  assert.equal(m.spawned[0].o.stdio[0], 'ignore');
  assert.equal(typeof m.spawned[0].o.stdio[1], 'number', 'stdout and stderr go to the log file');
  assert.equal(m.spawned[0].o.stdio[1], m.spawned[0].o.stdio[2]);
  assert.deepEqual({ k: m.spawned[0].o.env.KEEP, e: m.spawned[0].o.env.EXTRA }, { k: 'yes', e: '1' });
  const rec = recordedRun(root, 'api', m.deps.dir)!;
  assert.equal(rec.pid, 7000);
  assert.equal(rec.lstart, 'started-7000');
  assert.equal(rec.command, 'yarn dev:api --port 3001');
  assert.match(readFileSync(logFile(root, 'api', m.deps.dir), 'utf8'), /start: yarn dev:api --port 3001/);
  startService(root, 'web', { command: ['node', 'server.js', '--x'] }, m.deps);
  assert.equal(m.spawned[1].cmd, 'node');
  assert.deepEqual(m.spawned[1].argv, ['server.js', '--x']);
});

test('start: refuses a bad name, an empty command, a cwd outside the checkout, a missing cwd; does nothing twice; says when it cannot spawn', () => {
  const m = machine();
  assert.match(startService(root, 'a/b', { command: 'x' }, m.deps).message, /letters, digits/);
  assert.match(startService(root, 'a', { command: '  ' }, m.deps).message, /no command/);
  assert.match(startService(root, 'a', { command: [] }, m.deps).message, /no command/);
  assert.match(startService(root, 'a', { command: 'x', cwd: '../elsewhere' }, m.deps).message, /inside the checkout/);
  assert.match(startService(root, 'a', { command: 'x', cwd: 'nope' }, m.deps).message, /does not exist/);
  assert.equal(m.spawned.length, 0);
  mkdirSync(join(root, 'apps/api'), { recursive: true });
  assert.equal(startService(root, 'api', { command: 'x', cwd: 'apps/api' }, m.deps).ok, true);
  assert.equal(m.spawned[0].o.cwd, join(root, 'apps/api'));
  const again = startService(root, 'api', { command: 'x' }, m.deps);
  assert.match(again.message, /already runs \(pid 7000\)/);
  assert.equal(m.spawned.length, 1);
  const none = machine({ noPid: true });
  assert.match(startService(root, 'ghost', { command: ['nope'] }, none.deps).message, /could not start/);
  assert.equal(existsSync(stateFile(root, 'ghost', none.deps.dir)), false);
});

test('a test run never spawns a real service unless a spawn function is given', () => {
  assert.match(startService(root, 'api', { command: 'sleep 1' }, { dir: join(dir, 'services') }).message, /test run/);
});

test('liveRun: only the very process we started (a reused pid has another start time)', () => {
  const m = machine();
  startService(root, 'api', { command: 'x' }, m.deps);
  assert.equal(liveRun(root, 'api', m.deps)!.pid, 7000);
  m.procs.set(7000, 'a different process started later');
  assert.equal(liveRun(root, 'api', m.deps), null);
  m.procs.delete(7000);
  assert.equal(liveRun(root, 'api', m.deps), null);
  assert.equal(liveRun(root, 'unknown', m.deps), null);
  writeFileSync(stateFile(root, 'junk', m.deps.dir), '{nope');
  assert.equal(liveRun(root, 'junk', m.deps), null);
});

test('stop: SIGTERM to the process group; a stubborn one gets SIGKILL after the grace; a reused pid is never signalled', async () => {
  const m = machine();
  startService(root, 'api', { command: 'x' }, m.deps);
  const r = await stopService(root, 'api', m.deps);
  assert.equal(r.ok, true);
  assert.match(r.message, /api stopped/);
  assert.deepEqual(m.signals, [[7000, 'SIGTERM']]);
  assert.equal(existsSync(stateFile(root, 'api', m.deps.dir)), false);
  const s = machine({ ignoreTerm: true });
  startService(root, 'api', { command: 'x' }, s.deps);
  const k = await stopService(root, 'api', s.deps, 1000);
  assert.deepEqual(s.signals.map((x) => x[1]), ['SIGTERM', 'SIGKILL']);
  assert.match(k.message, /killed/);
  assert.ok(s.clock.t - T0 >= 1000, 'it waited the grace first');
  const u = machine();
  startService(root, 'api', { command: 'x' }, u.deps);
  u.procs.set(7000, 'someone else now');
  const n = await stopService(root, 'api', u.deps);
  assert.deepEqual(u.signals, [], 'not ours any more: never signalled');
  assert.match(n.message, /was not running/);
  assert.equal(existsSync(stateFile(root, 'api', u.deps.dir)), false);
});

test('a real process: started detached, seen alive, its whole group stopped', async () => {
  const deps = { dir: join(dir, 'services'), spawnFn: ((...a: Parameters<typeof spawn>) => spawn(...a)) as typeof spawn };
  const r = startService(root, 'sleeper', { command: 'sleep 60 & wait' }, deps);
  assert.equal(r.ok, true, r.message);
  try {
    assert.equal(liveRun(root, 'sleeper', deps)?.pid, r.run!.pid);
    const s = await stopService(root, 'sleeper', deps, 3000);
    assert.equal(s.ok, true, s.message);
    assert.equal(liveRun(root, 'sleeper', deps), null);
    const gone = (() => { try { process.kill(r.run!.pid, 0); return false; } catch { return true; } })();
    assert.equal(gone, true);
  } finally {
    try { process.kill(-r.run!.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

test('tailLog: the last lines, colour codes and carriage returns removed, nothing for no log', () => {
  const dirS = join(dir, 'services');
  mkdirSync(dirS, { recursive: true });
  writeFileSync(logFile(root, 'api', dirS), 'one\n\x1b[32mtwo\x1b[0m\r\nthree\n');
  assert.deepEqual(tailLog(root, 'api', 2, dirS), ['two', 'three']);
  assert.deepEqual(tailLog(root, 'nope', 2, dirS), []);
});

const pc = (over: Partial<ProjectConfig> = {}): ProjectConfig => ({ devStack: { ports: { api: { files: [], key: 'PORT', default: 3001 } } }, services: { api: { command: 'yarn api', port: 'api' }, worker: { command: ['node', 'w.js'] } }, ...over });
const held = (m: Array<[number, number[]]>) => new Map<number, number[]>(m);

test('rows: off, starting, up, exited, busy', () => {
  const def: ServiceDef = { command: 'x', port: 'api' };
  const run = { name: 'api', root, pid: 50, startedAt: T0, lstart: 'l', command: 'x' };
  const ps = [{ pid: 50, ppid: 1, tty: null }, { pid: 51, ppid: 50, tty: null }, { pid: 90, ppid: 1, tty: null }];
  assert.equal(rowOf('api', def, 3001, null, null, held([]), ps).state, 'off');
  assert.equal(rowOf('api', def, 3001, null, run, held([]), ps).state, 'exited');
  assert.equal(rowOf('api', def, 3001, run, run, held([]), ps).state, 'starting', 'alive, nothing listens yet');
  assert.equal(rowOf('api', def, 3001, run, run, held([[3001, [51]]]), ps).state, 'up', 'the listener is our child');
  const other = rowOf('api', def, 3001, run, run, held([[3001, [90]]]), ps);
  assert.deepEqual([other.state, other.busyPid], ['busy', 90], 'another process took the port first');
  const free = rowOf('api', def, 3001, null, null, held([[3001, [90]]]), ps);
  assert.deepEqual([free.state, free.busyPid], ['busy', 90], 'not running here, port taken');
  assert.equal(rowOf('worker', { command: 'x' }, null, run, run, held([]), ps).state, 'up', 'no port: running is up');
});

test('serviceRows: ports come from the dev stack config; no services, no rows', async () => {
  assert.deepEqual(await serviceRows(root, null), []);
  assert.deepEqual(await serviceRows(root, { devStack: undefined }), []);
  const m = machine();
  startService(root, 'api', { command: 'x', port: 'api' }, m.deps);
  const rows = await serviceRows(root, pc(), { ...m.deps, listeners: async () => held([[3001, [7000]]]), ps: () => [{ pid: 7000, ppid: 1, tty: null }] });
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.port]), [['api', 'up', 3001], ['worker', 'off', null]]);
});

test('control: a busy port is never started onto; names are checked; restart stops then starts', async () => {
  const m = machine();
  const cfg = pc();
  const deps = { ...m.deps, listeners: async () => held([[3001, [90]]]), ps: () => [] };
  const busy = await startNamed(root, cfg, ['api', 'worker'], deps);
  assert.equal(busy[0].ok, false);
  assert.match(busy[0].message, /port 3001 is held by pid 90/);
  assert.equal(busy[1].ok, true);
  assert.equal(m.spawned.length, 1, 'only the worker started');
  assert.deepEqual(namesOf(cfg, ['api', 'zzz']), { names: ['api'], unknown: ['zzz'] });
  assert.deepEqual(namesOf(cfg, 'all').names, ['api', 'worker']);
  const rs = await restartNamed(root, cfg, ['worker'], deps);
  assert.deepEqual(m.signals.map((s) => s[1]), ['SIGTERM']);
  assert.equal(m.spawned.length, 2);
  assert.match(summarize(rs), /worker started/);
  assert.match(summarize(await stopNamed(root, ['worker'], deps)), /worker stopped/);
  assert.equal(summarize([]), 'nothing to do');
});

test('sb services: the list lines, and a checkout without services says how to configure them', async () => {
  const rows = [
    { name: 'api', state: 'up' as const, command: 'yarn api', portName: 'api', port: 3001, pid: 12, startedAt: T0 - 90_000, busyPid: null },
    { name: 'web', state: 'busy' as const, command: 'x', portName: 'web', port: 3000, pid: null, startedAt: null, busyPid: 99 },
  ];
  const l = listLines(rows, T0);
  assert.match(l[0], /^● api +up +:3001 +pid 12 +1m +yarn api$/);
  assert.match(l[1], /^⚠ web +busy +:3000 .*held by pid 99/);
  const out: string[] = [];
  const err: string[] = [];
  assert.equal(await runServices(['list', '--dir', root], (s) => out.push(s), (s) => err.push(s)), 2, 'not a git checkout');
  const sw = process.cwd();
  assert.equal(await runServices(['start', '--dir', sw], (s) => out.push(s), (s) => err.push(s)), 1);
  assert.match(err.at(-1)!, /no services configured/);
  assert.equal(agoShort(T0 - 3 * 3_600_000 - 5 * 60_000, T0), '3h05');
});

/* ---------- the dashboard ---------- */

const rowsView = (state: 'up' | 'off' = 'off'): ServicesView => ({
  root: '/r', label: 'wt-one', configured: true, tailName: 'api', tail: ['listening on 3001', 'GET / 200'],
  rows: [
    { name: 'api', state, command: 'yarn api', portName: 'api', port: 3001, pid: state === 'up' ? 12 : null, startedAt: state === 'up' ? T0 - 5 * 60_000 : null, busyPid: null },
    { name: 'web', state: 'off', command: 'yarn web', portName: null, port: null, pid: null, startedAt: null, busyPid: null },
  ],
});
const sessionRow = { s: { id: 'a' }, info: { repoRoot: '/r' } } as any;
const ctxOf = (v?: ServicesView): DashCtx => ({ ...toCtx([sessionRow]), ...(v ? { services: v } : {}) });
const inp = (ctx: DashCtx): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: T0, peek: [], hiddenArchived: 0, ctx });
const sel = { ...initialUi(), selectedId: 'a' };

test('S opens the page for the selected session\'s checkout (every tab), and says what to do without one', () => {
  for (const tab of ['agents', 'board', 'day', 'insights'] as const) {
    assert.deepEqual(reduceDash({ ...sel, tab }, { t: 'char', ch: 'S' }, ctxOf(), T0).ui.services, { at: 0, root: '/r' }, tab);
  }
  const none = reduceDash(initialUi(), { t: 'char', ch: 'S' }, ctxOf(), T0);
  assert.equal(none.ui.services ?? null, null);
  assert.match(none.ui.flash!, /select a session/);
  assert.ok(menuEntries(sel, ctxOf()).some((m) => m.cmd === 'services' && m.key === 'S'));
  assert.ok(panelEntries(sel, ctxOf()).some((e) => e.key === 'S'));
});

test('page keys: enter starts an off service and stops a running one; r restarts; A / X act on all; esc closes', () => {
  const open = { ...sel, services: { at: 0, root: '/r' } };
  const k = (ui: typeof open, ch: string | null, v: ServicesView, t?: 'enter' | 'down' | 'esc') => reduceDash(ui, t ? { t } : { t: 'char', ch: ch! }, ctxOf(v), T0);
  assert.deepEqual(k(open, null, rowsView('off'), 'enter').action, { t: 'service', op: 'start', root: '/r', name: 'api' });
  assert.deepEqual(k(open, null, rowsView('up'), 'enter').action, { t: 'service', op: 'stop', root: '/r', name: 'api' });
  assert.deepEqual(k(open, ' ', rowsView('up')).action, { t: 'service', op: 'stop', root: '/r', name: 'api' });
  assert.deepEqual(k(open, 'r', rowsView('up')).action, { t: 'service', op: 'restart', root: '/r', name: 'api' });
  assert.deepEqual(k(open, 'A', rowsView()).action, { t: 'service', op: 'start-all', root: '/r' });
  assert.deepEqual(k(open, 'X', rowsView()).action, { t: 'service', op: 'stop-all', root: '/r' });
  const down = k(open, null, rowsView(), 'down').ui;
  assert.equal(down.services!.at, 1);
  assert.deepEqual(k(down as typeof open, null, rowsView(), 'enter').action, { t: 'service', op: 'start', root: '/r', name: 'web' });
  assert.equal(k(open, null, rowsView(), 'esc').ui.services, null);
  assert.equal(k(open, 'S', rowsView()).ui.services, null);
  assert.equal(k(open, 'q', rowsView()).action?.t, 'quit');
  // nothing read yet or another checkout's data: no action, no crash
  assert.equal(reduceDash(open, { t: 'enter' }, ctxOf(), T0).action, null);
  assert.equal(reduceDash(open, { t: 'char', ch: 'A' }, ctxOf({ ...rowsView(), root: '/other' }), T0).action, null);
});

test('page: rows, ports, ages, the log tail and the keys; a project without services shows the config hint', () => {
  const f = layoutFrame(inp(ctxOf(rowsView('up'))), { ...sel, services: { at: 0, root: '/r' } }, { cols: 130, rows: 24 }, false);
  assert.equal(f.geo.overlay, 'services');
  const body = f.lines.join('\n');
  assert.match(body, /services +wt-one/);
  assert.match(body, /▸ ● api +up +:3001 +pid 12 +5m/);
  assert.match(body, /○ web +off/);
  assert.match(body, /log: api/);
  assert.match(body, /listening on 3001/);
  assert.match(body, /enter start \/ stop · r restart/);
  const none = servicesPane({ at: 0 }, { ...rowsView(), configured: false, rows: [] }, 100, 12, (_c, s) => s, T0).lines.join('\n');
  assert.match(none, /no services configured/);
  assert.match(none, /"services": \{ "api"/);
  assert.match(servicesPane({ at: 0 }, undefined, 100, 6, (_c, s) => s, T0).lines.join('\n'), /reading/);
  const busy = { ...rowsView(), rows: [{ ...rowsView().rows[0], state: 'busy' as const, busyPid: 99 }] };
  assert.match(servicesPane({ at: 0 }, busy, 100, 10, (_c, s) => s, T0).lines.join('\n'), /port held by pid 99/);
});

test('page: a click selects a service, a second click starts it; the wheel moves; another checkout\'s data is not shown', () => {
  const ui = { ...sel, services: { at: 0, root: '/r' } };
  const ctx = ctxOf(rowsView());
  const f = layoutFrame(inp(ctx), ui, { cols: 130, rows: 24 }, false);
  const row = (i: number) => f.geo.bodyY + f.geo.entries[i].y;
  const x = f.geo.detailX! + 3;
  const first = reduceMouse(ui, { t: 'mouse', kind: 'press', x, y: row(1) }, ctx, f.geo, T0);
  assert.equal(first.ui.services!.at, 1);
  const second = reduceMouse(first.ui, { t: 'mouse', kind: 'press', x, y: row(1) }, ctx, f.geo, T0);
  assert.deepEqual(second.action, { t: 'service', op: 'start', root: '/r', name: 'web' });
  assert.equal(reduceMouse(ui, { t: 'mouse', kind: 'wheel-down', x, y: row(0) }, ctx, f.geo, T0).ui.services!.at, 1);
  assert.equal(reduceMouse(ui, { t: 'mouse', kind: 'press', x: 2, y: row(1) }, ctx, f.geo, T0).action, null, 'a click in the list column does nothing');
  const stale = layoutFrame(inp(ctxOf({ ...rowsView(), root: '/other' })), ui, { cols: 130, rows: 24 }, false).lines.join('\n');
  assert.match(stale, /reading/);
});

function nvmWith(versions: string[]): string {
  const nvm = join(dir, 'nvm');
  for (const v of versions) mkdirSync(join(nvm, v, 'bin'), { recursive: true });
  return nvm;
}

test('nvm: the Node version of .nvmrc comes first on the PATH: exact, else the newest of its major, else nothing', () => {
  const nvm = nvmWith(['v20.18.3', 'v24.18.0', 'v24.20.0', 'v26.13.0']);
  const rc = (s: string) => writeFileSync(join(root, '.nvmrc'), s);
  rc('26.13.0\n');
  assert.equal(nodeBinFor(root, nvm), join(nvm, 'v26.13.0', 'bin'));
  rc('v24.18.0');
  assert.equal(nodeBinFor(root, nvm), join(nvm, 'v24.18.0', 'bin'), 'exact wins over newer');
  rc('24.22.1');
  assert.equal(nodeBinFor(root, nvm), join(nvm, 'v24.20.0', 'bin'), 'not installed: the newest of the same major');
  rc('24');
  assert.equal(nodeBinFor(root, nvm), join(nvm, 'v24.20.0', 'bin'));
  rc('24.18');
  assert.equal(nodeBinFor(root, nvm), join(nvm, 'v24.18.0', 'bin'));
  rc('22.1.0');
  assert.equal(nodeBinFor(root, nvm), null, 'no Node 22 here: the PATH is left alone');
  rc('lts/*');
  assert.equal(nodeBinFor(root, nvm), null, 'an alias is not a version');
  assert.equal(nodeBinFor(join(dir, 'nowhere'), nvm), null);
  assert.equal(nodeBinFor(root, join(dir, 'no-nvm')), null);
});

test('start: the .nvmrc Node leads the PATH (and is said in the log); nvm: false and a missing .nvmrc leave it alone', () => {
  const nvm = nvmWith(['v26.13.0']);
  writeFileSync(join(root, '.nvmrc'), '26.13.0\n');
  const m = machine();
  m.deps.nvmVersions = nvm;
  startService(root, 'api', { command: 'x' }, m.deps);
  assert.equal(m.spawned[0].o.env.PATH, join(nvm, 'v26.13.0', 'bin') + ':/bin');
  assert.match(readFileSync(logFile(root, 'api', m.deps.dir), 'utf8'), /node: .*v26\.13\.0\/bin \(\.nvmrc\)/);
  startService(root, 'plain', { command: 'x', nvm: false }, m.deps);
  assert.equal(m.spawned[1].o.env.PATH, '/bin');
  startService(root, 'own', { command: 'x', env: { PATH: '/custom' } }, m.deps);
  assert.equal(m.spawned[2].o.env.PATH, '/custom', 'its own env wins');
  writeFileSync(join(root, '.nvmrc'), '99.0.0');
  startService(root, 'none', { command: 'x' }, m.deps);
  assert.equal(m.spawned[3].o.env.PATH, '/bin');
});
