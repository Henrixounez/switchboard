import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, test } from 'node:test';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { readFleetCache } from '../src/gitlab/cache.ts';
import type { ApiResult, GlabDeps } from '../src/gitlab/glab.ts';
import { GitlabPoller } from '../src/gitlab/poller.ts';
import { FETCH_CONCURRENCY, mapLimit, runUnits, setFetchConcurrency, stopOf, unit } from '../src/gitlab/pool.ts';
import { readReleaseState, releaseTick } from '../src/gitlab/release-watch.ts';
import type { RunCli } from '../src/project/forge.ts';
import { cleanup, tempDir } from './helpers.ts';
import { APP, CAISSE, NOW, appWorld, caisseWorld } from './release-world.ts';
import { json, raw, router, type Route } from './gitlab-release-fixtures.ts';

afterEach(() => { setFetchConcurrency(); });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const result = (status: ApiResult['status'], error = ''): ApiResult => ({ status, body: null, httpStatus: status === 'ok' ? 200 : status === 'auth' ? 401 : 429, headers: {}, holdUntil: null, rateLimitRemaining: null, error });

/* ---------- mapLimit and runUnits ---------- */

test('mapLimit: results come back in input order whatever the order of completion', async () => {
  const delays = [40, 5, 25, 1, 30, 2];
  assert.deepEqual(await mapLimit(delays, 3, async (d, i) => { await sleep(d); return i * 10; }), [0, 10, 20, 30, 40, 50]);
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});

test('mapLimit: never more than limit in flight, and it does fill the limit', async () => {
  for (const limit of [1, 2, 3, 5]) {
    let flight = 0;
    let max = 0;
    await mapLimit(Array.from({ length: 12 }, (_, i) => i), limit, async () => { max = Math.max(max, ++flight); await sleep(4); flight--; });
    assert.equal(max, limit, 'limit ' + limit);
  }
  let flight = 0;
  let max = 0;
  await mapLimit([1, 2], 5, async () => { max = Math.max(max, ++flight); await sleep(4); flight--; });
  assert.equal(max, 2, 'no more in flight than items');
});

test('mapLimit: items start in input order; once shouldStop() is true nothing new starts, the ones in flight finish', async () => {
  const started: number[] = [];
  const finished: number[] = [];
  let halted = false;
  const got = await mapLimit([0, 1, 2, 3, 4, 5, 6, 7], 3, async (i) => {
    started.push(i);
    await sleep(i === 1 ? 5 : 40);
    if (i === 1) halted = true; // item 1 answers first and is the stop: 0 and 2 are in flight, 3 never starts
    finished.push(i);
    return i * 2;
  }, () => halted);
  assert.deepEqual(started, [0, 1, 2], 'started in input order, nothing after the stop was seen');
  assert.deepEqual(finished.sort(), [0, 1, 2], 'the ones in flight finished');
  assert.deepEqual(got, [0, 2, 4], 'one result per started item, in input order');
  assert.deepEqual(await mapLimit([1, 2, 3], 3, async (i) => i, () => true), [], 'stopped from the start: nothing runs');
});

test('mapLimit: a throwing call stops new starts, the in-flight ones finish, the lowest index error is thrown', async () => {
  const started: number[] = [];
  const finished: number[] = [];
  await assert.rejects(mapLimit([0, 1, 2, 3, 4, 5], 3, async (i) => {
    started.push(i);
    await sleep(i === 2 ? 2 : 25);
    if (i === 2 || i === 1) throw new Error('boom ' + i);
    finished.push(i);
    return i;
  }), /boom 1/);
  assert.deepEqual(started, [0, 1, 2], 'nothing starts after a failure');
  assert.deepEqual(finished, [0], 'the one in flight finished');
});

test('runUnits: reads side by side, applies in input order up to the first stopping answer (input order, not time order), drops the rest', async () => {
  const applied: string[] = [];
  const read = (name: string, ms: number, r: ApiResult) => unit({
    read: async () => { await sleep(ms); return { value: r.status === 'ok' ? name : null, result: r }; },
    stop: stopOf,
    apply: (x) => { applied.push(name + ':' + x.value); },
  });
  const s = await runUnits([read('a', 5, result('ok')), read('b', 40, result('rate-limited', 'b')), read('c', 1, result('auth', 'c')), read('d', 1, result('ok'))]);
  assert.equal(s?.error, 'b', 'b is the first stop in input order, though c answered first');
  assert.deepEqual(applied, ['a:a'], 'a applied; b (the stop) and everything after it not');
  assert.equal(await runUnits([]), null);
  // a unit that is partial writes what its reads before the stop gave
  applied.length = 0;
  const part = unit({ read: async () => ({ ok: 'x', stop: result('auth', 'p') }), stop: (r) => r.stop, partial: true, apply: (r) => { applied.push(r.ok); } });
  assert.equal((await runUnits([part]))?.error, 'p');
  assert.deepEqual(applied, ['x']);
  // a read can ask whether a unit BEFORE it already stopped (its own result is then dropped, so a chain it still has to start is not started)
  const asked: string[] = [];
  const chain = (name: string, ms: number, r: ApiResult) => unit({
    read: async (ctx) => { await sleep(ms); asked.push(name + ':' + (ctx.dropped() ? 'dropped' : 'kept')); return { value: null, result: r }; },
    stop: stopOf,
    apply: () => {},
  });
  setFetchConcurrency(4);
  await runUnits([chain('a', 40, result('ok')), chain('b', 5, result('rate-limited')), chain('c', 40, result('ok')), chain('d', 10, result('auth'))]);
  assert.deepEqual(asked.sort(), ['a:kept', 'b:kept', 'c:dropped', 'd:dropped'], 'a (before the first stop, b) is kept, the ones after it are dropped');
});

/* ---------- a whole watcher cycle over a fake glab with latency ---------- */

interface Call { path: string; start: number; end: number; status: number }
function slowGlab(routes: Route[], delay: (path: string) => number): { deps: GlabDeps; calls: Call[]; maxInFlight: () => number } {
  const base = router(routes).deps.run!;
  const calls: Call[] = [];
  let flight = 0;
  let max = 0;
  const run: RunCli = async (bin, args, cwd) => {
    const path = decodeURIComponent(args[args.length - 1]);
    const call: Call = { path, start: performance.now(), end: 0, status: 0 };
    flight++;
    max = Math.max(max, flight);
    await sleep(delay(path));
    const r = await base(bin, args, cwd);
    flight--;
    call.end = performance.now();
    call.status = Number(/^HTTP\/[\d.]+ (\d+)/.exec(r.stdout)?.[1] ?? 0);
    calls.push(call);
    return r;
  };
  return { deps: { run, bin: '/x/glab' }, calls, maxInFlight: () => max };
}

/** The real answers for one fleet (two MRs in lokki-caisse and LokkiApp, one with a red shard and an open thread) and the two pinned release lanes. */
function world(over: Route[] = []): Route[] {
  const c = caisseWorld();
  const a = appWorld();
  return [
    ...over,
    [/^query=query \{ currentUser/, () => ({ body: fleetBody(), headers: { 'RateLimit-Remaining': '1999' } })],
    [/^query=query PipelineNeeds/, { body: json('pipeline-needs-caisse.real.json') }],
    [/^query=query \{ project/, { body: json('durations.real.json') }],
    ...c.routes, ...a.routes,
    [/merge_trains/, { body: json('trains.real.json') }],
    [/^todos\?state=pending/, { body: json('todos.real.json') }],
    [/\/repository\/branches\//, { body: json('branch-master.real.json') }],
    [/\/pipelines\?ref=master&status=failed/, { body: json('master-failed.real.json') }],
    [/\/jobs\?scope\[\]=success/, { body: json('project-jobs-success.real.json') }],
    [/\/deployments\?order_by=updated_at/, { body: json('deployments-lokkiapp.real.json') }],
    [/\/pipelines\/\d+\/jobs\?scope\[\]=manual/, { body: json('jobs-master-manual.real.json') }],
    [/\/pipelines\/\d+\/jobs/, { body: json('jobs-failed.real.json') }],
    [/\/test_report$/, { body: json('test-report.real.json') }],
    [/\/jobs\/\d+\/trace$/, { body: raw('trace-tail.real.txt') }],
    [/\/merge_requests\/\d+\/pipelines/, { body: json('mr-pipelines.real.json') }],
    [/\/merge_requests\/\d+\/discussions/, { body: [{ id: 'd1', notes: [{ body: 'please rename', author: { username: 'ana' }, system: false, resolvable: true, resolved: false }] }] }],
    [/\/merge_requests\/\d+$/, { body: { ...json('mr219.real.json'), state: 'merged', merged_at: '2026-11-26T16:10:00Z' } }],
    [/./, { body: [] }],
  ];
}
/** The fleet answer: tick 1 has a red shard and an open thread on !219; tick 2 has the shard green again, the thread resolved, and the other MR gone (merged). */
let later = false;
function fleetBody(): any {
  const body = json('fleet.real.json');
  const nodes = body.data.currentUser.authoredMergeRequests.nodes;
  const m = nodes.find((x: any) => x.iid === '219');
  m.headPipeline.stages.nodes.flatMap((s: any) => s.jobs.nodes).find((j: any) => j.name === 'test:e2e 4/6').status = later ? 'SUCCESS' : 'FAILED';
  m.resolvableDiscussionsCount = later ? 0 : 1;
  if (later) nodes.splice(nodes.findIndex((x: any) => x.iid !== '219'), 1);
  return body;
}

/** Everything the cycle left on disk (event ids carry a process-wide counter: made equal). */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (!f.endsWith('.lock')) out[relative(root, p)] = readFileSync(p, 'utf8').replace(/l3-\d+-\d+/g, 'l3-N');
    }
  };
  walk(root);
  return out;
}

const PROJECTS = () => [{ root: '/x', projectPath: CAISSE, cfg: { pinned: true } }, { root: '/y', projectPath: APP, cfg: { pinned: true } }];

async function cycle(limit: number, over: Route[] = [], delay: (path: string) => number = () => 50, second = false) {
  const state = tempDir('sb-par-');
  process.env.SWITCHBOARD_STATE_DIR = state;
  setFetchConcurrency(limit);
  later = false;
  let clock = NOW;
  try {
    const g = slowGlab(world(over), delay);
    const poller = new GitlabPoller({ ...DEFAULT_GITLAB }, g.deps, () => clock, { projects: PROJECTS });
    const t0 = performance.now();
    const did = await poller.tick();
    const wall = performance.now() - t0;
    if (second) {
      later = true;
      clock += 60_000;
      assert.deepEqual(await poller.tick(), ['fleet']);
    }
    return { did, wall, calls: g.calls, maxInFlight: g.maxInFlight(), files: snapshot(state), cache: readFleetCache() };
  } finally {
    later = false;
    cleanup(state);
    delete process.env.SWITCHBOARD_STATE_DIR;
  }
}
const paths = (c: Call[]) => c.map((x) => x.path).sort();

test('a whole cycle: independent reads overlap (3 in flight at most), and the disk and the events are exactly the sequential run\'s', async () => {
  assert.equal(FETCH_CONCURRENCY, 3);
  const seq = await cycle(1);
  const par = await cycle(FETCH_CONCURRENCY);
  assert.deepEqual(seq.did, ['fleet']);
  assert.deepEqual(par.did, ['fleet']);
  assert.equal(seq.maxInFlight, 1, 'the sequential run never overlaps');
  assert.equal(par.maxInFlight, 3, 'the parallel run fills its three slots');
  assert.deepEqual(paths(par.calls), paths(seq.calls), 'the same reads');
  assert.ok(par.calls.length >= 20, 'a cycle worth measuring: ' + par.calls.length + ' reads');
  // the phases keep their order: the fleet is read first and alone, the release lane is read last
  const first = (re: RegExp, c: Call[]) => Math.min(...c.filter((x) => re.test(x.path)).map((x) => x.start));
  const last = (re: RegExp, c: Call[]) => Math.max(...c.filter((x) => re.test(x.path)).map((x) => x.end));
  assert.ok(last(/^query=query \{ currentUser/, par.calls) <= first(/merge_trains\?scope=active/, par.calls), 'the fleet answer comes before anything else is read');
  assert.ok(last(/values-staging\.yaml/, par.calls) >= last(/^todos\?state=pending/, par.calls), 'the release lane comes after lot 3');
  assert.deepEqual(par.files, seq.files, 'the same files with the same content');
  // what the reads gave, so a step that silently reads nothing cannot pass for "the same as sequential"
  assert.equal(par.cache?.fleet?.mrs[0].train?.position, 1, 'the trains were read and applied to the MRs');
  assert.ok(Object.keys(par.cache?.fleet?.trains ?? {}).length > 0, 'and the cars of each train kept');
  const beyond = JSON.parse(par.files['gitlab/beyond.json']);
  assert.ok(beyond[CAISSE].trainDurations?.done, 'the merged-car history of the train');
  assert.ok(beyond[CAISSE].master?.pipelines.length && beyond[CAISSE].deploys && beyond[CAISSE].jobHistory, 'the default branch, its deployments and job history');
  // what the cycle saved (the same list as the sequential cycle saved before the reads ran side by side)
  assert.deepEqual(Object.keys(par.files).sort(), [
    'gitlab/beyond.json', 'gitlab/durations.json', 'gitlab/fleet.json', 'gitlab/jobs/3119784005.json', 'gitlab/mr/lokki-app_LokkiApp_9709/pipelines.json',
    'gitlab/mr/lokki-app_lokki-caisse_219/pipelines.json', 'gitlab/mr/lokki-app_lokki-caisse_219/threads.json', 'gitlab/needs/3119784005.json', 'gitlab/release.json',
    'gitlab/reports/3104921103.json', 'gitlab/reports/3109462614.json', 'gitlab/reports/3109987244.json', 'gitlab/reports/3119784005.json', 'gitlab/todos.json',
    'gitlab/trace/18394388591.json', 'gitlab/trace/18394388591.log',
  ]);
  assert.deepEqual(par.cache, seq.cache);
  assert.ok(par.wall < seq.wall * 0.85, 'faster: ' + Math.round(par.wall) + ' ms against ' + Math.round(seq.wall) + ' ms');
  console.log('cycle with 50 ms per call: ' + seq.calls.length + ' reads, sequential ' + Math.round(seq.wall) + ' ms, parallel ' + Math.round(par.wall) + ' ms');
});

test('a second cycle with changes (a shard green again, a thread resolved, an MR merged): the same disk and the same events as the sequential run', async () => {
  const seq = await cycle(1, [], () => 20, true);
  const par = await cycle(FETCH_CONCURRENCY, [], () => 20, true);
  assert.deepEqual(par.files, seq.files);
  assert.deepEqual(paths(par.calls), paths(seq.calls));
  assert.ok(par.calls.some((c) => /\/merge_requests\/9709$/.test(c.path)), 'the vanished MR\'s state was read');
  assert.ok(Object.keys(par.files).includes('gitlab/merged.json') && Object.keys(par.files).includes('gitlab/events.jsonl'), 'its merge is on disk');
  assert.match(par.files['gitlab/events.jsonl'], /mr-merged/);
  assert.ok(par.maxInFlight > 1);
});

/* ---------- a stopping answer ---------- */

const limited = (headers: Record<string, string> = { 'retry-after': '120' }) => ({ status: 429, body: { message: 'Retry later' }, headers });
const unauthorized = { status: 401, body: { message: '401 Unauthorized' } };
const fast = (re: RegExp) => (path: string) => (re.test(path) ? 5 : 60);

/** Run the same cycle sequentially and in parallel, for answers where one read stops everything. */
async function stopped(over: Route[], delay: (path: string) => number) {
  const seq = await cycle(1, over, delay);
  const par = await cycle(FETCH_CONCURRENCY, over, delay);
  assert.deepEqual(par.files, seq.files, 'the same files: what a read answered after the stop is not written');
  assert.deepEqual(par.cache, seq.cache);
  assert.equal(par.maxInFlight > 1, true, 'the reads did overlap');
  return { seq, par };
}
/** Nothing was started once the (first) stopping answer had come back. */
const noneAfter = (calls: Call[], re: RegExp) => {
  const stop = calls.filter((c) => re.test(c.path) && c.status >= 400);
  assert.ok(stop.length > 0, 'the stopping read was made');
  const at = Math.min(...stop.map((c) => c.end));
  assert.deepEqual(calls.filter((c) => c.start > at).map((c) => c.path), [], 'no read started after the stop was seen');
};

test('a rate-limited answer (lot 3, the todos): no new read is started, it is the one reported, the cycle ends there like the sequential one', async () => {
  const todos = /^todos\?state=pending/;
  const { seq, par } = await stopped([[todos, limited()]], fast(todos));
  assert.equal(par.cache?.status, 'rate-limited');
  assert.ok(par.cache!.holdUntil! > NOW, 'every call is held');
  noneAfter(par.calls, todos);
  assert.ok(!par.calls.some((c) => /values-staging|merge_trains\?scope=complete/.test(c.path)), 'nothing after lot 3 was read');
  assert.ok(par.calls.length - seq.calls.length <= 2 && par.calls.length >= seq.calls.length, 'at most the two reads already in flight more than the sequential run: ' + seq.calls.length + ' / ' + par.calls.length);
});

test('two stopping answers: the first one in INPUT order is reported, not the first to come back', async () => {
  const todos = /^todos\?state=pending/;
  const deploys = /lokki-caisse\/deployments\?/;
  // todos (the first read of the batch) answers a rate limit late, a later read answers an auth error at once
  const { seq, par } = await stopped([[todos, limited()], [deploys, unauthorized]], (p) => (deploys.test(p) ? 5 : todos.test(p) ? 40 : 60));
  const authAt = par.calls.find((c) => deploys.test(c.path))!.end;
  const limitAt = par.calls.find((c) => todos.test(c.path))!.end;
  assert.ok(authAt < limitAt, 'the auth answer came back first');
  assert.equal(par.cache?.status, 'rate-limited', 'the rate limit, which was first in the plan');
  assert.equal(seq.cache?.status, 'rate-limited');
});

test('a stop among the merge-train reads (poller): the first project in order is reported, the cycle stops before anything else', async () => {
  const caisse = /lokki-caisse\/merge_trains\?scope=active/;
  const app = /LokkiApp\/merge_trains\?scope=active/;
  const { par } = await stopped([[caisse, limited()], [app, unauthorized]], (p) => (app.test(p) ? 5 : caisse.test(p) ? 40 : 50));
  assert.equal(par.cache?.status, 'rate-limited');
  noneAfter(par.calls, caisse);
  assert.deepEqual(par.calls.map((c) => c.path.replace(/\?.*/, '')).filter((p) => !/merge_trains|^query=/.test(p)), [], 'nothing but the fleet and the trains was read');
});

/* ---------- the release step ---------- */

async function release(limit: number, over: Route[], delay: (path: string) => number = () => 30) {
  const state = tempDir('sb-par-');
  process.env.SWITCHBOARD_STATE_DIR = state;
  setFetchConcurrency(limit);
  try {
    const c = caisseWorld();
    const a = appWorld();
    const g = slowGlab([...over, ...c.routes, ...a.routes], delay);
    const events = [];
    const reads: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const r = await releaseTick({ glab: g.deps, now: NOW + i * 1000, pinned: [CAISSE, APP], beyond: { ...c.beyond, ...a.beyond } });
      reads.push(r.reads);
      events.push(...r.events);
      if (r.stopped) return { reads, events, stopped: r.stopped, state: readReleaseState(), calls: g.calls, max: g.maxInFlight() };
    }
    return { reads, events, stopped: null, state: readReleaseState(), calls: g.calls, max: g.maxInFlight() };
  } finally {
    cleanup(state);
    delete process.env.SWITCHBOARD_STATE_DIR;
  }
}

test('release tick: the default branch\'s jobs and the tag pipeline are read side by side, the state, reads and events are the sequential tick\'s', async () => {
  const seq = await release(1, []);
  const par = await release(FETCH_CONCURRENCY, []);
  assert.equal(seq.max, 1);
  assert.equal(par.max, 2, 'the two chains overlap');
  assert.deepEqual(par.reads, seq.reads, 'the same reads, in the same order');
  assert.deepEqual(par.events, seq.events);
  assert.deepEqual(par.state, seq.state);
  assert.ok(par.reads[0].some((r) => /master-jobs/.test(r)) && par.reads[0].some((r) => /tag-pipeline/.test(r)));
  const start = (re: RegExp) => par.calls.find((c) => re.test(c.path))!.start;
  assert.ok(Math.abs(start(/lokki-caisse\/pipelines\/3123992566\/jobs/) - start(/lokki-caisse\/pipelines\?scope=tags/)) < 15, 'started together');
});

test('release tick: a rate-limited answer on the default branch\'s jobs stops the tick; the tag read that was in flight is dropped', async () => {
  const jobs = /lokki-caisse\/pipelines\/3123992566\/jobs/;
  const over: Route[] = [[jobs, limited()]];
  const seq = await release(1, over);
  const par = await release(FETCH_CONCURRENCY, over);
  assert.equal(par.stopped?.status, 'rate-limited');
  assert.equal(seq.stopped?.status, 'rate-limited');
  assert.deepEqual(par.reads, seq.reads, 'the dropped read is not reported');
  assert.deepEqual(par.state, seq.state, 'and not saved');
  assert.deepEqual(par.events, seq.events);
  assert.ok(!par.calls.some((c) => /gitops|commits|tags\?per_page/.test(c.path)), 'no read after the stop');
  assert.ok(par.calls.some((c) => /pipelines\?scope=tags/.test(c.path)) && !seq.calls.some((c) => /pipelines\?scope=tags/.test(c.path)), 'only the parallel run had the tag list in flight');
});
