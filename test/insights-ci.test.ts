import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { patchBeyond } from '../src/gitlab/lot3-cache.ts';
import type { JobRun } from '../src/gitlab/parse.ts';
import type { MasterRun } from '../src/gitlab/release-watch.ts';
import type { CliResult, RunCli } from '../src/project/forge.ts';
import { addDays, lastDays } from '../src/insights/charts.ts';
import { attemptsOf, buildCi, cellWidth, ciView, dayStats, FRESH_MS, flakyJobs, mergePipes, parsePipelineList, readCi, refreshCi, type CiSources } from '../src/insights/ci.ts';
import { insightsFile, readCache, writeCache } from '../src/insights/store.ts';
import type { ReadDeps, ViewOpts } from '../src/insights/types.ts';

const NOW = new Date(2026, 10, 30, 14, 0, 0).getTime();
const H = 3600_000;
/** A pipeline created n days ago at 10:00 local. */
const at = (daysAgo: number, hour = 10): number => addDays(NOW, -daysAgo) + hour * H;
const cp = (id: number, daysAgo: number, status: string, wallMin: number | null = 12, hour = 10) => ({ id, status, createdAt: at(daysAgo, hour), finishedAt: wallMin === null ? null : at(daysAgo, hour) + wallMin * 60_000 });
const src = (o: Partial<CiSources> = {}): CiSources => ({ cache: [], beyond: [], runs: [], jobHistory: null, ...o });
const paint = (code: string, s: string): string => '\x1b[' + code + 'm' + s + '\x1b[0m';
const deps = (o: Partial<ReadDeps> = {}): ReadDeps => ({ now: NOW, days: 14, sessions: [], links: {} as never, pinned: [], ...o });
const opts = (w: number, days = 14): ViewOpts => ({ w, h: 50, now: NOW, days, c: paint, mode: 'working', sel: 0 });
const cleanCache = () => rmSync(insightsFile('ci'), { force: true });

/* ---------- aggregation ---------- */

test('mergePipes: by id, a finished status beats an unfinished one, release runs give the real CI seconds', () => {
  const runs: MasterRun[] = [{ id: 1, iid: 1, sha: 'a', status: 'success', createdAt: at(1), ciSecs: 200, jobs: [] }];
  const merged = mergePipes(src({
    cache: [{ id: 1, status: 'running', createdAt: at(1), finishedAt: null }, { id: 2, status: 'success', createdAt: at(1), finishedAt: at(1) + 600_000 }],
    beyond: [{ id: 2, status: 'failed', createdAt: at(1) }, { id: 3, status: 'failed', createdAt: at(2) }],
    runs,
  }));
  assert.deepEqual(merged.map((p) => [p.id, p.status, p.secs, p.wall]), [[3, 'failed', null, false], [1, 'success', 200, false], [2, 'success', 600, true]]);
});

test('mergePipes: scheduled / child pipelines are not the branch\'s own; a manual pipeline has no wall time', () => {
  const merged = mergePipes(src({
    cache: [
      { id: 1, status: 'success', createdAt: at(1), finishedAt: at(1) + 1000, source: 'schedule' },
      { id: 2, status: 'success', createdAt: at(1), finishedAt: at(1) + 1000, source: 'parent_pipeline' },
      { id: 3, status: 'manual', createdAt: at(1), finishedAt: at(1) + 5 * H, source: 'push' },
    ],
  }));
  assert.deepEqual(merged.map((p) => [p.id, p.secs]), [[3, null]]);
});

test('dayStats: success and manual pass, failed fails, running / canceled / skipped are ignored; per-day and overall medians', () => {
  const days = lastDays(NOW, 3);
  const mk = (id: number, d: number, status: string, secs: number | null) => ({ id, status, createdAt: at(d), secs, wall: false });
  const st = dayStats([
    mk(1, 2, 'success', 100), mk(2, 2, 'failed', 300), mk(3, 2, 'canceled', 9999), mk(4, 2, 'running', null),
    mk(5, 1, 'manual', 200), { ...mk(6, 1, 'success', 400), createdAt: at(1, 12) }, mk(7, 0, 'failed', null),
    mk(8, 20, 'success', 1), // outside the window
  ], days);
  assert.deepEqual(st.perDay.map((d) => [d.passed, d.failed, d.medianSecs]), [[1, 1, 200], [2, 0, 300], [0, 1, null]]);
  assert.equal(st.passed, 3);
  assert.equal(st.failed, 2);
  assert.equal(st.medianSecs, 250); // 100, 200, 300, 400
  assert.equal(st.latestSecs, 400);
  assert.equal(st.recordedDays, 3);
});

test('flakyJobs: failed then green in the same pipeline counts; shards are one row; ranked by retried then fail rate', () => {
  const a = (name: string, pipelineId: number | null, ok: boolean) => ({ name, pipelineId, ok, at: at(1) });
  const r = flakyJobs([
    a('lint', 1, false), a('lint', 1, true), a('lint', 2, true), a('lint', 3, true),               // 1 retried, 1/4 failed
    a('test:e2e 1/3', 1, false), a('test:e2e 1/3', 1, true), a('test:e2e 2/3', 1, true),         // shard 1 retried, shard 2 fine
    a('test:e2e 1/3', 2, false), a('test:e2e 1/3', 2, true),                                      // retried again in pipeline 2
    a('broken', 1, false), a('broken', 2, false), a('broken', 3, true),                           // failed in one pipeline, green in another: not a retry
    a('nopipe', null, false), a('nopipe', null, true),                                            // no pipeline id: cannot say
    a('steady', 1, true),
  ]);
  assert.deepEqual(r.rows.map((x) => [x.name, x.retried, x.failed, x.total]), [['test:e2e 3', 2, 2, 5], ['lint', 1, 1, 4]]);
  assert.equal(r.runs, 15);
  const same = flakyJobs([
    a('a', 1, false), a('a', 1, true), a('a', 2, true), a('a', 3, true),
    a('b', 1, false), a('b', 1, true),
  ]);
  assert.deepEqual(same.rows.map((x) => x.name), ['b', 'a']); // same retried count: the higher fail rate first
  const many = flakyJobs(Array.from({ length: 8 }, (_, i) => [a('j' + i, 1, false), a('j' + i, 1, true)]).flat());
  assert.equal(many.rows.length, 5);
});

test('attemptsOf: failed runs only (canceled is not a failure), window respected, release-run jobs fill the pipelines the history lacks', () => {
  const run = (name: string, pipelineId: number, o: Partial<JobRun> = {}): JobRun => ({ name, duration: 5, pipelineId, at: at(1), ...o });
  const h = { runs: [run('a', 10), run('old', 10, { at: at(40) })], other: [run('a', 10, { status: 'failed' }), run('c', 10, { status: 'canceled' })] };
  const rr: MasterRun[] = [
    { id: 10, iid: 1, sha: 's', status: 'success', createdAt: at(1), ciSecs: 1, jobs: [{ n: 'dup', s: 'success', d: 1 }] }, // covered by the history
    { id: 11, iid: 2, sha: 's', status: 'failed', createdAt: at(1), ciSecs: 1, jobs: [{ n: 'x', s: 'failed', d: 1 }, { n: 'y', s: 'skipped', d: null }, { n: 'z', s: 'success', d: 3 }] },
  ];
  const att = attemptsOf(h, rr, at(13));
  assert.deepEqual(att.map((x) => [x.name, x.pipelineId, x.ok]), [['a', 10, true], ['a', 10, false], ['x', 11, false], ['z', 11, true]]);
});

/* ---------- reader ---------- */

test('readCi: merges our cache, beyond.json and the release runs; the pinned projects, else every project found; memoised on file changes', () => {
  cleanCache();
  const P = 'grp/reader-proj';
  writeCache('ci', { v: 1, [P]: { fetchedAt: NOW, ref: 'master', since: at(30), pipelines: [cp(1, 3, 'success'), cp(2, 2, 'failed'), cp(3, 1, 'success')] } });
  patchBeyond(P, { jobHistory: { fetchedAt: NOW, runs: [{ name: 'lint', duration: 5, pipelineId: 2, at: at(2) }], other: [{ name: 'lint', duration: 5, pipelineId: 2, status: 'failed', at: at(2) }] } });
  const d = readCi(deps({ pinned: [P] }));
  assert.equal(d.projects.length, 1);
  assert.equal(d.projects[0].project, P);
  assert.equal(d.projects[0].passed, 2);
  assert.equal(d.projects[0].failed, 1);
  assert.equal(d.projects[0].recordedDays, 3);
  assert.equal(d.daysRecorded, 3);
  assert.deepEqual(d.projects[0].flaky.map((x) => x.name), ['lint']);
  assert.equal(d.days.length, 14);
  // no pinned project: the caches name them
  assert.ok(readCi(deps()).projects.some((p) => p.project === P));
  // the same files: the memo answers; a changed file: a new read
  assert.equal(readCi(deps({ pinned: [P] })), readCi(deps({ pinned: [P] })));
  const before = readCi(deps({ pinned: [P] }));
  writeCache('ci', { v: 1, [P]: { fetchedAt: NOW, ref: 'master', since: at(30), pipelines: [cp(1, 3, 'success'), cp(2, 2, 'failed'), cp(3, 1, 'success'), cp(4, 1, 'failed')] } });
  const after = readCi(deps({ pinned: [P] }));
  assert.notEqual(after, before);
  assert.equal(after.projects[0].failed, 2);
  cleanCache();
});

test('readCi never throws on a corrupt cache and an unknown project is an empty block', () => {
  cleanCache();
  writeCache('ci', { v: 1, 'grp/bad': 'oops', 'grp/worse': { pipelines: 'x' } });
  const d = readCi(deps({ pinned: ['grp/bad', 'grp/worse', 'grp/none'] }));
  assert.equal(d.projects.length, 3);
  assert.equal(d.daysRecorded, 0);
  cleanCache();
});

/* ---------- renderer ---------- */

const dataOver = (n: number, days = 14, failEvery = 5) => {
  const cache = Array.from({ length: n * days }, (_, i) => cp(1000 + i, Math.floor(i / n), i % failEvery === 0 ? 'failed' : 'success', 8 + (i % 7)));
  const job = (name: string, pid: number, extra: Partial<JobRun> = {}): JobRun => ({ name, duration: 4, pipelineId: pid, at: at(1), ...extra });
  const long = 'a-very-long-job-name-that-has-to-be-clipped-somewhere:desktop:coverage';
  const jobHistory = { runs: [job('test:e2e 1/6', 1), job('test:e2e 1/6', 2), job('lint', 1), job(long, 2)], other: [job('test:e2e 1/6', 1, { status: 'failed' }), job(long, 2, { status: 'failed' })] };
  return buildCi(['grp/one', 'grp/two'], { 'grp/one': src({ cache, jobHistory }), 'grp/two': src({ cache: cache.slice(0, n * 3) }) }, NOW, days);
};

test('ciView: every line fits at 120 and 200 columns for 7, 14 and 30 days, colour only on glyphs', () => {
  for (const days of [7, 14, 30]) {
    const d = dataOver(3, days);
    for (const w of [100, 120, 150, 200, 260]) {
      const out = ciView(d, opts(w, days));
      for (const l of out.lines) assert.ok(visibleWidth(l) <= w, w + ' cols, ' + days + 'd: ' + visibleWidth(l) + ' > ' + w + ': ' + stripSgr(l));
      const joined = out.lines.join('\n');
      assert.doesNotMatch(joined, /\x1b\[[0-9;]*m\s+\x1b\[0m/, 'padding is never coloured');
      assert.doesNotMatch(joined, /\x1b\[(4\d|10\d|48;[0-9;]+)m/, 'no background colour');
      assert.equal(out.legend.includes('\n'), false);
    }
  }
});

test('ciView: draws pass rate, CI time and the flaky table; uses the width (wider cells, table beside at 200)', () => {
  const d = dataOver(3, 14);
  const narrow = ciView(d, opts(120)).lines.map(stripSgr);
  const wide = ciView(d, opts(200)).lines.map(stripSgr);
  const rowOf = (ls: string[], re: RegExp) => ls.find((l) => re.test(l)) ?? '';
  assert.match(rowOf(narrow, /pass rate/), /pass rate\s+[▁▂▃▄▅▆▇█]{14,}\s+\d+%  \d+\/\d+ passed/);
  assert.match(rowOf(narrow, /CI time/), /median \d+m · latest \d+m/);
  assert.ok(narrow.some((l) => /test:e2e x6\s+1 retried-green · 33% failed \(1\/3\)/.test(l)));
  assert.ok(wide.length < narrow.length, 'the flaky table sits beside the trends at 200 columns');
  assert.ok(/pass rate.*flaky|flaky jobs/.test(wide.join('\n')));
  const cells = (ls: string[]) => (rowOf(ls, /pass rate/).match(/[▁▂▃▄▅▆▇█]/g) ?? []).length;
  assert.ok(cells(wide) >= 2 * 14 && cells(narrow) >= 14);
  assert.equal(cellWidth(150, 30), 2);
  assert.equal(cellWidth(120, 30), 1);
  assert.ok(cells(wide) > 14, 'wide cells');
  // the pass-rate cells carry the colours: green 100%, amber below, red below 80%
  const raw = ciView(dataOver(1, 14, 2), opts(120)).lines.join('\n');
  assert.match(raw, /\x1b\[31m[▁▂▃▄▅▆▇█]/);
  const green = ciView(dataOver(5, 14, 1000000), opts(120)).lines.join('\n'); // only pipeline 0 fails: today is 4/5 = 80%, amber
  assert.match(green, /\x1b\[32m█/);
  assert.match(green, /\x1b\[38;5;214m[▁▂▃▄▅▆▇█]/);
});

test('ciView: per-day colour thresholds (100% green, 80-99% amber, below 80% red) and the flaky bar', () => {
  const mk = (passed: number, failed: number) => [...Array.from({ length: passed }, (_, i) => cp(10 + i, 0, 'success')), ...Array.from({ length: failed }, (_, i) => cp(50 + i, 0, 'failed'))];
  const other = [cp(900, 1, 'success'), cp(901, 2, 'success')];
  const colourOfToday = (passed: number, failed: number): string | undefined => {
    const d = buildCi(['p'], { p: src({ cache: [...mk(passed, failed), ...other] }) }, NOW, 7);
    const line = ciView(d, opts(120, 7)).lines.find((l) => l.includes('pass rate')) ?? '';
    const cells = [...line.matchAll(/\x1b\[([0-9;]+)m[▁▂▃▄▅▆▇█·]+/g)];
    return cells[cells.length - 1]?.[1];
  };
  assert.equal(colourOfToday(5, 0), '32');
  assert.equal(colourOfToday(4, 1), '38;5;214'); // 80%
  assert.equal(colourOfToday(9, 1), '38;5;214'); // 90%
  assert.equal(colourOfToday(7, 3), '31'); // 70%
  assert.equal(colourOfToday(3, 2), '31'); // 60%
  // the flaky bar: red from a 20% failure rate, amber below; half a bar at 25%, a full one at 50% (scaled so small rates show)
  const jh = (rows: Array<[string, boolean, number]>) => ({ runs: rows.filter((r) => r[1]).map((r): JobRun => ({ name: r[0], duration: 1, pipelineId: r[2], at: at(1) })), other: rows.filter((r) => !r[1]).map((r): JobRun => ({ name: r[0], duration: 1, pipelineId: r[2], status: 'failed', at: at(1) })) });
  const base = { cache: [cp(1, 1, 'success'), cp(2, 0, 'success')] };
  const low = [['a', false, 1], ['a', true, 1], ...Array.from({ length: 18 }, (_, i): [string, boolean, number] => ['a', true, 10 + i])] as Array<[string, boolean, number]>; // 1/20 failed
  const high = [['b', false, 1], ['b', true, 1], ['b', true, 2]] as Array<[string, boolean, number]>; // 1/3 failed
  const lowOut = ciView(buildCi(['p'], { p: src({ ...base, jobHistory: jh(low) }) }, NOW, 7), opts(120, 7)).lines.join('\n');
  const highOut = ciView(buildCi(['p'], { p: src({ ...base, jobHistory: jh(high) }) }, NOW, 7), opts(120, 7)).lines.join('\n');
  assert.match(lowOut, /5% failed \(1\/20\)\s+\x1b\[38;5;214m█▋\x1b\[0m/); // 5% on a bar full at 50%, 16 cells: 1.6 cells
  assert.match(highOut, /33% failed \(1\/3\)\s+\x1b\[31m█{10}/);
});

test('ciView: too little data says so instead of drawing empty charts; a project with no pipelines at all too', () => {
  const none = ciView(buildCi([], {}, NOW, 14), opts(120));
  assert.match(none.lines.join('\n'), /not enough data yet \(0 days recorded\)/);
  const one = buildCi(['grp/a', 'grp/b'], { 'grp/a': src({ cache: [cp(1, 0, 'success'), cp(2, 0, 'failed')] }) }, NOW, 14);
  const out = ciView(one, opts(120)).lines.map(stripSgr).join('\n');
  assert.match(out, /grp\/a[\s\S]*50% +1\/2 passed/, 'one recorded day is drawn');
  assert.match(out, /grp\/b[\s\S]*\(0 days recorded\)/);
  assert.doesNotMatch(out.slice(out.indexOf('grp/b')), /[▁▂▃▄▅▆▇█]{2}/);
  assert.equal(one.daysRecorded, 1);
});

test('ciView: the legend says wall time when a duration is not the real CI time', () => {
  const real = buildCi(['p'], { p: src({ runs: Array.from({ length: 4 }, (_, i): MasterRun => ({ id: i + 1, iid: i, sha: 's', status: 'success', createdAt: at(i), ciSecs: 300, jobs: [] })) }) }, NOW, 14);
  assert.equal(real.wall, false);
  assert.doesNotMatch(ciView(real, opts(120)).legend, /wall/);
  assert.match(ciView(dataOver(2), opts(120)).legend, /wall time/);
});

/* ---------- refresher ---------- */

const http = (status: number, body: string): string => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
const row = (id: number, daysAgo: number, status = 'success', source = 'push') => ({ id, iid: id, status, source, ref: 'master', sha: 'x', created_at: new Date(at(daysAgo)).toISOString(), updated_at: new Date(at(daysAgo) + 600_000).toISOString(), web_url: 'u' });
function fake(reply: (path: string) => CliResult | string): { run: RunCli; calls: string[][]; paths: string[] } {
  const calls: string[][] = [];
  const paths: string[] = [];
  return {
    calls, paths,
    run: async (_bin, args) => {
      calls.push(args);
      const path = args[args.length - 1];
      paths.push(path);
      const r = reply(path);
      return typeof r === 'string' ? { code: 0, stdout: http(200, r), stderr: '' } : r;
    },
  };
}
const ctx = (f: ReturnType<typeof fake>, o: Record<string, unknown> = {}) => ({ glab: { run: f.run, bin: '/x/glab' }, now: NOW, pinned: ['grp/r1'], days: 14, maxReads: 6, ...o });

test('refreshCi: one GET read per project, window query, cache written and readable', async () => {
  cleanCache();
  const f = fake(() => JSON.stringify([row(30, 0), row(20, 1, 'failed'), row(10, 2, 'success', 'schedule')]));
  const n = await refreshCi(ctx(f, { pinned: ['grp/r1', 'grp/sub proj'] }));
  assert.equal(n, 2);
  assert.equal(f.calls.length, 2);
  for (const c of f.calls) assert.deepEqual(c.slice(0, 4), ['api', '-i', '-X', 'GET']);
  assert.match(f.paths[0], /^projects\/grp%2Fr1\/pipelines\?ref=master&updated_after=\S+&order_by=id&sort=desc&per_page=100&page=1$/);
  assert.match(f.paths[1], /^projects\/grp%2Fsub%20proj\/pipelines\?/);
  const after = decodeURIComponent(f.paths[0].match(/updated_after=([^&]+)/)![1]);
  assert.equal(after, new Date(lastDays(NOW, 14)[0]).toISOString());
  const c = readCache<any>('ci');
  assert.equal(c.v, 1);
  assert.equal(c['grp/r1'].ref, 'master');
  assert.deepEqual(c['grp/r1'].pipelines.map((p: any) => [p.id, p.status]), [[30, 'success'], [20, 'failed']]); // the scheduled one is not the branch's own
  assert.equal(c['grp/r1'].pipelines[0].finishedAt, at(0) + 600_000);
  const d = readCi(deps({ pinned: ['grp/r1'] }));
  assert.equal(d.projects[0].passed + d.projects[0].failed, 2);
  cleanCache();
});

test('refreshCi: a full page paginates (one read per page) while it stays inside the window, and the budget bounds it', async () => {
  cleanCache();
  const page = (n: number, from: number, daysAgo: number) => JSON.stringify(Array.from({ length: n }, (_, i) => row(from - i, daysAgo)));
  const f = fake((p) => (p.endsWith('page=1') ? page(100, 5000, 0) : p.endsWith('page=2') ? page(100, 4000, 1) : page(3, 3000, 2)));
  assert.equal(await refreshCi(ctx(f)), 3);
  assert.deepEqual(f.paths.map((p) => p.match(/&page=(\d+)/)![1]), ['1', '2', '3']);
  assert.equal(readCache<any>('ci')['grp/r1'].pipelines.length, 203);
  cleanCache();
  const g = fake(() => page(100, 5000, 0));
  assert.equal(await refreshCi(ctx(g, { maxReads: 2 })), 2); // never more than the budget
  cleanCache();
  // a page that already reached before the window is the last, even when full
  const h = fake(() => page(100, 5000, 20));
  assert.equal(await refreshCi(ctx(h)), 1);
  cleanCache();
});

test('refreshCi: the budget is split over the projects; more projects than reads reads the first ones', async () => {
  cleanCache();
  const full = JSON.stringify(Array.from({ length: 100 }, (_, i) => row(9000 - i, 0)));
  const f = fake(() => full);
  assert.equal(await refreshCi(ctx(f, { pinned: ['a/1', 'a/2', 'a/3'], maxReads: 6 })), 6);
  assert.deepEqual(f.paths.map((p) => decodeURIComponent(p.split('/pipelines')[0]).replace('projects/', '')), ['a/1', 'a/1', 'a/2', 'a/2', 'a/3', 'a/3']);
  cleanCache();
  const g = fake(() => '[]');
  assert.equal(await refreshCi(ctx(g, { pinned: ['a/1', 'a/2', 'a/3'], maxReads: 2 })), 2);
  assert.equal(g.calls.length, 2);
  assert.deepEqual(g.paths.map((p) => p.split('/pipelines')[0]), ['projects/a%2F1', 'projects/a%2F2']);
  assert.equal(await refreshCi(ctx(g, { pinned: ['a/1'], maxReads: 0 })), 0);
  cleanCache();
});

test('refreshCi: cached and fresh reads nothing; later it reads only since the last read and merges by id', async () => {
  cleanCache();
  const f = fake(() => JSON.stringify([row(5, 0, 'running'), row(4, 1)]));
  assert.equal(await refreshCi(ctx(f)), 1);
  assert.equal(await refreshCi(ctx(f)), 0);
  assert.equal(await refreshCi(ctx(f, { now: NOW + FRESH_MS - 1000 })), 0);
  assert.equal(f.calls.length, 1);
  const g = fake(() => JSON.stringify([row(5, 0, 'success'), row(6, 0, 'failed')]));
  assert.equal(await refreshCi(ctx(g, { now: NOW + 3600_000 })), 1);
  const since = decodeURIComponent(g.paths[0].match(/updated_after=([^&]+)/)![1]);
  assert.equal(since, new Date(NOW - 2 * 3600_000).toISOString()); // the last read minus the overlap, not the whole window
  const pipes = readCache<any>('ci')['grp/r1'].pipelines;
  assert.deepEqual(pipes.map((p: any) => [p.id, p.status]), [[6, 'failed'], [5, 'success'], [4, 'success']]);
  // a wider period than the cache covers reads the whole window again
  const h = fake(() => '[]');
  assert.equal(await refreshCi(ctx(h, { now: NOW + 3600_000, days: 30 })), 1);
  assert.equal(decodeURIComponent(h.paths[0].match(/updated_after=([^&]+)/)![1]), new Date(lastDays(NOW + 3600_000, 30)[0]).toISOString());
  assert.equal(readCache<any>('ci')['grp/r1'].pipelines.length, 3);
  cleanCache();
});

test('refreshCi: what was cached before the kept window is dropped on the next merge; a narrower period never shrinks what the cache covers', async () => {
  cleanCache();
  writeCache('ci', { v: 1, 'grp/r1': { fetchedAt: NOW - 5 * H, ref: 'master', since: at(31), pipelines: [{ id: 1, status: 'success', createdAt: at(40), finishedAt: null }, { id: 2, status: 'success', createdAt: at(3), finishedAt: null }] } });
  await refreshCi(ctx(fake(() => '[]')));
  assert.deepEqual(readCache<any>('ci')['grp/r1'].pipelines.map((p: any) => p.id), [2]);
  cleanCache();
  assert.equal(await refreshCi(ctx(fake(() => '[]'), { days: 30 })), 1);
  assert.equal(await refreshCi(ctx(fake(() => '[]'), { days: 14, now: NOW + H })), 1);
  const g = fake(() => '[]');
  assert.equal(await refreshCi(ctx(g, { days: 30, now: NOW + 2 * H })), 1);
  assert.equal(decodeURIComponent(g.paths[0].match(/updated_after=([^&]+)/)![1]), new Date(NOW - H).toISOString()); // incremental: the 30-day cover was kept
  cleanCache();
});

test('refreshCi: the default branch comes from beyond.json; a pipeline older than the kept window is dropped', async () => {
  cleanCache();
  patchBeyond('grp/main-proj', { master: { fetchedAt: NOW, ref: 'main', pipelines: [] } });
  const f = fake(() => JSON.stringify([row(1, 0), row(2, 45)]));
  await refreshCi(ctx(f, { pinned: ['grp/main-proj'] }));
  assert.match(f.paths[0], /ref=main&/);
  const c = readCache<any>('ci')['grp/main-proj'];
  assert.equal(c.ref, 'main');
  assert.deepEqual(c.pipelines.map((p: any) => p.id), [1]);
  cleanCache();
});

test('refreshCi: a failed read keeps the cache as it was and spends the read; auth / rate limit stop the other projects', async () => {
  cleanCache();
  const ok = fake(() => JSON.stringify([row(1, 0)]));
  await refreshCi(ctx(ok));
  const snapshot = JSON.stringify(readCache('ci'));
  for (const bad of [{ code: 1, stdout: http(500, '{"message":"boom"}'), stderr: '' }, { code: 0, stdout: http(200, '{"not":"a list"}'), stderr: '' }, { code: 1, stdout: '', stderr: 'glab: not authenticated' }]) {
    const f = fake(() => bad);
    const n = await refreshCi(ctx(f, { now: NOW + 3 * 3600_000 }));
    assert.equal(n, 1);
    assert.equal(JSON.stringify(readCache('ci')), snapshot);
  }
  const limited = fake(() => ({ code: 1, stdout: http(429, '{}', ), stderr: '' }));
  const n = await refreshCi(ctx(limited, { now: NOW + 3 * 3600_000, pinned: ['grp/r1', 'grp/r2', 'grp/r3'] }));
  assert.equal(n, 1); // the second project is not tried after a 429
  assert.equal(JSON.stringify(readCache('ci')), snapshot);
  // a second page failing keeps the first page's rows and the old ones
  cleanCache();
  const rows = JSON.stringify(Array.from({ length: 100 }, (_, i) => row(100 + i, 0)));
  const half = fake((p) => (p.endsWith('page=1') ? rows : { code: 1, stdout: http(502, '{}'), stderr: '' }));
  assert.equal(await refreshCi(ctx(half)), 2);
  assert.equal(readCache<any>('ci')['grp/r1'].pipelines.length, 100);
  cleanCache();
});

test('refreshCi never uses a non-GET call and parsePipelineList drops what is not a pipeline', async () => {
  cleanCache();
  const f = fake(() => '[]');
  await refreshCi(ctx(f, { pinned: ['grp/r1', 'grp/r2'] }));
  for (const c of f.calls) assert.ok(c.includes('GET') && !c.some((a) => /^(POST|PUT|PATCH|DELETE)$/.test(a)));
  assert.deepEqual(parsePipelineList([{ id: 'x' }, null, { id: 3, created_at: 'nope' }, row(9, 0, 'weird-status'), 7]).map((p) => [p.id, p.status, p.finishedAt]), [[9, 'unknown', null]]);
  assert.deepEqual(parsePipelineList({ message: 'x' }), []);
  cleanCache();
});
