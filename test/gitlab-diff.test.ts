import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { carryForward, diffFleet } from '../src/gitlab/diff.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import type { Fleet, Job, Mr } from '../src/gitlab/types.ts';

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const T = 1_795_700_000_000;
const base = (): Fleet => parseFleet(JSON.parse(readFileSync(FIX + 'fleet.real.json', 'utf8')), T)!;
const KEY = 'lokki-app/lokki-caisse!219';
/** The next poll: a deep copy, edited on the MR of interest. */
function next(prev: Fleet, edit: (mr: Mr) => void, key = KEY): Fleet {
  const f: Fleet = JSON.parse(JSON.stringify(prev));
  f.fetchedAt = prev.fetchedAt + 30_000;
  edit(f.mrs.find((m) => m.key === key)!);
  return f;
}
const job = (mr: Mr, name: string): Job => mr.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === name)!;
const types = (evs: { type: string }[]) => evs.map((e) => e.type);

test('first observation emits nothing (no alert storm on start)', () => {
  assert.deepEqual(diffFleet(null, base()), []);
});

test('an unchanged fleet emits nothing', () => {
  const a = base();
  assert.deepEqual(diffFleet(a, next(a, () => {})), []);
});

test('first failed job: one first-job-failed carrying the job and its stage; a second one is job-failed', () => {
  const a = base();
  const b = next(a, (m) => { Object.assign(job(m, 'test:e2e:api'), { status: 'failed', finishedAt: T + 10, failureReason: 'script_failure' }); });
  const evs = diffFleet(a, b);
  assert.deepEqual(types(evs), ['first-job-failed']);
  assert.equal(evs[0].mr, KEY);
  assert.equal(evs[0].job, 'test:e2e:api');
  assert.equal(evs[0].stage, 'test:e2e');
  assert.equal(evs[0].failureReason, 'script_failure');
  assert.equal(evs[0].pipelineId, 3119784005);
  const c = next(b, (m) => { job(m, 'test:e2e:admin').status = 'failed'; });
  assert.deepEqual(types(diffFleet(b, c)), ['job-failed']);
  assert.deepEqual(diffFleet(c, next(c, () => {})), []);
});

test('an allowed-to-fail or retried job failing is not a failure', () => {
  const a = base();
  const b = next(a, (m) => { Object.assign(job(m, 'test:e2e:api'), { status: 'failed', allowFailure: true }); Object.assign(job(m, 'test:e2e:admin'), { status: 'failed', retried: true }); });
  assert.deepEqual(diffFleet(a, b), []);
});

test('pipeline terminal states emit once', () => {
  const a = base();
  const ok = next(a, (m) => { m.pipeline!.status = 'success'; });
  assert.deepEqual(types(diffFleet(a, ok)), ['pipeline-succeeded']);
  assert.deepEqual(diffFleet(ok, next(ok, () => {})), []);
  assert.deepEqual(types(diffFleet(a, next(a, (m) => { m.pipeline!.status = 'failed'; }))), ['pipeline-failed']);
  assert.deepEqual(types(diffFleet(a, next(a, (m) => { m.pipeline!.status = 'canceled'; }))), ['pipeline-canceled']);
});

test('a new pipeline id is pipeline-started; its failed jobs are all new', () => {
  const a = next(base(), (m) => { m.pipeline!.status = 'failed'; job(m, 'lint').status = 'failed'; });
  const b = next(a, (m) => { m.pipeline!.id = 1; m.pipeline!.status = 'running'; m.pipeline!.sha = m.diffHeadSha = 'b'.repeat(40); });
  const evs = diffFleet(a, b);
  assert.deepEqual(types(evs), ['pipeline-started', 'first-job-failed']);
  assert.equal(evs[0].pipelineId, 1);
  assert.equal(evs[0].sha, 'b'.repeat(40));
});

test('the head sha moving away from the pipeline sha emits pipeline-sha-mismatch once', () => {
  const a = base();
  const b = next(a, (m) => { m.diffHeadSha = 'c'.repeat(40); });
  const evs = diffFleet(a, b);
  assert.deepEqual(types(evs), ['pipeline-sha-mismatch']);
  assert.equal(evs[0].pipelineSha, a.mrs[0].pipeline!.sha);
  assert.deepEqual(diffFleet(b, next(b, () => {})), []);
});

test('an MR leaving the list is mr-left; a new one is mr-opened with no pipeline noise', () => {
  const a = base();
  const gone: Fleet = { ...a, fetchedAt: a.fetchedAt + 1, mrs: a.mrs.slice(1) };
  assert.deepEqual(diffFleet(a, gone).map((e) => [e.type, e.mr]), [['mr-left', KEY]]);
  assert.deepEqual(diffFleet(gone, a).map((e) => [e.type, e.mr]), [['mr-opened', KEY]]);
});

test('merge status, conflicts, threads, approvals, draft', () => {
  const a = base();
  const ms = diffFleet(a, carryForward(a, next(a, (m) => { m.mergeStatus = 'not_approved'; })));
  assert.deepEqual(ms.map((e) => [e.type, e.from, e.to]), [['merge-status-changed', 'mergeable', 'not_approved']]);
  assert.deepEqual(types(diffFleet(a, next(a, (m) => { m.conflicts = true; }))), ['conflicts-appeared']);
  const c = next(a, (m) => { m.conflicts = true; });
  assert.deepEqual(types(diffFleet(c, next(c, (m) => { m.conflicts = false; }))), ['conflicts-resolved']);
  const t = diffFleet(a, next(a, (m) => { m.discussions = { user: 1, resolvable: 1, resolved: 0, unresolved: 1 }; }));
  assert.deepEqual(t.map((e) => [e.type, e.from, e.to]), [['new-unresolved-thread', 0, 1]]);
  const r = next(a, (m) => { m.discussions = { user: 1, resolvable: 1, resolved: 0, unresolved: 1 }; });
  assert.deepEqual(diffFleet(r, next(r, (m) => { m.discussions = { user: 1, resolvable: 1, resolved: 1, unresolved: 0 }; })), []);
  const ap = diffFleet(a, next(a, (m) => { m.approvedBy = ['someone']; m.approvalsLeft = 0; }));
  assert.deepEqual(ap.map((e) => [e.type, e.added]), [['approval-changed', ['someone']]]);
  assert.deepEqual(types(diffFleet(a, next(a, (m) => { m.draft = true; }))), ['draft-changed']);
});

test('a transient merge status (checking, unchecked) never emits, and coming back from it to the same value is silent', () => {
  const a = carryForward(null, base());
  const b = carryForward(a, next(a, (m) => { m.mergeStatus = 'checking'; }));
  assert.deepEqual(diffFleet(a, b), []);
  const c = carryForward(b, next(b, (m) => { m.mergeStatus = 'mergeable'; }));
  assert.deepEqual(diffFleet(b, c), []);
  const d = carryForward(c, next(c, (m) => { m.mergeStatus = 'unchecked'; }));
  const e = carryForward(d, next(d, (m) => { m.mergeStatus = 'conflict'; }));
  assert.deepEqual(diffFleet(d, e).map((x) => [x.type, x.from, x.to]), [['merge-status-changed', 'mergeable', 'conflict']]);
});

test('train position: joins, moves, leaves; unknown (undefined) never emits', () => {
  const a = base();
  const car = (position: number) => ({ position, carId: 1, status: 'fresh', pipelineId: 3119784005, pipelineStatus: 'running' as const });
  const noTrain = next(a, (m) => { m.train = null; });
  assert.deepEqual(diffFleet(a, noTrain), []);
  const joined = next(noTrain, (m) => { m.train = car(2); });
  assert.deepEqual(diffFleet(noTrain, joined).filter((e) => e.type === 'train-position-changed').map((e) => [e.type, e.from, e.to]), [['train-position-changed', null, 2]]);
  const moved = next(joined, (m) => { m.train = car(1); });
  assert.deepEqual(diffFleet(joined, moved).map((e) => [e.from, e.to]), [[2, 1]]);
  assert.deepEqual(diffFleet(moved, next(moved, (m) => { delete m.train; })), []);
});

test('carryForward keeps the last known train when trains were not looked up this time', () => {
  const a = next(base(), (m) => { m.train = { position: 1, carId: 1, status: 'fresh', pipelineId: null, pipelineStatus: 'unknown' }; });
  const b = carryForward(a, next(a, (m) => { delete m.train; }));
  assert.equal(b.mrs[0].train?.position, 1);
});

test('event ids are unique and carry the fetch time', () => {
  const a = base();
  const evs = diffFleet(a, next(a, (m) => { m.conflicts = true; m.draft = true; }));
  assert.equal(new Set(evs.map((e) => e.id)).size, 2);
  assert.ok(evs.every((e) => e.at === T + 30_000));
});
