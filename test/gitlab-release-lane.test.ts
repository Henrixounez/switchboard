import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MAX_MR_READS, FLIGHT_REFRESH_MS, IDLE_REFRESH_MS, buildReleaseLane, refreshReleaseLane, type ReleaseCache } from '../src/gitlab/release.ts';
import { parseJobs, type JobRun } from '../src/gitlab/parse.ts';
import { APP, APP_MASTER_AND_STAGING, APP_PROD, CAISSE, CAISSE_MASTER, CAISSE_STAGING, appRoutes, caisseRoutes, json, router } from './gitlab-release-fixtures.ts';

const NOW = Date.parse('2026-11-27T15:30:00Z');
const CAISSE_FULL = ['gitops:staging', 'gitops:production', 'commits', 'tags'];

// ---- refresh: what is read, how often ------------------------------------------------------------------------------

test('lokki-caisse refresh: 4 reads for the positions, then one lookup per commit the log cannot name', async () => {
  const r = router(caisseRoutes());
  const cache: ReleaseCache = {};
  const out = await refreshReleaseLane(CAISSE, r.deps, NOW, cache);
  const mr = ['f0caaff3', 'ae26bca3', 'dc3eff4e', 'f06b9dd4', 'bbd169b6', '7763ba57'].map((s) => 'mr:' + s);
  assert.deepEqual(out.reads, [...CAISSE_FULL, ...mr]);
  assert.deepEqual(r.calls.length, out.reads.length, 'the reads reported are the calls made');
  const d = out.data!;
  assert.equal(d.complete, true);
  assert.deepEqual(d.errors, []);
  assert.equal(d.masterSha, CAISSE_MASTER);
  assert.deepEqual(d.staging, { ref: 'd06534a8', sha: CAISSE_STAGING, tag: 'v1.107.0' }, 'gitops holds a short sha; the tag is the one on that commit');
  assert.deepEqual(d.production, { ref: 'v1.107.0', sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.deepEqual(d.notOnStaging!.map((c) => c.sha.slice(0, 8)), ['f0caaff3', 'ae26bca3', 'dc3eff4e', 'f06b9dd4', 'bbd169b6', '7763ba57']);
  assert.equal(d.notOnStaging![0].mrIid, 228);
  assert.equal(d.notOnStaging![1].mrIid, undefined);
  assert.match(d.notOnStaging![0].title, /^feat\(ci\): run the whole-tree specs/);
  assert.equal(d.candidate, null, 'production is already on the newest tag');
  assert.equal(cache[CAISSE], d);
  assert.equal(DEFAULT_MAX_MR_READS, 6);
  assert.ok(r.calls.every((a) => a[a.indexOf('-X') + 1] === 'GET'), 'GET only');
});

test('lokki-caisse: a tag above production is the candidate, with what it carries beyond production', async () => {
  const tags = json('release-tags-caisse.real.json');
  const next = JSON.parse(JSON.stringify(tags[0])); // values changed, never fields added
  next.name = 'v1.108.0';
  next.target = next.commit.id = CAISSE_MASTER;
  const r = router(caisseRoutes([[/lokki-caisse\/repository\/tags\?per_page=10$/, { body: [next, ...tags] }]]));
  const d = (await refreshReleaseLane(CAISSE, r.deps, NOW, {})).data!;
  assert.equal(d.candidate!.tag, 'v1.108.0');
  assert.equal(d.candidate!.sha, CAISSE_MASTER);
  assert.deepEqual(d.candidate!.notOnProduction!.map((c) => c.sha.slice(0, 8)), ['f0caaff3', 'ae26bca3', 'dc3eff4e', 'f06b9dd4', 'bbd169b6', '7763ba57']);
  assert.equal(d.staging!.tag, 'v1.107.0', 'staging is still the commit v1.107.0 was cut on; the new tag is ahead of it');
  // a preview tag or a lower one is never the candidate
  const low = JSON.parse(JSON.stringify(tags[0]));
  low.name = 'v1.9.0';
  const r2 = router(caisseRoutes([[/lokki-caisse\/repository\/tags\?per_page=10$/, { body: [{ ...low, name: 'preview-1' }, low, ...tags] }]]));
  assert.equal((await refreshReleaseLane(CAISSE, r2.deps, NOW, {})).data!.candidate, null);
});

test('LokkiApp refresh: 3 reads; production is exactly the parent of the 30th commit, so the list in hand is enough', async () => {
  const r = router(appRoutes());
  const out = await refreshReleaseLane(APP, r.deps, NOW, {});
  assert.deepEqual(out.reads, ['deployments:staging', 'deployments:production', 'commits']);
  const d = out.data!;
  assert.deepEqual(d.staging, { sha: APP_MASTER_AND_STAGING, ref: 'master', at: Date.parse('2026-11-27T14:59:01.648Z') });
  assert.deepEqual(d.production, { sha: APP_PROD, ref: 'v1.236.0', at: Date.parse('2026-11-27T08:37:42.869Z'), tag: 'v1.236.0' });
  assert.equal(d.masterSha, APP_MASTER_AND_STAGING);
  assert.deepEqual(d.notOnStaging, [], 'master is on staging');
  assert.equal(d.candidate!.tag, null);
  assert.equal(d.candidate!.sha, APP_MASTER_AND_STAGING);
  assert.equal(d.candidate!.notOnProduction!.length, 30, 'one entry per merge');
  assert.equal(d.candidate!.notOnProduction![0].mrIid, 9747, 'from the "See merge request" trailer: no call');
  assert.ok(d.candidate!.notOnProduction!.every((c) => c.mrIid !== undefined));
  assert.ok(!out.reads.includes('tags'), 'LokkiApp reads no tags: the deployment carries the ref');
});

/** LokkiApp with production deployed from the commit `behind` (values changed on the real deployment). */
const appWithProd = (sha: string, ref: string, over: Parameters<typeof appRoutes>[0] = []) => {
  const dep = json('release-deployments-lokkiapp-prod.real.json');
  Object.assign(dep[0], { sha, ref });
  return router(appRoutes([[/deployments\?environment=prod/, { body: dep }], ...over]));
};

test('LokkiApp production already on staging: nothing to release', async () => {
  const r = appWithProd(APP_MASTER_AND_STAGING, 'v1.237.0');
  const d = (await refreshReleaseLane(APP, r.deps, NOW, {})).data!;
  assert.equal(d.candidate, null);
  assert.deepEqual(d.notOnStaging, []);
});

test('production further back than 30 commits: one deeper page, still no compare', async () => {
  const deep = json('release-commits-lokkiapp-deep.real.json');
  const r = appWithProd(deep[45].id, 'v1.230.0');
  const out = await refreshReleaseLane(APP, r.deps, NOW, {});
  assert.deepEqual(out.reads, ['deployments:staging', 'deployments:production', 'commits', 'commits:deep']);
  assert.deepEqual(out.data!.candidate!.notOnProduction!.map((c) => c.sha), deep.slice(0, 45).map((c: any) => c.id));
});

test('production on a commit that is no merge of the line (not in any list): compare is the last resort, and folds the branches', async () => {
  const cmp = json('release-compare-lokkiapp.real.json');
  const branchCommit = cmp.commits.find((c: any) => c.parent_ids.length === 1);
  const r = appWithProd(branchCommit.id, 'v1.230.0');
  const out = await refreshReleaseLane(APP, r.deps, NOW, {});
  assert.deepEqual(out.reads, ['deployments:staging', 'deployments:production', 'commits', 'commits:deep', 'compare:' + branchCommit.id.slice(0, 8) + '..d714de48']);
  assert.equal(out.data!.candidate!.notOnProduction!.length, 30);
  assert.ok(r.paths().at(-1)!.startsWith('projects/lokki-app/LokkiApp/repository/compare?from=' + branchCommit.id + '&to=' + APP_MASTER_AND_STAGING));
  const bad = appWithProd(branchCommit.id, 'v1.230.0', [[/repository\/compare\?/, { body: { ...cmp, compare_timeout: true } }]]);
  const o2 = await refreshReleaseLane(APP, bad.deps, NOW, {});
  assert.equal(o2.data!.candidate!.notOnProduction, null, 'a timed-out comparison is unknown, not empty');
  assert.equal(buildReleaseLane({ project: APP, data: o2.data, now: NOW })!.candidate!.known, false);
});

test('cadence: 5 minutes idle, 1 minute while a chain is in flight, force overrides, nothing is read when fresh', async () => {
  const r = router(caisseRoutes());
  const cache: ReleaseCache = {};
  await refreshReleaseLane(CAISSE, r.deps, NOW, cache);
  const n = r.calls.length;
  const at = async (ms: number, o = {}) => refreshReleaseLane(CAISSE, r.deps, NOW + ms, cache, o);
  assert.equal((await at(FLIGHT_REFRESH_MS - 1, { inFlight: true })).skipped, 'fresh');
  assert.equal((await at(IDLE_REFRESH_MS - 1)).skipped, 'fresh');
  assert.equal(r.calls.length, n, 'fresh: not one call');
  const flight = await at(FLIGHT_REFRESH_MS, { inFlight: true });
  assert.equal(flight.skipped, null);
  assert.deepEqual(flight.reads, CAISSE_FULL, 'the merge-request lookups are cached by sha: only the 4 reads again');
  assert.equal((await at(FLIGHT_REFRESH_MS + 1000)).skipped, 'fresh', 'idle still waits 5 minutes after the flight refresh');
  assert.equal((await at(FLIGHT_REFRESH_MS + IDLE_REFRESH_MS)).skipped, null);
  assert.equal((await at(FLIGHT_REFRESH_MS + IDLE_REFRESH_MS + 5, { force: true })).skipped, null);
  assert.equal(cache[CAISSE].fetchedAt, NOW + FLIGHT_REFRESH_MS + IDLE_REFRESH_MS + 5);
});

test('unknown project: no lane, no read', async () => {
  const r = router(caisseRoutes());
  const out = await refreshReleaseLane('lokki-app/other', r.deps, NOW, {});
  assert.deepEqual({ reads: out.reads, data: out.data, skipped: out.skipped }, { reads: [], data: null, skipped: 'no-profile' });
  assert.equal(r.calls.length, 0);
  assert.equal(buildReleaseLane({ project: 'lokki-app/other', data: null, now: NOW }), null);
});

test('budget: the refresh stops at maxReads, says so, and the next tick carries on', async () => {
  const r = router(caisseRoutes());
  const cache: ReleaseCache = {};
  const a = await refreshReleaseLane(CAISSE, r.deps, NOW, cache, { maxReads: 2 });
  assert.deepEqual(a.reads, ['gitops:staging', 'gitops:production'], 'positions first');
  assert.equal(a.budgetHit, true);
  assert.equal(a.data!.complete, false);
  assert.equal(a.data!.staging!.sha, null, 'resolving a short sha would have cost a call');
  assert.equal(a.data!.notOnStaging, null);
  assert.equal(r.calls.length, 2);
  const b = await refreshReleaseLane(CAISSE, r.deps, NOW + 1000, cache);
  assert.equal(b.skipped, null, 'incomplete is never "fresh"');
  assert.equal(b.data!.complete, true);
  assert.equal(b.data!.notOnStaging!.length, 6);
  assert.equal(b.data!.staging!.sha, CAISSE_STAGING);
});

test('budget: a refresh cut short keeps the figures it already had', async () => {
  const r = router(caisseRoutes());
  const cache: ReleaseCache = {};
  const full = (await refreshReleaseLane(CAISSE, r.deps, NOW, cache)).data!;
  const before = JSON.parse(JSON.stringify(full));
  const cut = await refreshReleaseLane(CAISSE, r.deps, NOW + IDLE_REFRESH_MS, cache, { maxReads: 2 });
  assert.equal(cut.budgetHit, true);
  assert.equal(cut.data!.complete, false);
  assert.deepEqual(cut.data!.notOnStaging, before.notOnStaging);
  assert.equal(cut.data!.masterSha, before.masterSha);
  assert.equal(cut.data!.staging!.sha, CAISSE_STAGING, 'same gitops value: the resolved sha is kept');
});

test('budget: LokkiApp keeps what production is missing when the refresh is cut before the commits', async () => {
  const r = router(appRoutes());
  const cache: ReleaseCache = {};
  await refreshReleaseLane(APP, r.deps, NOW, cache);
  const cut = await refreshReleaseLane(APP, r.deps, NOW + IDLE_REFRESH_MS, cache, { maxReads: 2 });
  assert.equal(cut.data!.complete, false);
  assert.equal(cut.data!.candidate!.notOnProduction!.length, 30);
  assert.deepEqual(cut.data!.notOnStaging, []);
});

test('merge-request lookups are capped per refresh and carried over', async () => {
  const r = router(caisseRoutes());
  const cache: ReleaseCache = {};
  const a = await refreshReleaseLane(CAISSE, r.deps, NOW, cache, { maxMrReads: 2 });
  assert.deepEqual(a.reads.slice(4), ['mr:f0caaff3', 'mr:ae26bca3']);
  assert.equal(a.data!.complete, true, 'the cap is not the budget');
  const b = await refreshReleaseLane(CAISSE, r.deps, NOW + IDLE_REFRESH_MS, cache, { maxMrReads: 2 });
  assert.deepEqual(b.reads.slice(4), ['mr:dc3eff4e', 'mr:f06b9dd4'], 'the next refresh looks up the next two, not the same ones');
  assert.equal(b.data!.notOnStaging![0].mrIid, 228, 'kept from the first');
});

test('a 429 holds the project until Retry-After; no further read in that refresh', async () => {
  const r = router(appRoutes([[/deployments\?environment=staging/, { status: 429, body: { message: 'Retry later' }, headers: { 'retry-after': '120' } }]]));
  const cache: ReleaseCache = {};
  const a = await refreshReleaseLane(APP, r.deps, NOW, cache);
  assert.deepEqual(a.reads, ['deployments:staging'], 'stopped at the first refusal');
  assert.equal(a.data!.holdUntil, NOW + 120_000);
  assert.match(a.data!.errors[0], /^deployments:staging: rate-limited/);
  assert.equal((await refreshReleaseLane(APP, r.deps, NOW + 60_000, cache, { force: true })).skipped, 'held', 'even a forced refresh waits');
  assert.equal(r.calls.length, 1);
  const later = await refreshReleaseLane(APP, router(appRoutes()).deps, NOW + 121_000, cache);
  assert.equal(later.skipped, null);
  assert.equal(later.data!.holdUntil, null);
  assert.equal(later.data!.complete, true);
});

test('a failed read is reported and the previous figures stay', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(CAISSE, router(caisseRoutes()).deps, NOW, cache);
  const bad = router(caisseRoutes([[/repository\/commits\?ref_name/, { status: 500, body: { message: 'boom' } }]]));
  const out = await refreshReleaseLane(CAISSE, bad.deps, NOW + IDLE_REFRESH_MS, cache);
  assert.ok(out.data!.errors.some((e) => e.startsWith('commits: error')), out.data!.errors.join('|'));
  assert.equal(out.data!.masterSha, CAISSE_MASTER);
  assert.equal(out.data!.notOnStaging!.length, 6);
  assert.equal(out.data!.notOnStaging![0].mrIid, 228);
  assert.equal(out.data!.staging!.sha, CAISSE_STAGING);
  assert.deepEqual(out.reads, CAISSE_FULL, 'no deeper page or compare while the commit list itself failed');
  // an unreadable gitops file leaves that side as it was, and says so
  const noFile = router(caisseRoutes([[/values-production\.yaml/, { status: 404, body: { message: '404 File Not Found' } }]]));
  const o2 = await refreshReleaseLane(CAISSE, noFile.deps, NOW + 2 * IDLE_REFRESH_MS, cache);
  assert.equal(o2.data!.production!.tag, 'v1.107.0');
  assert.match(o2.data!.errors[0], /^gitops:production: not-found/);
});

test('a project with no deployment yet: unknown staging, no lists, no crash', async () => {
  const r = router(appRoutes([[/deployments\?environment=staging/, { body: [] }]]));
  const d = (await refreshReleaseLane(APP, r.deps, NOW, {})).data!;
  assert.equal(d.staging, null);
  assert.equal(d.notOnStaging, null);
  assert.equal(d.candidate, null);
  const lane = buildReleaseLane({ project: APP, data: d, now: NOW })!;
  assert.deepEqual({ sha: lane.staging.sha, known: lane.notOnStagingKnown, list: lane.notOnStaging }, { sha: null, known: false, list: [] });
});

// ---- the lane model -----------------------------------------------------------------------------------------------

const masterJobsRaw = (): any => json('release-jobs-master-caisse.real.json');
const tagJobsRaw = (): any => json('release-jobs-tag-caisse.real.json');
const setJob = (raw: any, name: string, patch: Record<string, unknown>) => {
  const j = raw.jobs.find((x: any) => x.name === name);
  assert.ok(j, 'no job ' + name);
  Object.assign(j, patch); // values changed, never fields added
};
const pipe = (raw: any, status = raw.pipeline.status) => ({ status, jobs: parseJobs(raw.jobs) });
const runs = (name: string, secs: number, n = 5): JobRun[] => Array.from({ length: n }, (_, i) => ({ name, duration: secs, pipelineId: i }));
const iso = (ms: number) => new Date(ms).toISOString();

test('lane, lokki-caisse healthy: master blocked on approve:staging is not "in flight"', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(CAISSE, router(caisseRoutes()).deps, NOW, cache);
  const raw = masterJobsRaw();
  const lane = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], master: pipe(raw), masterSha: raw.pipeline.sha, tag: pipe(tagJobsRaw()), now: NOW })!;
  assert.equal(raw.pipeline.status, 'manual', 'the real pipeline: blocked on the gate');
  assert.deepEqual(lane.master, { sha: CAISSE_MASTER, pipelineStatus: 'manual', gate: { job: 'approve:staging', status: 'manual' } });
  assert.deepEqual(lane.staging, { sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.deepEqual(lane.production, { sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.equal(lane.notOnStaging.length, 6);
  assert.equal(lane.notOnStagingKnown, true);
  assert.equal(lane.candidate, null);
  assert.deepEqual(lane.chainInFlight, []);
  assert.equal(lane.stale, false);
  assert.equal(lane.complete, true);
  assert.equal(lane.fetchedAt, NOW);
});

test('lane, lokki-caisse approved: the staging chain is what is running or waiting, with ETA from the job history', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(CAISSE, router(caisseRoutes()).deps, NOW, cache);
  const raw = masterJobsRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'version:staging', { status: 'success' });
  setJob(raw, 'build:windows:staging', { status: 'running', started_at: iso(NOW - 40_000), finished_at: null, duration: null });
  setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 200_000), finished_at: null, duration: null });
  const history = [...runs('build:windows:staging', 100), ...runs('build:macos:staging', 150), ...runs('deploy:staging', 30), ...runs('build:ios:staging', 80, 4)];
  const lane = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], master: pipe(raw, 'running'), masterSha: raw.pipeline.sha, jobHistory: history, now: NOW })!;
  assert.deepEqual(lane.master.gate, { job: 'approve:staging', status: 'success' });
  const names = lane.chainInFlight.map((j) => j.job);
  assert.deepEqual(names, ['build:macos:staging', 'build:windows:staging', 'release', 'publish:updates:staging', 'verify:staging', 'deploy:staging', 'build:ios:staging', 'build:android:staging'], 'running by start time, then the waiting ones');
  assert.ok(!names.includes('approve:staging'), 'the gate is not part of its own chain');
  assert.ok(!names.includes('version:staging'), 'done');
  assert.ok(!names.includes('build:ios:preview'), 'a manual job nobody played');
  assert.ok(!names.some((n) => n.startsWith('notify:')), 'allowed-to-fail notifications that wait for a failure');
  assert.ok(!names.includes('smoke:staging') && !names.includes('release-note:staging'), 'allowed to fail and not started');
  const by = (n: string) => lane.chainInFlight.find((j) => j.job === n)!;
  assert.deepEqual(by('build:windows:staging'), { pipeline: 'master', job: 'build:windows:staging', status: 'running', startedAt: NOW - 40_000, elapsed: 40, median: 100, etaSecs: 60, webUrl: by('build:windows:staging').webUrl });
  assert.equal(by('build:macos:staging').etaSecs, 0, 'overrunning its median: 0, never negative');
  assert.deepEqual([by('deploy:staging').status, by('deploy:staging').etaSecs, by('deploy:staging').elapsed], ['created', 30, null], 'waiting: the whole median');
  assert.equal(by('build:ios:staging').median, null, 'four runs are not enough for a median');
  assert.equal(by('build:ios:staging').etaSecs, null);
  assert.equal(lane.chainInFlight[0].job, 'build:macos:staging', 'oldest start first');
});

test('lane: a failed job in the chain stays visible with its duration; allowed failures, retried attempts and a dead pipeline\'s waiting jobs do not', async () => {
  const raw = masterJobsRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'build:android:staging', { status: 'failed', allow_failure: false, started_at: iso(NOW - 300_000), finished_at: iso(NOW - 60_000), duration: 240 });
  setJob(raw, 'build:windows:staging', { status: 'failed', allow_failure: true });
  const retriedAttempt = { ...raw.jobs.find((j: any) => j.name === 'build:macos:staging'), status: 'failed', allow_failure: false, retried: true };
  raw.jobs.push(retriedAttempt);
  setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 10_000) });
  const lane = buildReleaseLane({ project: CAISSE, data: null, master: pipe(raw, 'failed'), now: NOW })!;
  const by = (n: string) => lane.chainInFlight.filter((j) => j.job === n);
  assert.equal(by('build:android:staging').length, 1);
  assert.deepEqual([by('build:android:staging')[0].status, by('build:android:staging')[0].duration, by('build:android:staging')[0].etaSecs], ['failed', 240, null]);
  assert.equal(by('build:windows:staging').length, 0, 'allowed to fail');
  assert.deepEqual(by('build:macos:staging').map((j) => j.status), ['running'], 'the retried attempt is superseded');
  assert.ok(lane.chainInFlight.every((j) => j.status === 'failed' || j.status === 'running'), 'created jobs of a finished pipeline will never run');
});

test('lane, lokki-caisse tag pipeline: approve:production gates the production chain', async () => {
  const cache: ReleaseCache = {};
  const tags = json('release-tags-caisse.real.json');
  const next = JSON.parse(JSON.stringify(tags[0]));
  next.name = 'v1.108.0';
  next.target = next.commit.id = CAISSE_MASTER;
  await refreshReleaseLane(CAISSE, router(caisseRoutes([[/repository\/tags\?per_page=10$/, { body: [next, ...tags] }]])).deps, NOW, cache);
  const tag = tagJobsRaw();
  for (const j of tag.jobs) Object.assign(j, { status: 'created', started_at: null, finished_at: null, duration: null });
  setJob(tag, 'approve:production', { status: 'manual' });
  const blocked = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], tag: pipe(tag, 'manual'), now: NOW })!;
  assert.equal(blocked.candidate!.tag, 'v1.108.0');
  assert.deepEqual(blocked.candidate!.gate, { job: 'approve:production', status: 'manual' });
  assert.equal(blocked.candidate!.known, true);
  assert.equal(blocked.candidate!.notOnProduction.length, 6);
  assert.deepEqual(blocked.chainInFlight, []);
  setJob(tag, 'approve:production', { status: 'success' });
  setJob(tag, 'deploy:production', { status: 'running', started_at: iso(NOW - 5_000) });
  const go = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], tag: pipe(tag, 'running'), jobHistory: runs('deploy:production', 90), now: NOW })!;
  const dep = go.chainInFlight.find((j) => j.job === 'deploy:production')!;
  assert.deepEqual([dep.pipeline, dep.status, dep.elapsed, dep.etaSecs], ['tag', 'running', 5, 85]);
  assert.ok(go.chainInFlight.every((j) => j.pipeline === 'tag'));
  assert.deepEqual(go.candidate!.gate, { job: 'approve:production', status: 'success' });
  // the finished tag pipeline of the real v1.107.0 release: nothing left
  const done = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], tag: pipe(tagJobsRaw()), now: NOW })!;
  assert.deepEqual(done.chainInFlight, []);
});

test('lane, LokkiApp: release is the manual gate on master; staging deploys run without one', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(APP, router(appRoutes()).deps, NOW, cache);
  const raw = masterJobsRaw();
  raw.jobs = raw.jobs.filter((j: any) => ['release', 'verify:staging', 'deploy:staging', 'approve:staging'].includes(j.name));
  setJob(raw, 'release', { status: 'manual' });
  setJob(raw, 'approve:staging', { name: 'noise', status: 'manual' });
  setJob(raw, 'deploy:staging', { name: 'deploy:api:staging', status: 'running', started_at: iso(NOW - 20_000) });
  setJob(raw, 'verify:staging', { name: 'deploy:frontend:staging', status: 'created' });
  const lane = buildReleaseLane({ project: APP, data: cache[APP], master: pipe(raw, 'running'), masterSha: APP_MASTER_AND_STAGING, now: NOW })!;
  assert.deepEqual(lane.master.gate, { job: 'release', status: 'manual' });
  assert.deepEqual(lane.candidate!.gate, { job: 'release', status: 'manual' });
  assert.deepEqual(lane.chainInFlight.map((j) => [j.pipeline, j.job, j.status]), [['master', 'deploy:api:staging', 'running'], ['master', 'deploy:frontend:staging', 'created']]);
  assert.equal(lane.production.tag, 'v1.236.0');
  assert.equal(lane.candidate!.notOnProduction.length, 30);
  // the tag pipeline that follows the release has no gate: what runs there is in flight
  const tag = masterJobsRaw();
  tag.jobs = tag.jobs.filter((j: any) => j.name === 'verify:staging' || j.name === 'deploy:staging');
  setJob(tag, 'deploy:staging', { name: 'deploy:api:prod', status: 'running', started_at: iso(NOW - 30_000) });
  setJob(tag, 'verify:staging', { name: 'deploy:frontend:prod', status: 'created' });
  const after = buildReleaseLane({ project: APP, data: cache[APP], tag: pipe(tag, 'running'), now: NOW })!;
  assert.deepEqual(after.chainInFlight.map((j) => [j.pipeline, j.job, j.status]), [['tag', 'deploy:api:prod', 'running'], ['tag', 'deploy:frontend:prod', 'created']]);
  assert.equal(lane.stale, false);
});

test('lane: the branch moved since the lists were worked out: stale; no data yet: an empty lane, not a crash', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(APP, router(appRoutes()).deps, NOW, cache);
  const moved = buildReleaseLane({ project: APP, data: cache[APP], masterSha: 'f'.repeat(40), now: NOW })!;
  assert.equal(moved.stale, true);
  assert.equal(moved.master.sha, 'f'.repeat(40), 'the live sha wins');
  const empty = buildReleaseLane({ project: APP, data: null, now: NOW })!;
  assert.deepEqual(
    { stale: empty.stale, fetchedAt: empty.fetchedAt, complete: empty.complete, master: empty.master, staging: empty.staging, production: empty.production, notOnStaging: empty.notOnStaging, known: empty.notOnStagingKnown, candidate: empty.candidate, chain: empty.chainInFlight },
    { stale: false, fetchedAt: null, complete: false, master: { sha: null, pipelineStatus: null, gate: null }, staging: { sha: null }, production: { sha: null }, notOnStaging: [], known: false, candidate: null, chain: [] },
  );
});

test('lane: the model is plain JSON (it can be cached or sent)', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(CAISSE, router(caisseRoutes()).deps, NOW, cache);
  assert.deepEqual(JSON.parse(JSON.stringify(cache)), cache);
  const lane = buildReleaseLane({ project: CAISSE, data: cache[CAISSE], now: NOW });
  assert.deepEqual(JSON.parse(JSON.stringify(lane)), lane);
});

// ---- a finished release chain: the old attempts that were retried green are not failures ----------------------------

/** The real LokkiApp tag pipeline of v1.236.0 (#12765): 65 jobs listed with include_retried, 13 of them failed attempts that a retry later turned green. */
const tagApp = () => json('release-tag-pipeline-jobs-app.real.json');
const FINISHED = Date.parse('2026-11-27T08:47:29Z');

test('lane, LokkiApp v1.236.0 (real #12765): 13 failed attempts were retried green: not in flight, not red, whatever the clock or the refs', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(APP, router(appRoutes()).deps, NOW, cache);
  const raw = tagApp();
  assert.equal(raw.jobs.filter((j: any) => j.status === 'failed').length, 13, 'the real list: 13 failed attempts');
  assert.ok(raw.jobs.some((j: any) => j.status === 'failed' && j.name === 'deploy:api:prod') && raw.jobs.some((j: any) => j.status === 'success' && j.name === 'deploy:api:prod'));
  const jobs = parseJobs(raw.jobs);
  assert.ok(jobs.every((j) => !j.retried), 'REST gives no retried flag: only the ids tell the attempts apart');
  for (const at of [FINISHED + 60_000, NOW]) {
    for (const refs of [{}, { ref: raw.pipeline.ref, sha: raw.pipeline.sha }]) {
      const lane = buildReleaseLane({ project: APP, data: cache[APP], tag: { status: 'success', jobs, ...refs }, now: at })!;
      assert.deepEqual(lane.chainInFlight, []);
      assert.equal(lane.failedRelease ?? null, null);
    }
  }
  assert.equal(cache[APP].production?.tag, 'v1.236.0', 'production is on that tag');
});

test('lane: a latest attempt that failed - in flight while fresh, a failed release after 30 min, nothing once the tag is deployed', async () => {
  const cache: ReleaseCache = {};
  await refreshReleaseLane(APP, router(appRoutes()).deps, NOW, cache);
  const raw = tagApp();
  // the retry of deploy:api:prod failed too: its newest attempt (highest id) is red
  const newest = raw.jobs.find((j: any) => j.id === 18422304802);
  Object.assign(newest, { status: 'failed', finished_at: '2026-11-27T08:38:00.000Z', duration: 45 });
  Object.assign(raw.pipeline, { status: 'failed' });
  const jobs = parseJobs(raw.jobs);
  const at = Date.parse('2026-11-27T08:38:00Z');
  const next = { ref: 'v1.237.0', sha: 'e'.repeat(40) };
  const fresh = buildReleaseLane({ project: APP, data: cache[APP], tag: { status: 'failed', jobs, ...next }, now: at + 5 * 60_000 })!;
  assert.deepEqual(fresh.chainInFlight.map((j) => [j.job, j.status]), [['deploy:api:prod', 'failed']], 'one job: the older attempts do not count');
  assert.equal(fresh.failedRelease ?? null, null);
  const old = buildReleaseLane({ project: APP, data: cache[APP], tag: { status: 'failed', jobs, ...next }, now: NOW })!;
  assert.deepEqual(old.chainInFlight, [], 'finished long ago: not in flight');
  assert.deepEqual(old.failedRelease, { pipeline: 'tag', version: 'v1.237.0', jobs: ['deploy:api:prod'], at: at });
  const deployed = buildReleaseLane({ project: APP, data: cache[APP], tag: { status: 'failed', jobs, ref: 'v1.236.0', sha: raw.pipeline.sha }, now: NOW })!;
  assert.deepEqual(deployed.chainInFlight, [], 'production already runs v1.236.0');
  assert.equal(deployed.failedRelease ?? null, null);
  const byTag = buildReleaseLane({ project: APP, data: cache[APP], tag: { status: 'failed', jobs, ref: 'v1.236.0', sha: next.sha }, now: at + 60_000 })!;
  assert.deepEqual(byTag.chainInFlight, [], 'the tag alone is enough');
});
