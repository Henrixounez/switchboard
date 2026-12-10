import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, type spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.ts';
import { planIsEmpty, planLines, planTeardown, runTeardown, summarizeSteps, type TeardownDeps, type TeardownPlan } from '../src/teardown/teardown.ts';
import { runTeardownCli, type TeardownIo } from '../src/teardown/cli.ts';
import { startService, type SvcDeps } from '../src/services/state.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import type { TabInfo } from '../src/reconcile.ts';
import { initialUi, menuEntries, reduceDash, toCtx } from '../src/dash/keys.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
let main = '';
let wt = '';
const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
beforeEach(() => {
  dir = realpathSync(tempDir());
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  main = join(dir, 'main');
  mkdirSync(main);
  sh(main, 'init', '-q', '-b', 'main');
  sh(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  wt = join(dir, 'wt');
  sh(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
});
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const cfg = () => resolveConfig({ projects: { [main]: { devStack: { ports: { api: { files: [], key: 'PORT', default: 41234 } } }, services: { api: { command: 'x', port: 'api' } } } } });
const session = (o: Record<string, unknown> = {}) => ({ id: 's1', title: 'My feature', cwd: wt, pid: 500, tty: 'ttys004', state: 'ended' as const, ...o });

/** A scripted machine for services (pids), listeners, ps and signals. */
function world(opts: { alivePids?: number[]; ignoreTerm?: number[] } = {}) {
  const procs = new Map<number, string>();
  (opts.alivePids ?? []).forEach((p) => procs.set(p, 'l' + p));
  const signals: Array<[number, string]> = [];
  const svc: Partial<SvcDeps> = {
    dir: join(dir, 'svcs'), now: () => T0, sleep: async () => {},
    alive: (p) => procs.has(p), lstart: (p) => procs.get(p) ?? null,
    killGroup: (p, sig) => { signals.push([p, sig]); procs.delete(p); },
    spawnFn: ((_c: string) => { procs.set(8000, 'l8000'); return { pid: 8000, unref() {}, on() {} }; }) as unknown as typeof spawn,
  };
  const deps = (o: Partial<TeardownDeps> = {}): Partial<TeardownDeps> => ({
    svc,
    listeners: async () => new Map([[41234, [8001, 8002, 8003]]]),
    ps: () => [{ pid: 8000, ppid: 1, tty: null }, { pid: 8001, ppid: 8000, tty: null }, { pid: 8002, ppid: 1, tty: null }, { pid: 8003, ppid: 1, tty: null }],
    cwdOf: async () => new Map([[8001, wt + '/apps/api'], [8002, wt], [8003, '/elsewhere']]),
    comm: async (p) => 'node' + p,
    lstart: async (p) => 'L' + p,
    alive: (p) => procs.has(p),
    kill: (p, sig) => { signals.push([p, sig]); if (!opts.ignoreTerm?.includes(p) || sig === 'SIGKILL') procs.delete(p); },
    sleep: async () => {},
    protect: () => [1, 2],
    tidy: { ps: () => '  600     1 ttys004   601   600 /usr/bin/login\n  601   600 ttys004   601   601 -zsh\n', records: () => [], ownTty: () => 'ttys009', alive: () => false },
    ...o,
  });
  return { procs, signals, svc, deps };
}

const tabs: TabInfo[] = [{ windowId: 1, tabIndex: 1, tty: 'ttys004', title: 'feat', selected: false, windowFrontmost: false, appFrontmost: false }];
const adapter = (closed: string[] = []): TerminalAdapter => ({ name: 'fake', listTabs: async () => tabs, focusTab: async () => true, setTitle: async () => true, frontmostTty: async () => null, closeTab: async (t) => { closed.push(t); return true; } });

test('plan: running services, the dev servers that run from this checkout (not ours, not elsewhere), the idle tab of an ended session', async () => {
  const w = world();
  assert.equal(startService(wt, 'api', { command: 'x', port: 'api' }, w.svc).ok, true);
  const p = await planTeardown(session(), cfg(), adapter(), {}, w.deps());
  assert.equal(p.root, wt);
  assert.equal(p.mainRoot, main);
  assert.equal(p.branch, 'feat');
  assert.deepEqual(p.services, ['api']);
  assert.deepEqual(p.listeners.map((l) => [l.port, l.pid, l.comm, l.lstart]), [[41234, 8002, 'node8002', 'L8002']], '8001 belongs to our service (child of 8000); 8003 is another checkout');
  assert.equal(p.tab, 'ttys004');
  assert.deepEqual(p.notes, []);
  assert.equal(planIsEmpty(p), false);
});

test('plan: a session that still runs keeps its tab and worktree; a protected pid is never listed; a busy tab is left', async () => {
  const w = world({ alivePids: [500] });
  const live = await planTeardown(session({ state: 'working' }), cfg(), adapter(), {}, w.deps({ protect: () => [8002] }));
  assert.equal(live.alive, true);
  assert.equal(live.tab, null);
  assert.match(live.notes[0], /still runs/);
  assert.deepEqual(live.listeners, [], 'a session that still runs: its dev servers are not in the plan');
  assert.deepEqual(live.services, []);
  assert.equal(live.tree!.removable, false);
  assert.match(live.tree!.why, /still runs/);
  const busy = await planTeardown(session(), cfg(), adapter(), {}, world().deps({ tidy: { ps: () => '  600     1 ttys004   602   600 /usr/bin/login\n  601   600 ttys004   602   601 -zsh\n  602   601 ttys004   602   602 node\n', records: () => [], ownTty: () => 'ttys009', alive: () => false } }));
  assert.equal(busy.tab, null);
  assert.match(busy.notes[0], /runs something else/);
});

test('plan: the worktree may go only when clean and nothing would be lost', async () => {
  const w = world();
  const ended = (merged: boolean) => planTeardown(session(), cfg(), adapter(), { merged }, w.deps());
  const noUpstream = await ended(false);
  assert.equal(noUpstream.tree!.removable, false, 'a branch with no upstream and no merged MR may hold work only here');
  assert.match(noUpstream.tree!.why, /no upstream/);
  assert.equal((await ended(true)).tree!.removable, true, 'its MR is merged');
  writeFileSync(join(wt, 'wip.txt'), 'x');
  const dirty = await ended(true);
  assert.equal(dirty.tree!.removable, false);
  assert.match(dirty.tree!.why, /uncommitted/);
  const onMain = await planTeardown(session({ cwd: main }), cfg(), adapter(), { merged: true }, w.deps());
  assert.equal(onMain.tree, null, 'a main checkout is never offered for removal');
});

test('plan lines say what would happen and what stays', async () => {
  const w = world();
  startService(wt, 'api', { command: 'x', port: 'api' }, w.svc);
  const lines = planLines(await planTeardown(session(), cfg(), adapter(), { merged: true }, w.deps()));
  assert.match(lines[0], /teardown My feature \(feat, worktree wt\)/);
  assert.ok(lines.some((l) => /stop 1 service: api/.test(l)));
  assert.ok(lines.some((l) => /stop 1 dev server .*:41234 node8002 \(pid 8002\)/.test(l)));
  assert.ok(lines.some((l) => /close its Terminal tab ttys004/.test(l)));
  assert.ok(lines.some((l) => /clean, nothing would be lost.*--worktree/.test(l)));
  const empty: TeardownPlan = { session: { id: 'x', title: 't', tty: null }, root: null, mainRoot: null, branch: null, worktree: null, alive: false, services: [], listeners: [], tab: null, tree: null, notes: [] };
  assert.match(planLines(empty).join('\n'), /nothing to tear down/);
});

test('run: services stopped, listeners stopped (SIGKILL for one that ignores SIGTERM), the tab closed; the worktree only on request', async () => {
  const w = world({ ignoreTerm: [8002], alivePids: [8002] });
  startService(wt, 'api', { command: 'x', port: 'api' }, w.svc);
  const closed: string[] = [];
  const plan = await planTeardown(session(), cfg(), adapter(closed), { merged: true }, w.deps());
  const rs = await runTeardown(plan, {}, w.deps(), adapter(closed), 300);
  assert.deepEqual(rs.map((r) => r.step), ['service', 'listener', 'tab']);
  assert.ok(rs.every((r) => r.ok), summarizeSteps(rs));
  assert.deepEqual(w.signals.filter(([p]) => p === 8002).map((s) => s[1]), ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(closed, ['ttys004']);
  assert.equal(existsSync(wt), true, 'no worktree flag: the worktree stays');
  assert.match(summarizeSteps(rs), /api stopped · :41234 node8002 killed · tab ttys004 closed/);
});

test('run --worktree removes a clean, merged worktree with git itself; a refusal is reported, never forced', async () => {
  const w = world();
  const plan = await planTeardown(session(), cfg(), adapter(), { merged: true }, w.deps());
  const rs = await runTeardown(plan, { worktree: true }, realGit(w.deps()), adapter(), 100);
  assert.equal(rs.at(-1)!.step, 'worktree');
  assert.equal(rs.at(-1)!.ok, true, summarizeSteps(rs));
  assert.equal(existsSync(wt), false);
  // not removable: nothing is run and it says why
  const w2 = world();
  sh(main, 'worktree', 'add', '-q', '-b', 'feat2', wt);
  const kept = await planTeardown(session(), cfg(), adapter(), { merged: false }, w2.deps());
  let called = false;
  const r2 = await runTeardown(kept, { worktree: true }, w2.deps({ gitWrite: async () => { called = true; return { ok: true, out: '' }; } }), adapter(), 100);
  assert.equal(called, false);
  assert.match(r2.at(-1)!.message, /worktree kept \(no upstream/);
  // git refusing (a file appeared after the plan) is not overridden
  const clean = await planTeardown(session(), cfg(), adapter(), { merged: true }, w2.deps());
  writeFileSync(join(wt, 'late.txt'), 'x');
  const r3 = await runTeardown(clean, { worktree: true }, realGit(w2.deps()), adapter(), 100);
  assert.equal(r3.at(-1)!.ok, false);
  assert.match(r3.at(-1)!.message, /git refused/);
  assert.equal(existsSync(wt), true);
});

const realGit = (d: Partial<TeardownDeps>): Partial<TeardownDeps> => { const { gitWrite: _drop, ...rest } = d as TeardownDeps; void _drop; return rest; };

function io(answer = true, interactive = true) {
  const out: string[] = []; const err: string[] = [];
  const i: TeardownIo = { log: (s) => out.push(s), err: (s) => err.push(s), ask: async () => answer, interactive };
  return { out, err, i };
}

test('sb teardown: usage, --dry-run shows only, no terminal needs --yes, n does nothing, y runs, an empty plan does nothing', async () => {
  const w = world();
  startService(wt, 'api', { command: 'x', port: 'api' }, w.svc);
  const mk = async () => planTeardown(session(), cfg(), adapter(), {}, w.deps());
  const c = cfg();
  assert.equal(await runTeardownCli([], adapter(), c, io().i), 2);
  const dry = io();
  assert.equal(await runTeardownCli(['--dry-run'], adapter(), c, dry.i, w.deps(), await mk()), 0);
  assert.match(dry.out.join('\n'), /stop 1 service/);
  assert.deepEqual(w.signals, []);
  const pipe = io(true, false);
  assert.equal(await runTeardownCli([], adapter(), c, pipe.i, w.deps(), await mk()), 1);
  assert.match(pipe.err[0], /--yes/);
  const no = io(false);
  assert.equal(await runTeardownCli([], adapter(), c, no.i, w.deps(), await mk()), 0);
  assert.match(no.out.at(-1)!, /nothing done/);
  assert.deepEqual(w.signals, []);
  const yes = io(true);
  assert.equal(await runTeardownCli(['--yes'], adapter(), c, yes.i, w.deps(), await mk()), 0);
  assert.ok(yes.out.some((l) => /✓ api stopped/.test(l)));
  const empty = io();
  const emptyPlan = await planTeardown(session({ tty: null }), cfg(), adapter(), {}, world().deps({ listeners: async () => new Map() }));
  assert.equal(await runTeardownCli(['--yes'], adapter(), c, empty.i, w.deps(), emptyPlan), 0);
  assert.match(empty.out.join('\n'), /nothing to tear down/);
});

test('dash: the menu offers it for the selected session (and says when its MR is on production); choosing it asks the runner for a plan', () => {
  const row = (onProduction: boolean | null) => ({ s: { id: 'a', title: 'Feature A' }, info: null, ship: onProduction === null ? undefined : [{ onProduction }] }) as any;
  const ui = { ...initialUi(), selectedId: 'a' };
  assert.equal(menuEntries(initialUi(), toCtx([row(null)])).some((m) => m.cmd === 'teardown'), false, 'nothing selected: no entry');
  const plain = menuEntries(ui, toCtx([row(null)])).find((m) => m.cmd === 'teardown')!;
  assert.match(plain.label, /^tear down Feature A… /);
  assert.match(menuEntries(ui, toCtx([row(true)])).find((m) => m.cmd === 'teardown')!.label, /\(its MR is on production\)/);
  assert.doesNotMatch(menuEntries(ui, toCtx([row(false)])).find((m) => m.cmd === 'teardown')!.label, /production/);
  const r = reduceDash({ ...ui, menu: { q: '', cmd: 'teardown' } }, { t: 'enter' }, toCtx([row(null)]), T0);
  assert.deepEqual(r.action, { t: 'teardown-plan', id: 'a' });
  const none = reduceDash({ ...initialUi(), menu: { q: '', cmd: 'teardown' } }, { t: 'enter' }, toCtx([]), T0);
  assert.equal(none.action, null);
});

test('plan: our own ancestors are never candidates', async () => {
  const w = world();
  const p = await planTeardown(session(), cfg(), adapter(), {}, w.deps({ protect: () => [8002, 8001] }));
  assert.deepEqual(p.listeners, []);
});

test('plan: another live session in the same checkout keeps its servers and its worktree', async () => {
  const w = world({ alivePids: [777] });
  startService(wt, 'api', { command: 'x', port: 'api' }, w.svc);
  const p = await planTeardown(session(), cfg(), adapter(), { merged: true, others: [{ id: 'other', cwd: wt + '/apps', pid: 777, state: 'working' }] }, w.deps());
  assert.deepEqual(p.services, []);
  assert.deepEqual(p.listeners, []);
  assert.match(p.notes[0], /another session still works in this checkout/);
  assert.equal(p.tree!.removable, false);
  assert.match(p.tree!.why, /another session works here/);
  const gone = await planTeardown(session(), cfg(), adapter(), { merged: true, others: [{ id: 'other', cwd: wt, pid: 777, state: 'ended' }] }, w.deps());
  assert.deepEqual(gone.services, ['api'], 'an ended one does not count');
});

test('plan: from a main checkout, a server of a worktree below it is not ours to stop', async () => {
  const nested = join(main, '.claude', 'worktrees', 'x');
  sh(main, 'worktree', 'add', '-q', '-b', 'nested', nested);
  const w = world();
  const p = await planTeardown(session({ cwd: main }), cfg(), adapter(), {}, w.deps({ cwdOf: async () => new Map([[8001, main + '/apps/api'], [8002, nested + '/apps/api'], [8003, main]]) }));
  assert.deepEqual(p.listeners.map((l) => l.pid), [8001, 8003]);
});

test('run: the plan may be minutes old: a pid that no longer is the listed process is left alone; a running session is refused', async () => {
  const w = world({ alivePids: [8001, 8002] });
  const plan = await planTeardown(session(), cfg(), adapter(), {}, w.deps());
  assert.deepEqual(plan.listeners.map((l) => l.pid), [8001, 8002]);
  const reused = await runTeardown(plan, {}, w.deps({ lstart: async (p) => 'another start time ' + p }), undefined, 100);
  assert.deepEqual(w.signals, []);
  assert.ok(reused.filter((r) => r.step === 'listener').every((r) => /not the process that was listed: left alone/.test(r.message)));
  const refused = await runTeardown({ ...plan, alive: true }, { worktree: true }, w.deps(), adapter(), 100);
  assert.deepEqual(refused.map((r) => r.ok), [false]);
  assert.match(refused[0].message, /still runs: nothing done/);
  assert.deepEqual(w.signals, []);
  assert.match(planLines({ ...plan, alive: true }).join('\n'), /nothing is touched while the session runs/);
});
