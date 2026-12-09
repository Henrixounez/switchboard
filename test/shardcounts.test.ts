import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CAISSE, NOW, caisseGl, caisseMr, caissePipeline, caisseNeeds, glData, statusOf } from './glgraph-fixture.ts';
import { graphBlocks } from '../src/dash/glgraph.ts';
import { SHARD_CACHE_MAX, SHARD_HOLD_MS, SHARD_READ_MS, ShardCounter, fetchTestCount, isTestJob, shownTestJobs, type CountJob, type TestCountResult } from '../src/dash/shardcounts.ts';
import { TRACE_FOLLOW_MIN_MS, fetchTraceFollow, resetTraceFollow } from '../src/gitlab/trace-follow.ts';
import type { ApiResult } from '../src/gitlab/glab.ts';
import type { CliResult } from '../src/project/forge.ts';
import type { Job } from '../src/gitlab/types.ts';

// Test counts for every running test job of the shown pipeline: the predicate, the jobs picked from the shown MR, the scheduler
// (one read per tick, 20 s per job, least recently read first, running jobs only: a finished one is never read, rate-limit hold) and the read
// itself (whole log, GET, throttled with the log pane). Clock and fetch injected: no glab, no network.

const KEY = 'mr:' + CAISSE + '!227';
const flush = () => new Promise<void>((res) => setImmediate(res));

test('isTestJob: test-ish names and shards are, the rest is not', () => {
  for (const n of ['test:unit', 'e2e', 'run-specs', 'Playwright smoke', 'vitest', 'jest:web', 'TEST', 'build 2/4']) assert.equal(isTestJob(n), true, n);
  for (const n of ['typecheck', 'lint', 'build', 'deploy:staging', 'gate:mr-proof']) assert.equal(isTestJob(n), false, n);
});

test('shownTestJobs: only on the GitLab tab with the MR selected; its test jobs, running or done, child jobs with the child project', () => {
  const child: Job = { ...caisseMr().pipeline!.stages[0].jobs[0], id: 99, name: 'test:child 1/2', status: 'running', retried: false };
  const retried: Job = { ...child, id: 98, retried: true };
  const p = caissePipeline();
  p.downstream = [{ id: 555, iid: 9, projectPath: 'lokki-app/child', status: 'running' } as (typeof p.downstream)[number]];
  const d = glData([caisseGl({ mr: caisseMr(p), childJobs: { 555: [child, retried] } })]);
  assert.deepEqual(shownTestJobs(d, 'agents', KEY), []);
  assert.deepEqual(shownTestJobs(d, 'gitlab', null), []);
  assert.deepEqual(shownTestJobs(d, 'gitlab', 'mr:other!1'), []);
  assert.deepEqual(shownTestJobs(null, 'gitlab', KEY), []);
  const jobs = shownTestJobs(d, 'gitlab', KEY);
  const names = new Map(p.stages.flatMap((s) => s.jobs).map((j) => [j.id, j.name]));
  const running = jobs.filter((j) => j.running).map((j) => names.get(j.jobId) ?? 'child');
  assert.deepEqual(running.sort(), ['child', 'test:e2e 5/6', 'test:e2e 6/6', 'test:e2e:api 1/3', 'test:e2e:api 2/3', 'test:e2e:api 3/3', 'test:unit:desktop 4/4', 'test:unit:desktop:coverage']);
  assert.ok(!jobs.some((j) => names.get(j.jobId) === 'typecheck' || names.get(j.jobId) === 'gate:mr-proof'), 'not a test job');
  assert.ok(!jobs.some((j) => j.jobId === 98), 'a retried attempt is left out');
  assert.equal(jobs.find((j) => j.jobId === 99)!.projectPath, 'lokki-app/child');
  assert.equal(jobs.find((j) => names.get(j.jobId) === 'test:e2e 3/6')!.running, false, 'a done test job is passed, not running');
});

test('shownTestJobs with the expanded shards (glOpen): only the jobs whose cell is drawn are read; a folded group is not', () => {
  const d = glData([caisseGl()]);
  const mrKey = d.mrs[0].mr.key;
  const drawnRunning = (open: string[]): number[] => {
    const ids = new Map<string, number>();
    for (const j of d.mrs[0].mr.pipeline!.stages.flatMap((s) => s.jobs)) if (typeof j.id === 'number') ids.set('job:' + j.name, j.id);
    return graphBlocks(d.mrs[0], d, open, NOW)[0].columns.flatMap((c) => c.cells)
      .filter((c) => c.key.startsWith('job:'))
      .map((c) => ({ id: ids.get(c.key), name: c.names[0] }))
      .filter((x) => x.id !== undefined && isTestJob(x.name) && d.mrs[0].mr.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.id === x.id)!.status === 'running')
      .map((x) => x.id as number).sort((a, b) => a - b);
  };
  const picked = (open?: string[]): number[] => shownTestJobs(d, 'gitlab', KEY, open).filter((j) => j.running).map((j) => j.jobId).sort((a, b) => a - b);
  const all = picked(undefined);
  const folded = picked([]);
  assert.ok(folded.length > 0 && folded.length < all.length, 'folding drops the members of the shard groups, keeps the plain test jobs');
  assert.deepEqual(folded, drawnRunning([]), 'exactly the running test jobs the folded graph draws');
  const shardKeys = [...new Set(d.mrs[0].mr.pipeline!.stages.flatMap((s) => s.jobs).map((j) => /^(.*\S)\s+\d+\/\d+$/.exec(j.name)?.[1]).filter((b): b is string => !!b))].map((b) => mrKey + ' shard:' + b);
  assert.deepEqual(picked(shardKeys), all, 'every group expanded: every running test job is drawn and read');
  assert.deepEqual(picked(shardKeys), drawnRunning(shardKeys));
  const one = [shardKeys.find((k) => k.endsWith('shard:test:e2e')) ?? shardKeys[0]];
  assert.deepEqual(picked(one), drawnRunning(one), 'one group expanded: its members join the plain jobs, the other groups stay out');
  assert.ok(picked(one).length > folded.length && picked(one).length < all.length);
});

// --- ShardCounter -------------------------------------------------------------------------------------------------------------

const okRes = (o: Partial<ApiResult> = {}): ApiResult => ({ status: 'ok', body: null, httpStatus: 200, headers: {}, holdUntil: null, rateLimitRemaining: null, ...o });
const got = (done: number, total = 100, failed = 0): TestCountResult => ({ throttled: false, retryInMs: 0, result: okRes(), value: { done, total, failed } });
function counter() {
  const sent: Array<{ job: CountJob; answer: (r: TestCountResult) => void }> = [];
  const clock = { now: 1_000_000 };
  let redraws = 0;
  const c = new ShardCounter({ now: () => clock.now, fetch: (job) => new Promise<TestCountResult>((res) => { sent.push({ job, answer: res }); }), changed: () => { redraws++; } });
  return { c, sent, clock, redraws: () => redraws };
}
const run = (id: number): CountJob => ({ jobId: id, projectPath: CAISSE, running: true });
const fin = (id: number): CountJob => ({ jobId: id, projectPath: CAISSE, running: false });

test('ShardCounter: one read per pump, none while one is in flight, then the next job; each job no more than every 20 s', async () => {
  const { c, sent, clock, redraws } = counter();
  const jobs = [run(1), run(2), run(3)];
  const budget = { reads: 0 };
  assert.equal(c.pump(jobs, budget), true);
  assert.equal(c.pump(jobs, budget), false, 'in flight: nothing more');
  assert.deepEqual([sent.length, budget.reads], [1, 1]);
  sent[0].answer(got(10));
  await flush();
  assert.deepEqual(c.progress(1), { done: 10, total: 100, failed: 0 });
  assert.equal(redraws(), 1);
  c.pump(jobs); sent[1].answer(got(5)); await flush();
  c.pump(jobs); sent[2].answer(got(7)); await flush();
  assert.deepEqual(sent.map((s) => s.job.jobId), [1, 2, 3], 'never-read jobs first, in order');
  assert.equal(c.pump(jobs), false, 'all read less than 20 s ago');
  clock.now += SHARD_READ_MS - 1;
  assert.equal(c.pump(jobs), false, '1 ms short');
  clock.now += 1;
  assert.equal(c.pump(jobs), true);
  assert.equal(sent[3].job.jobId, 1, 'least recently read first');
  assert.equal(c.reads, 4);
});

test('ShardCounter: a finished job is never read, not even the one that finished since its last read (its cell shows ✓/✗, a count is drawn on running jobs only)', async () => {
  const { c, sent, clock } = counter();
  assert.equal(c.pump([fin(5)]), false, 'finished, never read: no read');
  c.pump([run(6)]); sent[0].answer(got(50)); await flush();
  clock.now += 1000;
  assert.equal(c.pump([fin(6)]), false, 'finished since its last read: no last read either');
  clock.now += 10 * SHARD_READ_MS;
  assert.equal(c.pump([fin(6)]), false, 'never');
  assert.equal(c.pump([fin(6), run(7)]), true, 'a running job beside it is still read');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].job.jobId, 7);
  assert.deepEqual(c.progress(6), { done: 50, total: 100, failed: 0 }, 'the last count stays cached, undisplayed');
});

test('ShardCounter: a throttled answer retries once the throttle allows; a rate-limited one holds every read until holdUntil', async () => {
  const { c, sent, clock } = counter();
  c.pump([run(1)]);
  sent[0].answer({ throttled: true, retryInMs: 1500, result: null, value: null });
  await flush();
  clock.now += 1499;
  assert.equal(c.pump([run(1)]), false);
  clock.now += 1;
  assert.equal(c.pump([run(1)]), true, 'retried as soon as the throttle allows');
  sent[1].answer({ throttled: false, retryInMs: 0, result: okRes({ status: 'rate-limited', httpStatus: 429, holdUntil: clock.now + 30_000 }), value: null });
  await flush();
  clock.now += 29_999;
  assert.equal(c.pump([run(1), run(2)]), false, 'held, every job');
  clock.now += 1;
  assert.equal(c.pump([run(1), run(2)]), true);
  sent[2].answer({ throttled: false, retryInMs: 0, result: okRes({ status: 'rate-limited', httpStatus: 429 }), value: null });
  await flush();
  clock.now += SHARD_HOLD_MS - 1;
  assert.equal(c.pump([run(1), run(2), run(3)]), false, 'a 429 without a time holds SHARD_HOLD_MS');
  clock.now += 1;
  assert.equal(c.pump([run(1), run(2), run(3)]), true);
});

test('ShardCounter: a failed read keeps the last count; an unchanged count does not redraw; the cache keeps SHARD_CACHE_MAX jobs', async () => {
  const { c, sent, clock, redraws } = counter();
  c.pump([run(1)]); sent[0].answer(got(10)); await flush();
  clock.now += SHARD_READ_MS;
  c.pump([run(1)]); sent[1].answer({ throttled: false, retryInMs: 0, result: okRes({ status: 'error', httpStatus: 500 }), value: null }); await flush();
  assert.deepEqual(c.progress(1), { done: 10, total: 100, failed: 0 });
  clock.now += SHARD_READ_MS;
  c.pump([run(1)]); sent[2].answer(got(10)); await flush();
  assert.equal(redraws(), 1, 'same count: no redraw');
  for (let i = 0; i < SHARD_CACHE_MAX + 5; i++) { c.pump([run(1000 + i)]); sent[sent.length - 1].answer(got(1)); await flush(); }
  assert.equal(c.size, SHARD_CACHE_MAX);
  assert.equal(c.progress(1), null, 'the oldest went');
});

test('ShardCounter: a job that finishes while its throttled read waits is not read again', async () => {
  const { c, sent, clock } = counter();
  c.pump([run(4)]);
  sent[0].answer({ throttled: true, retryInMs: 500, result: null, value: null }); await flush();
  clock.now += 500;
  assert.equal(c.pump([fin(4)]), false, 'finished meanwhile: nothing owed');
  assert.equal(sent.length, 1);
});

// --- fetchTestCount ----------------------------------------------------------------------------------------------------------

const T = 1_795_700_000_000;
const clock = { t: T };
beforeEach(() => { resetTraceFollow(); clock.t = T; });
function fake(reply: () => string) {
  const calls: string[][] = [];
  return { calls, deps: { bin: '/fake/glab', now: () => clock.t, run: async (_b: string, args: string[]): Promise<CliResult> => { calls.push(args); return { code: 0, stdout: reply(), stderr: '' }; } } };
}
const http = (status: number, body = '', headers = '') => 'HTTP/2.0 ' + status + ' X\r\n' + headers + '\r\n' + body;

test('fetchTestCount: parses the whole log (the header near its start, far beyond the follow tail), as a GET with no Range', async () => {
  const filler = Array.from({ length: 6000 }, (_, i) => 'noise line ' + i + ' ' + 'x'.repeat(40)).join('\n');
  const log = 'section_start:1:step_script\r\x1b[0K\x1b[1mRunning 217 tests using 4 workers\x1b[0m\n' + filler + '\n  \x1b[32m✓\x1b[0m  163 [chromium] a.spec.ts:1:1 › x\n  ✘  164 [chromium] b.spec.ts:2:1 › y\nwip\r  ✓  165 [chromium] c.spec.ts:3:1 › z\n';
  assert.ok(log.length > 128 * 1024, 'longer than the follow tail');
  const f = fake(() => http(200, log));
  const r = await fetchTestCount(CAISSE, 42, f.deps);
  assert.deepEqual(r.value, { done: 165, total: 217, failed: 1 });
  assert.equal(r.result!.body, null, 'the body is not kept');
  assert.deepEqual(f.calls[0], ['api', '-i', '-X', 'GET', 'projects/' + encodeURIComponent(CAISSE) + '/jobs/42/trace']);
});

test('fetchTestCount: shares the per-job throttle with the log pane, both ways; a failed read has no value', async () => {
  const f = fake(() => http(200, 'Running 3 tests\n  ✓  1 a\n'));
  await fetchTraceFollow(CAISSE, 7, f.deps);
  const r = await fetchTestCount(CAISSE, 7, f.deps);
  assert.deepEqual([r.throttled, r.retryInMs, r.value, f.calls.length], [true, TRACE_FOLLOW_MIN_MS, null, 1], 'the pane just read it: nothing sent');
  clock.t += TRACE_FOLLOW_MIN_MS;
  assert.deepEqual((await fetchTestCount(CAISSE, 7, f.deps)).value, { done: 1, total: 3, failed: 0 });
  assert.equal((await fetchTraceFollow(CAISSE, 7, f.deps)).throttled, true, 'and the pane waits for the count read');
  const bad = fake(() => http(500, 'Running 3 tests\n  ✓  1 a\n'));
  const x = await fetchTestCount(CAISSE, 8, { ...bad.deps, run: async () => ({ code: 1, stdout: http(500, 'Running 3 tests\n  ✓  1 a\n'), stderr: 'err' }) });
  assert.equal(x.value, null);
});

// --- display ------------------------------------------------------------------------------------------------------------------

test('graph: a running test job with no count yet draws its time-based fallback grey; a counted one, a non-test job, or no hook: as before', () => {
  const p = caissePipeline(caisseNeeds(), (n) => (n === 'typecheck' || n === 'test:migrations' ? 'running' : statusOf(n)));
  const gl = caisseGl({ mr: caisseMr(p) });
  const cell = (d: ReturnType<typeof glData>, key: string) => graphBlocks(d.mrs[0], d, [], NOW)[0].columns.flatMap((c) => c.cells).find((c) => c.key === key)!;
  const none = glData([gl], { testProgress: () => null });
  assert.equal(cell(none, 'job:test:migrations').rightTone, 'none', 'no count yet: grey');
  assert.equal(cell(none, 'job:typecheck').rightTone, 'wait', 'not a test job: never grey');
  assert.equal(cell(none, 'job:test:unit:desktop:coverage').rightTone, 'amber', 'an overrun stays amber');
  assert.equal(cell(glData([gl]), 'job:test:migrations').rightTone, 'wait', 'no hook (--once, tests): as before');
  const counted = glData([gl], { testProgress: () => ({ done: 3, total: 9, failed: 0 }) });
  assert.deepEqual([cell(counted, 'job:test:migrations').right, cell(counted, 'job:test:migrations').rightTone], ['▰▱▱▱ 3/9', 'wait']);
});
