import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import {
  gitlabDir, mergeReport, setFocus, writeFleetCache, writeHistory, writeJobs, writeMasterHistory, writeNeeds, writeThreads, writeTrace, writeTraceLog,
  jobsFile, needsFile, reportFile, traceFile, traceLogFile, historyFile, threadsFile,
} from '../src/gitlab/cache.ts';
import type { FleetCache } from '../src/gitlab/cache.ts';
import { patchBeyond, updateMerged } from '../src/gitlab/lot3-cache.ts';
import { writeReleaseState } from '../src/gitlab/release-watch.ts';
import type { PipeSnap } from '../src/gitlab/release-watch.ts';
import { PRUNE_MAX_AGE_MS, pruneGitlabCache } from '../src/gitlab/prune.ts';
import type { Job, Mr, Pipeline } from '../src/gitlab/types.ts';
import { watchLoop } from '../src/notify/watch.ts';
import { cleanup, tempDir } from './helpers.ts';

const DAY = 86_400_000;
const NOW = 1_796_800_000_000;
const OLD = NOW - 20 * DAY;
const RECENT = NOW - 2 * DAY;

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-prune-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
});
afterEach(() => {
  mock.restoreAll();
  cleanup(dir);
});

const job = (id: number, name = 'test:unit'): Job => ({ id, name, stage: 'test', status: 'failed', startedAt: null, finishedAt: null, queuedDuration: null, duration: 10, retried: false, allowFailure: false, manual: false, failureReason: 'script_failure', webUrl: null });
const pipeline = (id: number, jobIds: number[] = [], downstream: number[] = []): Pipeline => ({
  id, iid: id % 1000, status: 'failed', sha: 'a'.repeat(40), createdAt: NOW - DAY, startedAt: null, finishedAt: null, duration: null, queuedDuration: null,
  stages: [{ name: 'test', status: 'failed', jobs: jobIds.map((j) => job(j)) }],
  downstream: downstream.map((d) => ({ iid: d % 1000, status: 'failed', projectPath: 'g/p', id: d })),
});
const mr = (iid: number, p: Pipeline | null): Mr => ({
  key: 'g/p!' + iid, iid, projectPath: 'g/p', title: 't', webUrl: 'https://gitlab.example/g/p/-/merge_requests/' + iid, draft: false, sourceBranch: 'b' + iid, targetBranch: 'master', diffHeadSha: 'a'.repeat(40),
  mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: false, approvedBy: [], approvalsRequired: 1, approvalsLeft: 1,
  discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - DAY, reviewers: [], labels: [], pipeline: p,
});
const fleetCache = (mrs: Mr[], fetchedAt = NOW - 1000): FleetCache => ({
  fetchedAt, status: 'ok', fleet: { username: 'me', fetchedAt, mrs }, attemptedAt: fetchedAt, nextAt: fetchedAt + 30_000, holdUntil: null, consecutiveErrors: 0,
});
const age = (path: string, mtime: number) => utimesSync(path, mtime / 1000, mtime / 1000);
const exists = (p: string) => existsSync(p);

/** One old file per cache kind, for pipeline / job id n. */
function seedPipeline(n: number, when = OLD): void {
  writeJobs({ fetchedAt: when, pipelineId: n, jobs: [] });
  writeNeeds({ fetchedAt: when, pipelineId: n, pipelineIid: null, stages: [], jobs: [] });
  mergeReport(n, { total: 1, failed: 0, errors: 0, suites: [], failedCases: [] }, when);
  for (const f of [jobsFile(n), needsFile(n), reportFile(n)]) age(f, when);
}
function seedJob(n: number, when = OLD): void {
  writeTrace({ fetchedAt: when, jobId: n, status: 'failed', tail: { text: 'x' } as any });
  writeTraceLog(n, 'log');
  for (const f of [traceFile(n), traceLogFile(n)]) age(f, when);
}
function seedMrDir(key: string, when = OLD): string {
  writeHistory(key, { fetchedAt: when, headPipelineId: null, pipelines: [] });
  writeThreads(key, { fetchedAt: when, unresolved: 0, threads: [] });
  age(historyFile(key), when);
  age(threadsFile(key), when);
  const dir = join(gitlabDir(), 'mr', key.replace(/[^A-Za-z0-9._-]+/g, '_'));
  age(dir, when);
  return dir;
}
const pipelineFiles = (n: number) => [jobsFile(n), needsFile(n), reportFile(n)];
const jobFiles = (n: number) => [traceFile(n), traceLogFile(n)];

test('only a file older than 14 days that nothing references goes; every other file stays', () => {
  writeFleetCache(fleetCache([mr(1, pipeline(5_000_001, [9_000_001]))]));
  seedPipeline(1_000_001); // old, unreferenced: goes
  seedJob(2_000_001);
  seedPipeline(1_000_002, RECENT); // recent, unreferenced: stays
  seedJob(2_000_002, RECENT);
  seedPipeline(5_000_001); // old but the fleet's head pipeline: stays
  seedJob(9_000_001); // old but a job of that pipeline: stays
  const gone = seedMrDir('g/p!100');
  const recentMr = seedMrDir('g/p!101', RECENT);
  const liveMr = seedMrDir('g/p!1'); // old, but its MR is in the fleet
  // names that are not <id>.json: never attributed, never removed
  const odd = [join(gitlabDir(), 'jobs', 'notes.txt'), join(gitlabDir(), 'needs', '12abc.json'), join(gitlabDir(), 'reports', '123.json.4242.tmp'), join(gitlabDir(), 'trace', '77.txt'), join(gitlabDir(), 'jobs', 'x_1.json')];
  for (const f of odd) { writeFileSync(f, 'keep me'); age(f, OLD); }
  mkdirSync(join(gitlabDir(), 'jobs', '555.json'), { recursive: true }); // a directory with a pipeline's name
  age(join(gitlabDir(), 'jobs', '555.json'), OLD);
  const strange = seedMrDir('g/p!102');
  writeFileSync(join(strange, 'notes.md'), 'x'); // a file cache.ts does not write: the whole directory stays
  age(join(strange, 'notes.md'), OLD);
  age(strange, OLD);
  const partlyRecent = seedMrDir('g/p!103'); // old directory, but one of its files was written two days ago
  age(threadsFile('g/p!103'), RECENT);
  const wrongName = join(gitlabDir(), 'mr', 'not-an-mr-dir');
  mkdirSync(wrongName, { recursive: true });
  writeFileSync(join(wrongName, 'pipelines.json'), '{}');
  age(join(wrongName, 'pipelines.json'), OLD);
  age(wrongName, OLD);
  age(gone, OLD);

  const r = pruneGitlabCache(NOW);
  assert.equal(r.skipped, null);
  for (const f of [...pipelineFiles(1_000_001), ...jobFiles(2_000_001)]) assert.equal(exists(f), false, f + ' goes');
  assert.equal(exists(gone), false, 'the old MR directory goes');
  for (const f of [...pipelineFiles(1_000_002), ...jobFiles(2_000_002), ...pipelineFiles(5_000_001), ...jobFiles(9_000_001), ...odd, join(gitlabDir(), 'jobs', '555.json'), recentMr, liveMr, strange, partlyRecent, wrongName]) assert.equal(exists(f), true, f + ' stays');
  assert.equal(r.dirs.jobs.removed, 1);
  assert.equal(r.dirs.jobs.kept, 5, 'the recent one, the head pipeline, notes.txt, x_1.json and the directory named 555.json');
  assert.equal(r.dirs.trace.removed, 2);
  assert.equal(r.dirs.needs.removed, 1);
  assert.equal(r.dirs.reports.removed, 1);
  assert.equal(r.dirs.mr.removed, 1);
  assert.ok(r.dirs.trace.bytes > 0 && r.dirs.jobs.bytes > 0);
  assert.equal(PRUNE_MAX_AGE_MS, 14 * DAY);
});

test('each kind of reference keeps an old file: the fleet, a child pipeline, a pipeline history, the master history, the beyond reads, the focus, the merged ledger', () => {
  const child = 5_100_001;
  const head = pipeline(5_000_001, [9_000_001], [child]);
  writeFleetCache(fleetCache([mr(7, head)]));
  const mrDirs = ['g/p!7', 'g/p!8', 'g/p!9'].map((k) => seedMrDir(k));
  writeHistory('g/p!7', { fetchedAt: NOW, headPipelineId: 5_000_001, pipelines: [{ id: 5_000_001, iid: 1, status: 'failed', sha: 'a'.repeat(40), ref: 'refs/merge-requests/7/head', createdAt: NOW, webUrl: 'https://x/1' }, { id: 5_200_001, iid: 2, status: 'failed', sha: 'b'.repeat(40), ref: 'refs/merge-requests/7/head', createdAt: NOW, webUrl: 'https://x/2' }] });
  writeMasterHistory('g/p', { fetchedAt: NOW, pipelineIds: [5_300_001] });
  patchBeyond('g/p', {
    master: { fetchedAt: NOW, ref: 'master', pipelines: [{ id: 5_400_001, iid: 1, status: 'failed', sha: 'c'.repeat(40), ref: 'master', createdAt: NOW, webUrl: 'https://x/3' }] },
    trainLeft: [{ carId: 1, iid: 3, title: 't', user: 'u', target: 'master', at: NOW, lastPipeline: 'failed', pipelineId: 5_500_001, failedJob: { name: 'j', id: 9_500_001, url: null } }],
  });
  setFocus({ jobId: 9_600_001, projectPath: 'g/p' }, NOW);
  const snap = (id: number, jobId: number): PipeSnap => ({ id, iid: 1, status: 'success', sha: 'd'.repeat(40), ref: 'master', webUrl: 'https://x/' + id, createdAt: NOW, listedAt: NOW, jobs: [job(jobId)], jobsAt: NOW, jobsStatus: 'success' });
  writeReleaseState({ lanes: {}, watch: { 'g/p': { master: snap(5_700_001, 9_700_001), tag: snap(5_800_001, 9_800_001), runs: [{ id: 5_900_001, iid: 2, sha: 'e'.repeat(40), status: 'success', createdAt: NOW, ciSecs: 60, jobs: [] }], announced: { 'deployed:5000002': NOW, 'failed:9000002': NOW } } } });
  updateMerged((m) => { m['g/p!8'] = { iid: 8, projectPath: 'g/p', sourceBranch: 'b', targetBranch: 'master', title: 't', url: 'u', mergedAt: NOW, seenAt: NOW, confirmed: false, checks: 0 }; });

  for (const p of [5_000_001, child, 5_200_001, 5_300_001, 5_400_001, 5_500_001, 5_700_001, 5_800_001, 5_900_001, 5_000_002, 1_111_111]) seedPipeline(p);
  for (const j of [9_000_001, 9_100_001, 9_500_001, 9_600_001, 9_700_001, 9_800_001, 9_000_002, 2_222_222]) seedJob(j);
  writeJobs({ fetchedAt: NOW, pipelineId: child, jobs: [job(9_100_001)] }); // the child's own job: its log stays too
  age(jobsFile(child), OLD);
  age(historyFile('g/p!7'), OLD);
  for (const d of mrDirs) age(d, OLD);

  pruneGitlabCache(NOW);
  for (const p of [5_000_001, child, 5_200_001, 5_300_001, 5_400_001, 5_500_001, 5_700_001, 5_800_001, 5_900_001, 5_000_002]) for (const f of pipelineFiles(p)) assert.equal(exists(f), true, f + ' is referenced');
  assert.equal(exists(reportFile(5_200_001)), true, 'the report of an earlier pipeline of an MR still in the fleet is kept: it is written before anyone retries');
  for (const j of [9_000_001, 9_100_001, 9_500_001, 9_600_001, 9_700_001, 9_800_001, 9_000_002]) for (const f of jobFiles(j)) assert.equal(exists(f), true, f + ' is referenced');
  for (const f of [...pipelineFiles(1_111_111), ...jobFiles(2_222_222)]) assert.equal(exists(f), false, f + ' is not');
  assert.deepEqual(mrDirs.map(exists), [true, true, false], 'MRs in the fleet or the merged ledger keep their directory');
});

test('dry run deletes nothing and says what would go', () => {
  writeFleetCache(fleetCache([]));
  seedPipeline(1_000_001);
  seedJob(2_000_001);
  const mrDir = seedMrDir('g/p!100');
  const before = readdirSync(gitlabDir(), { recursive: true }).sort();
  const r = pruneGitlabCache(NOW, { dryRun: true });
  assert.deepEqual(readdirSync(gitlabDir(), { recursive: true }).sort(), before);
  assert.equal(exists(mrDir), true);
  assert.equal(r.dryRun, true);
  assert.deepEqual([r.dirs.jobs.removed, r.dirs.needs.removed, r.dirs.reports.removed, r.dirs.trace.removed, r.dirs.mr.removed], [1, 1, 1, 2, 1]);
  assert.deepEqual(r.dirs.trace.would?.sort(), ['2000001.json', '2000001.log']);
  assert.deepEqual(r.dirs.mr.would, ['g_p_100/']);
  assert.ok(r.dirs.reports.bytes > 0);
  const real = pruneGitlabCache(NOW);
  assert.deepEqual(real.dirs.trace, { removed: 2, kept: 0, bytes: r.dirs.trace.bytes }, 'the same answer when it deletes, without the list');
});

test('a directory that cannot be read, or is not a directory, never throws', () => {
  writeFleetCache(fleetCache([]));
  seedPipeline(1_000_001);
  seedMrDir('g/p!100');
  // trace is a plain file where a directory is expected; the others stay readable
  writeFileSync(join(gitlabDir(), 'trace'), 'not a directory');
  const needs = join(gitlabDir(), 'needs');
  chmodSync(needs, 0o000);
  try {
    const r = pruneGitlabCache(NOW);
    assert.equal(r.skipped, null);
    assert.equal(r.dirs.trace.removed, 0);
    assert.equal(exists(jobsFile(1_000_001)), false, 'the readable directories are still pruned');
  } finally {
    chmodSync(needs, 0o755);
  }
  // no gitlab directory at all
  cleanup(gitlabDir());
  assert.doesNotThrow(() => pruneGitlabCache(NOW));
});

test('a file that cannot be removed is skipped and counted as kept', () => {
  writeFleetCache(fleetCache([]));
  seedPipeline(1_000_001);
  seedPipeline(1_000_002);
  const jobs = join(gitlabDir(), 'jobs');
  chmodSync(jobs, 0o555); // unlink needs write permission on the directory
  try {
    const r = pruneGitlabCache(NOW);
    assert.equal(exists(jobsFile(1_000_001)), true);
    assert.equal(r.dirs.jobs.removed, 0);
    assert.equal(r.dirs.jobs.kept, 2);
    assert.equal(r.dirs.needs.removed, 2, 'the other directories go on');
  } finally {
    chmodSync(jobs, 0o755);
  }
});

test('when the references cannot be trusted nothing is removed: no fleet cache, a stale one, an unreadable one', () => {
  seedPipeline(1_000_001);
  seedJob(2_000_001);
  const all = () => [...pipelineFiles(1_000_001), ...jobFiles(2_000_001)].every(exists);
  assert.equal(pruneGitlabCache(NOW).skipped, 'no fleet cache');
  assert.equal(all(), true);
  writeFleetCache(fleetCache([], NOW - 8 * DAY));
  assert.equal(pruneGitlabCache(NOW).skipped, 'fleet cache is stale');
  assert.equal(all(), true);
  writeFileSync(join(gitlabDir(), 'fleet.json'), '{ not json');
  assert.equal(pruneGitlabCache(NOW).skipped, 'no fleet cache');
  assert.equal(all(), true);
  writeFleetCache({ ...fleetCache([]), fleet: null }); // the poller never read a fleet
  assert.equal(pruneGitlabCache(NOW).skipped, 'no fleet cache');
  assert.equal(all(), true);
  writeFleetCache(fleetCache([], NOW - 6 * DAY));
  assert.equal(pruneGitlabCache(NOW).skipped, null);
  assert.equal(all(), false);
});

/* ---------- the watcher ---------- */

const adapter = { listTabs: async () => [] } as any;
const idle = { idleExit: false, intervalMs: 2, maxIterations: 8 };
const pollerStub = (onTick: () => Promise<void>) => ({ tick: async () => { await onTick(); return []; }, wantsAlive: () => false }) as any;

test('the watcher prunes once after the poller first tick, not before, and not again within the hour', async () => {
  const seen: string[] = [];
  const gitlab = pollerStub(async () => { seen.push('tick-start'); await new Promise((r) => setTimeout(r, 15)); seen.push('tick-end'); });
  await watchLoop({ adapter, backend: null, gitlab, prune: () => { seen.push('prune'); } }, { ...idle, maxIterations: 12 });
  assert.deepEqual(seen.filter((s) => s === 'tick-end' || s === 'prune').slice(0, 2), ['tick-end', 'prune'], 'after the first tick finished');
  assert.equal(seen.filter((s) => s === 'prune').length, 1, 'once, though the loop went round many times');
});

test('the watcher prunes again an hour later, and a prune that throws never stops it', async () => {
  const realNow = Date.now;
  let skew = 0;
  mock.method(Date, 'now', () => realNow() + skew);
  let calls = 0;
  let iterations = 0;
  const counting = { listTabs: async () => { iterations++; if (iterations === 3) skew += 3_600_000; if (iterations === 6) skew += 3_599_000; return []; } } as any;
  await watchLoop({ adapter: counting, backend: null, prune: () => { calls++; throw new Error('boom'); } }, { idleExit: false, intervalMs: 1, maxIterations: 8 });
  assert.equal(iterations, 8, 'every iteration ran');
  assert.equal(calls, 2, 'at the start, then after an hour (the second jump is under an hour from it)');
});

test('without a poller and without a prune dep the watcher prunes nothing; with a poller the real prune runs on the state dir', async () => {
  writeFleetCache(fleetCache([], Date.now() - 1000));
  seedPipeline(1_000_001, Date.now() - 20 * DAY);
  await watchLoop({ adapter, backend: null }, { ...idle, maxIterations: 3 });
  assert.equal(exists(jobsFile(1_000_001)), true, 'no poller: no prune');
  await watchLoop({ adapter, backend: null, gitlab: pollerStub(async () => {}) }, { ...idle, maxIterations: 5 });
  assert.equal(exists(jobsFile(1_000_001)), false, 'poller: the default prune ran after its first tick');
});
