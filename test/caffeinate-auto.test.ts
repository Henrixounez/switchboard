import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUTO_GRACE_MS, AUTO_RENEW_MS, AUTO_RUN_S, autoDecide, countWorking, makeAutoTick } from '../src/caffeinate/auto.ts';
import { AUTO_MUTE_MS, autoMutedUntil, muteAuto, stopCaffeinate, type CaffDeps, type CaffeinateState } from '../src/caffeinate/state.ts';
import { caffeinateConfig, resolveConfig } from '../src/config.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import type { HookRecord } from '../src/state/model.ts';
import { watchLoop } from '../src/notify/watch.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const MIN = 60_000;
const run = (o: Partial<CaffeinateState> = {}): CaffeinateState => ({ pid: 4242, flags: '-ims', startedAt: T0, until: T0 + AUTO_RUN_S * 1000, by: 'auto', ...o });
const rec = (o: Partial<HookRecord> = {}): HookRecord => ({ sessionId: 's', cwd: '/x', transcriptPath: null, pid: 10, tty: null, name: null, state: 'working', reason: null, since: T0, lastEvent: 'x', lastEventAt: T0 - MIN, startedAt: T0 - 10 * MIN, turnStartedAt: null, workerIds: [], backgroundTasks: 0, lastMessage: null, seenAt: null, compactions: 0, endReason: null, healedBy: null, ...o });
const base = { enabled: true, working: 1, run: null as CaffeinateState | null, now: T0, idleSince: null as number | null, mutedUntil: 0 };

test('countWorking: working records whose claude is alive and not stuck', () => {
  const alive = (p: number) => p !== 99;
  const rs = [rec(), rec({ pid: 99 }), rec({ state: 'done' }), rec({ lastEventAt: T0 - 50 * MIN }), rec({ pid: null })];
  assert.equal(countWorking(rs, T0, 45, alive), 2);
});

test('config: off by default, the two flags are read, junk falls back', () => {
  assert.deepEqual(caffeinateConfig(resolveConfig({})), { whileWorking: false, display: false });
  assert.deepEqual(caffeinateConfig(resolveConfig({ caffeinate: { whileWorking: true } })), { whileWorking: true, display: false });
  assert.deepEqual(caffeinateConfig({ caffeinate: { whileWorking: 'yes' as never } }), { whileWorking: false, display: false });
  assert.ok(SETTINGS.find((d) => d.id === 'caffeinate.whileWorking' && d.kind === 'bool'), 'in the settings screen');
});

test('decide: start while something works; renew near the end; hold otherwise', () => {
  assert.equal(autoDecide(base).action, 'start');
  assert.equal(autoDecide({ ...base, run: run() }).action, 'none');
  assert.equal(autoDecide({ ...base, run: run({ until: T0 + AUTO_RENEW_MS - 1 }) }).action, 'start', 'renewed before its timer ends');
  assert.equal(autoDecide({ ...base, run: run({ until: T0 + AUTO_RENEW_MS + 1000 }) }).action, 'none');
});

test('decide: a run you started is never touched, automatic off lets go of its own run only, muted waits', () => {
  assert.equal(autoDecide({ ...base, run: run({ by: 'manual', until: null }) }).action, 'none');
  assert.equal(autoDecide({ ...base, run: run({ by: 'manual', until: T0 + MIN }) }).action, 'none', 'a timed manual run near its end is not renewed over');
  assert.equal(autoDecide({ ...base, working: 0, run: run({ by: 'manual' }), idleSince: T0 - 99 * MIN }).action, 'none');
  assert.equal(autoDecide({ ...base, enabled: false, run: run({ by: 'manual' }) }).action, 'none');
  assert.equal(autoDecide({ ...base, enabled: false, run: run() }).action, 'stop');
  assert.equal(autoDecide({ ...base, enabled: false }).action, 'none');
  assert.equal(autoDecide({ ...base, mutedUntil: T0 + MIN }).action, 'none', 'stopped by you: paused');
  assert.equal(autoDecide({ ...base, mutedUntil: T0 }).action, 'start', 'the pause is over');
});

test('decide: after the last session stops, it lets go only once the grace has passed', () => {
  const idle = { ...base, working: 0, run: run() };
  const first = autoDecide(idle);
  assert.deepEqual(first, { action: 'none', idleSince: T0 });
  assert.equal(autoDecide({ ...idle, now: T0 + AUTO_GRACE_MS - 1, idleSince: T0 }).action, 'none');
  assert.equal(autoDecide({ ...idle, now: T0 + AUTO_GRACE_MS, idleSince: T0 }).action, 'stop');
  assert.equal(autoDecide({ ...base, working: 0 }).action, 'none', 'nothing running, nothing working');
  // work resumes inside the grace: the clock restarts
  assert.equal(autoDecide({ ...idle, working: 1, idleSince: T0 }).idleSince, null);
});

test('tick: reads the sessions, starts with the display flag from the config, stops after the grace; says whether its run is on', () => {
  const calls: string[] = [];
  let records = [rec({ pid: null })];
  let current: CaffeinateState | null = null;
  const tick = makeAutoTick({
    records: () => records,
    read: () => current,
    start: (display) => { calls.push('start' + (display ? ':display' : '')); current = run({ startedAt: T0, until: T0 + AUTO_RUN_S * 1000, flags: display ? '-dims' : '-ims' }); },
    stop: () => { calls.push('stop'); current = null; },
  });
  const cfg = resolveConfig({ caffeinate: { whileWorking: true, display: true } });
  assert.equal(tick(cfg, T0), true);
  assert.deepEqual(calls, ['start:display']);
  assert.equal(tick(cfg, T0 + 10_000), true);
  assert.deepEqual(calls, ['start:display'], 'nothing new while it runs');
  records = [];
  assert.equal(tick(cfg, T0 + 20_000), true, 'grace: still on');
  assert.equal(tick(cfg, T0 + 20_000 + AUTO_GRACE_MS), false);
  assert.deepEqual(calls, ['start:display', 'stop']);
  // off in the config: nothing starts
  records = [rec({ pid: null })];
  assert.equal(tick(resolveConfig({}), T0 + 400_000), false);
  assert.deepEqual(calls, ['start:display', 'stop']);
});

test('stopping an automatic run yourself pauses the automatic one for an hour; a manual run, or the automatic one letting go, does not', () => {
  const muteFile = join(dir, 'caffeinate-mute.json');
  const file = join(dir, 'caffeinate.json');
  const deps = (): Partial<CaffDeps> => ({ now: () => T0, alive: () => true, command: () => 'caffeinate -ims', kill: () => {}, file, muteFile });
  writeFileSync(file, JSON.stringify(run()));
  stopCaffeinate(deps());
  assert.equal(autoMutedUntil(muteFile), T0 + AUTO_MUTE_MS);
  muteAuto(0, muteFile);
  writeFileSync(file, JSON.stringify(run({ by: 'manual' })));
  stopCaffeinate(deps());
  assert.equal(autoMutedUntil(muteFile), 0);
  writeFileSync(file, JSON.stringify(run()));
  stopCaffeinate(deps(), { quiet: true });
  assert.equal(autoMutedUntil(muteFile), 0, 'the watcher letting go is not a request to stay off');
  assert.equal(existsSync(file), false);
});

test('the watcher looks at most every 10 s, and a throwing look does not stop it', async () => {
  const adapter = { listTabs: async () => [] } as any;
  let n = 0;
  await watchLoop({ adapter, backend: null, keepAwake: () => { n++; return true; } }, { idleExit: true, intervalMs: 1, idleExitAfterMs: 0, maxIterations: 5 });
  assert.equal(n, 1, 'throttled: one look in a few milliseconds');
  await watchLoop({ adapter, backend: null, keepAwake: () => { throw new Error('boom'); } }, { idleExit: false, intervalMs: 1, maxIterations: 2 });
});
