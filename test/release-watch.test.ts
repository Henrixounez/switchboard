import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chainEvents, readReleaseState, releaseBusy, releaseTick, RELEASE_READS_PER_PROJECT, RELEASE_READS_PER_TICK, versionOf, writeReleaseState, type PipeSnap } from '../src/gitlab/release-watch.ts';
import { releaseProfile } from '../src/gitlab/release.ts';
import { parseJobs } from '../src/gitlab/parse.ts';
import { appendFleetEvents, readFleetEvents } from '../src/gitlab/cache.ts';
import { processLot3Alerts } from '../src/gitlab/lot3-alerts.ts';
import { resolveConfig, type Config } from '../src/config.ts';
import { writeRuntime, readRuntime } from '../src/state/runtime.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import type { FleetEvent } from '../src/gitlab/types.ts';
import { router } from './gitlab-release-fixtures.ts';
import { readFileSync } from 'node:fs';
import { GitlabPoller } from '../src/gitlab/poller.ts';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { APP, CAISSE, NOW, appMaster, appTag, appWorld, caisseWorld, failAs, iso, masterRaw, settle, setJob, tagRaw } from './release-world.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-rel-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const CAISSE_P = releaseProfile(CAISSE)!;
const APP_P = releaseProfile(APP)!;
const snap = (raw: any, status: string, at = NOW): PipeSnap => ({ id: raw.pipeline.id, iid: raw.pipeline.iid, status: status as any, sha: raw.pipeline.sha, ref: raw.pipeline.ref, webUrl: 'https://gitlab.com/x/-/pipelines/' + raw.pipeline.id, createdAt: at - 600_000, listedAt: at, jobs: parseJobs(raw.jobs), jobsAt: at, jobsStatus: status as any });

// ---------- the tick: what it reads ----------

test('release tick, lokki-caisse (real answers): gate jobs, the tag pipeline, then the lane; never over the per-project share; GET only', async () => {
  const r = await settle(caisseWorld(), [CAISSE]);
  assert.deepEqual(r.ticks[0].map((x) => x.replace(CAISSE + ' ', '')), ['master-jobs', 'tag-pipeline', 'tag-jobs', 'gitops:staging', 'gitops:production', 'commits', 'tags']);
  assert.ok(r.ticks.every((t) => t.length <= RELEASE_READS_PER_PROJECT), 'one project never takes more than its share: ' + JSON.stringify(r.ticks));
  assert.deepEqual(r.ticks[r.ticks.length - 1], [], 'settles: nothing left to read');
  assert.ok(!r.ticks.slice(1).flat().some((x) => /jobs|pipeline/.test(x)), 'an unchanged pipeline\'s jobs are read once');
  assert.ok(r.calls.every((a) => a[a.indexOf('-X') + 1] === 'GET'), 'GET only: nothing plays a job');
  const w = r.state.watch[CAISSE];
  assert.equal(w.master!.id, 3123992566);
  assert.equal(w.master!.jobs!.find((j) => j.name === 'approve:staging')!.status, 'manual');
  assert.equal(w.tag!.ref, 'v1.107.0');
  assert.equal(r.state.lanes[CAISSE].complete, true);
  assert.equal(r.state.lanes[CAISSE].notOnStaging!.length, 6);
  assert.equal(r.state.busy, undefined, 'complete and nothing in flight: not busy');
});

test('two pinned projects share the tick: no tick over the budget, the staler lane first, both settle', async () => {
  const c = caisseWorld();
  const a = appWorld();
  const r = await settle({ routes: [...c.routes, ...a.routes], beyond: { ...c.beyond, ...a.beyond } }, [CAISSE, APP]);
  assert.ok(r.ticks.every((t) => t.length <= RELEASE_READS_PER_TICK), JSON.stringify(r.ticks.map((t) => t.length)));
  assert.ok(r.ticks[1][0].startsWith(APP + ' deployments'), 'LokkiApp, whose lane was never read, goes first on the second tick: ' + r.ticks[1].join(', '));
  assert.equal(r.state.lanes[CAISSE].complete && r.state.lanes[APP].complete, true);
});

test('busy: an unfinished lane or a chain in flight keeps the active cadence; 30 minutes at most for an unfinished lane', async () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 60_000), finished_at: null, duration: null });
  await settle(caisseWorld({ master: raw, masterStatus: 'running' }), [CAISSE]);
  assert.equal(releaseBusy(NOW), true, 'a chain runs');
  assert.equal(readReleaseState().busyAt! >= NOW, true);
  writeReleaseState({ lanes: {}, watch: {}, busy: true, busyAt: NOW });
  assert.equal(releaseBusy(NOW + 29 * 60_000), true);
  assert.equal(releaseBusy(NOW + 31 * 60_000), false);
  writeReleaseState({ lanes: {}, watch: {} });
  assert.equal(releaseBusy(NOW), false);
});

test('a chain in flight: the master pipeline and its jobs are read again every minute, not every 5', async () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 60_000), finished_at: null, duration: null });
  const w = caisseWorld({ master: raw, masterStatus: 'running' });
  await settle(w, [CAISSE]);
  const r = router(w.routes);
  const t = await releaseTick({ glab: r.deps, now: NOW + 61_000, pinned: [CAISSE], beyond: w.beyond });
  assert.deepEqual(t.reads.slice(0, 3).map((x) => x.replace(CAISSE + ' ', '')), ['master-pipelines', 'master-jobs', 'tag-pipeline']);
  const idle = await settle(caisseWorld(), [CAISSE]);
  const r2 = router(caisseWorld().routes);
  const t2 = await releaseTick({ glab: r2.deps, now: NOW + 61_000 + 8000, pinned: [CAISSE], beyond: caisseWorld().beyond });
  assert.deepEqual(t2.reads, [], 'idle: nothing before 5 minutes');
  assert.ok(idle.ticks.length > 1);
});

test('the watcher runs the release step for pinned projects after its own reads (lot 3 lists master, the step reads its jobs)', async () => {
  writeReleaseState({ lanes: {}, watch: {} });
  const w = caisseWorld();
  const fleet = JSON.parse(readFileSync(new URL('./fixtures/gitlab/fleet.real.json', import.meta.url), 'utf8'));
  const r = router([[/^query=/, { body: fleet, headers: { 'RateLimit-Remaining': '1999' } }], ...w.routes]);
  const p = new GitlabPoller({ ...DEFAULT_GITLAB }, r.deps, () => NOW, { projects: () => [{ root: '/x', projectPath: CAISSE, cfg: { pinned: true } }] });
  await p.tick();
  const paths = r.paths();
  assert.ok(paths.some((x) => x.includes('/pipelines/3123992566/jobs')), 'the gate pipeline\'s jobs');
  assert.ok(paths.some((x) => x.includes('values-staging.yaml')), 'the lane');
  assert.equal(readReleaseState().watch[CAISSE].master!.id, 3123992566);
  const unpinned = router([[/^query=/, { body: fleet, headers: { 'RateLimit-Remaining': '1999' } }], ...w.routes]);
  writeReleaseState({ lanes: {}, watch: {} });
  await new GitlabPoller({ ...DEFAULT_GITLAB }, unpinned.deps, () => NOW + 3600_000, { projects: () => [{ root: '/x', projectPath: CAISSE, cfg: {} }] }).tick();
  assert.ok(!unpinned.paths().some((x) => x.includes('values-staging.yaml')), 'not pinned: no lane');
});

// ---------- events: deployed, failed ----------

const deploying = () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'deploy:staging', { status: 'running', started_at: iso(NOW - 60_000) });
  return raw;
};
const deployed = () => {
  const raw = deploying();
  setJob(raw, 'deploy:staging', { status: 'success', finished_at: iso(NOW - 5_000), duration: 55 });
  return raw;
};

test('events: a gated staging deploy turning green is announced once, with the tag on its commit when there is one', () => {
  const announced: Record<string, number> = {};
  const base = { project: CAISSE, profile: CAISSE_P, side: 'master' as const, announced, firstRead: false, now: NOW };
  assert.deepEqual(chainEvents({ ...base, prev: null, next: snap(deploying(), 'running'), version: 'v1.108.0' }), [], 'still deploying');
  const ev = chainEvents({ ...base, prev: snap(deploying(), 'running'), next: snap(deployed(), 'running'), version: 'v1.108.0' });
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].type, ev[0].env, ev[0].version, ev[0].job, ev[0].url], ['release-deployed', 'staging', 'v1.108.0', 'deploy:staging', 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651132']);
  assert.deepEqual(chainEvents({ ...base, prev: snap(deployed(), 'running'), next: snap(deployed(), 'running'), version: 'v1.108.0' }), [], 'once per pipeline');
});

test('version: a tag pipeline is its tag; a master pipeline takes the tag on its commit, else "master <sha>"', () => {
  const t = snap(tagRaw(), 'success');
  assert.equal(versionOf('tag', t, []), 'v1.107.0');
  const m = snap(masterRaw(), 'running');
  assert.equal(versionOf('master', m, []), 'master f0caaff3');
  assert.equal(versionOf('master', m, [{ name: 'v1.108.0', sha: m.sha, at: null }]), 'v1.108.0');
});

test('events: nothing on the first read of a project, nor for a deploy that finished long before it was seen', () => {
  const announced: Record<string, number> = {};
  const base = { project: CAISSE, profile: CAISSE_P, side: 'master' as const, announced, now: NOW, version: 'x' };
  assert.deepEqual(chainEvents({ ...base, firstRead: true, prev: null, next: snap(deployed(), 'success') }), []);
  const old = deployed();
  setJob(old, 'deploy:staging', { finished_at: iso(NOW - 3 * 3600_000) });
  assert.deepEqual(chainEvents({ ...base, firstRead: false, prev: null, next: snap(old, 'success') }), []);
  assert.ok('deployed:3123992566' in announced, 'and it is not announced later either');
});

test('events: LokkiApp staging deploys by itself (no banner per merge); its production tag pipeline is announced', () => {
  const announced: Record<string, number> = {};
  const m = appMaster();
  setJob(m, 'deploy:api:staging', { finished_at: iso(NOW - 5_000) });
  assert.deepEqual(chainEvents({ project: APP, profile: APP_P, side: 'master', prev: null, next: snap(m, 'success'), announced, firstRead: false, now: NOW, version: 'master d714de48' }), []);
  const t = appTag();
  t.pipeline.ref = 'v1.237.0';
  setJob(t, 'deploy:api:prod', { finished_at: iso(NOW - 5_000) });
  const ev = chainEvents({ project: APP, profile: APP_P, side: 'tag', prev: null, next: snap(t, 'success'), announced, firstRead: false, now: NOW, version: 'v1.237.0' });
  assert.deepEqual(ev.map((e) => [e.type, e.env, e.version]), [['release-deployed', 'production', 'v1.237.0']]);
});

test('events: a failed chain job is announced once; a failure before the gate was played, or an allowed one, is not', () => {
  const announced: Record<string, number> = {};
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  failAs(raw, 'build:android:staging', NOW - 10_000);
  failAs(raw, 'smoke:staging', NOW - 10_000);
  const base = { project: CAISSE, profile: CAISSE_P, side: 'master' as const, announced, firstRead: false, now: NOW, version: 'x' };
  const ev = chainEvents({ ...base, prev: null, next: snap(raw, 'failed') });
  assert.deepEqual(ev.map((e) => [e.type, e.job, e.jobId, e.failureReason]), [['release-job-failed', 'build:android:staging', 18434651129, 'script_failure']]);
  assert.deepEqual(chainEvents({ ...base, prev: null, next: snap(raw, 'failed') }), [], 'once');
  const gated = masterRaw();
  failAs(gated, 'build:android:staging', NOW - 10_000);
  assert.deepEqual(chainEvents({ ...base, announced: {}, prev: null, next: snap(gated, 'failed') }), [], 'approve:staging still manual: no chain ran');
});

// ---------- the alert ----------

class FakeBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  posted: PostArgs[] = [];
  async post(a: PostArgs) { this.posted.push(a); return {}; }
  async remove() {}
}

test('alerts: "lokki-caisse v1.108.0 deployed to staging", "LokkiApp v1.237.0 in production", a failed job with its verdict; quiet holds them', async () => {
  const b = new FakeBackend();
  const d = { backend: b, cfg: resolveConfig({ notifications: { burstSeconds: 0, banners: { 'release-staging': 'banner' } } }) as Config, records: [], projects: [], sound: () => {}, now: NOW };
  await processLot3Alerts(d); // first run: sets the cursor
  const evs: FleetEvent[] = [
    { id: 'r1', at: NOW, type: 'release-deployed', mr: '', projectPath: CAISSE, env: 'staging', version: 'v1.108.0', job: 'deploy:staging', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651132' },
    { id: 'r2', at: NOW, type: 'release-deployed', mr: '', projectPath: APP, env: 'production', version: 'v1.237.0', job: 'deploy:api:prod', url: 'https://gitlab.com/lokki-app/LokkiApp/-/jobs/1' },
    { id: 'r3', at: NOW, type: 'release-job-failed', mr: '', projectPath: CAISSE, env: 'production', version: 'v1.108.0', job: 'deploy:production', failureReason: 'script_failure', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/2' },
  ];
  appendFleetEvents(evs, 100);
  await processLot3Alerts(d);
  assert.deepEqual(b.posted.map((p) => p.title), ['lokki-caisse v1.108.0 deployed to staging', 'LokkiApp v1.237.0 in production', 'lokki-caisse deploy:production failed']);
  assert.match(b.posted[2].message, /fix \(script_failure\): do not retry/);
  assert.equal(b.posted[0].open, evs[0].url, 'a click opens the deploy job');
  writeRuntime({ ...readRuntime(), quiet: true });
  appendFleetEvents([{ ...evs[0], id: 'r4' }], 100);
  const out = await processLot3Alerts(d);
  assert.equal(b.posted.length, 3);
  assert.equal(out[0].why, 'quiet');
  assert.ok(readFleetEvents().length >= 4);
});
