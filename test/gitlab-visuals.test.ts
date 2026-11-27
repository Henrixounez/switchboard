import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { fetchTrains } from '../src/gitlab/api.ts';
import { writeRefusal } from '../src/gitlab/glab.ts';
import { parseJobHistory, parseJobs, parseTrainCars, parseTrainDurations, splitJobHistory } from '../src/gitlab/parse.ts';
import { keepRun, masterRunOf, MASTER_RUNS_MAX, type MasterRun } from '../src/gitlab/release-watch.ts';
import { appendFleetEvents, readFleetEvents } from '../src/gitlab/cache.ts';
import { retryJob, retryPath, retryRefusal, retryVerdict, RETRY_WRITES_OFF, type RetryTarget } from '../src/gitlab/retry.ts';
import type { CliResult } from '../src/project/forge.ts';
import { gridColumns, gridRows, groupName, jobGridLines, sparkline, type GridInput } from '../src/dash/jobgrid.ts';
import { laneRows, laneTreeCtx, laneViews } from '../src/dash/lane.ts';
import { masterVerdict } from '../src/dash/rail.ts';
import { trainDiagram, trainStats } from '../src/dash/train.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { CAISSE, NOW, caisseWorld, failAs, masterRaw, ownerOf, settle } from './release-world.ts';
import { cleanup, tempDir } from './helpers.ts';

// The owner-approved visuals of 2026-11-27 (release rail, job history grid, train diagram) and the manual retry of a failed job.
// Payloads are the recorded REST ones (test/fixtures/gitlab/*.real.*): only values change, no field is invented.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const plain = (_c: string, s: string) => s;

let dir = '';
beforeEach(() => { dir = tempDir('sb-vis-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

/* ---------- 1. release rail ---------- */

async function caisseLane(master?: any, masterStatus?: string) {
  const w = caisseWorld(master ? { master, masterStatus } : {});
  const r = await settle(w, [CAISSE]);
  return laneViews([CAISSE], r.state, w.beyond, NOW, ownerOf)[CAISSE];
}

test('rail (real reads): ● head waiting on the gate, ↷ the commits riding with it, ◆ the tagged staging commit with [on staging] [on production] chips and its builds / deploy counts; no extra read', async () => {
  const w = caisseWorld();
  const r = await settle(w, [CAISSE]);
  const v = laneViews([CAISSE], r.state, w.beyond, NOW, ownerOf)[CAISSE];
  assert.equal(v.rail?.length, 15, 'the 15 newest first-parent commits of the commits page the lane reads anyway');
  const rows = laneRows(v, NOW);
  const rail = rows.filter((x) => x.key?.startsWith('r:'));
  assert.ok(rows.some((x) => x.text === 'RAIL  master → staging → production  ([on staging] / [on production] mark where each stands)'));
  // the conventional-commit type in its own column, the title after it
  assert.match(rail[0].text, /^● f0caaff3 feat  run the whole-tree specs CI runs … !228 {3}\d+m +✓ \S+ +‖ approve:staging waiting +6 CI whole-tree specs$/);
  assert.equal(rail[0].url, 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/228');
  assert.equal(rail[0].agent?.id, 'id-6', 'm jumps to the owning session from the rail too');
  for (const x of rail.slice(1, 6)) assert.match(x.text, /↷ rides with f0caaff3$/, x.text);
  const staging = rail.find((x) => x.key === 'r:d06534a8ee89d06ed1b5b31dd8ef5ea0ab6d2d4b' || x.text.includes('d06534a8'))!;
  // the chips say it in words: no "✓ on staging" gate text beside them, no arrow glyphs
  assert.match(staging.text, /^◆ d06534a8 .*· +v1\.107\.0 {2}\[on staging\] \[on production\] {2}builds \d+\/\d+ ✓ · deploy \d+\/\d+ ✓$/);
  assert.doesNotMatch(staging.text, /✓ on staging|◀|pkg /);
  assert.match(rail.find((x) => x.text.includes('bb3689da'))!.text, /^◆ bb3689da .* v1\.106\.0$/);
  // the rail IS the not-on-staging list: no second list of the same commits, its count in the summary line
  assert.ok(!rows.some((x) => x.key?.startsWith('c:')));
  assert.ok(rows.some((x) => /^. = passed, waiting on a manual gate you play \(healthy\)$/.test(x.text)), 'the shortened legend');
  assert.equal(rows[1].text, '6 not on staging · nothing waiting for production (production = staging)');
  assert.equal(laneTreeCtx(v, NOW).initial, 'gate:staging', 'nothing failed: the cursor still opens on the gate');
});

test('rail: a failed job of the head pipeline hangs under it, the cursor opens on it, v reads it and r offers its retry (a shipping job never)', async () => {
  const m = masterRaw();
  failAs(m, 'test:unit:desktop 3/4', NOW - 60_000);
  const v = await caisseLane(m, 'failed');
  const rows = laneRows(v, NOW);
  const head = rows.findIndex((x) => x.key?.startsWith('r:'));
  assert.match(rows[head].text, /^● f0caaff3 .* ✗ \S+/);
  const j = rows[head + 1];
  assert.equal(j.key, 'rj:test:unit:desktop 3/4');
  assert.match(j.text, /^│ {3}✗ test:unit:desktop 3\/4 · failed after \S+ · script_failure · v log · r retry$/);
  const t = laneTreeCtx(v, NOW);
  assert.equal(t.initial, 'rj:test:unit:desktop 3/4');
  assert.equal(t.jobs![j.key!].id, 18434651112);
  assert.deepEqual(t.retry![j.key!].target, { projectPath: CAISSE, jobId: 18434651112, name: 'test:unit:desktop 3/4', stage: 'test', status: 'failed', manual: false });
  assert.equal(t.retry![j.key!].verdict, 'new failure');
});

test('master runs: one record per pipeline read, CI time up to the gate (the chain left out), newest first, 24 kept; coverage kept from REST jobs', () => {
  const m = masterRaw();
  const jobs = parseJobs(m.jobs);
  const p = { id: m.pipeline.id, iid: 1381, sha: m.pipeline.sha, status: 'manual' as const, createdAt: NOW - 25 * 60_000 };
  const r = masterRunOf(p, jobs);
  assert.equal(r.jobs.length, new Set(jobs.map((j) => j.name)).size);
  assert.ok(r.ciSecs !== null && r.ciSecs > 60, String(r.ciSecs));
  const started = parseJobs(m.jobs.map((j: any) => j.name === 'approve:staging' ? { ...j, status: 'success', started_at: '2026-11-27T15:20:00Z', finished_at: '2026-11-27T15:20:01Z' } : j.name === 'deploy:staging' ? { ...j, status: 'running', started_at: '2026-11-27T15:25:00Z', finished_at: '2026-11-27T16:25:00Z' } : j));
  assert.equal(masterRunOf(p, started).ciSecs, r.ciSecs, 'a played gate and its chain do not count as CI time');
  let kept: MasterRun[] = [];
  for (let i = 1; i <= 30; i++) kept = keepRun(kept, { ...r, id: i });
  kept = keepRun(kept, { ...r, id: 29, status: 'success' });
  assert.equal(kept.length, MASTER_RUNS_MAX);
  assert.deepEqual(kept.slice(0, 3).map((x) => [x.id, x.status]), [[30, 'manual'], [29, 'success'], [28, 'manual']]);
  const cov = parseJobs(json('project-jobs-success.real.json')).find((j) => j.name === 'test:unit:api:coverage')!;
  assert.equal(cov.coverage, 99.97);
  assert.equal(masterRunOf(p, [cov]).jobs[0].c, 99.97);
});

/* ---------- 2. job history grid ---------- */

test('job history keeps failed and canceled runs apart from the green ones (medians unchanged), with coverage and ref', () => {
  const all = [...parseJobHistory(json('project-jobs-success.real.json')), ...parseJobHistory(json('jobs-failed.real.json'))];
  const { runs, other } = splitJobHistory(all);
  assert.ok(runs.length >= 100 && runs.every((r) => r.status === undefined));
  assert.ok(other.length > 0 && other.every((r) => r.status === 'failed'));
  const e2e = other.find((r) => r.name === 'test:e2e 4/6')!;
  assert.equal(e2e.ref, 'refs/merge-requests/217/merge');
  assert.ok(runs.some((r) => r.coverage === 99.97 && r.name === 'test:unit:api:coverage'));
});

test('grid from the recorded page: the two master pipelines of the history, shards grouped, coverage with its delta', () => {
  const history = parseJobHistory(json('project-jobs-success.real.json'));
  const cols = gridColumns({ project: CAISSE, ref: 'master', runs: [], history });
  assert.equal(cols.length, 2, 'only the default branch: the MR pipelines of the page are left out');
  const rows = gridRows(cols);
  assert.equal(groupName('test:unit:api 2/2'), 'test:unit:api 2');
  assert.equal(groupName('test:unit: [@lokki/admin-web]'), 'test:unit: [@lokki/admin-web]');
  const cov = rows.find((r) => r.name === 'test:unit:api:coverage');
  assert.ok(cov, rows.map((r) => r.name).join(','));
  assert.match(cov!.coverage, /^99\.9\d%( \([+−]0\.0\d\))?$/);
});

function runsWith(): MasterRun[] {
  const m = masterRaw();
  const base = masterRunOf({ id: 0, iid: null, sha: 'x', status: 'success', createdAt: null }, parseJobs(m.jobs));
  const out: MasterRun[] = [];
  for (let i = 1; i <= 24; i++) {
    const jobs = base.jobs.map((j) => {
      if (j.n === 'typecheck') return { ...j, d: i <= 12 ? 70 : 110 };
      if (j.n === 'test:unit:desktop 3/4' && i === 19) return { ...j, s: 'failed' as const };
      if (j.n === 'guards' && (i === 5 || i === 6)) return { ...j, s: 'failed' as const };
      return j;
    });
    out.push({ ...base, id: 1000 + i, ciSecs: 150 + (i % 3), status: i === 19 ? 'failed' : 'manual', jobs });
  }
  return out;
}

test('grid: one cell per pipeline oldest → newest, ▪ ✗ ⊘ ·, median, sparkline, fail count, "slower" and "flaky?" notes, steady rows folded', () => {
  const input: GridInput = { project: CAISSE, ref: 'master', runs: runsWith(), history: [] };
  const rows = gridRows(gridColumns(input));
  const desk = rows.find((r) => r.name === 'test:unit:desktop 4')!;
  assert.equal(desk.cells.length, 24);
  assert.equal(desk.cells[18], 'failed', 'the shard group is red where one shard failed');
  assert.equal(desk.fails, 1);
  assert.equal(desk.note, 'flaky? 1 isolated fail');
  const tc = rows.find((r) => r.name === 'typecheck')!;
  assert.equal(tc.median, 90);
  assert.match(tc.note, /^slower: \+40s$/);
  assert.match(tc.trend, /^▁+▇+$/);
  assert.equal(rows.find((r) => r.name === 'lint')!.steady, true);
  assert.deepEqual([rows.find((r) => r.name === 'notify:master:fail')!.cells[0], rows.find((r) => r.name === 'notify:master:fail')!.steady], ['skipped', true], 'a job skipped every time (the recorded notify:master:fail) is not news');
  const guards = rows.find((r) => r.name === 'guards')!;
  assert.deepEqual([guards.fails, guards.note, guards.steady], [2, '', false], 'two fails in a row, green since: no note, but never folded');
  const lines = jobGridLines(input, { w: 160, h: 40, c: plain });
  assert.equal(lines[0], ' lokki-caisse master · last 24 pipelines (oldest → newest)');
  assert.match(lines[2], /^ pipeline {15}✓{18}✗✓{5} +\S+ {2}▂{8} {2}1\/24$/);
  const dl = lines.find((l) => l.startsWith(' test:unit:desktop 4'))!;
  assert.match(dl, /^ test:unit:desktop 4 {4}▪{18}✗▪{5} +\S+ {2}\S* +1 {5}flaky\? 1 isolated fail$/);
  assert.ok(lines.some((l) => /^ \d+ steady jobs \(all green, flat\)$/.test(l)), lines.join('\n'));
  assert.ok(!lines.some((l) => l.startsWith(' lint ')), 'a steady row is folded');
  assert.ok(lines.some((l) => /^ guards +▪{4}✗✗▪{18} /.test(l)), 'a row with fails is shown');
  assert.equal(sparkline([10, 10, 10]), '▂▂▂');
});

test('grid keys: H on a default-branch line opens it, H / ← / esc close it; H elsewhere says where it works', () => {
  const gl: DashCtx['gl'] = [{ key: 'master:' + CAISSE, ref: { kind: 'master', id: CAISSE } } as any, { key: 'mr:x!1', ref: { kind: 'mr', id: 'x!1' }, mr: { red: false } } as any];
  const ctx: DashCtx = { order: [], nav: [], visible: [], gl, queue: [] };
  const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'master:' + CAISSE };
  const open = reduceDash(ui, { t: 'char', ch: 'H' }, ctx, NOW).ui;
  assert.equal(open.glGrid, CAISSE);
  for (const k of [{ t: 'char', ch: 'H' }, { t: 'left' }, { t: 'esc' }] as const) assert.equal(reduceDash(open, k as any, ctx, NOW).ui.glGrid ?? null, null, JSON.stringify(k));
  assert.match(reduceDash({ ...ui, glSel: 'mr:x!1' }, { t: 'char', ch: 'H' }, ctx, NOW).ui.flash ?? '', /^H: on a default-branch line/);
  assert.ok(menuEntries(ui, ctx).some((e) => e.cmd === 'job-grid' && e.key === 'H'));
});

/* ---------- 3. train diagram ---------- */

function activeCars() {
  const body = json('trains-complete.real.json').slice(0, 3).reverse().map((c: any, i: number) => ({ ...c, status: i === 2 ? 'idle' : 'fresh', pipeline: i === 2 ? null : { ...c.pipeline, status: 'running', created_at: new Date(NOW - (i + 1) * 60_000).toISOString() }, user: i === 0 ? { ...c.user, username: 'amelie' } : c.user }));
  return body;
}

test('train cars: every active car of the read we already make, in order; merged cars left out', async () => {
  assert.deepEqual(parseTrainCars(json('trains-complete.real.json')), [], 'a complete train has no active car');
  const body = activeCars();
  const cars = parseTrainCars(body);
  assert.deepEqual(cars.map((c) => [c.iid, c.user, c.status, c.pipelineStatus]), [[217, 'amelie', 'fresh', 'running'], [218, 'Henrixounez', 'fresh', 'running'], [219, 'Henrixounez', 'idle', 'unknown']]);
  const calls: string[] = [];
  const t = await fetchTrains(CAISSE, { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => { calls.push(args[args.length - 1]); return { code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify(body), stderr: '' }; } });
  assert.equal(calls.length, 1, 'one read gives our cars and the whole train');
  assert.deepEqual(t.cars?.map((c) => c.iid), [217, 218, 219]);
  assert.equal(t.value?.get(218)?.position, 2);
});

test('train diagram: each car with owner, status and progress, ours highlighted, our ETA ± its spread (n), and what a drop ahead costs', () => {
  const cars = parseTrainCars(activeCars());
  const samples = parseTrainDurations(json('trains-complete.real.json'));
  const st = trainStats(samples)!;
  assert.equal(st.n, samples.length);
  const lines = trainDiagram(cars, { target: 'master', mine: [218, 219], shown: 218, samples, now: NOW });
  assert.equal(lines[0].text, 'TRAIN master ◀━[ !217 ● amelie ]◀━[ !218 ● you ]◀━[ !219 ○ you ]');
  assert.match(lines[1].text, /^ {2}1 !217 ● running 1m \/ ~\S+ · amelie · /);
  assert.equal(lines[1].dim, true);
  assert.match(lines[2].text, /^ {2}2 !218 ● running 2m \/ ~\S+ · you · .*◀ this MR$/);
  assert.equal(lines[2].bold, true);
  assert.match(lines[3].text, /^ {2}3 !219 ○ queued .*· you · /);
  assert.match(lines[4].text, new RegExp('^  you merge ~\\d\\d:\\d\\d ±\\S+ \\(n=' + samples.length + '\\)$'));
  assert.match(lines[5].text, /^ {2}if !217 drops: your car restarts, ETA \d\d:\d\d \(it re-runs by itself: nothing to do\)$/);
  assert.ok(!lines.some((l) => /rebase/i.test(l.text)), 'never a rebase suggestion');
  const last = trainDiagram(cars, { target: 'master', mine: [219], shown: 219, samples, now: NOW });
  assert.match(last[last.length - 1].text, /^ {2}if !218 drops: your car restarts/, 'the car just ahead of ours, not the first');
  assert.deepEqual(trainDiagram(cars, { target: 'release', mine: [218], shown: 218, samples, now: NOW }), [], 'another target branch: no diagram');
});

/* ---------- 4. manual retry ---------- */

const JOB: RetryTarget = { projectPath: CAISSE, jobId: 18394388591, name: 'test:e2e 4/6', stage: 'test:e2e', status: 'failed', manual: false };
const JOB_BODY = () => json('jobs-failed.real.json').find((j: any) => j.id === 18394388591);

test('retry refusals: writeActions off says how to enable, manual and shipping jobs never, a job that is not failed, a job with no id', () => {
  assert.equal(retryRefusal(JOB, false), RETRY_WRITES_OFF);
  assert.match(RETRY_WRITES_OFF, /gitlab\.writeActions: true/);
  assert.equal(retryRefusal(JOB, true), null);
  assert.match(retryRefusal({ ...JOB, manual: true }, true)!, /manual job/);
  assert.match(retryRefusal({ ...JOB, status: 'manual' }, true)!, /manual job/);
  for (const name of ['deploy:staging', 'approve:production', 'version:staging', 'publish:updates:staging', 'release', 'promote:prod', 'release-note:staging']) assert.match(retryRefusal({ ...JOB, name }, true)!, /ships or gates a release/, name);
  assert.match(retryRefusal({ ...JOB, name: 'build:ios:staging', stage: 'deploy' }, true)!, /ships or gates/, 'the stage counts too');
  for (const status of ['success', 'running', 'canceled', 'pending']) assert.match(retryRefusal({ ...JOB, status }, true)!, /only a failed job/, status);
  assert.match(retryRefusal({ ...JOB, jobId: null }, true)!, /no job id/);
  assert.equal(retryVerdict('known flake', null), 'known flake');
  assert.equal(retryVerdict('also red on master — not yours', null), 'also red on master — a retry will likely fail again');
  assert.equal(retryVerdict('new failure', null), '⚠ new failure — a retry will likely fail again');
  assert.equal(retryVerdict(null, true), 'also red on master — a retry will likely fail again');
  assert.equal(masterVerdict('x', [], null), 'new failure');
});

function fakeRun(jobBody: () => any, post: () => { code: number; body: string } = () => ({ code: 0, body: JSON.stringify({ ...JOB_BODY(), id: 18399999999, status: 'pending' }) })) {
  const calls: Array<{ method: string; path: string }> = [];
  return {
    calls,
    deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
      const method = args[args.indexOf('-X') + 1];
      const path = args[args.indexOf('-X') + 2];
      calls.push({ method, path });
      if (method === 'GET') return { code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify(jobBody()), stderr: '' };
      const p = post();
      return { code: p.code, stdout: 'HTTP/2.0 ' + (p.code ? '403' : '201') + ' X\r\n\r\n' + p.body, stderr: '' };
    } },
  };
}
const audit = (e: any) => appendFleetEvents([e], 500);

test('retryJob: re-reads the job, POSTs exactly jobs/:id/retry, writes the audit line, flashes the new job', async () => {
  const f = fakeRun(JOB_BODY);
  const r = await retryJob(JOB, { glab: f.deps, writeActions: true, now: NOW, audit });
  assert.deepEqual(f.calls, [{ method: 'GET', path: 'projects/lokki-app%2Flokki-caisse/jobs/18394388591' }, { method: 'POST', path: retryPath(CAISSE, 18394388591) }]);
  assert.equal(retryPath(CAISSE, 18394388591), 'projects/lokki-app%2Flokki-caisse/jobs/18394388591/retry');
  assert.equal(writeRefusal('POST', retryPath(CAISSE, 18394388591)), null);
  assert.deepEqual([r.ok, r.newJobId], [true, 18399999999]);
  assert.match(r.flash, /^retried test:e2e 4\/6 → job #18399999999 · the watcher picks the new attempt up$/);
  const ev = readFleetEvents().filter((e) => e.type === 'job-retried');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].projectPath, ev[0].job, ev[0].jobId, ev[0].newJobId, ev[0].ok, ev[0].via], [CAISSE, 'test:e2e 4/6', 18394388591, 18399999999, true, 'sb dash r']);
});

test('retryJob refuses with no POST: writeActions off (no call at all), a shipping job, a job that changed status or id since shown; a GitLab refusal is audited and said', async () => {
  const off = fakeRun(JOB_BODY);
  assert.equal((await retryJob(JOB, { glab: off.deps, writeActions: false, now: NOW, audit })).ok, false);
  assert.deepEqual(off.calls, []);
  const ship = fakeRun(JOB_BODY);
  assert.equal((await retryJob({ ...JOB, name: 'deploy:staging' }, { glab: ship.deps, writeActions: true, now: NOW, audit })).ok, false);
  assert.deepEqual(ship.calls, []);
  const moved = fakeRun(() => ({ ...JOB_BODY(), status: 'running' }));
  const m = await retryJob(JOB, { glab: moved.deps, writeActions: true, now: NOW, audit });
  assert.match(m.flash, /^not retried: test:e2e 4\/6 changed since it was shown \(now running\)$/);
  assert.deepEqual(moved.calls.map((c) => c.method), ['GET']);
  const other = fakeRun(() => ({ ...JOB_BODY(), id: 18394388592 }));
  assert.equal((await retryJob(JOB, { glab: other.deps, writeActions: true, now: NOW, audit })).ok, false);
  assert.deepEqual(other.calls.map((c) => c.method), ['GET']);
  assert.equal(readFleetEvents().length, 0, 'nothing reached GitLab: no audit line');
  const denied = fakeRun(JOB_BODY, () => ({ code: 1, body: '{"message":"403 Forbidden"}' }));
  const d = await retryJob(JOB, { glab: denied.deps, writeActions: true, now: NOW, audit });
  assert.match(d.flash, /^retry of test:e2e 4\/6 failed: forbidden/);
  assert.deepEqual(readFleetEvents().map((e) => [e.type, e.ok, e.error]), [['job-retried', false, 'forbidden']]);
});

function retryCtx(retry: boolean, status = 'failed'): DashCtx {
  const key = 'job:test:e2e 4/6';
  return {
    order: [], nav: [], visible: [], queue: [],
    gl: [{ key: 'mr:' + CAISSE + '!217', ref: { kind: 'mr', id: CAISSE + '!217' }, mr: { red: true, agentId: null } } as any],
    tree: { keys: [key, 'job:lint'], shards: [], parent: {}, initial: key, urls: { [key]: 'https://gitlab.com/x/-/jobs/1' }, mrKey: CAISSE + '!217', jobs: { [key]: { id: JOB.jobId, projectPath: CAISSE, name: JOB.name, status }, 'job:lint': { id: 5, projectPath: CAISSE, name: 'lint', status: 'success' } }, ...(retry ? { retry: { [key]: { target: { ...JOB, status }, verdict: 'known flake' } } } : {}) },
  };
}

test('r → confirm line naming the verdict → y retries; any other key cancels; no action without y; off, list focus, a green job: a flash only', () => {
  const ui: UiState = { ...initialUi(), tab: 'gitlab', focus: 'detail', glSel: 'mr:' + CAISSE + '!217', writeActions: true };
  const ctx = retryCtx(true);
  const r = reduceDash(ui, { t: 'char', ch: 'r' }, ctx, NOW);
  assert.equal(r.action, null, 'r alone never retries');
  assert.equal(r.ui.confirm?.text, 'retry test:e2e 4/6? known flake');
  assert.deepEqual(r.ui.confirm?.action, { t: 'retry-job', target: JOB });
  for (const k of [{ t: 'char', ch: 'n' }, { t: 'char', ch: 'r' }, { t: 'enter' }, { t: 'esc' }] as const) {
    const n = reduceDash(r.ui, k as any, ctx, NOW);
    assert.deepEqual([n.action, n.ui.confirm ?? null, n.ui.flash], [null, null, 'cancelled'], JSON.stringify(k));
  }
  assert.deepEqual(reduceDash(r.ui, { t: 'char', ch: 'y' }, ctx, NOW).action, { t: 'retry-job', target: JOB });
  assert.deepEqual(itemKeys(ui, ctx).map((k) => k.key), ['s', 'r', 'v']);
  assert.ok(menuEntries(ui, ctx).some((e) => e.cmd === 'retry-job' && e.key === 'r'));
  const off = reduceDash({ ...ui, writeActions: false }, { t: 'char', ch: 'r' }, ctx, NOW);
  assert.deepEqual([off.action, off.ui.confirm ?? null, off.ui.flash], [null, null, RETRY_WRITES_OFF]);
  const list = reduceDash({ ...ui, focus: 'list' }, { t: 'char', ch: 'r' }, ctx, NOW);
  assert.deepEqual([list.action, list.ui.confirm ?? null], [null, null]);
  const green = reduceDash({ ...ui, glTree: 'job:lint' }, { t: 'char', ch: 'r' }, ctx, NOW);
  assert.deepEqual([green.action, green.ui.confirm ?? null, green.ui.flash], [null, null, 'r: only a failed job can be retried (lint is success)']);
  const ship = retryCtx(true);
  ship.tree!.retry!['job:test:e2e 4/6'].target = { ...JOB, name: 'deploy:staging' };
  assert.match(reduceDash(ui, { t: 'char', ch: 'r' }, ship, NOW).ui.flash ?? '', /ships or gates a release/);
  // the Agents tab keeps r for reply / its old hint; space (the attention queue) never retries
  assert.equal(reduceDash({ ...ui, tab: 'agents' }, { t: 'char', ch: 'r' }, ctx, NOW).ui.confirm ?? null, null);
  assert.notEqual(reduceDash(ui, { t: 'char', ch: ' ' }, ctx, NOW).action?.t, 'retry-job');
});

test('only the dash reducer builds a retry: no other source file makes a retry-job action or posts jobs/:id/retry', () => {
  const src = new URL('../src/', import.meta.url).pathname;
  const walk = (d: string): string[] => readdirSync(d).flatMap((f: string) => { const p = d + f; return statSync(p).isDirectory() ? walk(p + '/') : [p]; });
  const hits = walk(src).filter((p) => p.endsWith('.ts')).filter((p) => /t: 'retry-job'/.test(readFileSync(p, 'utf8')) || /retryJob\(|retryPath\(/.test(readFileSync(p, 'utf8')));
  assert.deepEqual(hits.map((p) => p.slice(src.length)).sort(), ['dash/keys.ts', 'dash/retry-key.ts', 'dash/run.ts', 'gitlab/retry.ts']);
});
