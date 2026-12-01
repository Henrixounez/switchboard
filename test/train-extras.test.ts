import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG, DEFAULT_GITLAB, DEFAULT_TRAIN_HEALTH, resolveConfig, trainHealthConfig, type Config } from '../src/config.ts';
import { readJobs, writeFleetCache } from '../src/gitlab/cache.ts';
import { resetClassifierState } from '../src/gitlab/extras.ts';
import { processLot3Alerts } from '../src/gitlab/lot3-alerts.ts';
import { patchBeyond, readBeyond } from '../src/gitlab/lot3-cache.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import { GitlabPoller } from '../src/gitlab/poller.ts';
import { failedJobOf, fillFailedJobs, jamJobUrl, jamText, jobBase, slowCar, slowOfCar, trainJam, trainMedian, JAM_MAX_AGE_MS } from '../src/gitlab/train-health.ts';
import type { Fleet, Job, TrainDone, TrainLeft } from '../src/gitlab/types.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import { readInbox } from '../src/notify/inbox.ts';
import type { CliResult } from '../src/project/forge.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { SETTINGS, isValid, parseSetting } from '../src/dash/config-edit.ts';
import { glItems, type GlTabData } from '../src/dash/gltab.ts';
import { glTabData } from '../src/dash/run.ts';
import { initialUi, menuEntries, reduceDash, type UiState } from '../src/dash/keys.ts';
import { layoutFrame, mrRowLine } from '../src/dash/layout.ts';
import { restartHint } from '../src/dash/train.ts';
import { mrTrainBlock, trainDetail, trainListLine, trainTreeCtx, trainViewOf } from '../src/dash/trainview.ts';
import { cleanup, tempDir } from './helpers.ts';
import { CAISSE, MIN, NOW, SAMPLES, car, jobsOf, trainData } from './train-fixture.ts';

// The merge train extras (owner approved 2026-11-30): SLOW cars, the RESTART highlight, the JAM alert.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const plain = (_c: string, s: string) => s;
const MED = 847; // the median of SAMPLES: 14m07s
const TRAIN_KEY = 'train:' + CAISSE;
const MR227 = 'mr:' + CAISSE + '!227';
const JOB_URL = 'https://gitlab.com/' + CAISSE + '/-/jobs/777';

const L = (carId: number, iid: number, at: number, o: Partial<TrainLeft> = {}): TrainLeft => ({ carId, iid, title: 'car ' + iid, user: 'bob', target: 'master', at, lastPipeline: 'running', pipelineId: 8000 + carId, failedJob: { name: 'test:e2e 3/6', id: 777, url: JOB_URL }, ...o });
const done = (iid: number, mergedAt: number): TrainDone => ({ iid, title: 'merged ' + iid, user: 'bob', target: 'master', secs: 800, mergedAt, pipelineId: 1 });
const jam = (left: TrainLeft[], o: { merged?: TrainDone[]; riding?: number[]; jamCount?: number; now?: number } = {}) =>
  trainJam({ left, merged: o.merged ?? [], riding: new Set(o.riding ?? []), jamCount: o.jamCount ?? 2, now: o.now ?? NOW });

// ---------- pure ----------

test('slow: more than slowFactor times the median car time, amber text "slow: 31m vs ~14m"; no median (under 5 cars) or no pipeline, nothing', () => {
  assert.equal(slowCar(31 * 60, MED, 2)?.text, 'slow: 31m vs ~14m');
  assert.equal(slowCar(2 * MED, MED, 2), null, 'exactly twice is not past twice');
  assert.equal(slowCar(2 * MED + 1, MED, 2) !== null, true);
  assert.equal(slowCar(31 * 60, MED, 3), null, 'a factor of 3 needs 42m');
  assert.equal(slowCar(null, MED, 2), null);
  assert.equal(slowCar(99 * 60, null, 2), null);
  assert.equal(trainMedian([600, 700, 800, 900]), null, 'under 5 merged cars: no median');
  assert.equal(trainMedian(SAMPLES), MED);
  assert.equal(slowCar(3700, 3000, 1.1)?.text, 'slow: 1h02 vs ~50m');
  const c = car(1, 1, 'a', { startedAt: NOW - 40 * MIN });
  assert.ok(slowOfCar(c, MED, 2, NOW));
  assert.equal(slowOfCar({ ...c, pipelineStatus: 'success' }, MED, 2, NOW), null, 'a pipeline that is over is not slow');
  assert.equal(slowOfCar({ ...c, pipelineStatus: 'failed' }, MED, 2, NOW), null);
  assert.equal(slowOfCar({ ...c, pipelineId: null, startedAt: null }, MED, 2, NOW), null, 'queued: nothing runs yet');
});

test('jam: the same job (shards as one) dropping jamCount cars in a row, or jamCount+1 of the last 5; cleared by a merge', () => {
  const t = NOW - 60 * MIN;
  assert.equal(jam([L(1, 11, t)]), null, 'one drop is not a jam');
  const two = jam([L(2, 12, t + 5 * MIN, { failedJob: { name: 'test:e2e 5/6', id: 778, url: null } }), L(1, 11, t)]);
  assert.deepEqual([two?.job, two?.count, two?.rule, two?.since, two?.lastAt, two?.last.iid, two?.failed.id], ['test:e2e', 2, 'row', t, t + 5 * MIN, 12, 778], 'test:e2e 3/6 and 5/6 are one job');
  assert.equal(jamText(two!), 'JAM: test:e2e dropped 2 cars');
  assert.equal(jam([L(2, 12, t + 5 * MIN), L(1, 11, t)], { jamCount: 3 }), null, 'jamCount 3 needs 3 in a row');
  assert.equal(jam([L(3, 13, t + 9 * MIN), L(2, 12, t + 5 * MIN), L(1, 11, t)], { jamCount: 3 })?.count, 3);
  const other = (carId: number, iid: number, at: number) => L(carId, iid, at, { failedJob: { name: 'lint', id: 1, url: null } });
  assert.equal(jam([L(3, 13, t + 9 * MIN), other(2, 12, t + 5 * MIN), L(1, 11, t)]), null, 'x, y, x: not in a row, 2 of 3 is under jamCount+1');
  const w = jam([L(4, 14, t + 12 * MIN), other(3, 13, t + 9 * MIN), L(2, 12, t + 5 * MIN), L(1, 11, t)]);
  assert.deepEqual([w?.job, w?.count, w?.rule], ['test:e2e', 3, 'window'], '3 of the last 5 drops');
  assert.equal(jam([L(2, 12, t + 5 * MIN), L(1, 11, t)])?.episode, jam([L(2, 12, t + 5 * MIN), L(1, 11, t)])?.episode);
  // a merge clears it: the merged list newer than the drops, or a car that left with a green pipeline
  const drops = [L(2, 12, t + 5 * MIN), L(1, 11, t)];
  assert.equal(jam(drops, { merged: [done(500, t + 6 * MIN)] }), null, 'a car merged after them');
  assert.equal(jam([L(9, 19, t + 8 * MIN, { lastPipeline: 'success', failedJob: undefined }), ...drops]), null, 'a car left green = merged');
  const after = jam([L(4, 14, t + 20 * MIN), L(3, 13, t + 15 * MIN), ...drops], { merged: [done(500, t + 10 * MIN)] });
  assert.deepEqual([after?.count, after?.since], [2, t + 15 * MIN], 'only the drops after the last merge count');
  assert.notEqual(after?.episode, two?.episode, 'a new episode after a merge');
  // not drops: still riding (restarted), merged, not attributed, nothing failed (null), too old
  assert.equal(jam(drops, { riding: [12] }), null, 'a car riding again is not a drop');
  assert.equal(jam([L(3, 13, t + 9 * MIN), ...drops], { riding: [12] })?.count, 2, 'a riding car is skipped (not counted, not breaking the run)');
  assert.equal(jam(drops, { merged: [done(12, t + 5 * MIN)] }), null, 'a car the merged list holds is a merge, not a drop');
  assert.equal(jam([L(2, 12, t + 5 * MIN, { failedJob: undefined }), L(1, 11, t, { failedJob: null })]), null, 'unattributed / none failed');
  assert.equal(jam(drops, { now: t + 5 * MIN + JAM_MAX_AGE_MS + 1 }), null, 'a day without a new drop ends it');
  // the jobs held attribute an entry the ledger could not
  const read = trainJam({ left: [L(2, 12, t + 5 * MIN, { failedJob: undefined, pipelineId: 51 }), L(1, 11, t, { failedJob: undefined, pipelineId: 50 })], merged: [], riding: new Set(), jamCount: 2, now: NOW, jobsOf: (id) => [{ ...jobsOf(() => 'success', 1)[0], name: 'test:e2e 1/6', status: 'failed', id: id }] });
  assert.equal(read?.job, 'test:e2e');
  assert.equal(jobBase('lint'), 'lint');
});

test('failedJobOf / fillFailedJobs: the earliest failure of a pipeline (not allowed, not retried); settled only with jobs read after the car left', () => {
  const mk = (name: string, status: Job['status'], o: Partial<Job> = {}): Job => ({ ...jobsOf(() => 'success', 1)[0], name, status, id: Math.abs(name.length * 7), finishedAt: 1000, allowFailure: false, retried: false, webUrl: 'https://x/' + name, ...o });
  const jobs = [mk('late', 'failed', { finishedAt: 2000 }), mk('first', 'failed', { finishedAt: 1000 }), mk('ok', 'success'), mk('soft', 'failed', { allowFailure: true, finishedAt: 1 }), mk('old', 'failed', { retried: true, finishedAt: 1 })];
  assert.equal(failedJobOf(jobs)?.name, 'first');
  assert.equal(failedJobOf([mk('ok', 'success')]), null);
  assert.equal(failedJobOf(null), null);
  const left = [L(1, 1, 5000, { failedJob: undefined, pipelineId: 1 }), L(2, 2, 5000, { failedJob: undefined, pipelineId: 2 }), L(3, 3, 5000, { failedJob: undefined, pipelineId: 3, lastPipeline: 'success' }), L(4, 4, 5000, { pipelineId: 4 })];
  const held: Record<number, { jobs: Job[]; fetchedAt: number }> = { 1: { jobs, fetchedAt: 100 }, 2: { jobs: [mk('ok', 'success')], fetchedAt: 100 }, 3: { jobs, fetchedAt: 100 } };
  const a = fillFailedJobs(left, (id) => held[id], false);
  assert.equal(a[0].failedJob?.name, 'first', 'cached jobs that show the failure');
  assert.equal(a[1].failedJob, undefined, 'jobs read before the car left show nothing: not settled');
  assert.equal(a[2].failedJob, undefined, 'a green departure has no failing job');
  assert.equal(a[3], left[3], 'already attributed');
  const b = fillFailedJobs(left, (id) => ({ ...held[id], fetchedAt: 9000 }) as any, true);
  assert.equal(b[1].failedJob, null, 'jobs read after it left show none: settled as null');
  assert.equal(fillFailedJobs(a, (id) => held[id], false).length, 4);
  assert.equal(fillFailedJobs([L(1, 1, 1)], () => null, true).length, 1);
  assert.equal(jamJobUrl({ failed: { name: 'x', id: 5, url: null }, last: L(1, 1, 1) }, 'https://gitlab.com/g/p'), 'https://gitlab.com/g/p/-/jobs/5');
  assert.equal(jamJobUrl({ failed: { name: 'x', id: null, url: null }, last: L(1, 1, 1, { pipelineId: 9 }) }, 'https://gitlab.com/g/p'), 'https://gitlab.com/g/p/-/pipelines/9');
  assert.equal(jamJobUrl({ failed: { name: 'x', id: 5, url: null }, last: L(1, 1, 1) }, null), null);
});

test('config: thresholds default to 2 and 2, a bad value falls back; trainSlow is silent by default; the settings screen lists both', () => {
  assert.deepEqual(trainHealthConfig(undefined), DEFAULT_TRAIN_HEALTH);
  assert.deepEqual(DEFAULT_GITLAB.train, { slowFactor: 2, jamCount: 2 });
  assert.deepEqual(trainHealthConfig({ gitlab: { train: { slowFactor: 3, jamCount: 4 } } }), { slowFactor: 3, jamCount: 4 });
  assert.deepEqual(trainHealthConfig({ gitlab: { train: { slowFactor: 0.5, jamCount: 1.5 } } }), { slowFactor: 2, jamCount: 2 });
  assert.deepEqual(trainHealthConfig({ gitlab: { train: { slowFactor: 1, jamCount: 1 } } }), { slowFactor: 2, jamCount: 2 }, 'a factor of 1 flags every car, one drop is no jam');
  assert.deepEqual(trainHealthConfig({ gitlab: { train: { slowFactor: 'x' as any, jamCount: 99 } } }), { slowFactor: 2, jamCount: 2 });
  assert.equal(DEFAULT_CONFIG.notifications.sounds.trainSlow, null);
  assert.equal(resolveConfig({ gitlab: { train: { jamCount: 3 } } }).gitlab!.train.slowFactor, 2, 'deep-merged over the defaults');
  const slow = SETTINGS.find((s) => s.id === 'gitlab.train.slowFactor')!;
  const jamC = SETTINGS.find((s) => s.id === 'gitlab.train.jamCount')!;
  assert.deepEqual([slow.path, slow.def, jamC.path, jamC.def], [['gitlab', 'train', 'slowFactor'], 2, ['gitlab', 'train', 'jamCount'], 2]);
  assert.equal(isValid(slow, 3.5) && !isValid(slow, 1), true);
  assert.deepEqual(parseSetting(jamC, '1'), { ok: false, error: 'between 2 and 10' });
  assert.deepEqual(parseSetting(jamC, '3'), { ok: true, value: 3 });
});

// ---------- what the watcher records ----------

let dir: string;
let clock: number;
let calls: string[][];
let routes: Array<[RegExp, () => CliResult]>;
const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
const ok = (body: string): CliResult => ({ code: 0, stdout: http(200, body), stderr: '' });
const T = 1_795_700_000_000;
beforeEach(() => {
  dir = tempDir('sb-train-x-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  resetClassifierState();
  clock = T;
  calls = [];
  routes = [
    [/^query=/, () => ok(raw('fleet.real.json'))],
    [/merge_trains\?scope=active/, () => ok(raw('trains.real.json'))],
    [/merge_trains\?scope=complete/, () => ok(raw('trains-complete.real.json'))],
    [/\/pipelines\/\d+\/jobs/, () => ok(raw('jobs.real.json'))],
    [/\/test_report$/, () => ok(raw('test-report.real.json'))],
    [/\/merge_requests\/\d+$/, () => ok(JSON.stringify({ ...JSON.parse(raw('mr219.real.json')), state: 'opened' }))],
  ];
});
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });
const poller = () => new GitlabPoller({ ...DEFAULT_GITLAB }, { bin: '/fake/glab', run: async (_b, args) => { calls.push(args); const hit = routes.find(([re]) => re.test(args[args.length - 1])); return hit ? hit[1]() : { code: 1, stdout: '', stderr: 'no route' }; } }, () => clock);
const route = (re: RegExp, fn: () => CliResult) => { routes[routes.findIndex(([r]) => r.source === re.source)] = [re, fn]; };
const jobReads = (id: number) => calls.filter((a) => new RegExp('/pipelines/' + id + '/jobs').test(a[a.length - 1])).length;
const greenJobs = () => JSON.stringify(json('jobs.real.json').map((j: any) => ({ ...j, status: 'success' })));
const ownCar = (id: number) => JSON.stringify(json('trains.real.json').slice(0, 1).map((c: any) => ({ ...c, pipeline: { ...c.pipeline, id, status: 'running' } })));
const ledger = () => Object.values(readBeyond()).flatMap((b) => b.trainLeft ?? []);

test('the watcher: a car that leaves with a failure among the jobs already read is noted with the failing job (name, id, page)', async () => {
  route(/merge_trains\?scope=active/, () => ok(ownCar(4242)));
  const p = poller();
  await p.tick();
  assert.ok(readJobs(4242)?.jobs.length, 'the jobs of the running car were read');
  const reads = jobReads(4242);
  route(/merge_trains\?scope=active/, () => ok('[]'));
  clock += 61_000;
  await p.tick();
  const l = ledger()[0];
  assert.deepEqual([l.pipelineId, l.lastPipeline, l.failedJob?.name, l.failedJob?.id, l.failedJob?.url], [4242, 'running', 'test:e2e 4/6', 18394388591, 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18394388591']);
  assert.equal(jobReads(4242), reads, 'no read was needed');
});

test('the watcher: jobs read before the car left show nothing: one read after it left settles it (a job, or none), never again', async () => {
  route(/\/pipelines\/\d+\/jobs/, () => ok(greenJobs()));
  route(/merge_trains\?scope=active/, () => ok(ownCar(4343)));
  const p = poller();
  await p.tick();
  assert.equal(readJobs(4343)?.jobs.some((j) => j.status === 'failed'), false);
  const before = jobReads(4343);
  // the pipeline failed in the meantime: the read after the car left sees it
  route(/\/pipelines\/\d+\/jobs/, () => ok(raw('jobs.real.json')));
  route(/merge_trains\?scope=active/, () => ok('[]'));
  clock += 61_000;
  await p.tick();
  assert.equal(jobReads(4343), before + 1, 'one read for the departed car');
  assert.equal(ledger()[0].failedJob?.name, 'test:e2e 4/6');
  clock += 61_000;
  await p.tick();
  assert.equal(jobReads(4343), before + 1, 'settled: not read again');
  // a car whose pipeline had nothing red: settled as null, one read
  routes.unshift([/pipelines\/\d+\/jobs/, () => ok(greenJobs())]);
  route(/merge_trains\?scope=active/, () => ok(ownCar(4444)));
  clock += 61_000;
  await p.tick();
  route(/merge_trains\?scope=active/, () => ok('[]'));
  clock += 61_000;
  await p.tick();
  clock += 61_000;
  await p.tick();
  const g = ledger().find((x) => x.pipelineId === 4444)!;
  assert.equal(g.failedJob, null);
  assert.equal(jobReads(4444), 2, 'the running read and the one after it left');
});

// ---------- the notifications ----------

class FakeBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  posted: PostArgs[] = [];
  async post(a: PostArgs) { this.posted.push(a); return {}; }
  async remove() {}
}
const fleetWith = (trains: Fleet['trains']): Fleet => ({ ...parseFleet(json('fleet.real.json'), T)!, trains });
const cacheFleet = (f: Fleet) => writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
async function primed(extra: Partial<Parameters<typeof processLot3Alerts>[0]> = {}) {
  const sounds: Array<string | null> = [];
  const backend = new FakeBackend();
  const base = { backend, cfg: resolveConfig({}) as Config, records: [], projects: [], sound: (n: string | null) => { sounds.push(n); }, now: T, ...extra };
  await processLot3Alerts(base); // the first run only sets the cursor
  return { base, backend, sounds };
}
const rideCar = (iid: number, carId: number, minutes: number) => car(iid, carId, 'bob', { startedAt: T - minutes * MIN, createdAt: T - minutes * MIN, url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/' + iid });
const withHistory = () => patchBeyond(CAISSE, { trainDurations: { fetchedAt: T, secs: SAMPLES, done: [] } });

test('alerts: a slow car posts one inbox line, silent by default, once per car; a car in time, no history, or a higher factor posts nothing', async () => {
  cacheFleet(fleetWith({ [CAISSE]: [rideCar(301, 1, 31), rideCar(227, 2, 12)] }));
  withHistory();
  const { base, backend, sounds } = await primed();
  const out = await processLot3Alerts(base);
  assert.deepEqual(out.map((a) => [a.kind, a.posted]), [['train-slow', true]]);
  assert.deepEqual(backend.posted, [], 'train-slow is an inbox line by default: no banner');
  assert.match(readInbox()[0].title, /lokki-caisse !301 is slow on the merge train/);
  assert.match(readInbox()[0].body, /^slow: 31m vs ~14m/);
  assert.deepEqual(sounds, [], 'trainSlow is null: no sound');
  assert.deepEqual(readInbox().map((e) => [e.kind, e.url]), [['train-slow', 'https://gitlab.com/' + CAISSE + '/-/merge_requests/301']], 'in the inbox');
  assert.deepEqual((await processLot3Alerts({ ...base, now: T + 60_000 })).length, 0, 'once per car');
  // a sound only when the user names one
  cacheFleet(fleetWith({ [CAISSE]: [rideCar(305, 5, 40)] }));
  const named = await processLot3Alerts({ ...base, cfg: resolveConfig({ notifications: { sounds: { trainSlow: 'Pop' }, banners: { 'train-slow': 'banner' } } }) as Config });
  assert.equal(named.length, 1);
  assert.deepEqual(sounds, ['Pop']);
  // the threshold is the config's
  cacheFleet(fleetWith({ [CAISSE]: [rideCar(306, 6, 31)] }));
  assert.equal((await processLot3Alerts({ ...base, cfg: resolveConfig({ gitlab: { train: { slowFactor: 3 } } }) as Config })).length, 0);
  // no merged-car history (under 5): no judgement
  patchBeyond(CAISSE, { trainDurations: { fetchedAt: T, secs: [800, 900], done: [] } });
  cacheFleet(fleetWith({ [CAISSE]: [rideCar(307, 7, 90)] }));
  assert.equal((await processLot3Alerts(base)).length, 0);
});

test('alerts: a jam posts once per episode with the pipelineFailed sound, opens the failing job; a merge ends the episode, a new jam posts again; quiet hours hold it', async () => {
  cacheFleet(fleetWith({}));
  patchBeyond(CAISSE, { trainDurations: { fetchedAt: T, secs: SAMPLES, done: [] }, trainLeft: [L(2, 12, T - 5 * MIN), L(1, 11, T - 15 * MIN)] });
  const { base, backend, sounds } = await primed();
  const out = await processLot3Alerts(base);
  assert.deepEqual(out.map((a) => [a.kind, a.posted]), [['train-jam', true]]);
  assert.match(backend.posted[0].title, /lokki-caisse JAM: test:e2e dropped 2 cars/);
  assert.equal(backend.posted[0].open, JOB_URL);
  assert.deepEqual(sounds, ['Basso'], 'the pipelineFailed sound');
  assert.equal(readInbox().filter((e) => e.kind === 'train-jam').length, 1);
  assert.equal((await processLot3Alerts({ ...base, now: T + 60_000 })).length, 0, 'the same episode: no second banner');
  // a third drop of the same job: still the same episode
  patchBeyond(CAISSE, { trainLeft: [L(3, 13, T - 1 * MIN), L(2, 12, T - 5 * MIN), L(1, 11, T - 15 * MIN)] });
  assert.equal((await processLot3Alerts({ ...base, now: T + 120_000 })).length, 0);
  // a car merges: cleared (nothing to say) ...
  patchBeyond(CAISSE, { trainDurations: { fetchedAt: T, secs: SAMPLES, done: [done(500, T)] } });
  assert.equal((await processLot3Alerts({ ...base, now: T + 180_000 })).length, 0);
  // ... and two new drops afterwards are a new episode
  patchBeyond(CAISSE, { trainLeft: [L(5, 15, T + 5 * MIN), L(4, 14, T + 4 * MIN), L(3, 13, T - 1 * MIN)] });
  const again = await processLot3Alerts({ ...base, now: T + 6 * MIN });
  assert.deepEqual(again.map((a) => a.kind), ['train-jam']);
  // quiet hours: nothing is posted
  const quiet = resolveConfig({ gitlab: { quietHours: { start: '00:00', end: '23:59' } } }) as Config;
  patchBeyond(CAISSE, { trainLeft: [L(8, 18, T + 9 * MIN, { failedJob: { name: 'lint', id: 9, url: null } }), L(7, 17, T + 8 * MIN, { failedJob: { name: 'lint', id: 9, url: null } })] });
  assert.equal((await processLot3Alerts({ ...base, cfg: quiet, now: T + 10 * MIN })).filter((a) => a.kind === 'train-jam').length, 0);
});

// ---------- the dash ----------

test('the dashboard data: the thresholds of the config reach the view, from the caches the watcher wrote', () => {
  cacheFleet(fleetWith({ [CAISSE]: [rideCar(301, 1, 31)] }));
  patchBeyond(CAISSE, { trainDurations: { fetchedAt: T, secs: SAMPLES, done: [] }, trainLeft: [L(2, 12, T - 5 * MIN), L(1, 11, T - 15 * MIN)] });
  const dflt = glTabData(resolveConfig({ gitlab: { enabled: true } }) as Config, [], new Map(), [], null, T)!;
  assert.deepEqual(dflt.trainCfg, { slowFactor: 2, jamCount: 2 });
  const v = trainViewOf(CAISSE, dflt, T);
  assert.equal(v.cars[0].slow?.text, 'slow: 31m vs ~14m');
  assert.equal(v.jam?.count, 2);
  const lax = glTabData(resolveConfig({ gitlab: { enabled: true, train: { slowFactor: 3, jamCount: 3 } } }) as Config, [], new Map(), [], null, T)!;
  assert.deepEqual(lax.trainCfg, { slowFactor: 3, jamCount: 3 });
  const w = trainViewOf(CAISSE, lax, T);
  assert.deepEqual([w.cars[0].slow, w.jam], [null, null]);
});

const slowData = (o: Partial<GlTabData> = {}): GlTabData => {
  const d = trainData(o);
  d.trains![CAISSE][0] = { ...d.trains![CAISSE][0], startedAt: NOW - 31 * MIN, createdAt: NOW - 32 * MIN };
  return d;
};
const jamData = (o: Partial<GlTabData> = {}): GlTabData => {
  const d = trainData(o);
  const h = d.trainHist![CAISSE];
  // two drops of one e2e job after the last merge (47m ago), the old red one stays before it
  return { ...d, trainHist: { [CAISSE]: { done: h.done, left: [L(95, 235, NOW - 10 * MIN), L(94, 234, NOW - 20 * MIN, { failedJob: { name: 'test:e2e 1/6', id: 778, url: null } }), ...h.left] } } };
};
const ui = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), tab: 'gitlab', glSel: TRAIN_KEY, ...o });
const ctxOf = (u: UiState, d: GlTabData) => buildFrame([], [], u, NOW, null, d).ctx;
const press = (u: UiState, d: GlTabData, t: 'up' | 'down' | 'left' | { ch: string }) => reduceDash(u, typeof t === 'string' ? { t } : { t: 'char', ch: t.ch }, ctxOf(u, d), NOW);
function detail(d: GlTabData, cursor: string | null, w = 170): string {
  const v = trainViewOf(CAISSE, d, NOW);
  return trainDetail(v, d, { w, h: 70, cursor, c: plain, now: NOW, stale: false, open: [], focused: true }).lines.join('\n');
}

test('slow on screen: the card, the track box, the TRAINS line and the MR\'s TRAIN line say "slow: 31m vs ~14m"; a car in time says nothing', () => {
  const d = slowData();
  const v = trainViewOf(CAISSE, d, NOW);
  assert.deepEqual(v.cars.map((c) => c.slow?.text ?? null), ['slow: 31m vs ~14m', null, null]);
  const text = detail(d, 'car:227');
  assert.equal(text.split('slow: 31m vs ~14m').length - 1, 2, 'once on the card, once in the track box');
  assert.match(trainListLine(v).text, /ETA \d\d:\d\d {2}slow: 31m vs ~14m \(!301\)$/);
  assert.match(trainListLine(v).short, / slow 31m$/);
  // my car is the one that is slow: the TRAIN line of its MR
  const mine = slowData();
  mine.trains![CAISSE][0] = { ...mine.trains![CAISSE][0], startedAt: NOW - 5 * MIN };
  mine.trains![CAISSE][1] = { ...mine.trains![CAISSE][1], startedAt: NOW - 33 * MIN, createdAt: NOW - 34 * MIN };
  const block = mrTrainBlock(mine.mrs[0], mine, NOW)[0].text;
  assert.match(block, /pipeline 33m of ~14m · .*slow: 33m vs ~14m/);
  assert.doesNotMatch(trainListLine(trainViewOf(CAISSE, mine, NOW)).text, /\(!/, 'my own car: no id after it');
  // nothing slow in the plain fixture, nor with a factor of 3, nor for a pipeline that is over
  assert.doesNotMatch(detail(trainData(), 'car:227'), /slow:/);
  assert.doesNotMatch(detail(slowData({ trainCfg: { slowFactor: 3, jamCount: 2 } }), 'car:227'), /slow:/);
  const over = slowData();
  over.trains![CAISSE][0] = { ...over.trains![CAISSE][0], pipelineStatus: 'success' };
  assert.equal(trainViewOf(CAISSE, over, NOW).cars[0].slow, null);
  assert.doesNotMatch(trainListLine(trainViewOf(CAISSE, trainData(), NOW)).text, /slow/);
});

test('restart: the MRs behind a running car carry a dim "↻ if !301 drops" in the list (room permitting); the cursor on a car lights up the cars that would restart in the track', () => {
  const d = trainData();
  const cars = d.trains![CAISSE];
  assert.equal(restartHint(cars, 301), null, 'the head car has no car ahead');
  assert.equal(restartHint(cars, 227), '↻ if !301 drops');
  assert.equal(restartHint(cars, 240), '↻ if !301, !227 drops');
  assert.equal(restartHint([...cars, car(250, 4, 'z'), car(251, 5, 'z')], 251), '↻ if !301, !227 +1 drops'.replace('!227 +1', '!227 +2').replace('!301, !227 +2', '!301, !227 +1'), 'two named, then +n');
  const none = [car(301, 1, 'a', { pipelineId: null, pipelineStatus: 'unknown' }), car(227, 2, 'b')];
  assert.equal(restartHint(none, 227), null, 'a car that does not run drops nothing');
  const items = glItems(d, [], NOW);
  const mine = items.find((i) => i.kind === 'mr' && i.m.mr.iid === 227)!;
  assert.equal(mine.kind === 'mr' && mine.restart, '↻ if !301 drops');
  assert.equal(items.some((i) => i.kind === 'mr' && i.m.mr.iid === 250 && i.restart), false, 'an MR off the train has none');
  if (mine.kind !== 'mr') throw new Error('mr');
  const wide = mrRowLine(mine.m, false, 150, plain, { now: NOW, restart: mine.restart });
  assert.match(wide, /train 2 {2}↻ if !301 drops {2}/);
  assert.doesNotMatch(mrRowLine(mine.m, false, 150, plain, { now: NOW }), /↻/);
  let aside = 0;
  for (let w = 50; w <= 160; w++) {
    const bare = mrRowLine(mine.m, false, w, plain, { now: NOW });
    const hinted = mrRowLine(mine.m, false, w, plain, { now: NOW, restart: mine.restart });
    if (bare.includes('train 2')) assert.ok(hinted.includes('train 2'), 'the hint never costs the stage strip at ' + w + ': ' + hinted);
    if (bare.includes('train 2') && !hinted.includes('↻')) aside++;
  }
  assert.ok(aside > 0, 'with little room the hint steps aside, the strip stays');
  assert.match(mrRowLine(mine.m, false, 150, (code, s) => (code === '90' ? '<' + s + '>' : s), { now: NOW, restart: mine.restart }), /<[^>]*↻ if !301 drops/, 'dim');
  // the track: the cars behind the cursor's car
  assert.equal(detail(d, 'car:301').split('↻ restarts').length - 1, 2, 'cars 2 and 3');
  assert.equal(detail(d, 'car:227').split('↻ restarts').length - 1, 1, 'car 3');
  assert.equal(detail(d, 'car:240').split('↻ restarts').length - 1, 0, 'the last car restarts nobody');
  assert.match(detail(d, 'car:301', 50), /\[↻2 ○?●?\]━\[↻3 ○\]|\[↻2 .\].*\[↻3 .\]/, 'a narrow pane keeps the chain: the cars that restart are marked');
  assert.doesNotMatch(detail(d, 'car:240', 50), /↻/);
  assert.equal(detail(d, 'rdy:250').split('↻ restarts').length - 1, 0, 'not on a car');
  const hl = trainDetail(trainViewOf(CAISSE, d, NOW), d, { w: 170, h: 70, cursor: 'car:301', c: (code, s) => (code === '1;33' ? '{' + s + '}' : s), now: NOW, stale: false, open: [], focused: true }).lines.join('\n');
  assert.match(hl, /\{\[ 2 \]\}/, 'amber label of a restarting car');
  assert.match(hl, /\{↻ restarts +\}/);
});

test('jam on screen: red line in the detail header and at the end of the TRAINS line; ↑ reaches it, o opens the last failing job; a merge clears it', () => {
  const d = jamData();
  const v = trainViewOf(CAISSE, d, NOW);
  assert.deepEqual([v.jam?.job, v.jam?.count, v.jam?.last.iid, v.jamUrl], ['test:e2e', 2, 235, JOB_URL]);
  const text = detail(d, 'car:227');
  assert.match(text, /JAM: test:e2e dropped 2 cars {2}since \d\d:\d\d · last !235 \d\d:\d\d {2}↑ here, o opens the last failing job/);
  assert.ok(text.indexOf('JAM:') < text.indexOf('master ◀'), 'under the header, above the track');
  const l = trainListLine(v);
  assert.match(l.text, /ETA \d\d:\d\d {2}JAM: test:e2e dropped 2 cars$/);
  assert.equal(l.tone, 'bad');
  assert.match(l.short, /JAM test:e2e x2$/);
  // the keys: the JAM line is first, ↑ from the first car lands on it, o and y act on the job
  const c = ctxOf(ui({ focus: 'detail', glTree: 'car:301' }), d);
  assert.deepEqual(c.tree!.keys.slice(0, 2), ['jam:' + CAISSE, 'car:301']);
  const up = press(ui({ focus: 'detail', glTree: 'car:301' }), d, 'up').ui;
  assert.equal(up.glTree, 'jam:' + CAISSE);
  assert.deepEqual(press(up, d, { ch: 'o' }).action, { t: 'gl-link', kind: 'open', url: JOB_URL, label: 'the last failing job (test:e2e 3/6)' });
  assert.deepEqual(press(up, d, { ch: 'y' }).action, { t: 'gl-link', kind: 'copy-url', url: JOB_URL, label: 'the last failing job (test:e2e 3/6)' });
  assert.equal(press(up, d, 'down').ui.glTree, 'car:301');
  assert.ok(menuEntries({ ...ui({ focus: 'detail' }), glTree: 'jam:' + CAISSE }, ctxOf(ui({ focus: 'detail', glTree: 'jam:' + CAISSE }), d)).some((e) => e.key === 'o' && /last failing job/.test(e.label)), 'the ? menu and the ACTIONS panel list o on it');
  assert.match(detail(d, 'jam:' + CAISSE), /▸JAM: test:e2e/, 'the cursor mark');
  // the car columns keep working under the jam (the cursor on a job cell)
  const g = ctxOf(ui({ focus: 'detail', glGraph: true, glTree: 'car:227' }), d);
  assert.equal(g.tree!.keys[0], 'jam:' + CAISSE);
  assert.ok(g.tree!.grid![0][0].includes('jam:' + CAISSE), 'in the cursor grid too');
  // the TRAINS line of a train with no car keeps the jam (dim only when calm)
  const empty = jamData({ trains: {} });
  assert.match(trainListLine(trainViewOf(CAISSE, empty, NOW)).text, /no car .*JAM: test:e2e dropped 2 cars$/);
  assert.equal(trainListLine(trainViewOf(CAISSE, empty, NOW)).dim, false);
  // a merge clears it; so does a higher jamCount
  const merged = jamData();
  merged.trainHist![CAISSE] = { ...merged.trainHist![CAISSE], done: [{ ...merged.trainHist![CAISSE].done[0], iid: 999, mergedAt: NOW - 2 * MIN }, ...merged.trainHist![CAISSE].done] };
  assert.equal(trainViewOf(CAISSE, merged, NOW).jam, null);
  assert.doesNotMatch(detail(merged, 'car:227'), /JAM/);
  assert.equal(trainViewOf(CAISSE, jamData({ trainCfg: { slowFactor: 2, jamCount: 3 } }), NOW).jam, null);
  assert.equal(trainViewOf(CAISSE, trainData(), NOW).jam, null, 'one old drop is no jam');
  // a jam with no job page known is shown but not selectable
  const blind = jamData();
  blind.trainHist![CAISSE].left[0] = { ...blind.trainHist![CAISSE].left[0], failedJob: { name: 'test:e2e 3/6', id: null, url: null }, pipelineId: null };
  blind.trainHist![CAISSE].left[1] = { ...blind.trainHist![CAISSE].left[1], pipelineId: null };
  const bv = trainViewOf(CAISSE, blind, NOW);
  assert.ok(bv.jam);
  assert.equal(bv.jamUrl, null);
  // no url recorded but the job id is: the page is built from the project's
  const viaId = jamData();
  viaId.trainHist![CAISSE].left[0] = { ...viaId.trainHist![CAISSE].left[0], failedJob: { name: 'test:e2e 3/6', id: 777, url: null } };
  assert.equal(trainViewOf(CAISSE, viaId, NOW).jamUrl, JOB_URL);
  assert.ok(!trainTreeCtx(bv, blind, { graph: false, open: [], cursor: null, now: NOW }).keys.some((k) => k.startsWith('jam:')));
  assert.doesNotMatch(detail(blind, 'car:227'), /↑ here/);
  // ← from the JAM line goes back to the list, like from a car (not "back to a car")
  assert.equal(press(ui({ focus: 'detail', glGraph: true, glTree: 'jam:' + CAISSE }), d, 'left').ui.focus, 'list');
});

test('the pane: the JAM line and the slow flag are drawn in the detail; the JAM line is a clickable row', () => {
  const d = { ...jamData(), trains: slowData().trains };
  const u = ui({ focus: 'detail', glTree: 'jam:' + CAISSE });
  const f = buildFrame([], [], u, NOW, null, d);
  const out = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d } }, u, { cols: 150, rows: 50 }, false);
  const text = out.lines.join('\n');
  assert.match(text, /JAM: test:e2e dropped 2 cars/);
  assert.match(text, /slow: 31m vs ~14m/);
  assert.ok(out.geo.detailKeys!.includes('jam:' + CAISSE), 'the JAM line is a clickable row');
});
