import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_GITLAB, type GitlabConfig } from '../src/config.ts';
import { fleetView, readFleetCache, readFleetEvents, readFocus, readReport, readTrace, setFocus } from '../src/gitlab/cache.ts';
import { GitlabPoller, backoffMs, gitlabEnabled } from '../src/gitlab/poller.ts';
import type { CliResult } from '../src/project/forge.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const T = 1_795_700_000_000;
const http = (status: number, body: string, headers: Record<string, string> = {}) =>
  'HTTP/2.0 ' + status + ' X\r\n' + Object.entries(headers).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n' + body;

let dir: string;
let clock: number;
let calls: string[][];
/** What the fake glab answers, by the last argv item. Tests replace entries. */
let routes: Array<[RegExp, () => CliResult]>;
let fleetBody: any;

const ok = (body: string, headers: Record<string, string> = {}): CliResult => ({ code: 0, stdout: http(200, body, headers), stderr: '' });
const mr219 = () => fleetBody.data.currentUser.authoredMergeRequests.nodes[0];
const gqlJob = (name: string) => mr219().headPipeline.stages.nodes.flatMap((s: any) => s.jobs.nodes).find((j: any) => j.name === name);

beforeEach(() => {
  dir = tempDir('sb-gl-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  clock = T;
  calls = [];
  fleetBody = JSON.parse(raw('fleet.real.json'));
  routes = [
    [/^query=/, () => ok(JSON.stringify(fleetBody), { 'RateLimit-Remaining': '1999' })],
    [/merge_trains/, () => ok(raw('trains.real.json'))],
    [/\/pipelines\/\d+\/jobs/, () => ok(raw('jobs.real.json'))],
    [/\/test_report$/, () => ok(raw('test-report.real.json'))],
    [/\/merge_requests\/\d+$/, () => ok(JSON.stringify({ ...JSON.parse(raw('mr219.real.json')), state: 'merged', merged_at: '2026-11-26T16:10:00Z' }))],
    [/\/jobs\/\d+\/trace$/, () => ok(raw('trace-tail.real.txt'))],
    [/\/jobs\/\d+$/, () => ok(JSON.stringify(JSON.parse(raw('jobs.real.json'))[0]))],
  ];
});
afterEach(() => {
  cleanup(dir);
  delete process.env.SWITCHBOARD_STATE_DIR;
});

function poller(over: Partial<GitlabConfig> = {}): GitlabPoller {
  return new GitlabPoller({ ...DEFAULT_GITLAB, ...over }, {
    bin: '/fake/glab',
    run: async (_bin, args) => {
      calls.push(args);
      const last = args[args.length - 1];
      const hit = routes.find(([re]) => re.test(last));
      return hit ? hit[1]() : { code: 1, stdout: '', stderr: 'no route ' + last };
    },
  }, () => clock);
}
/** Fleet queries only: lot 2 adds a durations query of its own (counted in its tests). */
const gqlCalls = () => calls.filter((a) => a[1] === 'graphql' && a.some((x) => x.includes('currentUser'))).length;

test('first tick: one GraphQL call plus one trains call per project, no events, active cadence', async () => {
  const p = poller();
  assert.deepEqual(await p.tick(), ['fleet']);
  assert.equal(gqlCalls(), 1);
  assert.equal(calls.filter((a) => /merge_trains\?scope=active/.test(a[a.length - 1])).length, 2);
  const c = readFleetCache()!;
  assert.equal(c.status, 'ok');
  assert.equal(c.fleet?.mrs.length, 2);
  assert.equal(c.fleet?.mrs[0].train?.position, 1);
  assert.equal(c.nextAt, T + 30_000);
  assert.deepEqual(readFleetEvents(), []);
  clock += 29_000;
  assert.deepEqual(await p.tick(), []);
  clock += 1_000;
  assert.deepEqual(await p.tick(), ['fleet']);
  assert.equal(gqlCalls(), 2);
});

test('an idle fleet polls at the idle interval', async () => {
  mr219().headPipeline.status = 'SUCCESS';
  routes[1] = [/merge_trains/, () => ok('[]')];
  await poller().tick();
  assert.equal(readFleetCache()?.nextAt, T + 300_000);
});

test('auth failure: status auth, and not one call of any kind until the backoff ends', async () => {
  routes[0] = [/^query=/, () => ({ code: 1, stdout: http(401, '{"message":"401 Unauthorized"}'), stderr: 'glab: 401 Unauthorized' })];
  const p = poller();
  await p.tick();
  const c = readFleetCache()!;
  assert.equal(c.status, 'auth');
  assert.equal(c.holdUntil, T + 10 * 60_000);
  setFocus({ jobId: 1, projectPath: 'g/p' }, clock);
  const before = calls.length;
  for (let i = 0; i < 50; i++) { clock += 10_000; if (clock >= T + 10 * 60_000) break; await p.tick(); }
  assert.equal(calls.length, before);
  assert.equal(fleetView(readFleetCache(), clock, 30_000).status, 'auth-error');
  assert.equal(p.wantsAlive(), false);
  clock = T + 10 * 60_000;
  await p.tick();
  assert.equal(gqlCalls(), 2);
});

test('errors back off exponentially and keep the last good fleet (stale-while-revalidate)', async () => {
  const p = poller();
  await p.tick();
  routes[0] = [/^query=/, () => ({ code: 1, stdout: '', stderr: 'dial tcp: i/o timeout' })];
  const gaps: number[] = [];
  for (let i = 0; i < 7; i++) {
    clock = readFleetCache()!.nextAt;
    await p.tick();
    gaps.push(readFleetCache()!.nextAt - clock);
  }
  assert.deepEqual(gaps, [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  assert.equal(backoffMs(DEFAULT_GITLAB, 1), 30_000);
  const v = fleetView(readFleetCache(), clock, 30_000);
  assert.equal(v.status, 'error');
  assert.equal(v.fleet?.mrs.length, 2);
  assert.equal(v.fetchedAt, T);
});

test('429 honours Retry-After', async () => {
  routes[0] = [/^query=/, () => ({ code: 1, stdout: http(429, '{}', { 'Retry-After': '600' }), stderr: 'HTTP 429' })];
  await poller().tick();
  const c = readFleetCache()!;
  assert.equal(c.status, 'rate-limited');
  assert.equal(c.holdUntil, T + 600_000);
  assert.equal(c.nextAt, T + 600_000);
});

test('a spent rate limit on a good answer waits for RateLimit-Reset', async () => {
  routes[0] = [/^query=/, () => ok(JSON.stringify(fleetBody), { 'RateLimit-Remaining': '0', 'RateLimit-Reset': String((T + 900_000) / 1000) })];
  await poller().tick();
  assert.equal(readFleetCache()?.nextAt, T + 900_000);
});

test('a failed job: first-job-failed persisted, enriched from REST jobs, failing cases snapshotted', async () => {
  const p = poller();
  await p.tick();
  gqlJob('test:e2e 4/6').status = 'FAILED';
  clock += 30_000;
  await p.tick();
  const evs = readFleetEvents();
  assert.deepEqual(evs.map((e) => e.type), ['first-job-failed']);
  assert.equal(evs[0].job, 'test:e2e 4/6');
  assert.equal(evs[0].jobId, 18394388591);
  assert.equal(evs[0].failureReason, 'script_failure');
  const rep = readReport(3119784005);
  assert.equal(rep?.report.failedCases.length, 2);
  routes[3] = [/\/test_report$/, () => ok('{"total_count":1,"test_suites":[]}')];
  gqlJob('test:e2e 5/6').status = 'FAILED';
  clock += 30_000;
  await p.tick();
  assert.equal(readReport(3119784005)?.report.failedCases.length, 2, 'a retry\'s report never erases a failing case already seen');
});

test('an MR leaving the list becomes mr-merged from its REST state', async () => {
  const p = poller();
  await p.tick();
  fleetBody.data.currentUser.authoredMergeRequests.nodes.shift();
  clock += 30_000;
  await p.tick();
  const evs = readFleetEvents();
  assert.deepEqual(evs.map((e) => [e.type, e.mr]), [['mr-merged', 'lokki-app/lokki-caisse!219']]);
  assert.equal(evs[0].mergedAt, Date.parse('2026-11-26T16:10:00Z'));
});

test('events.jsonl is bounded', async () => {
  const p = poller({ eventsKeep: 2 });
  await p.tick();
  for (const n of ['test:e2e 1/6', 'test:e2e 2/6', 'test:e2e 3/6']) {
    gqlJob(n).status = 'FAILED';
    clock += 30_000;
    await p.tick();
  }
  assert.deepEqual(readFleetEvents().map((e) => e.job), ['test:e2e 2/6', 'test:e2e 3/6']);
});

test('trains: a 404 project is skipped for an hour', async () => {
  routes[1] = [/merge_trains/, () => ({ code: 1, stdout: http(404, '{"message":"404 Not Found"}'), stderr: '' })];
  const p = poller();
  await p.tick();
  clock += 30_000;
  await p.tick();
  assert.equal(gqlCalls(), 2);
  assert.equal(calls.filter((a) => /merge_trains/.test(a[a.length - 1])).length, 2, 'the second tick asked no project again');
  assert.equal(readFleetCache()?.fleet?.mrs[0].train, undefined);
});

test('projects allow-list keeps only the listed projects', async () => {
  await poller({ projects: ['lokki-app/LokkiApp'] }).tick();
  assert.deepEqual(readFleetCache()?.fleet?.mrs.map((m) => m.key), ['lokki-app/LokkiApp!9709']);
});

test('focus: the job log is fetched every focusSeconds, cached, and the focus ends with the job', async () => {
  routes[6] = [/\/jobs\/\d+$/, () => ok(JSON.stringify({ ...JSON.parse(raw('jobs.real.json'))[0], status: 'running' }))];
  const p = poller();
  setFocus({ jobId: 18394388591, projectPath: 'lokki-app/lokki-caisse' }, clock);
  assert.equal(p.wantsAlive(), true);
  assert.deepEqual(await p.tick(), ['focus', 'fleet']);
  const t = readTrace(18394388591);
  assert.equal(t?.status, 'running');
  assert.match(t?.tail.text ?? '', /Job failed/);
  clock += 1_000;
  assert.deepEqual(await p.tick(), []);
  clock += 2_000;
  routes[6] = [/\/jobs\/\d+$/, () => ok(raw('jobs.real.json').replace(/^\[|\]$/g, '').split(',{"id":')[0])];
  assert.deepEqual(await p.tick(), ['focus']);
  assert.equal(readFocus(), null);
});

test('a focus nobody renews expires', async () => {
  setFocus({ jobId: 1, projectPath: 'g/p' }, clock);
  clock += 11 * 60_000;
  const p = poller();
  await p.tick();
  assert.equal(readFocus(), null);
  assert.equal(calls.filter((a) => /jobs\/1/.test(a[a.length - 1])).length, 0);
});

test('lot 1 never sends a write: every REST call is a GET and no GraphQL is a mutation', async () => {
  const p = poller();
  setFocus({ jobId: 18394388591, projectPath: 'lokki-app/lokki-caisse' }, clock);
  await p.tick();
  gqlJob('test:e2e 4/6').status = 'FAILED';
  fleetBody.data.currentUser.authoredMergeRequests.nodes.pop();
  clock += 30_000;
  await p.tick();
  assert.ok(calls.length >= 8);
  for (const a of calls) {
    if (a[1] === 'graphql') assert.doesNotMatch(a[a.length - 1], /mutation/i);
    else assert.deepEqual(a.slice(0, 4), ['api', '-i', '-X', 'GET']);
  }
});

test('the watcher loop runs the poller beside the sweep and stays up while a pipeline runs', async () => {
  const { watchLoop } = await import('../src/notify/watch.ts');
  const p = poller();
  const adapter = { listTabs: async () => [] } as any;
  await watchLoop({ adapter, backend: null, gitlab: p }, { idleExit: true, intervalMs: 5, idleExitAfterMs: 0, maxIterations: 3 });
  assert.equal(gqlCalls(), 1);
  assert.equal(p.wantsAlive(), true);
  assert.equal(existsSync(dir + '/watch.pid'), false);
});

test('gitlabEnabled: auto follows glab presence; explicit values win', () => {
  assert.equal(gitlabEnabled({ enabled: 'auto' }, () => '/x/glab'), true);
  assert.equal(gitlabEnabled({ enabled: 'auto' }, () => null), false);
  assert.equal(gitlabEnabled({ enabled: false }, () => '/x/glab'), false);
  assert.equal(gitlabEnabled({ enabled: true }, () => null), true);
  assert.equal(gitlabEnabled(undefined), false);
});

test('the cache lives under the state dir', async () => {
  await poller().tick();
  assert.ok(existsSync(dir + '/gitlab/fleet.json'));
});

/* ---------- fix round ---------- */

const mrBody = (state: string) => ok(JSON.stringify({ ...JSON.parse(raw('mr219.real.json')), state }));
const route = (re: RegExp, fn: () => CliResult) => { const i = routes.findIndex(([r]) => r.source === re.source); routes[i] = [re, fn]; };

test('a car that vanished from the trains read for two polls is a dropped car only while the MR state reads opened', async () => {
  const p = poller();
  await p.tick();
  route(/merge_trains/, () => ok(raw('trains-active.real.json')));
  route(/\/merge_requests\/\d+$/, () => mrBody('opened'));
  clock += 30_000;
  await p.tick();
  assert.deepEqual(readFleetEvents().filter((e) => e.type === 'train-car-dropped'), [], 'first miss: nothing');
  clock += 30_000;
  await p.tick();
  assert.deepEqual(readFleetEvents().filter((e) => e.type === 'train-car-dropped').map((e) => e.carId), [11802171]);
});

test('a car that merged between the GraphQL read and the trains read raises no dropped-car alert', async () => {
  const p = poller();
  await p.tick();
  route(/merge_trains/, () => ok(raw('trains-active.real.json')));
  route(/\/merge_requests\/\d+$/, () => mrBody('merged'));
  clock += 30_000;
  await p.tick();
  clock += 30_000;
  await p.tick();
  assert.deepEqual(readFleetEvents().filter((e) => e.type === 'train-car-dropped'), []);
});

test('a GraphQL answer carrying errors[] is a failed read: the previous fleet stays and no event comes of it', async () => {
  const p = poller();
  await p.tick();
  const before = readFleetCache()!.fleet;
  assert.ok(before!.mrs.length > 0);
  const partial = { ...fleetBody, errors: [{ message: 'timeout on field headPipeline' }] };
  partial.data = { currentUser: { ...fleetBody.data.currentUser, authoredMergeRequests: { nodes: [] } } };
  route(/^query=/, () => ok(JSON.stringify(partial)));
  clock += 30_000;
  await p.tick();
  const c = readFleetCache()!;
  assert.equal(c.status, 'error');
  assert.deepEqual(c.fleet, before);
  assert.deepEqual(readFleetEvents(), []);
});
