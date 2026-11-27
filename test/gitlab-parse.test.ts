import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FLEET_QUERY } from '../src/gitlab/api.ts';
import { parseFleet, parseJobs, parseMasterPipelines, parseMrState, parseTestReport, parseTodos, parseTrains, traceTail, ciStatus } from '../src/gitlab/parse.ts';

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const json = (f: string) => JSON.parse(readFileSync(FIX + f, 'utf8'));
const T = 1_795_700_000_000;

test('fleet jobs carry their build id and page: the query selects id and webPath, the parser turns the gid into the number and webPath into a url on the MR\'s instance', () => {
  assert.match(FLEET_QUERY, /jobs \{ nodes \{ id webPath name status/);
  const body = json('fleet-job-ids.real.json');
  const raw = body.data.currentUser.authoredMergeRequests.nodes[0].headPipeline.stages.nodes[0].jobs.nodes[0];
  assert.deepEqual([raw.id, raw.webPath], ['gid://gitlab/Ci::Build/18433922390', '/lokki-app/lokki-caisse/-/jobs/18433922390'], 'the recorded node');
  const f = parseFleet(body, T)!;
  const jobs = f.mrs[0].pipeline!.stages.flatMap((s) => s.jobs);
  assert.equal(jobs.length, 7);
  assert.deepEqual([jobs[0].id, jobs[0].webUrl], [18433922390, 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18433922390']);
  for (const j of jobs) assert.ok(typeof j.id === 'number' && j.webUrl === 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/' + j.id, j.name);
  // a node with no webPath (an older answer), or an MR with no usable url: no url, never a guess
  delete raw.webPath;
  assert.equal(parseFleet(body, T)!.mrs[0].pipeline!.stages[0].jobs[0].webUrl, null);
  body.data.currentUser.authoredMergeRequests.nodes[0].headPipeline.stages.nodes[0].jobs.nodes[1].webPath = '/x/-/jobs/1';
  body.data.currentUser.authoredMergeRequests.nodes[0].webUrl = '';
  assert.equal(parseFleet(body, T)!.mrs[0].pipeline!.stages[0].jobs[1].webUrl, null);
});

test('parseFleet reads the real GraphQL answer: ids to numbers, statuses lowercased', () => {
  const f = parseFleet(json('fleet.real.json'), T);
  assert.ok(f);
  assert.equal(f.username, 'Henrixounez');
  assert.equal(f.fetchedAt, T);
  assert.equal(f.mrs.length, 2);
  const [a, b] = f.mrs;
  assert.equal(a.key, 'lokki-app/lokki-caisse!219');
  assert.equal(a.iid, 219);
  assert.equal(a.mergeStatus, 'mergeable');
  assert.equal(b.mergeStatus, 'unchecked');
  assert.equal(a.pipeline?.id, 3119784005);
  assert.equal(a.pipeline?.iid, 1338);
  assert.equal(a.pipeline?.status, 'running');
  assert.equal(a.pipeline?.sha, a.diffHeadSha);
  assert.equal(a.pipeline?.createdAt, Date.parse('2026-11-26T15:42:01Z'));
  assert.deepEqual(a.pipeline?.stages.map((s) => [s.name, s.status]), [['lint', 'success'], ['test', 'running'], ['test:e2e', 'running']]);
  const proof = a.pipeline?.stages[0].jobs[0];
  assert.equal(proof?.name, 'gate:mr-proof');
  assert.equal(proof?.status, 'success');
  assert.equal(proof?.stage, 'lint');
  assert.equal(proof?.allowFailure, true);
  assert.equal(proof?.id, null);
  assert.equal(a.pipeline?.stages[1].jobs.find((j) => j.name === 'test:unit:api:coverage')?.status, 'created');
  assert.equal(b.discussions.user, 23);
  assert.deepEqual(b.labels, ['TO TEST [TECH]', 'e2e-rental-place', 'rental-place-deployment']);
  assert.equal(b.pipeline?.status, 'success');
  assert.equal(b.pipeline?.duration, 3572);
  assert.equal(a.train, undefined);
});

test('parseFleet is total: garbage degrades, never throws', () => {
  for (const bad of [null, undefined, 42, 'x', [], {}, { data: null }, { data: { currentUser: null } }, { errors: [{ message: 'boom' }] }]) {
    assert.equal(parseFleet(bad, T), null);
  }
  const f = parseFleet({ data: { currentUser: { username: 7, authoredMergeRequests: { nodes: [null, 3, { iid: 'x' }, { iid: '5', project: { fullPath: 'g/p' }, headPipeline: { status: 'WEIRD', stages: { nodes: [{ jobs: 'no' }, null] } } }] } } } }, T);
  assert.ok(f);
  assert.equal(f.username, '');
  assert.equal(f.mrs.length, 1);
  assert.equal(f.mrs[0].key, 'g/p!5');
  assert.equal(f.mrs[0].pipeline?.status, 'unknown');
  assert.equal(f.mrs[0].pipeline?.id, null);
  assert.equal(f.mrs[0].pipeline?.stages.length, 1);
  assert.deepEqual(f.mrs[0].pipeline?.stages[0].jobs, []);
  assert.equal(f.mrs[0].mergeStatus, 'unknown');
  assert.deepEqual(f.mrs[0].discussions, { user: 0, resolvable: 0, resolved: 0, unresolved: 0 });
});

test('ciStatus maps both casings and unknown values', () => {
  assert.equal(ciStatus('RUNNING'), 'running');
  assert.equal(ciStatus('waiting_for_resource'), 'waiting_for_resource');
  assert.equal(ciStatus('WAITING_FOR_RESOURCE'), 'waiting_for_resource');
  assert.equal(ciStatus('nope'), 'unknown');
  assert.equal(ciStatus(null), 'unknown');
});

test('parseJobs reads REST jobs: id, failure_reason, stage', () => {
  const jobs = parseJobs(json('jobs.real.json'));
  const red = jobs.find((j) => j.name === 'test:e2e 4/6');
  assert.equal(red?.id, 18394388591);
  assert.equal(red?.status, 'failed');
  assert.equal(red?.failureReason, 'script_failure');
  assert.equal(red?.stage, 'test:e2e');
  assert.equal(red?.retried, false);
  assert.match(red?.webUrl ?? '', /jobs\/18394388591$/);
  assert.equal(jobs.find((j) => j.name === 'test:e2e 1/6')?.status, 'canceled');
  assert.deepEqual(parseJobs({}), []);
  assert.deepEqual(parseJobs([null, { name: 1 }]).length, 1);
});

test('parseTestReport keeps only failing cases and per-suite counts', () => {
  const r = parseTestReport(json('test-report.real.json'));
  assert.equal(r.total, 72013);
  assert.equal(r.failed, 1);
  assert.equal(r.errors, 1);
  assert.equal(r.suites.length, 8);
  assert.deepEqual(r.suites.find((s) => s.name === 'test:e2e'), { name: 'test:e2e', total: 1307, failed: 1, errors: 1 });
  assert.deepEqual(r.failedCases.map((c) => [c.suite, c.status, c.classname]), [['test:e2e', 'error', 'settings.spec.ts'], ['test:e2e', 'failed', 'operator-handover.spec.ts']]);
  assert.match(r.failedCases[0].output ?? '', /Test timeout/);
  assert.deepEqual(parseTestReport(null), { total: 0, failed: 0, errors: 0, suites: [], failedCases: [] });
});

test('parseTestReport caps a huge case output', () => {
  const r = parseTestReport({ test_suites: [{ name: 's', test_cases: [{ status: 'failed', name: 'n', system_output: 'x'.repeat(50_000) }] }] });
  assert.ok((r.failedCases[0].output ?? '').length <= 4_100);
});

test('traceTail strips ANSI and section markers, redacts tokens, caps the size', () => {
  const raw = readFileSync(FIX + 'trace-tail.real.txt', 'utf8');
  const t = traceTail(raw, { maxLines: 40 });
  assert.ok(!t.text.includes('\x1b'));
  assert.ok(!/section_(start|end):/.test(t.text));
  assert.ok(!t.text.includes('\r'));
  assert.ok(t.text.split('\n').length <= 40);
  assert.match(t.text, /ERROR: Job failed: command terminated with exit code 1/);
  assert.deepEqual(t.sections.slice(-3), ['step_script', 'upload_artifacts_on_failure', 'cleanup_file_variables']);
  assert.equal(t.failingSection, 'step_script');
  const leak = traceTail('ok status=201 token=eyJraWQiOiJhYmMifQ.eyJzdWIiOiJ4In0.sig\nAuthorization: Bearer glpat-abcdefghijklmnopqrst\n', {});
  assert.ok(!/eyJ|glpat-/.test(leak.text), leak.text);
  assert.ok(traceTail('y'.repeat(100_000), { maxBytes: 1000 }).text.length <= 1000);
  assert.deepEqual(traceTail(null as unknown as string, {}).text, '');
});

test('parseTrains ranks active cars oldest first and skips merged ones', () => {
  const cars = parseTrains(json('trains.real.json'));
  assert.deepEqual([...cars.entries()].map(([iid, c]) => [iid, c.position, c.status, c.pipelineId, c.pipelineStatus]), [[219, 1, 'fresh', 3119784005, 'running']]);
  const two = parseTrains([
    { id: 9, status: 'idle', merge_request: { iid: 2 }, target_branch: 'master', pipeline: { id: 1, status: 'running' } },
    { id: 8, status: 'fresh', merge_request: { iid: 1 }, target_branch: 'master', pipeline: null },
    { id: 7, status: 'merged', merge_request: { iid: 3 }, target_branch: 'master' },
  ]);
  assert.equal(two.get(1)?.position, 1);
  assert.equal(two.get(2)?.position, 2);
  assert.equal(two.has(3), false);
  assert.equal(parseTrains('x').size, 0);
});

test('parseTodos, parseMasterPipelines and parseMrState read the real REST shapes', () => {
  const todos = parseTodos(json('todos.real.json'));
  assert.ok(todos.length >= 4);
  assert.equal(todos[0].action, 'directly_addressed');
  assert.equal(todos[0].projectPath, 'lokki-app/LokkiApp');
  assert.equal(todos[0].targetIid, 9661);
  assert.ok(todos.some((t) => t.action === 'build_failed'));
  const master = parseMasterPipelines(json('master-pipelines.real.json'));
  assert.equal(master.length, 5);
  assert.equal(master[0].status, 'manual');
  assert.equal(master[0].ref, 'master');
  assert.equal(master[0].id, 3118966491);
  assert.deepEqual(parseMrState(json('mr219.real.json')), { state: 'opened', mergedAt: null, mergeCommitSha: null, squashCommitSha: null });
  assert.equal(parseMrState({}), null);
});
