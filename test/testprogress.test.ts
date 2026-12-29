import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAISSE, NOW, caisseGl, glData, traceLines } from './glgraph-fixture.ts';
import { graphBlocks, progressCell } from '../src/dash/glgraph.ts';
import { LogReader, logEnding, type LogJob } from '../src/dash/logauto.ts';
import { furthest, parseTestProgress, testProgressText } from '../src/dash/testprogress.ts';
import { fetchTraceFollow, type TraceFollowResult } from '../src/gitlab/trace-follow.ts';

// Test-count progress read from a job log (Playwright's list reporter, vitest's summary) and shown in the job's cell. The lines are
// the real e2e log tail of fixtures/gitlab/trace-tail.real.txt (132 printed before 131, ✘ 164 and its retry 181), with the
// header Playwright prints first, which that tail does not reach.

const HEADER = 'Running 231 tests using 2 workers';
const TAIL = traceLines('trace-tail.real.txt');
const result = (n: number): string => TAIL.find((l) => new RegExp('\\s' + n + ' e2e/').test(l))!;
const FAIL_164 = result(164);
const FAIL_RETRY_181 = result(181);

test('parse: done is the highest index seen, not a count, when two workers print out of order', () => {
  const lines = [HEADER, result(130), result(132), result(131)];
  assert.deepEqual(parseTestProgress(lines), { done: 132, total: 231, failed: 0 });
  assert.deepEqual(parseTestProgress([HEADER, result(132)]), { done: 132, total: 231, failed: 0 }, 'a lone 132: 1 line, 132 done');
  const whole = parseTestProgress([HEADER, ...TAIL])!;
  assert.equal(whole.done, 194);
  assert.ok(TAIL.filter((l) => /^\s*\S\s+\d+ e2e\//.test(l)).length < 194, 'the tail has fewer result lines than its top index');
});

test('parse: ✘ counts distinct tests (a repeated line is not counted twice, a retry of a failed test is the same test), and ✓ never counts', () => {
  assert.match(FAIL_164, /✘/);
  assert.match(FAIL_RETRY_181, /retry #1/);
  assert.equal(parseTestProgress([HEADER, ...TAIL])!.failed, 1, 'the real tail: 164 failed and its retry 181 failed too: one test, still red');
  assert.equal(parseTestProgress([HEADER, FAIL_164, FAIL_164, result(130)])!.failed, 1, 'the same index printed twice');
  assert.equal(parseTestProgress([HEADER, result(130), result(131)])!.failed, 0);
  assert.equal(parseTestProgress([HEADER, '  - 12 e2e/a.spec.ts:1:1 › skipped'])!.failed, 0, 'a skipped test is not a failure');
  assert.equal(parseTestProgress([HEADER, '  × 12 e2e/a.spec.ts:1:1 › ascii failure'])!.failed, 1, 'the other failure mark');
});

test('parse: colour codes, erase codes, GitLab section markers and CR are stripped before reading', () => {
  const lines = [
    '\x1b[0K' + HEADER + '\x1b[0;m',
    '\x1b[0K\x1b[31m' + FAIL_164 + '\x1b[39m\r',
    'section_start:1795787741:step_script\r\x1b[0K\x1b[0K\x1b[36;1m' + result(173) + '\x1b[0;m',
  ];
  assert.deepEqual(parseTestProgress(lines), { done: 173, total: 231, failed: 1 });
});

test('parse: no total known (the log tail lost the header) or a total already passed gives null, so the cell keeps its time %', () => {
  assert.equal(parseTestProgress(TAIL), null);
  assert.equal(parseTestProgress([]), null);
  assert.equal(parseTestProgress(['Running 100 tests using 2 workers', result(130)]), null, 'index 130 of 100');
  assert.equal(parseTestProgress([HEADER, 'no test result yet']), null);
});

test('parse: a vitest summary gives done, total and failed; a vitest still running (no summary) gives null', () => {
  const files = '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m3 passed\x1b[39m\x1b[22m\x1b[90m (5)\x1b[39m';
  const tests = '\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m12 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m220 passed\x1b[39m\x1b[22m\x1b[90m (232)\x1b[39m';
  assert.deepEqual(parseTestProgress([files, tests]), { done: 232, total: 232, failed: 12 });
  assert.deepEqual(parseTestProgress([' Test Files  3 passed (5)']), { done: 3, total: 5, failed: 0 }, 'files alone');
  assert.deepEqual(parseTestProgress(['      Tests  1 failed | 2 passed | 1 skipped (9)']), { done: 4, total: 9, failed: 1 });
  assert.equal(parseTestProgress([' ✓ src/a.test.ts (12 tests) 80ms', ' ✓ src/b.test.ts (3 tests) 20ms']), null);
});

test('testProgressText: "94/231", then " ✘2" once something failed', () => {
  assert.equal(testProgressText({ done: 94, total: 231, failed: 0 }), '94/231');
  assert.equal(testProgressText({ done: 94, total: 231, failed: 2 }), '94/231 ✘2');
});

test('progressCell: the test count wins over the time %, red once a test failed; without it (or off a running job) the old cell', () => {
  const j = { name: 'test:e2e 1/6', status: 'running' as const, startedAt: NOW - 125_000 };
  assert.deepEqual(progressCell(j, null, NOW, { done: 94, total: 231, failed: 0 }), { text: '▰▰▱▱ 94/231', tone: 'wait' });
  assert.deepEqual(progressCell(j, null, NOW, { done: 94, total: 231, failed: 2 }), { text: '▰▰▱▱ 94/231 ✘2', tone: 'bad' });
  assert.equal(progressCell(j, null, NOW, { done: 231, total: 231, failed: 0 })!.text, '▰▰▰▰ 231/231');
  assert.deepEqual(progressCell(j, null, NOW, null), { text: fmtElapsed(), tone: 'wait' }, 'null: elapsed time as before');
  assert.deepEqual(progressCell(j, null, NOW), { text: fmtElapsed(), tone: 'wait' });
  assert.equal(progressCell({ ...j, status: 'success' }, null, NOW, { done: 94, total: 231, failed: 0 }), null);
});

function fmtElapsed(): string { return progressCell({ name: 'x', status: 'running', startedAt: NOW - 125_000 }, null, NOW)!.text; }

test('graph: a running job whose log is loaded shows its count in the cell; a finished job is not asked, and without the hook the old text', () => {
  const asked: number[] = [];
  const d = glData([caisseGl()], { testProgress: (id) => { asked.push(id); return { done: 94, total: 231, failed: 2 }; } });
  const cells = graphBlocks(d.mrs[0], d, [], NOW)[0].columns.flatMap((c) => c.cells);
  const cov = cells.find((c) => c.key === 'job:test:unit:desktop:coverage')!;
  assert.equal(cov.right, '▰▰▱▱ 94/231 ✘2');
  assert.equal(cov.rightTone, 'bad');
  const done = cells.find((c) => c.key === 'job:gate:mr-proof')!;
  assert.doesNotMatch(done.right!, /\//, 'a finished job shows no count');
  assert.ok(asked.length > 0);
  assert.equal(asked.length, cells.filter((c) => c.right?.includes('94/231')).length, 'asked once per running job, never for a finished one');
  const old = graphBlocks(d.mrs[0], glData([caisseGl()]), [], NOW)[0].columns.flatMap((c) => c.cells).find((c) => c.key === 'job:test:unit:desktop:coverage')!;
  assert.doesNotMatch(old.right!, /231/);
});

// --- LogReader.progress ------------------------------------------------------------------------------------------------------

function reader() {
  const calls: Array<(r: TraceFollowResult) => void> = [];
  const clock = { now: 1_000_000 };
  const r = new LogReader({ now: () => clock.now, fetch: () => new Promise<TraceFollowResult>((res) => { calls.push(res); }), changed: () => {} });
  return { r, calls, clock };
}
const job = (id: number): LogJob => ({ jobId: id, projectPath: CAISSE });
const ok = (lines: string[], total: number, changed = true): TraceFollowResult => ({ throttled: false, retryInMs: 0, result: null, value: { lines, totalBytes: total, changed, truncated: false } });
const tick = () => new Promise<void>((res) => setImmediate(res));

test('LogReader.progress: null before the read, the parsed value after, the same object while the lines are unchanged, a new one when they change', async () => {
  const { r, calls, clock } = reader();
  assert.equal(r.progress(7), null, 'never shown');
  r.pump(job(7), true);
  assert.equal(r.progress(7), null, 'loading');
  calls[0](ok([HEADER, result(130), result(131)], 500));
  await tick();
  const first = r.progress(7);
  assert.deepEqual(first, { done: 131, total: 231, failed: 0 });
  assert.equal(r.progress(7), first, 'memoised: the same object, not a new parse');
  clock.now += 60_000;
  r.pump(job(7), true);
  calls[1](ok([], 500, false)); // nothing new
  await tick();
  assert.equal(r.progress(7), first, 'an unchanged read keeps it');
  clock.now += 60_000;
  r.pump(job(7), true);
  calls[2](ok([HEADER, result(130), result(131), FAIL_164], 700));
  await tick();
  assert.deepEqual(r.progress(7), { done: 164, total: 231, failed: 1 }, 'new lines, new value');
  assert.equal(r.progress(8), null, 'another job');
});

test('parse: a test that failed then passed on its retry (flaky, the job is green) is not counted as failed', () => {
  const retryPass = FAIL_RETRY_181.replace('✘', '✓');
  assert.match(retryPass, /✓.*retry #1/);
  assert.equal(parseTestProgress([HEADER, FAIL_164])!.failed, 1, 'before the retry has run it is a failure');
  assert.equal(parseTestProgress([HEADER, FAIL_164, retryPass])!.failed, 0, 'the retry passed');
  assert.equal(parseTestProgress([HEADER, FAIL_164, FAIL_RETRY_181, retryPass.replace('retry #1', 'retry #2')])!.failed, 0, 'passed on the second retry');
  assert.equal(parseTestProgress([HEADER, FAIL_164, retryPass, result(130).replace(/ (\d+) e2e/, ' 99 e2e').replace('✓', '✘')])!.failed, 1, 'another test that stays red still counts');
});

test('a long running log: the count is read over the whole log, whose header the kept tail no longer holds', async () => {
  const filler = Array.from({ length: 2000 }, (_, i) => 'CPU_SAMPLE ' + i + ' ' + 'x'.repeat(100));
  const raw = [HEADER, ...filler, result(130), result(131)].join('\n');
  const deps = { run: async () => ({ code: 0, stdout: 'HTTP/2.0 200 OK\n\n' + raw, stderr: '' }), now: () => 9e12, bin: 'glab' };
  const read = await fetchTraceFollow('a/b', 424242, deps as never, { maxLines: 1000 });
  assert.equal(parseTestProgress(read.value!.lines), null, 'the tail alone has no total');
  assert.deepEqual(read.value!.tests, { done: 131, total: 231, failed: 0 });
  const { r, calls } = reader();
  r.pump(job(7), true);
  calls[0]({ throttled: false, retryInMs: 0, result: read.result, value: read.value });
  await tick();
  assert.deepEqual(r.progress(7), { done: 131, total: 231, failed: 0 });
});

test('furthest: of two reads of one job the one further along wins', () => {
  const a = { done: 122, total: 292, failed: 0 };
  const b = { done: 200, total: 292, failed: 1 };
  assert.equal(furthest(a, b), b);
  assert.equal(furthest(b, a), b);
  assert.equal(furthest(null, a), a);
  assert.equal(furthest(a, null), a);
});

const PLAN = '[lanes] 310 discovered, 309 selected: 2 lane(s) [146 files/299 s, 161 files/299 s], serial 2 (52 without a timing, weighted 0.8 s)';
const laneLine = (lane: string, mark: string, file: string, inside = '55 tests') => '[' + lane + '] \x1b[32m ' + mark + '\x1b[39m ' + file + ' \x1b[2m(' + inside + ')\x1b[22m 753ms';

test('parse: vitest in lanes counts finished files against the files planned for this job, the serial ones with the first lane', () => {
  assert.equal(parseTestProgress([PLAN]), null, 'which lane this job runs is not known yet');
  const second = [PLAN, laneLine('shard 2', '✓', 'src/a.e2e.spec.ts'), laneLine('shard 2', '✓', 'src/a.e2e.spec.ts'), '[shard 2]    ✓ E2E, a suite (55)', '[shard 2]  ❯ src/a.e2e.spec.ts:12:3', laneLine('shard 2', '❯', 'src/b.e2e.spec.ts', '5 tests | 1 failed')];
  assert.deepEqual(parseTestProgress(second), { done: 2, total: 161, failed: 1, unit: 'files' });
  const first = [PLAN, laneLine('shard 1', '✓', 'src/c.e2e.spec.ts'), laneLine('serial', '↓', 'src/stripe/stripe.e2e.spec.ts', '4 tests | 4 skipped'), '[serial]  Test Files  1 passed | 1 skipped (2)'];
  assert.deepEqual(parseTestProgress(first), { done: 2, total: 148, failed: 0, unit: 'files' });
  assert.equal(testProgressText({ done: 120, total: 161, failed: 1, unit: 'files' }), '120/161 files ✘1');
});

test('a log ends the job only when the closing line of the runner is the last thing in it', () => {
  assert.equal(logEnding(['x', '\x1b[32;1mJob succeeded\x1b[0;m', '']), 'success');
  assert.equal(logEnding(['\x1b[31;1mERROR: Job failed: command terminated with exit code 1\x1b[0;m']), 'failed');
  assert.equal(logEnding(['Job succeeded', 'Running 3 tests']), null);
  assert.equal(logEnding(['  ✓ 1 e2e/a.spec.ts › Job succeeded']), null);
  assert.equal(logEnding([]), null);
});
