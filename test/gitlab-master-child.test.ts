import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { readBeyond, patchBeyond } from '../src/gitlab/lot3-cache.ts';
import { readJobs, writeFleetCache } from '../src/gitlab/cache.ts';
import { afterFleet, resetClassifierState } from '../src/gitlab/extras.ts';
import { FLEET_QUERY, fetchJobHistory } from '../src/gitlab/api.ts';
import { afterFleetLot3, implicitMasters } from '../src/gitlab/lot3.ts';
import { parseFleet, parseJobs } from '../src/gitlab/parse.ts';
import { ciEntryFor, loadCiContext } from '../src/gitlab/rows.ts';
import { failedJobNames, latestAttempts, latestFinishedMaster } from '../src/gitlab/rules.ts';
import type { CliResult } from '../src/project/forge.ts';
import type { Fleet, Mr, PipelineRef } from '../src/gitlab/types.ts';
import { childStages, emptyHistory, jobTree, triageLines, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { cleanup, tempDir } from './helpers.ts';

// "also red on master" from the job name, and the jobs of child pipelines: the watcher's reads, the caches, the row and the tree.
// Payloads are the recorded REST ones (test/fixtures/gitlab): only values change, no field is added.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const T = Date.parse('2026-11-26T15:50:00Z');
const CAISSE = 'lokki-app/lokki-caisse';

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-glmc-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  resetClassifierState();
});
afterEach(() => {
  cleanup(dir);
  delete process.env.SWITCHBOARD_STATE_DIR;
});

const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
function fakeGlab(routes: Array<[RegExp, () => string]>) {
  const calls: string[] = [];
  return {
    calls,
    deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
      const last = args[args.length - 1];
      calls.push(last);
      const hit = routes.find(([re]) => re.test(last));
      return hit ? { code: 0, stdout: http(200, hit[1]()), stderr: '' } : { code: 1, stdout: http(404, '{"message":"404"}'), stderr: '404 Not Found' };
    } },
  };
}

/** !219 of the recorded fleet with its e2e shard 4/6 red (as the real pipeline 3118481211 was); only !219, no gitlab block configured anywhere. */
function redFleet(): Fleet {
  const f = parseFleet(json('fleet.real.json'), T)!;
  f.mrs = f.mrs.filter((m) => m.iid === 219);
  f.mrs[0].pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === 'test:e2e 4/6')!.status = 'failed';
  return f;
}
/** The recorded master pipelines of the project, the newest ones' statuses and ids replaced. */
const masterList = (rows: Array<[number, string]>): string => JSON.stringify(rows.map(([id, status], i) => ({ ...json('pipelines-master5.real.json')[i], id, status })));
const MASTER_LIST = /pipelines\?ref=master&per_page=20$/;
const JOB_HISTORY = /\/jobs\?scope\[\]=success&scope\[\]=failed&scope\[\]=canceled&per_page=100$/;
const MASTER_FAILED_JOBS = (id: number) => new RegExp('/pipelines/' + id + '/jobs\\?include_retried=true');

function glMr(m: Mr, ci: ReturnType<typeof ciEntryFor>, extra: Partial<GlMr> = {}): GlMr { return { mr: m, ci, agent: null, ...extra }; }
const data = (mrs: GlMr[], masterReports: Record<string, boolean> = {}): GlTabData => ({ mrs, lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports });
function entryFor(f: Fleet) {
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  const ctx = loadCiContext({ projects: {} }, T);
  const m = f.mrs[0];
  return ciEntryFor({ id: 's1', cwd: '/repo' }, ctx, { git: { projectPath: m.projectPath, branch: m.sourceBranch, headSha: m.diffHeadSha, mainRoot: '/repo' }, pushedAt: null })!;
}

/* ---------- A. master of a project nobody configured ---------- */

test('implicitMasters: projects with an open MR and no gitlab block, red MRs first, one entry per project, target branch as ref', () => {
  const f = parseFleet(json('fleet.real.json'), T)!;
  const [caisse, atelier] = [f.mrs.find((m) => m.iid === 219)!, f.mrs.find((m) => m.iid === 9709)!];
  caisse.pipeline!.stages[1].jobs[0].status = 'failed';
  caisse.targetBranch = 'release';
  assert.deepEqual(implicitMasters([atelier, caisse, { ...caisse, iid: 220, targetBranch: 'master' }], []), [{ projectPath: CAISSE, ref: 'release' }, { projectPath: 'lokki-app/LokkiApp', ref: 'master' }]);
  const configured = [{ root: '/w', projectPath: CAISSE.toUpperCase(), cfg: {} }];
  assert.deepEqual(implicitMasters([atelier, caisse], configured).map((x) => x.projectPath), ['lokki-app/LokkiApp'], 'a configured project keeps its own loop, whatever the path case');
});

test('latestFinishedMaster skips a running or canceled pipeline; failedJobNames keeps the newest attempt of each job and drops allowed failures', () => {
  const ref = (id: number, status: PipelineRef['status']): PipelineRef => ({ id, iid: null, status, sha: 'x', ref: 'master', createdAt: null, webUrl: '' });
  assert.equal(latestFinishedMaster([ref(4, 'running'), ref(3, 'canceled'), ref(2, 'failed'), ref(1, 'success')])?.id, 2);
  assert.equal(latestFinishedMaster([ref(2, 'manual')])?.id, 2, 'a pipeline that ends on manual steps is finished');
  assert.equal(latestFinishedMaster([ref(4, 'running')]), null);
  // recorded REST attempts: test:e2e:api failed (18372597480) then passed on the retry (18377574240): green, not red
  const attempts = parseJobs(json('jobs-green-after-retry.real.json'));
  assert.ok(attempts.some((j) => j.name === 'test:e2e:api' && j.status === 'failed'), 'the fixture holds the superseded failed attempt');
  assert.deepEqual(failedJobNames(attempts), []);
  assert.equal(latestAttempts(attempts).filter((j) => j.name === 'test:e2e:api').length, 1);
  assert.deepEqual(failedJobNames(parseJobs(json('jobs-failed.real.json'))), ['test:e2e 4/6']);
  const allowed = parseJobs(json('jobs-failed.real.json')).map((j) => ({ ...j, allowFailure: true }));
  assert.deepEqual(failedJobNames(allowed), []);
});

test('watcher: a project with no gitlab block gets its master pipelines and, when the latest finished one is red, its failed jobs: one read each, cached by pipeline id', async () => {
  const f = redFleet();
  let list = masterList([[3119900002, 'failed'], [3119900001, 'success'], [3119865297, 'manual'], [3118966491, 'manual'], [3118766130, 'manual']]);
  const g = fakeGlab([[MASTER_LIST, () => list], [MASTER_FAILED_JOBS(3119900002), () => raw('jobs-failed.real.json')], [JOB_HISTORY, () => raw('project-jobs-success.real.json')], [/todos/, () => '[]']]);
  const tick = (now: number) => afterFleetLot3({ glab: g.deps, now, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  await tick(T);
  assert.deepEqual(g.calls.filter((c) => !/todos/.test(c)).map((c) => c.replace(/^.*?projects\/[^/]*\//, '')), ['pipelines?ref=master&per_page=20', 'jobs?scope[]=success&scope[]=failed&scope[]=canceled&per_page=100', 'jobs?scope[]=success&scope[]=failed&scope[]=canceled&per_page=100&page=2' /* a full first page: the next is asked (404 here, the first page is kept) */, 'pipelines/3119900002/jobs?include_retried=true&per_page=100']);
  const b = readBeyond()[CAISSE];
  // the success history of the project's jobs (what a running job's progress is measured against) is read for it too, once per 30 minutes
  assert.ok((b.jobHistory?.runs.length ?? 0) > 0, 'job history cached for a project with no gitlab block');
  assert.equal(b.jobHistory?.fetchedAt, T);
  assert.equal(b.master?.ref, 'master');
  assert.deepEqual(b.masterJobs, { fetchedAt: T, pipelineId: 3119900002, ref: 'master', failed: ['test:e2e 4/6'] });
  const n = g.calls.length;
  await tick(T + 60_000);
  assert.equal(g.calls.length, n, 'inside the master cache age: no read at all');
  await tick(T + 6 * 60_000);
  assert.equal(g.calls.length - n - 1 /* todos */, 1, 'master pipelines read again after 5 minutes, the jobs of the same pipeline id are not, nor the job history (30 min)');
  assert.equal(g.calls.filter((c) => /scope\[\]=success/.test(c)).length, 2, 'the history (two pages) is not read again');
  assert.equal(readBeyond()[CAISSE].masterJobs?.fetchedAt, T, 'unchanged pipeline id: the jobs read is kept');
  // a new finished master pipeline: its jobs are read, here a green one (no call needed: a green pipeline has no failed job)
  list = masterList([[3119900003, 'success'], [3119900002, 'failed'], [3119900001, 'success'], [3119865297, 'manual'], [3118966491, 'manual']]);
  const m = g.calls.length;
  await tick(T + 12 * 60_000);
  assert.deepEqual(g.calls.slice(m).filter((c) => !/todos/.test(c)).map((c) => c.replace(/^.*?projects\/[^/]*\//, '')), ['pipelines?ref=master&per_page=20'], 'a green latest pipeline costs no jobs call');
  assert.deepEqual(readBeyond()[CAISSE].masterJobs?.failed, []);
  assert.equal(readBeyond()[CAISSE].masterJobs?.pipelineId, 3119900003);
  for (const c of g.calls) assert.doesNotMatch(c, /mutation|POST|\/retry|\/cancel|\/play/);
});

test('job history: up to 3 pages of 100 finished runs, green, failed and canceled (a page alone holds ~4 runs per job name, a progress bar wants 5), the first page failing is a failed read, a later one failing keeps what was read', async () => {
  const page = raw('project-jobs-success.real.json');
  const n = JSON.parse(page).length;
  assert.equal(n, 100, 'the recorded page is a full one');
  const g = fakeGlab([[/per_page=100$/, () => page], [/page=2$/, () => page], [/page=3$/, () => page]]);
  const all = await fetchJobHistory(CAISSE, g.deps);
  assert.equal(all.value!.length, 300);
  assert.deepEqual(g.calls.map((c) => c.replace(/^.*?jobs\?/, '')), ['scope[]=success&scope[]=failed&scope[]=canceled&per_page=100', 'scope[]=success&scope[]=failed&scope[]=canceled&per_page=100&page=2', 'scope[]=success&scope[]=failed&scope[]=canceled&per_page=100&page=3']);
  const short = fakeGlab([[/per_page=100$/, () => JSON.stringify(JSON.parse(page).slice(0, 40))]]);
  assert.equal((await fetchJobHistory(CAISSE, short.deps)).value!.length, 40);
  assert.equal(short.calls.length, 1, 'a short page is the last one');
  assert.equal((await fetchJobHistory(CAISSE, fakeGlab([]).deps)).value, null, 'the first page failing: no history');
  const partial = fakeGlab([[/per_page=100$/, () => page]]);
  assert.equal((await fetchJobHistory(CAISSE, partial.deps)).value!.length, 100, 'page 2 failing keeps page 1');
});

test('watcher: master reads stay inside the tick budget (4 pipeline lists), the rest on the next tick', async () => {
  const f = parseFleet(json('fleet.real.json'), T)!;
  const base = f.mrs.find((m) => m.iid === 219)!;
  f.mrs = Array.from({ length: 6 }, (_, i) => ({ ...base, iid: 300 + i, key: 'g/p' + i + '!' + (300 + i), projectPath: 'g/p' + i }));
  const g = fakeGlab([[MASTER_LIST, () => masterList([[1, 'success'], [0, 'success'], [0, 'success'], [0, 'success'], [0, 'success']])], [/todos/, () => '[]']]);
  const tick = (now: number) => afterFleetLot3({ glab: g.deps, now, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  await tick(T);
  assert.equal(g.calls.filter((c) => MASTER_LIST.test(c)).length, 4);
  await tick(T + 30_000);
  assert.equal(g.calls.filter((c) => MASTER_LIST.test(c)).length, 6, 'the two left are read on the next tick, the first four are cached');
});

test('row: the failed jobs of master reach the red job (masterJob true / false), and stay unknown (null) when master was not read or is another branch', async () => {
  const f = redFleet();
  assert.equal(entryFor(f).view.red!.masterJob, null, 'nothing read about master: unknown, never "none failed"');
  patchBeyond(CAISSE, { masterJobs: { fetchedAt: T, pipelineId: 3119900002, ref: 'master', failed: ['test:e2e 4/6'] } });
  assert.equal(entryFor(f).view.red!.masterJob, true);
  patchBeyond(CAISSE, { masterJobs: { fetchedAt: T, pipelineId: 3119900003, ref: 'master', failed: [] } });
  assert.equal(entryFor(f).view.red!.masterJob, false);
  patchBeyond(CAISSE, { masterJobs: { fetchedAt: T, pipelineId: 3119900002, ref: 'master', failed: ['test:e2e 4/6'] } });
  const other = redFleet();
  other.mrs[0].targetBranch = 'release/1.2';
  assert.equal(entryFor(other).view.red!.masterJob, null, "master's jobs say nothing about an MR aimed at another branch");
});

test('triage: the same job red on master says "also red on master — not yours", ahead of a known flake, and never without the job data', () => {
  const f = redFleet();
  patchBeyond(CAISSE, { masterJobs: { fetchedAt: T, pipelineId: 3119900002, ref: 'master', failed: ['test:e2e 4/6'] } });
  const e = entryFor(f);
  const head = (c: typeof e) => triageLines(glMr(f.mrs[0], c), false)[0].text;
  assert.match(head(e), /script_failure|no failure_reason yet/);
  assert.match(head(e), /also red on master — not yours/);
  // a known flake loses to master
  const flaky = { ...e, view: { ...e.view, red: { ...e.view.red!, cases: [{ suite: 's', name: 'n', classname: 'c', status: 'failed' as const, output: null, masterFails: 0, known: 'known' as const }] } } };
  assert.match(head(flaky), /· also red on master — not yours ·/);
  assert.doesNotMatch(head(flaky), /known flake/);
  assert.match(head({ ...flaky, view: { ...flaky.view, red: { ...flaky.view.red!, masterJob: false } } }), /known flake/);
  assert.match(head({ ...e, view: { ...e.view, red: { ...e.view.red!, masterJob: null } } }), /new failure/);
  assert.match(head({ ...e, view: { ...e.view, red: { ...e.view.red!, masterJob: false } } }), /new failure/);
});

/* ---------- B. child pipeline jobs ---------- */

const CHILD = 3119999990;
function withChild(f: Fleet, status: 'running' | 'failed' | 'success' = 'running', n = 1): Fleet {
  const m = f.mrs[0];
  m.pipeline!.downstream = Array.from({ length: n }, (_, i) => ({ iid: 77 + i, id: CHILD + i, status, projectPath: CAISSE }));
  return f;
}
const lot2 = (g: ReturnType<typeof fakeGlab>, f: Fleet, now: number) => afterFleet({ glab: g.deps, now, prev: f, next: f, events: [], deps: { projects: () => [] } });
const CHILD_JOBS = (id: number) => new RegExp('/pipelines/' + id + '/jobs\\?include_retried=true');
const readsOf = (g: ReturnType<typeof fakeGlab>, id: number) => g.calls.filter((c) => CHILD_JOBS(id).test(c)).length;

test('GraphQL: the fleet query selects the id of downstream pipelines and the parser keeps it (a gid is an integer)', () => {
  assert.match(FLEET_QUERY, /downstream \{ nodes \{ iid id status project \{ fullPath \} \} \}/);
  const body = json('fleet.real.json');
  const node = body.data.currentUser.authoredMergeRequests.nodes[0];
  node.headPipeline.downstream.nodes = [{ iid: '77', id: 'gid://gitlab/Ci::Pipeline/3119999999', status: 'RUNNING', project: { fullPath: CAISSE } }];
  const f = parseFleet(body, T)!;
  assert.deepEqual(f.mrs[0].pipeline!.downstream, [{ iid: 77, id: 3119999999, status: 'running', projectPath: CAISSE }]);
});

test('watcher: the jobs of a running or failed head pipeline\'s child pipelines are read once per id and re-read when the child moves', async () => {
  const f = withChild(redFleet(), 'running');
  const g = fakeGlab([[CHILD_JOBS(CHILD), () => raw('jobs-green-after-retry.real.json')], [/\/pipelines\/3119784005\/jobs/, () => '[]']]);
  await lot2(g, f, T);
  assert.equal(readsOf(g, CHILD), 1);
  const c = readJobs(CHILD)!;
  assert.equal(c.status, 'running');
  assert.equal(c.jobs.length, 28);
  await lot2(g, f, T + 30_000);
  assert.equal(readsOf(g, CHILD), 1, 'running, read 30 s ago: not again');
  await lot2(g, f, T + 3 * 60_000);
  assert.equal(readsOf(g, CHILD), 2, 'still running 3 minutes later: refreshed');
  withChild(f, 'failed');
  await lot2(g, f, T + 3 * 60_000 + 1000);
  assert.equal(readsOf(g, CHILD), 3, 'its status moved: read again');
  await lot2(g, f, T + 60 * 60_000);
  assert.equal(readsOf(g, CHILD), 3, 'finished and cached: never again');
});

test('watcher: no child read for a green head pipeline, a child without an id, or a failed read inside five minutes; two reads a tick at most', async () => {
  const green = redFleet();
  green.mrs[0].pipeline!.status = 'success';
  withChild(green, 'success');
  const g = fakeGlab([[CHILD_JOBS(CHILD), () => raw('jobs-green-after-retry.real.json')]]);
  await lot2(g, green, T);
  assert.equal(readsOf(g, CHILD), 0, 'a green pipeline has nothing to triage');
  const noId = withChild(redFleet(), 'running');
  delete noId.mrs[0].pipeline!.downstream[0].id;
  await lot2(g, noId, T);
  assert.equal(readsOf(g, CHILD), 0, 'a fleet cached before the id was selected: no id, no read');
  const many = withChild(redFleet(), 'running', 3);
  const bad = fakeGlab([]); // every jobs read answers 404
  await lot2(bad, many, T);
  assert.equal(bad.calls.filter((c) => /\/pipelines\/31199999\d\d\/jobs/.test(c)).length, 2, 'two child reads a tick');
  await lot2(bad, many, T + 30_000);
  assert.equal(bad.calls.filter((c) => /\/pipelines\/31199999\d\d\/jobs/.test(c)).length, 3, 'the two that failed wait five minutes; the third gets its turn');
  await lot2(bad, many, T + 6 * 60_000);
  assert.equal(bad.calls.filter((c) => /\/pipelines\/31199999\d\d\/jobs/.test(c)).length, 5, 'after five minutes the failed ones are tried again (two a tick)');
  for (const c of [...g.calls, ...bad.calls]) assert.doesNotMatch(c, /POST|retry|cancel|play|mutation/);
});

test('tree: a child pipeline\'s jobs hang under its line, newest attempt only, shards folded, keys suffixed with the pipeline id', () => {
  const f = withChild(redFleet(), 'failed');
  const childJobs = { [CHILD]: parseJobs(json('jobs-green-after-retry.real.json')) };
  const m = f.mrs[0];
  const t = jobTree(glMr(m, null, { childJobs }), data([]), [], T);
  const texts = t.lines.map((l) => l.text);
  const at = texts.findIndex((x) => x.startsWith('↳ child'));
  assert.match(texts[at], /^↳ child lokki-caisse #77: failed$/, 'no "jobs not fetched" once they are');
  const kid = t.lines.slice(at + 1);
  assert.deepEqual(kid.filter((l) => l.bold).map((l) => l.text), ['  lint', '  test', '  test:e2e'], 'stages in creation order, indented');
  assert.equal(kid.filter((l) => l.key === 'job:test:e2e:api@' + CHILD).length, 1, 'the failed first attempt of test:e2e:api is superseded');
  assert.match(kid.find((l) => l.key === 'shard:test:e2e@' + CHILD)!.text, /^ {4}✓ test:e2e\s+●{6} 6\/6/);
  assert.match(kid.find((l) => l.key === 'shard:test:unit:desktop@' + CHILD)!.text, /●{4} 4\/4/);
  assert.equal(kid.filter((l) => l.key?.startsWith('job:test:e2e ')).length, 0, 'folded');
  assert.ok(t.shards.includes('shard:test:e2e@' + CHILD));
  // the parent's own e2e shard and the child's are two groups: opening one leaves the other folded
  const opened = jobTree(glMr(m, null, { childJobs }), data([]), [m.key + ' shard:test:e2e@' + CHILD], T);
  assert.equal(opened.lines.filter((l) => l.key?.startsWith('job:test:e2e ') && l.key.endsWith('@' + CHILD)).length, 6);
  assert.equal(opened.lines.filter((l) => l.key?.startsWith('job:test:e2e ') && !l.key.includes('@')).length, 0, "the parent's shard stays folded");
  assert.equal(opened.parent['job:test:e2e 4/6@' + CHILD], 'shard:test:e2e@' + CHILD);
  const url = opened.lines.find((l) => l.key === 'job:test:e2e 4/6@' + CHILD)!.url;
  assert.equal(url, 'https://gitlab.com/' + CAISSE + '/-/jobs/18372597476', "a child job opens on its own web_url");
  // not fetched (or fetched for another pipeline): the status line only
  const bare = jobTree(glMr(m, null, { childJobs: {} }), data([]), [], T).lines.map((l) => l.text);
  assert.ok(bare.some((x) => /^↳ child lokki-caisse #77: failed \(jobs not fetched\)$/.test(x)));
});

test('childStages: id order, newest attempt per name, a job without an id is kept', () => {
  const jobs = parseJobs(json('jobs-green-after-retry.real.json'));
  const st = childStages(jobs);
  assert.deepEqual(st.map((s) => s.name), ['lint', 'test', 'test:e2e']);
  assert.equal(st.flatMap((s) => s.jobs).length, 27);
  assert.deepEqual(childStages([{ ...jobs[0], id: null, name: 'x', stage: 'only' }]).map((s) => s.jobs.length), [1]);
});
