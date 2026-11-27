import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { needsFile, readNeeds } from '../src/gitlab/cache.ts';
import { afterFleet, resetClassifierState } from '../src/gitlab/extras.ts';
import { writeJobs } from '../src/gitlab/cache.ts';
import { writesGraphql } from '../src/gitlab/glab.ts';
import { PROGRESS_MIN_SAMPLES, dependencyClosure, directDeps, jobProgress, type DepJob } from '../src/gitlab/graph.ts';
import { fetchPipelineNeeds, needsQuery, parseNeedsPage } from '../src/gitlab/needs.ts';
import { parseFleet, parseJobHistory } from '../src/gitlab/parse.ts';
import type { CliResult } from '../src/project/forge.ts';
import type { Fleet } from '../src/gitlab/types.ts';
import { cleanup, tempDir } from './helpers.ts';

// The pipeline graph's data: job dependencies (GraphQL needs), the closure of a selected job, running-job progress.
// Fixtures are the recorded GraphQL answers of needsQuery (gitlab.com, 2026-11-27): pipeline-needs-caisse.real.json is lokki-caisse
// pipeline iid 1375 (all 28 jobs), pipeline-needs-app.real.json is LokkiApp 12662 trimmed to ten jobs.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const T = Date.parse('2026-11-26T15:50:00Z');
const CAISSE = 'lokki-app/lokki-caisse';

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-glgraph-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  resetClassifierState();
});
afterEach(() => {
  cleanup(dir);
  delete process.env.SWITCHBOARD_STATE_DIR;
});

const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
function fakeGlab(routes: Array<[RegExp, () => string | null]>) {
  const calls: string[] = [];
  return {
    calls,
    deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
      const last = args[args.length - 1];
      calls.push(last);
      const hit = routes.find(([re]) => re.test(last));
      const body = hit ? hit[1]() : null; // a route answering null is a failed call (404)
      return body !== null ? { code: 0, stdout: http(200, body), stderr: '' } : { code: 1, stdout: http(404, '{"message":"404"}'), stderr: '404 Not Found' };
    } },
  };
}

const caisse = () => parseNeedsPage(json('pipeline-needs-caisse.real.json'))!;
const app = () => parseNeedsPage(json('pipeline-needs-app.real.json'))!;

/* ---------- needs: the query and its parser ---------- */

test('needsQuery: the verified field names, a read, the pipeline iid as a string, the cursor when paging', () => {
  const q = needsQuery(CAISSE, 1375);
  assert.match(q, /^query PipelineNeeds \{ project\(/, 'a named operation: not mistaken for the durations query by anything matching "query { project"');
  assert.match(q, /project\(fullPath: "lokki-app\/lokki-caisse"\) \{ pipeline\(iid: "1375"\)/);
  assert.match(q, /needs \{ nodes \{ name \} \}/);
  assert.match(q, /previousStageJobsOrNeeds \{ nodes \{ \.\.\. on CiBuildNeed \{ name \} \.\.\. on CiJob \{ name \} \} \}/, 'a union: a bare name is a GraphQL error');
  assert.match(q, /stages \{ nodes \{ name \} \}/);
  assert.doesNotMatch(q, /after:/);
  assert.match(needsQuery(CAISSE, 1375, 'abc'), /jobs\(first: 100, after: "abc"\)/);
  assert.equal(writesGraphql(q), false);
});

test('parseNeedsPage: the recorded lokki-caisse pipeline, declared needs and GitLab\'s resolved previous-stage answer', () => {
  const p = caisse();
  assert.equal(p.jobs.length, 28);
  assert.equal(p.hasNextPage, false);
  assert.deepEqual(p.stages.slice(0, 3), ['lint', 'test', 'test:e2e'].filter((s) => p.stages.includes(s)).slice(0, 3));
  const by = (n: string) => p.jobs.find((j) => j.name === n)!;
  assert.deepEqual(by('test:unit:api:coverage').needs, ['gate:mr-proof', 'gate:train-green', 'test:unit:api 2/2', 'test:unit:api 1/2']);
  assert.deepEqual(by('test:unit:api:coverage').after, by('test:unit:api:coverage').needs, 'declared needs: GitLab resolves to the same names');
  assert.deepEqual(by('gate:mr-proof'), { name: 'gate:mr-proof', stage: 'lint', needs: [], after: [] });
  assert.equal(by('test:e2e 4/6').stage, 'test:e2e');
});

test('parseNeedsPage: a job with no needs: keeps the previous stage in "after" (the CiJob member of the union)', () => {
  const p = app();
  assert.equal(p.jobs.length, 9, 'ten names were kept from the recorded answer, deploy:api is not one of its jobs');
  const j = p.jobs.find((x) => x.name === 'test:unit:emails')!;
  assert.deepEqual(j.needs, []);
  assert.deepEqual(j.after, ['build:api', 'build:deps']);
  const seo = p.jobs.find((x) => x.name === 'test:e2e:rental-place:seo 4/4')!;
  assert.equal(seo.needs.length, 11);
  assert.ok(seo.needs.includes('check:changes:api'));
});

test('parseNeedsPage: a retried attempt is left out, no pipeline in the answer is null, junk is tolerated', () => {
  const body = json('pipeline-needs-app.real.json');
  body.data.project.pipeline.jobs.nodes[0].retried = true;
  const gone = body.data.project.pipeline.jobs.nodes[0].name;
  assert.equal(parseNeedsPage(body)!.jobs.some((j) => j.name === gone), false);
  assert.equal(parseNeedsPage({ data: { project: { pipeline: null } } }), null);
  assert.equal(parseNeedsPage({ data: { project: null } }), null);
  assert.equal(parseNeedsPage('nope'), null);
  assert.equal(parseNeedsPage({ data: { project: { pipeline: { jobs: { nodes: [null, 3, { name: 7 }] } } } } })!.jobs.length, 0);
});

/* ---------- needs: the paginated read ---------- */

/** The recorded answer split over pages: pageInfo has the recorded shape. */
function pages(n: number) {
  const body = json('pipeline-needs-caisse.real.json');
  const all = body.data.project.pipeline.jobs.nodes;
  const size = Math.ceil(all.length / n);
  return Array.from({ length: n }, (_, i) => {
    const b = JSON.parse(JSON.stringify(body));
    b.data.project.pipeline.jobs = { pageInfo: { hasNextPage: i < n - 1, endCursor: 'cursor' + i }, nodes: all.slice(i * size, (i + 1) * size) };
    return JSON.stringify(b);
  });
}

test('fetchPipelineNeeds: every page is read with the previous cursor and the jobs are merged', async () => {
  const ps = pages(3);
  let n = 0;
  const g = fakeGlab([[/pipeline\(iid/, () => ps[n++]]]);
  const r = await fetchPipelineNeeds(CAISSE, 3123237682, 1375, g.deps, T);
  assert.equal(g.calls.length, 3);
  assert.doesNotMatch(g.calls[0], /after:/);
  assert.match(g.calls[1], /after: "cursor0"/);
  assert.match(g.calls[2], /after: "cursor1"/);
  assert.equal(r.value!.jobs.length, 28);
  assert.equal(r.value!.pipelineId, 3123237682);
  assert.equal(r.value!.pipelineIid, 1375);
  assert.equal(r.value!.fetchedAt, T);
  assert.ok(r.value!.stages.length >= 3);
});

test('fetchPipelineNeeds: a page that fails gives no graph (a partial one is worse); pages are capped at five', async () => {
  const ps = pages(2);
  let n = 0;
  const bad = fakeGlab([[/pipeline\(iid/, () => (n++ === 0 ? ps[0] : null)]]);
  assert.equal((await fetchPipelineNeeds(CAISSE, 1, 1, bad.deps, T)).value, null, 'page 2 answered 404');
  assert.equal(bad.calls.length, 2);
  const endless = fakeGlab([[/pipeline\(iid/, () => ps[0]]]);
  const r = await fetchPipelineNeeds(CAISSE, 1, 1, endless.deps, T);
  assert.equal(endless.calls.length, 5, 'five pages at most, whatever hasNextPage says');
  assert.ok(r.value, 'what was read is kept');
  const nope = fakeGlab([]);
  assert.equal((await fetchPipelineNeeds(CAISSE, 1, 1, nope.deps, T)).value, null);
  for (const c of [...bad.calls, ...endless.calls]) assert.doesNotMatch(c, /mutation/);
});

/* ---------- the closure ---------- */

test('dependencyClosure on the recorded pipeline: ancestors and descendants through needs, shards by their real names', () => {
  const p = caisse();
  const names = p.jobs.map((j) => j.name);
  const cov = dependencyClosure(p.jobs, 'test:unit:api:coverage', p.stages);
  assert.deepEqual([...cov.ancestors].sort(), ['gate:mr-proof', 'test:unit:api 1/2', 'test:unit:api 2/2'], 'gate:train-green is not a job of this pipeline: dropped');
  assert.equal(cov.descendants.size, 0);
  const shard = dependencyClosure(p.jobs, 'test:unit:api 1/2', p.stages);
  assert.deepEqual([...shard.descendants], ['test:unit:api:coverage']);
  assert.deepEqual([...shard.ancestors], ['gate:mr-proof']);
  const gate = dependencyClosure(p.jobs, 'gate:mr-proof', p.stages);
  assert.equal(gate.ancestors.size, 0);
  assert.deepEqual([...gate.descendants].sort(), names.filter((n) => n !== 'gate:mr-proof').sort(), 'every other job waits for the gate');
  const e2e = dependencyClosure(p.jobs, 'test:e2e 4/6', p.stages);
  assert.deepEqual([...e2e.ancestors], ['gate:mr-proof']);
  assert.equal(e2e.descendants.size, 0);
});

test('dependencyClosure on the recorded LokkiApp pipeline: no needs means the previous stage, transitively', () => {
  const p = app();
  const emails = dependencyClosure(p.jobs, 'test:unit:emails', p.stages);
  assert.deepEqual([...emails.ancestors].sort(), ['build:api', 'build:deps', 'install-dependencies']);
  const deps = dependencyClosure(p.jobs, 'build:deps', p.stages);
  assert.ok(deps.descendants.has('test:unit:emails') && deps.descendants.has('test:unit:api 3/4'));
  assert.deepEqual([...deps.ancestors], ['install-dependencies']);
});

test('dependencyClosure: needs win over the stage; no after means the nearest earlier stage with jobs; unknown names are dropped; cycles end', () => {
  const j = (name: string, stage: string, needs?: string[]): DepJob => ({ name, stage, needs });
  const jobs = [j('a', 's1'), j('b', 's1'), j('c', 's3'), j('d', 's3', ['a']), j('e', 's4', ['ghost']), j('f', 's5')];
  const stages = ['s1', 's2', 's3', 's4', 's5'];
  assert.deepEqual([...dependencyClosure(jobs, 'c', stages).ancestors].sort(), ['a', 'b'], 's2 has no job: the rule looks at s1');
  assert.deepEqual([...dependencyClosure(jobs, 'd', stages).ancestors], ['a'], 'needs replace the stage rule');
  assert.equal(dependencyClosure(jobs, 'e', stages).ancestors.size, 0, 'a need that is not a job of this pipeline');
  assert.deepEqual([...dependencyClosure(jobs, 'f', stages).ancestors].sort(), ['e'], 'only the previous stage (s4), not all earlier ones: e carries the chain');
  assert.deepEqual([...dependencyClosure(jobs, 'a', stages).descendants].sort(), ['c', 'd'], 'c waits for the s1 jobs a and b, d for a');
  // stage order from first appearance when none is given
  assert.deepEqual([...dependencyClosure([j('x', 'one'), j('y', 'two')], 'y').ancestors], ['x']);
  // resolved "after" beats the stage rule; explicit empty "after" means nothing is waited for
  assert.deepEqual([...dependencyClosure([{ name: 'x', stage: 'one' }, { name: 'y', stage: 'two', after: [] }], 'y').ancestors], []);
  // a cycle (not valid CI, but never loop on it)
  const cyc = [j('p', 's', ['q']), j('q', 's', ['p'])];
  assert.deepEqual([...dependencyClosure(cyc, 'p').ancestors], ['q']);
  assert.deepEqual(dependencyClosure(jobs, 'nope', stages), { ancestors: new Set(), descendants: new Set() });
  assert.deepEqual(directDeps([j('x', 's'), j('y', 's', ['x', 'x', 'y'])]).get('y'), ['x'], 'duplicates and self-needs are dropped');
});

/* ---------- progress ---------- */

const hist = parseJobHistory(json('project-jobs-success.real.json'));
function richestJob() {
  const counts = new Map<string, number>();
  for (const r of hist) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
}

test('jobProgress: elapsed against the median of the job\'s own green runs, capped at 99, overrun once past it', () => {
  const [name, count] = richestJob();
  assert.ok(count >= PROGRESS_MIN_SAMPLES, 'the recorded history has a job with enough runs');
  const runs = hist.filter((r) => r.name === name).map((r) => r.duration).sort((a, b) => a - b);
  const m = runs.length % 2 ? runs[(runs.length - 1) / 2] : (runs[runs.length / 2 - 1] + runs[runs.length / 2]) / 2;
  const started = T;
  const at = (secs: number) => jobProgress({ name, status: 'running', startedAt: started }, hist, started + secs * 1000);
  assert.equal(at(0).pct, 0);
  assert.equal(at(m / 2).pct, 50);
  assert.equal(at(m / 2).overrun, false);
  assert.equal(at(m / 2).median, m);
  assert.equal(at(m).pct, 99, 'never 100 while it runs');
  assert.equal(at(m).overrun, false, 'exactly the median is not over it');
  assert.equal(at(m + 1).overrun, true);
  assert.equal(at(m * 5).pct, 99);
  assert.ok(Math.abs(at(m * 5).elapsed! - m * 5) < 0.001);
});

test('jobProgress: no figure under five runs, for a job that is not running, without a start time, or with another job\'s history', () => {
  const [name] = richestJob();
  const four = hist.filter((r) => r.name === name).slice(0, PROGRESS_MIN_SAMPLES - 1);
  const run = { name, status: 'running', startedAt: T };
  const five = hist.filter((r) => r.name === name).slice(0, PROGRESS_MIN_SAMPLES);
  assert.notEqual(jobProgress(run, five, T + 1000).pct, null, 'exactly five runs is enough');
  assert.equal(jobProgress(run, four, T + 60_000).pct, null);
  assert.equal(jobProgress(run, four, T + 60_000).overrun, false);
  assert.equal(jobProgress(run, four, T + 60_000).elapsed, 60, 'the elapsed time is still known');
  assert.equal(jobProgress({ ...run, status: 'success' }, hist, T + 60_000).pct, null);
  assert.equal(jobProgress({ ...run, startedAt: null }, hist, T + 60_000).pct, null);
  assert.equal(jobProgress({ ...run, name: 'a job nobody ran' }, hist, T + 60_000).pct, null);
  assert.equal(jobProgress(run, null, T + 60_000).pct, null);
  assert.equal(jobProgress(run, hist, T - 5000).pct, 0, 'a clock behind the start does not go negative');
});

test('jobProgress: the boundary, on round numbers: five runs of 100 s, 100 s elapsed is 99 and not over, 101 s is over', () => {
  const runs = Array.from({ length: 5 }, (_, i) => ({ name: 'j', duration: 100, pipelineId: i }));
  const j = { name: 'j', status: 'running', startedAt: T };
  assert.deepEqual(jobProgress(j, runs, T + 100_000), { pct: 99, overrun: false, elapsed: 100, median: 100 });
  assert.equal(jobProgress(j, runs, T + 101_000).overrun, true);
  assert.equal(jobProgress(j, runs, T + 25_000).pct, 25);
  assert.equal(jobProgress(j, runs, T + 99_000).pct, 99);
});

/* ---------- the watcher's read ---------- */

const NEEDS_CALL = /pipeline\(iid: "(\d+)"\)/;
const needsCalls = (g: ReturnType<typeof fakeGlab>, iid?: number) => g.calls.filter((c) => NEEDS_CALL.test(c) && (iid === undefined || NEEDS_CALL.exec(c)![1] === String(iid)));
const answer = () => raw('pipeline-needs-caisse.real.json');
const lot2 = (g: ReturnType<typeof fakeGlab>, f: Fleet, now: number) => afterFleet({ glab: g.deps, now, prev: f, next: f, events: [], deps: { projects: () => [] } });
function runningFleet(status: 'running' | 'failed' | 'success' = 'running'): Fleet {
  const f = parseFleet(json('fleet.real.json'), T)!;
  f.mrs = f.mrs.filter((m) => m.iid === 219);
  f.mrs[0].pipeline!.status = status;
  return f;
}

test('watcher: the head pipeline of a running MR gets its needs read once per pipeline id and cached under needs/<id>.json', async () => {
  const f = runningFleet('running');
  const p = f.mrs[0].pipeline!;
  const g = fakeGlab([[NEEDS_CALL, answer]]);
  await lot2(g, f, T);
  assert.equal(needsCalls(g, p.iid!).length, 1);
  assert.match(needsCalls(g)[0], /project\(fullPath: "lokki-app\/lokki-caisse"\)/);
  const c = readNeeds(p.id!)!;
  assert.equal(c.jobs.length, 28);
  assert.equal(c.pipelineId, p.id);
  assert.equal(c.pipelineIid, p.iid);
  assert.ok(existsSync(needsFile(p.id!)));
  await lot2(g, f, T + 60 * 60_000);
  assert.equal(needsCalls(g).length, 1, 'needs do not change inside a pipeline: never read again');
  for (const x of g.calls) assert.doesNotMatch(x, /mutation|POST|retry|cancel|play/);
});

test('watcher: a failed head pipeline is read too; a green one, a pipeline without an iid and a non-GraphQL answer are not', async () => {
  const g = fakeGlab([[NEEDS_CALL, answer]]);
  const green = runningFleet('success');
  await lot2(g, green, T);
  assert.equal(needsCalls(g).length, 0, 'nothing to triage on a green pipeline');
  const noIid = runningFleet('running');
  noIid.mrs[0].pipeline!.iid = null;
  await lot2(g, noIid, T);
  assert.equal(needsCalls(g).length, 0, 'no iid, no query');
  await lot2(g, runningFleet('failed'), T);
  assert.equal(needsCalls(g).length, 1, 'the same pipeline once it failed');
});

test('watcher: a failed needs read waits five minutes; the budget is two reads a tick, children included once their jobs are held', async () => {
  const f = runningFleet('running');
  const p = f.mrs[0].pipeline!;
  const bad = fakeGlab([]);
  await lot2(bad, f, T);
  await lot2(bad, f, T + 60_000);
  assert.equal(needsCalls(bad).length, 1, 'a failed read waits');
  await lot2(bad, f, T + 6 * 60_000);
  assert.equal(needsCalls(bad).length, 2);
  assert.equal(readNeeds(p.id!), null);

  resetClassifierState();
  const g = fakeGlab([[NEEDS_CALL, answer]]);
  const CHILD = 3119999990;
  p.downstream = [0, 1, 2].map((i) => ({ iid: 77 + i, id: CHILD + i, status: 'running' as const, projectPath: CAISSE }));
  writeJobs({ fetchedAt: T, pipelineId: CHILD, jobs: [], status: 'running' });
  writeJobs({ fetchedAt: T, pipelineId: CHILD + 1, jobs: [], status: 'running' });
  // CHILD+2 has no jobs read yet by step 7: no needs read for it
  await lot2(g, f, T);
  assert.equal(needsCalls(g).length, 2, 'two reads a tick: the head and the first child');
  assert.ok(readNeeds(p.id!) && readNeeds(CHILD));
  assert.equal(readNeeds(CHILD + 1), null);
  await lot2(g, f, T + 30_000);
  assert.equal(needsCalls(g, 78).length, 1, 'the second child gets its turn on the next tick');
  assert.equal(needsCalls(g, 79).length, 0, 'a child whose jobs are not held is not read');
});
