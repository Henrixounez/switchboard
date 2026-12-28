import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG, DEFAULT_GITLAB, resolveConfig, type Config } from '../src/config.ts';
import { appendFleetEvents, readFleetEvents, writeFleetCache } from '../src/gitlab/cache.ts';
import { carryForward, diffFleet } from '../src/gitlab/diff.ts';
import { afterFleetLot3, gitlabSection, rowExtras } from '../src/gitlab/lot3.ts';
import { processLot3Alerts } from '../src/gitlab/lot3-alerts.ts';
import { patchBeyond, readDropped, readMerged, setSnooze, updateMerged, writeTodos } from '../src/gitlab/lot3-cache.ts';
import { parseBranchHead, parseDeployments, parseFleet, parseJobHistory, parseJobs, parseMasterPipelines, parseMrState, parseCommitBranches, parseProofText, parseTodos, parseTrainDurations, parseTrains } from '../src/gitlab/parse.ts';
import {
  greenAfterRetry, inQuietHours, inUtcWindow, isSnoozed, lastDeploys, masterHealth, masterMovedBanner, mergeCommandArgv, mergeConfirmed, newTodos, visibleTodos,
  nightPushText, overdueFlakes, proofTokenDays, reviewNudges, reviewRequests, shardSpread, stateSig, todoGroups, trainEtaSeconds, trainText,
} from '../src/gitlab/rules.ts';
import { refreshTabTitle } from '../src/gitlab/title-refresh.ts';
import { ciAction } from '../src/gitlab/actions.ts';
import { processCiAlerts } from '../src/gitlab/alerts.ts';
import { gatherFacts } from '../src/phase-hook.ts';
import { resolveAuto } from '../src/phase.ts';
import type { GitlabProject } from '../src/gitlab/projects.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import type { CliResult } from '../src/project/forge.ts';
import type { GitFs } from '../src/project/gitfs.ts';
import type { HookRecord } from '../src/state/model.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { headKey, type Fleet, type FleetEvent, type Mr, type Pipeline, type Todo } from '../src/gitlab/types.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const T = Date.parse('2026-11-26T15:50:00Z'); // !219 on the train (car created 15:41:57)
const PROJECT = 'lokki-app/lokki-caisse';
const MERGE = ['node', '.claude/skills/ship-mr/merge.mjs', '{iid}', '{sha}'];

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-gl3-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
});
afterEach(() => {
  cleanup(dir);
  delete process.env.SWITCHBOARD_STATE_DIR;
});

const fleet = (at = T): Fleet => parseFleet(json('fleet.real.json'), at)!;
const mr219 = (f: Fleet) => f.mrs.find((m) => m.iid === 219)!;
const car219 = () => parseTrains(json('trains.real.json')).get(219)!;
function step(prev: Fleet, at: number, mut: (m: Mr, f: Fleet) => void): Fleet {
  const f: Fleet = JSON.parse(JSON.stringify({ ...prev, fetchedAt: at }));
  delete f.heads;
  mut(mr219(f), f);
  return carryForward(prev, f);
}
const types = (evs: FleetEvent[]) => evs.map((e) => e.type).filter((t) => t.startsWith('train') || t === 'target-moved-on-train');

const project = (over: Record<string, unknown> = {}): GitlabProject => ({ root: '/nowhere', projectPath: PROJECT, cfg: { mergeCommand: MERGE, nightWindowUtc: { start: 22, end: 3 }, ...over } as any });

class FakeBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  posted: PostArgs[] = [];
  async post(a: PostArgs) { this.posted.push(a); return {}; }
  async remove() {}
}

/* ---------- parsers on real payloads ---------- */

test('trains: scope=active (empty now) and the recorded car of !219 with its join time; complete cars give the ETA sample', () => {
  assert.equal(parseTrains(json('trains-active.real.json')).size, 0);
  const c = car219();
  assert.deepEqual([c.position, c.carId, c.status, c.pipelineId, c.pipelineStatus], [1, 11802171, 'fresh', 3119784005, 'running']);
  assert.equal(c.createdAt, Date.parse('2026-11-26T15:41:57.682Z'));
  const secs = parseTrainDurations(json('trains-complete.real.json'));
  assert.equal(secs.length, 20);
  assert.equal(secs[0], 1000);
});

test('branch head, deployments, job history and the proof report parse from real payloads', () => {
  const h = parseBranchHead(json('branch-master.real.json'), T)!;
  assert.equal(h.sha, 'a8d88b0e74b93ea55dcbd91be0cdd84508234c2a');
  assert.equal(h.title, json('mr219-after.real.json').title);
  assert.deepEqual(parseDeployments(json('deployments.real.json')), []);
  const deps = parseDeployments(json('deployments-lokkiapp.real.json'));
  assert.equal(deps.length, 10);
  assert.ok(deps.every((d) => d.environment && d.status));
  const runs = parseJobHistory(json('project-jobs-success.real.json'));
  assert.ok(runs.length > 50 && runs.some((r) => r.name === 'test:e2e 3/6'));
  const proof = parseProofText(raw('mr-proof.real.txt'));
  assert.equal(proof.noProof, null);
  assert.equal(proof.units.filter((u) => u.reuse).length, 6);
  assert.equal(proof.units.filter((u) => !u.reuse).length, 7);
  assert.equal(parseProofText('NO PROOF (no CI_PROOF_TOKEN): every job runs.\n').noProof, 'no CI_PROOF_TOKEN');
});

/* ---------- train transitions ---------- */

test('train: joining, a dropped car (MR still open) and a canceled car pipeline each emit once; undefined trains emit nothing', () => {
  const a = carryForward(null, (() => { const f = fleet(); mr219(f).train = null; return f; })());
  const joined = step(a, T + 30_000, (m) => { m.train = car219(); });
  assert.deepEqual(types(diffFleet(a, joined)), ['train-position-changed', 'train-joined']);
  assert.deepEqual(types(diffFleet(joined, step(joined, T + 60_000, (m) => { m.train = car219(); }))), []);
  const unknown = step(joined, T + 60_000, (m) => { delete m.train; });
  assert.deepEqual(types(diffFleet(joined, { ...unknown, mrs: unknown.mrs.map((m) => ({ ...m, train: undefined })) })), []);
  const canceled = step(joined, T + 60_000, (m) => { m.train = { ...car219(), pipelineStatus: 'canceled' }; });
  assert.deepEqual(types(diffFleet(joined, canceled)), ['train-pipeline-canceled']);
  const miss1 = step(joined, T + 90_000, (m) => { m.train = null; });
  const dropped = step(miss1, T + 120_000, (m) => { m.train = null; });
  const ev = diffFleet(miss1, dropped).find((e) => e.type === 'train-car-dropped')!;
  assert.equal(ev.carId, 11802171);
  assert.equal(ev.sha, mr219(joined).diffHeadSha);
});

test('train: a merged MR leaves the fleet, which is not a dropped car', () => {
  const on = step(carryForward(null, fleet()), T + 30_000, (m) => { m.train = car219(); });
  const gone: Fleet = { ...on, fetchedAt: T + 60_000, mrs: on.mrs.filter((m) => m.iid !== 219) };
  assert.deepEqual(diffFleet(on, gone).map((e) => e.type), ['mr-left']);
});

test('train: the target head at join time is kept; a new head while on the train emits once and raises the do-not-rebase banner', () => {
  const head = (sha: string) => ({ [headKey(PROJECT, 'master')]: { sha, title: 't', at: T } });
  const a = carryForward(null, (() => { const f = fleet(); mr219(f).train = null; return f; })());
  const joined = carryForward(a, (() => { const f = step(a, T + 30_000, (m) => { m.train = car219(); }); f.heads = head('f221d86b'); return f; })());
  assert.equal(mr219(joined).trainBaseSha, 'f221d86b');
  const moved = carryForward(joined, (() => { const f = step(joined, T + 60_000, (m) => { m.train = car219(); }); f.heads = head('a8d88b0e'); return f; })());
  assert.equal(mr219(moved).trainBaseSha, 'f221d86b');
  assert.deepEqual(types(diffFleet(joined, moved)), ['target-moved-on-train']);
  assert.equal(masterMovedBanner(mr219(moved), 'a8d88b0e'), 'master moved, on train: do NOT rebase');
  assert.equal(masterMovedBanner(mr219(moved), 'f221d86b'), null);
  assert.equal(masterMovedBanner({ ...mr219(moved), train: null }, 'a8d88b0e'), null);
});

test('train row: position, car and an ETA from the merged cars; the merge command is the configured template', () => {
  const m = { ...mr219(fleet()), train: car219() };
  const secs = parseTrainDurations(json('trains-complete.real.json'));
  const eta = trainEtaSeconds(m.train, secs, T)!;
  assert.ok(eta > 0 && eta < 3600);
  assert.match(trainText(m, secs, T)!, /^🚆 train #1 · car running · ~\d+m$/);
  assert.deepEqual(mergeCommandArgv(['x', '{iid}-{iid}'], 219, 'abc'), ['x', '219-219']);
  assert.deepEqual(mergeCommandArgv(MERGE, 219, 'abc'), ['node', '.claude/skills/ship-mr/merge.mjs', '219', 'abc']);
  assert.equal(mergeCommandArgv(undefined, 219, 'abc'), null);
});

/* ---------- merged confirmation ---------- */

test('merged confirmation needs state merged AND the target top commit carrying the MR title', () => {
  const title = json('mr219-after.real.json').title;
  const top = parseBranchHead(json('branch-master.real.json'), T)!.title;
  assert.equal(mergeConfirmed('merged', title, top), true);
  assert.equal(mergeConfirmed('opened', title, top), false);
  assert.equal(mergeConfirmed('merged', title, 'feat(other): something else'), false);
  assert.equal(mergeConfirmed('merged', title, null), false);
});

const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
function fakeGlab(routes: Array<[RegExp, () => string]>) {
  const calls: string[][] = [];
  return {
    calls,
    deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
      calls.push(args);
      const last = args[args.length - 1];
      const hit = routes.find(([re]) => re.test(last));
      return hit ? { code: 0, stdout: http(200, hit[1]()), stderr: '' } : { code: 1, stdout: http(404, '{"message":"404"}'), stderr: '404 Not Found' };
    } },
  };
}

test('afterFleetLot3: a merged MR is confirmed against the branch head, emits mr-merge-confirmed once, and the phase turns merged', async () => {
  const f = fleet();
  const m = mr219(f);
  const mergedEv: FleetEvent = { id: 'x', at: T, type: 'mr-merged', mr: m.key, title: json('mr219-after.real.json').title, url: m.webUrl, iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master', mergedAt: T };
  const g = fakeGlab([[/repository\/branches\/master$/, () => raw('branch-master.real.json')], [/todos/, () => '[]']]);
  const next: Fleet = { ...f, mrs: f.mrs.filter((x) => x.iid !== 219) };
  await afterFleetLot3({ glab: g.deps, now: T, prev: f, next, events: [mergedEv], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, true);
  assert.deepEqual(readFleetEvents().map((e) => e.type), ['mr-merge-confirmed']);
  await afterFleetLot3({ glab: g.deps, now: T + 30_000, prev: next, next, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readFleetEvents().length, 1);
  const gitFs = (): GitFs => ({ originUrl: 'git@gitlab.com:' + PROJECT + '.git', branch: m.sourceBranch, repoRoot: '/w', mainRoot: '/w', worktree: true } as unknown as GitFs);
  const { pc, facts } = gatherFacts('/w', { projects: { '/w': { forge: 'gitlab' } } }, T, { gitFs, readForge: () => null, readFleet: () => ({ fetchedAt: T, fleet: next }), refresh: () => {} });
  assert.equal(resolveAuto(pc, undefined, facts, false).id, 'merged');
});

test('afterFleetLot3: a head whose title differs leaves the merge unconfirmed (no event, phase not merged)', async () => {
  const f = fleet();
  const m = mr219(f);
  updateMerged((x) => { x[m.key] = { iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master', title: 'feat(x): not this one', url: m.webUrl, mergedAt: T, seenAt: T, confirmed: false, checks: 0 }; });
  const g = fakeGlab([[/repository\/branches\/master$/, () => raw('branch-master.real.json')], [/todos/, () => '[]']]);
  await afterFleetLot3({ glab: g.deps, now: T, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, false);
  assert.equal(readMerged()[m.key].checks, 1);
  assert.deepEqual(readFleetEvents(), []);
});

/* ---------- todos ---------- */

test('todos: a first read is silent, a new id is one todo-new event; review requests are the directly addressed / requested MR todos', async () => {
  const todos = parseTodos(json('todos.real.json'));
  assert.deepEqual(newTodos(null, todos), []);
  assert.deepEqual(newTodos(todos.slice(1), todos).map((t) => t.id), [todos[0].id]);
  assert.deepEqual(reviewRequests(todos).map((t) => [t.action, t.targetIid]), [['directly_addressed', 9661]]);
  const g = fakeGlab([[/todos/, () => raw('todos.real.json')]]);
  const f = fleet();
  await afterFleetLot3({ glab: g.deps, now: T, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.deepEqual(readFleetEvents(), []);
  writeTodos({ fetchedAt: 0, todos: todos.slice(1) });
  await afterFleetLot3({ glab: g.deps, now: T + 300_000, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.deepEqual(readFleetEvents().map((e) => [e.type, e.todoId, e.action]), [], 'default "own": the new todo targets jordi42\'s MR, not the user\'s');
  await afterFleetLot3({ glab: g.deps, now: T + 600_000, prev: f, next: f, events: [], cfg: { ...DEFAULT_GITLAB, todos: 'all' }, projects: [] });
  assert.deepEqual(readFleetEvents().map((e) => [e.type, e.todoId, e.action]), [], 'the todo was already cached by the previous tick');
  writeTodos({ fetchedAt: 0, todos: todos.slice(1) });
  await afterFleetLot3({ glab: g.deps, now: T + 900_000, prev: f, next: f, events: [], cfg: { ...DEFAULT_GITLAB, todos: 'all' }, projects: [] });
  assert.deepEqual(readFleetEvents().map((e) => [e.type, e.todoId, e.action]), [['todo-new', todos[0].id, 'directly_addressed']], '"all" keeps the old behaviour');
});

/* ---------- todos: only the user's own merge requests ---------- */

const REAL = () => parseTodos(json('todos.real.json'));
const withAuthor = (t: Todo, targetAuthor: string): Todo => ({ ...t, targetAuthor });

test('parseTodos reads the author of the todo target', () => {
  assert.deepEqual(REAL().map((t) => t.targetAuthor), ['jordi42', 'Henrixounez', 'jordi42', 'Henrixounez', 'Henrixounez']);
});

test('visibleTodos: own keeps todos on the current user\'s MRs; all keeps everything; off and an unknown user keep none', () => {
  const todos = REAL();
  assert.deepEqual(visibleTodos(todos, 'own', 'Henrixounez').map((t) => t.action), ['build_failed', 'unmergeable', 'review_submitted']);
  assert.deepEqual(visibleTodos(todos, 'own', 'someone-else'), [], 'the real fixture has no todo on this user\'s MRs');
  assert.deepEqual(visibleTodos(todos, 'own', ''), [], 'unknown username: show none rather than all');
  assert.deepEqual(visibleTodos([{ ...todos[0], targetAuthor: '' }], 'own', ''), [], 'an unknown target author never matches an unknown user');
  assert.equal(visibleTodos(todos, 'all', 'Henrixounez').length, 5);
  assert.equal(visibleTodos(todos, 'all', '').length, 5);
  assert.deepEqual(visibleTodos(todos, 'off', 'Henrixounez'), []);
  assert.deepEqual(visibleTodos([withAuthor(todos[0], 'me')], 'own', 'me').map((t) => t.id), [todos[0].id]);
});

test('todoGroups: reviews are the nudges\' set (every review request, whoever wrote the MR, whatever gitlab.todos says); others are the rest that the mode lets through', () => {
  const todos = REAL();
  const reviewIds = reviewRequests(todos).map((t) => t.id);
  assert.deepEqual(reviewIds.length, 1, 'the fixture has one review request, on jordi42\'s MR');
  for (const mode of ['own', 'all', 'off'] as const) {
    assert.deepEqual(todoGroups(todos, mode, 'Henrixounez').reviews.map((t) => t.id), reviewIds, mode);
    assert.deepEqual(todoGroups(todos, mode, '').reviews.map((t) => t.id), reviewIds, mode + ', unknown user');
  }
  assert.deepEqual(todoGroups(todos, 'own', 'Henrixounez').others.map((t) => t.action), ['build_failed', 'unmergeable', 'review_submitted']);
  assert.equal(todoGroups(todos, 'all', 'Henrixounez').others.length, 4, 'all: everything but the review request');
  assert.deepEqual(todoGroups(todos, 'off', 'Henrixounez').others, []);
  // the same review asked twice is one review, and its second todo does not become an "other"
  const twice = [...todos, { ...todos.find((t) => t.id === reviewIds[0])!, id: 999_999, action: 'review_requested' }];
  assert.equal(reviewRequests(twice).length, 2);
  assert.deepEqual(todoGroups(twice, 'all', 'Henrixounez').reviews.map((t) => t.id), reviewIds);
  assert.equal(todoGroups(twice, 'all', 'Henrixounez').others.length, 4);
  // the header count, the tab group and the nudges read one set
  const old = new Date(T - 3 * 86_400_000).getTime();
  const aged = todos.map((t) => ({ ...t, createdAt: old }));
  assert.equal(reviewNudges(aged, 24, false, T).length, todoGroups(aged, 'own', 'Henrixounez').reviews.length);
});

function sectionTodos(todos: Todo[], mode: 'own' | 'all' | 'off' | undefined, username: string | null): string[] {
  writeTodos({ fetchedAt: T, todos });
  const cfg = { ...DEFAULT_GITLAB, ...(mode ? { todos: mode } : {}) };
  const f = username === null ? null : { ...fleet(), username };
  return gitlabSection({ projects: {}, gitlab: cfg }, T, { projects: [], fleet: f }).map((l) => l.text).filter((l) => /^todo/.test(l));
}

test('section: other todo lines follow gitlab.todos (default own), review requests always show; "todo:" lines are short and the rest is counted', () => {
  const real = REAL();
  const review = (l: string[]) => { assert.equal(l.length, 1); assert.ok(l[0].startsWith('todo: !9661 '), l[0]); };
  review(sectionTodos(real, undefined, 'someone-else')); // nothing else of the real fixture is on this user's MRs; the review request on a colleague's MR still shows
  review(sectionTodos(real, undefined, null)); // no fleet read yet: no other todo, the review request still shows
  review(sectionTodos(real, 'off', 'Henrixounez')); // "off" hides the other todos, not the reviews the nudges are about
  assert.equal(sectionTodos(real, 'all', 'Henrixounez')[0].startsWith('todo: !9661 '), true);
  assert.deepEqual(sectionTodos(real, 'all', 'Henrixounez').slice(1), ['todos: 4 other pending']);
  const own = { ...real[0], targetAuthor: 'me', title: 'feat: mine', projectPath: 'g/proj', targetIid: 12, author: 'bob', action: 'directly_addressed' };
  const lines = sectionTodos([...real, own], undefined, 'me');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('todo: !9661 '), 'the review request on a colleague\'s MR');
  assert.equal(lines[1], 'todo: !12 proj feat: mine — directly addressed by @bob');
});

/* ---------- night window, flakes, token, health ---------- */

test('night window 22-03 UTC wraps midnight; the row warns only for a push inside it, within 12 h', () => {
  const w = { start: 22, end: 3 };
  assert.equal(inUtcWindow(Date.parse('2026-11-26T22:00:00Z'), w), true);
  assert.equal(inUtcWindow(Date.parse('2026-11-27T02:59:00Z'), w), true);
  assert.equal(inUtcWindow(Date.parse('2026-11-27T03:00:00Z'), w), false);
  assert.equal(inUtcWindow(Date.parse('2026-11-26T21:59:00Z'), w), false);
  assert.equal(inUtcWindow(Date.parse('2026-11-26T23:00:00Z'), undefined), false);
  const push = Date.parse('2026-11-26T22:14:00Z');
  assert.match(nightPushText(push, w, push + 60_000)!, /pushed 22:14 UTC, inside 22:00-03:00 UTC/);
  assert.equal(nightPushText(push, w, push + 13 * 3600_000), null);
  assert.equal(nightPushText(Date.parse('2026-11-26T12:00:00Z'), w, Date.parse('2026-11-26T12:01:00Z')), null);
});

test('quiet hours in local time wrap midnight', () => {
  const q = { start: '22:00', end: '08:00' };
  assert.equal(inQuietHours(Date.parse('2026-11-26T23:30:00Z'), q, 0), true);
  assert.equal(inQuietHours(Date.parse('2026-11-26T07:59:00Z'), q, 0), true);
  assert.equal(inQuietHours(Date.parse('2026-11-26T08:00:00Z'), q, 0), false);
  assert.equal(inQuietHours(Date.parse('2026-11-26T21:30:00Z'), q, -60), true); // UTC+1: 22:30 local
  assert.equal(inQuietHours(Date.parse('2026-11-26T12:00:00Z'), null, 0), false);
});

test('known flakes: the real entry is fine today and overdue the day after its deadline', () => {
  const flakes = json('known-flakes.real.json').flakes;
  assert.deepEqual(overdueFlakes(flakes, T), []);
  assert.deepEqual(overdueFlakes(flakes, Date.parse('2026-12-15T23:00:00Z')), []);
  assert.deepEqual(overdueFlakes(flakes, Date.parse('2026-12-16T00:00:01Z')).map((f: any) => f.spec), ['audit.spec.ts']);
});

test('proof token: warned from 30 days before the configured expiry, EXPIRED after', () => {
  assert.equal(proofTokenDays('2027-11-10', 30, T), null);
  assert.equal(proofTokenDays('2027-11-10', 30, Date.parse('2027-10-15T12:00:00Z')), 26);
  assert.ok(proofTokenDays('2027-11-10', 30, Date.parse('2027-11-11T00:00:00Z'))! <= 0);
  assert.equal(proofTokenDays(undefined, 30, T), null);
});

test('master health: pipelines blocked on manual jobs are healthy ⏸ (tone ok), not ✓ nor red', () => {
  const h = masterHealth(parseMasterPipelines(json('pipelines-master5.real.json')));
  assert.deepEqual([h.glyphs, h.tone, h.manual], ['⏸ ⏸ ⏸ ⏸ ⏸', 'ok', true]);
  const red = parseMasterPipelines(json('pipelines-master5.real.json'));
  red[0].status = 'failed';
  assert.equal(masterHealth(red).tone, 'bad');
});

test('green after retry: the real pipeline whose test:e2e:api failed then passed', () => {
  const attempts = parseJobs(json('jobs-green-after-retry.real.json'));
  const p = { status: 'success', stages: [] } as unknown as Pipeline;
  assert.deepEqual(greenAfterRetry(p, attempts), ['test:e2e:api']);
  assert.deepEqual(greenAfterRetry({ ...p, status: 'failed' } as Pipeline, attempts), []);
  assert.deepEqual(greenAfterRetry(p, parseJobs(json('jobs-train-219.real.json'))), []);
});

test('shard spread: slowest and fastest finished shard of each group, against the job history', () => {
  const jobs = parseJobs(json('jobs-train-219.real.json'));
  const p = { status: 'success', stages: [{ name: 'all', status: 'success', jobs }] } as unknown as Pipeline;
  const lines = shardSpread(p, parseJobHistory(json('project-jobs-success.real.json')));
  assert.ok(lines.some((l) => /^shards test:e2e: slowest \d\/6 .* · fastest \d\/6 /.test(l.text)));
  assert.ok(lines.some((l) => l.text.startsWith('shards test:unit:desktop')));
});

test('deploys: the last one per environment, newest first, optionally only the configured ones', () => {
  const list = parseDeployments(json('deployments-lokkiapp.real.json'));
  const last = lastDeploys(list);
  assert.equal(new Set(last.map((d) => d.environment)).size, last.length);
  assert.ok(last.length <= 4);
  assert.deepEqual(lastDeploys(list, ['nope']), []);
});

/* ---------- snooze ---------- */

test('snooze: until a time, or until the MR state changes', () => {
  const m = mr219(fleet());
  assert.equal(isSnoozed({ until: T + 60_000, sig: null, at: T }, m, T), true);
  assert.equal(isSnoozed({ until: T + 60_000, sig: null, at: T }, m, T + 60_000), false);
  const s = { until: null, sig: stateSig(m), at: T };
  assert.equal(isSnoozed(s, m, T + 86_400_000), true);
  assert.equal(isSnoozed(s, { ...m, conflicts: !m.conflicts }, T), false);
  assert.equal(isSnoozed(s, { ...m, pipeline: { ...m.pipeline!, status: 'failed' } }, T), false);
  assert.equal(isSnoozed(null, m, T), false);
});

/* ---------- alerts ---------- */

/** The defaults keep merged / train-joined / night in the inbox; these tests are about the banner itself. */
const LOUD = resolveConfig({ notifications: { banners: { merged: 'banner', 'train-joined': 'banner', night: 'banner' } } }) as Config;

async function primed(backend: FakeBackend, extra: Partial<Parameters<typeof processLot3Alerts>[0]> = {}) {
  const base = { backend, cfg: resolveConfig({}) as Config, records: [] as HookRecord[], projects: [project()], sound: () => {}, now: T, ...extra };
  await processLot3Alerts(base); // first run: sets the cursor, replays nothing
  return base;
}

test('alerts: a dropped car posts once with the merge hint, and the row offers it on M', async () => {
  const f = fleet();
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  const b = new FakeBackend();
  const d = await primed(b);
  const sha = mr219(f).diffHeadSha;
  const ev: FleetEvent = { id: 'e1', at: T, type: 'train-car-dropped', mr: mr219(f).key, carId: 11802171, iid: 219, sha };
  appendFleetEvents([ev, { ...ev, id: 'e2' }], 100);
  const out = await processLot3Alerts(d);
  assert.equal(b.posted.length, 1);
  assert.match(b.posted[0].message, new RegExp('rerun: node \\.claude/skills/ship-mr/merge\\.mjs 219 ' + sha));
  assert.equal(out.length, 1);
  assert.equal(readDropped()[mr219(f).key].carId, 11802171);
  const x = rowExtras({ mr: { ...mr219(f), train: null }, now: T, pushedAt: null, project: project().cfg, heads: undefined, beyond: null, attempts: null, dropped: readDropped()[mr219(f).key], snooze: null, proof: null });
  assert.ok(x.bits.some((s) => s.startsWith('⛔ train car dropped')));
  assert.equal(x.mergeCmd, 'node .claude/skills/ship-mr/merge.mjs 219 ' + sha);
  const r = ciAction('merge', { view: {} as any, mr: mr219(f), root: null, logPath: null, mergeCmd: x.mergeCmd });
  assert.equal(r.clipboard, x.mergeCmd);
});

test('alerts: joining the train gives one free-time cue per car', async () => {
  const f = fleet();
  mr219(f).train = car219();
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  patchBeyond(PROJECT, { trainDurations: { fetchedAt: T, secs: parseTrainDurations(json('trains-complete.real.json')) } });
  const b = new FakeBackend();
  const d = await primed(b, { cfg: LOUD });
  appendFleetEvents([{ id: 'j1', at: T, type: 'train-joined', mr: mr219(f).key, carId: 11802171, position: 1 }], 100);
  await processLot3Alerts(d);
  appendFleetEvents([{ id: 'j2', at: T + 1000, type: 'train-joined', mr: mr219(f).key, carId: 11802171, position: 1 }], 100);
  await processLot3Alerts({ ...d, now: T + 1000 });
  assert.equal(b.posted.length, 1);
  assert.match(b.posted[0].message, /^train ~\d+m — free to start something else$/);
});

test('alerts: a night push posts once per pipeline; a day push never', async () => {
  const f = fleet();
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  const b = new FakeBackend();
  const d = await primed(b, { cfg: LOUD });
  const night = Date.parse('2026-11-26T22:14:00Z');
  appendFleetEvents([
    { id: 'p1', at: T, type: 'pipeline-started', mr: mr219(f).key, pipelineId: 1 },
    { id: 'p2', at: night, type: 'pipeline-started', mr: mr219(f).key, pipelineId: 2 },
    { id: 'p3', at: night + 1000, type: 'pipeline-started', mr: mr219(f).key, pipelineId: 2 },
    { id: 'p4', at: night + 2000, type: 'pipeline-started', mr: mr219(f).key, pipelineId: 3, eventType: 'merge_train' },
  ], 100);
  await processLot3Alerts({ ...d, now: night + 2000 });
  assert.equal(b.posted.length, 1);
  assert.match(b.posted[0].title, /pushed at 22:14 UTC/);
});

test('alerts: a snoozed MR posts nothing, quiet hours post nothing, a merge confirmation posts', async () => {
  const f = fleet();
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  const b = new FakeBackend();
  const d = await primed(b, { cfg: LOUD });
  setSnooze(mr219(f).key, { until: T + 3600_000, sig: null, at: T });
  appendFleetEvents([{ id: 'd1', at: T, type: 'train-car-dropped', mr: mr219(f).key, carId: 1, iid: 219, sha: 'abc' }], 100);
  const out = await processLot3Alerts(d);
  assert.deepEqual(out.map((a) => [a.kind, a.posted, a.why]), [['train-dropped', false, 'snoozed']]);
  const quiet = resolveConfig({ gitlab: { quietHours: { start: '00:00', end: '23:59' } } }) as Config;
  appendFleetEvents([{ id: 't1', at: T, type: 'todo-new', mr: 'x!1', action: 'directly_addressed', title: 't', url: 'https://gitlab.com/x' }], 100);
  const q = await processLot3Alerts({ ...d, cfg: quiet });
  assert.deepEqual(q.map((a) => [a.kind, a.posted]), [['todo', false]]);
  appendFleetEvents([{ id: 'm0', at: T, type: 'mr-merge-confirmed', mr: mr219(f).key, iid: 219, title: 'x', url: mr219(f).webUrl, projectPath: PROJECT, sourceBranch: mr219(f).sourceBranch, targetBranch: 'master' }], 100);
  assert.deepEqual((await processLot3Alerts(d)).map((a) => [a.kind, a.why]), [['merged', 'snoozed']]); // a time snooze holds an MR gone from the fleet
  setSnooze(mr219(f).key, null);
  appendFleetEvents([{ id: 'm1', at: T, type: 'mr-merge-confirmed', mr: mr219(f).key, iid: 219, title: 'x', url: mr219(f).webUrl, projectPath: PROJECT, sourceBranch: mr219(f).sourceBranch, targetBranch: 'master' }], 100);
  await processLot3Alerts(d);
  assert.equal(b.posted.length, 1);
  assert.match(b.posted[0].title, /!219 merged ✅/);
});

test('CI alerts: a snoozed MR gets no failed-job notification', async () => {
  const f = fleet();
  const m = mr219(f);
  const j = m.pipeline!.stages.flatMap((s) => s.jobs).find((x) => !x.allowFailure)!;
  j.status = 'failed';
  writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T, holdUntil: null, consecutiveErrors: 0 });
  const b = new FakeBackend();
  const base = { backend: b, cfg: DEFAULT_CONFIG, records: [] as HookRecord[], now: T + 10_000, sound: () => {} };
  await processCiAlerts(base);
  setSnooze(m.key, { until: null, sig: stateSig(m), at: T });
  appendFleetEvents([{ id: 'f1', at: T, type: 'first-job-failed', mr: m.key, pipelineId: m.pipeline!.id, job: j.name }], 100);
  await processCiAlerts(base);
  assert.equal(b.posted.length, 0);
  setSnooze(m.key, null);
  appendFleetEvents([{ id: 'f2', at: T, type: 'first-job-failed', mr: m.key, pipelineId: m.pipeline!.id, job: j.name }], 100);
  await processCiAlerts(base);
  assert.equal(b.posted.length, 1); // the control: the same alert unsnoozed posts
});

/* ---------- tab title from the watcher ---------- */

test('title refresh: written through the adapter only when switchboard owns the title and the phase emoji changed', async () => {
  const f = fleet();
  const m = mr219(f);
  m.pipeline!.status = 'failed';
  const set: Array<[string, string]> = [];
  const adapter = { name: 'fake', listTabs: async () => [], focusTab: async () => true, frontmostTty: async () => null, setTitle: async (tty: string, t: string) => { set.push([tty, t]); return true; } } as TerminalAdapter;
  const rec = { sessionId: 's1', cwd: '/w', tty: 'ttys009', state: 'idle', lastEventAt: T, name: '📦 my feature', phase: 'shipping', phaseEmoji: '📦', phaseSince: T - 1000, phaseData: { edits: true, sticky: 'shipping' } } as unknown as HookRecord;
  const phase = { gitFs: (): GitFs => ({ originUrl: 'git@gitlab.com:' + PROJECT + '.git', branch: m.sourceBranch, repoRoot: '/w', mainRoot: '/w', worktree: true } as unknown as GitFs), readForge: () => null, readFleet: () => ({ fetchedAt: T, fleet: f }), readMerged: () => ({}), refresh: () => {} };
  const cfg = { projects: { '/w': { forge: 'gitlab' as const } } };
  assert.equal(await refreshTabTitle(rec, { adapter, cfg, now: T, owned: false, phase }), null);
  assert.equal(set.length, 0);
  const t = await refreshTabTitle(rec, { adapter, cfg, now: T, owned: true, phase });
  assert.equal(t, '🚨 my feature');
  assert.deepEqual(set, [['ttys009', '🚨 my feature']]);
  assert.equal(await refreshTabTitle({ ...rec, phaseEmoji: '🚨' } as HookRecord, { adapter, cfg, now: T, owned: true, phase }), null);
  // red then back: the refresh stored 🚨, so a new pipeline turns the tab back to 📦 without a hook
  const stored: any[] = [];
  await refreshTabTitle(rec, { adapter, cfg, now: T, owned: true, phase, persist: (_id, p) => stored.push(p) });
  assert.equal(stored[0].phaseEmoji, '🚨');
  m.pipeline!.status = 'running';
  const back = await refreshTabTitle({ ...rec, ...stored[0] } as HookRecord, { adapter, cfg, now: T + 1000, owned: true, phase, persist: () => {} });
  assert.equal(back, '📦 my feature');
});

/* ---------- the GitLab section ---------- */

test('section: master health, manual jobs (a reminder), token warning and an overdue flake', () => {
  patchBeyond(PROJECT, {
    master: { fetchedAt: T, ref: 'master', pipelines: parseMasterPipelines(json('pipelines-master5.real.json')) },
    manual: { fetchedAt: T, pipelineId: 3118966491, pipelineIid: 1336, jobs: parseJobs(json('jobs-master-manual.real.json')).map((j) => ({ id: j.id, name: j.name, stage: j.stage, allowFailure: j.allowFailure })) },
  });
  const p = project({ proof: { job: 'gate:mr-proof', artifact: 'mr-proof.txt', tokenName: 'CI_PROOF_TOKEN', tokenExpires: '2027-11-10', warnDays: 30 } });
  const lines = gitlabSection({ projects: {}, gitlab: DEFAULT_GITLAB }, Date.parse('2027-10-20T10:00:00Z'), { projects: [p], fleet: null }).map((l) => l.text);
  assert.ok(lines.includes('lokki-caisse master ⏸ ⏸ ⏸ ⏸ ⏸  (⏸ = green, waiting on a manual step)'));
  assert.ok(lines.some((l) => /manual waiting on master #1336: build:ios:preview \(optional\), approve:staging — play it yourself/.test(l)));
  assert.ok(lines.some((l) => /CI_PROOF_TOKEN expires 2027-11-10 \(in 21 days\)/.test(l)));
});

test('a left MR whose state read failed is read again: merged gets confirmed, closed is dropped', async () => {
  const f = fleet();
  const m = mr219(f);
  const left: FleetEvent = { id: 'l', at: T, type: 'mr-left', mr: m.key, title: json('mr219-after.real.json').title, url: m.webUrl, iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master' };
  const g = fakeGlab([[/merge_requests\/219$/, () => raw('mr219-after.real.json')], [/repository\/branches\/master$/, () => raw('branch-master.real.json')], [/todos/, () => '[]']]);
  await afterFleetLot3({ glab: g.deps, now: T, prev: f, next: f, events: [left], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, true);
  updateMerged((x) => { x['g/p!1'] = { ...x[m.key], iid: 1, projectPath: 'g/p', confirmed: false, stateKnown: false, checks: 0 }; });
  const g2 = fakeGlab([[/merge_requests\/1$/, () => JSON.stringify({ state: 'closed' })], [/todos/, () => '[]']]);
  await afterFleetLot3({ glab: g2.deps, now: T + 1000, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()['g/p!1'], undefined);
});

test('glabRest is reads only: a non-GET is refused before the runner, even with writeActions on', async () => {
  const { glabRest } = await import('../src/gitlab/glab.ts');
  const g = fakeGlab([[/./, () => '{}']]);
  const r = await glabRest('projects/a%2Fb/merge_requests/1', { ...g.deps, writeActions: true }, 'PUT');
  assert.equal(r.status, 'refused');
  assert.equal(g.calls.length, 0);
});

/* ---------- fix round: dropped car, merge confirmation, phase precedence ---------- */

test('train: a car missing on ONE poll is not a dropped car; the second consecutive miss emits once; a returning car cancels it', () => {
  const a = carryForward(null, (() => { const f = fleet(); mr219(f).train = null; return f; })());
  const joined = step(a, T + 30_000, (m) => { m.train = car219(); });
  const miss1 = step(joined, T + 60_000, (m) => { m.train = null; });
  assert.deepEqual(diffFleet(joined, miss1).filter((e) => e.type === 'train-car-dropped'), [], 'one miss: the car may have merged between two reads');
  const miss2 = step(miss1, T + 90_000, (m) => { m.train = null; });
  const dropped = diffFleet(miss1, miss2).filter((e) => e.type === 'train-car-dropped');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].carId, 11802171);
  const miss3 = step(miss2, T + 120_000, (m) => { m.train = null; });
  assert.deepEqual(diffFleet(miss2, miss3).filter((e) => e.type === 'train-car-dropped'), [], 'once');
  const back = step(miss1, T + 90_000, (m) => { m.train = car219(); });
  assert.deepEqual(diffFleet(miss1, back).filter((e) => e.type === 'train-car-dropped' || e.type === 'train-joined'), [], 'the same car back is neither dropped nor joined again');
  const unlooked = step(miss1, T + 90_000, (m) => { delete m.train; });
  assert.deepEqual(diffFleet(miss1, unlooked).filter((e) => e.type === 'train-car-dropped'), [], 'trains not looked up: no miss counted');
});

const mrJson = (over: Record<string, unknown>) => JSON.stringify({ ...json('mr219-after.real.json'), ...over });

test('merged confirmation: MR state carries merge_commit_sha / squash_commit_sha, and the refs of a commit list its branches', () => {
  const s = parseMrState(json('mr219-after.real.json'))!;
  assert.equal(s.mergeCommitSha, null);
  assert.equal(s.squashCommitSha, 'a8d88b0e74b93ea55dcbd91be0cdd84508234c2a');
  assert.deepEqual(parseCommitBranches(json('commit-refs.real.json')), ['feat/filtres-catalogue-caisse', 'master']);
  assert.deepEqual(parseCommitBranches({ message: 'x' }), []);
});

test('afterFleetLot3: a merge whose commit is on the target branch is confirmed although another MR is now the top commit (consecutive train merges)', async () => {
  const f = fleet();
  const m = mr219(f);
  updateMerged((x) => { x[m.key] = { iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master', title: json('mr219-after.real.json').title, url: m.webUrl, mergedAt: T, seenAt: T, confirmed: false, checks: 0 }; });
  const g = fakeGlab([
    [/repository\/branches\/master$/, () => JSON.stringify({ ...json('branch-master.real.json'), commit: { ...json('branch-master.real.json').commit, id: 'ffff', title: 'feat(next): the next car merged right after' } })],
    [/merge_requests\/219$/, () => raw('mr219-after.real.json')],
    [/commits\/a8d88b0e74b93ea55dcbd91be0cdd84508234c2a\/refs/, () => raw('commit-refs.real.json')],
    [/todos/, () => '[]'],
  ]);
  await afterFleetLot3({ glab: g.deps, now: T, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, true);
  assert.deepEqual(readFleetEvents().map((e) => e.type), ['mr-merge-confirmed']);
  assert.ok(g.calls.every((a) => a[3] === 'GET' || a[1] === 'graphql'), 'reads only');
});

test('afterFleetLot3: a merge-commit project confirms on merge_commit_sha; a sha that is not on the target branch confirms nothing', async () => {
  const f = fleet();
  const m = mr219(f);
  const seed = () => updateMerged((x) => { x[m.key] = { iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master', title: 'feat(x): merge commit subject differs', url: m.webUrl, mergedAt: T, seenAt: T, confirmed: false, checks: 0 }; });
  seed();
  const head = () => raw('branch-master.real.json');
  const onlyFeature = JSON.stringify([{ type: 'branch', name: 'feat/filtres-catalogue-caisse' }]);
  const no = fakeGlab([[/repository\/branches\/master$/, head], [/merge_requests\/219$/, () => mrJson({ merge_commit_sha: 'bbbb', squash_commit_sha: null })], [/commits\/bbbb\/refs/, () => onlyFeature], [/todos/, () => '[]']]);
  await afterFleetLot3({ glab: no.deps, now: T, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, false);
  assert.deepEqual(readFleetEvents(), []);
  const yes = fakeGlab([[/repository\/branches\/master$/, head], [/merge_requests\/219$/, () => mrJson({ merge_commit_sha: 'bbbb', squash_commit_sha: null })], [/commits\/bbbb\/refs/, () => raw('commit-refs.real.json')], [/todos/, () => '[]']]);
  await afterFleetLot3({ glab: yes.deps, now: T + 30_000, prev: f, next: f, events: [], cfg: DEFAULT_GITLAB, projects: [] });
  assert.equal(readMerged()[m.key].confirmed, true);
  assert.equal(yes.calls.some((a) => /commits\/bbbb\/refs\?type=branch/.test(a[a.length - 1])), true);
});

test('phase: a confirmed merge of an older MR never overrides the open MR of the branch, even on a fresh fleet that does not list it', () => {
  const f = fleet();
  const m = mr219(f);
  const merged = { [m.key]: { iid: 219, projectPath: PROJECT, sourceBranch: m.sourceBranch, targetBranch: 'master', title: 't', url: m.webUrl, mergedAt: T, seenAt: T, confirmed: true, checks: 1 } };
  const gitFs = (): GitFs => ({ originUrl: 'git@gitlab.com:' + PROJECT + '.git', branch: m.sourceBranch, repoRoot: '/w', mainRoot: '/w', worktree: true } as unknown as GitFs);
  const empty: Fleet = { ...f, mrs: [] };
  const forge = (number: number) => () => ({ fetchedAt: T - 1000, status: 'ok' as const, review: { kind: 'mr', number, url: '', pipeline: 'running', review: 'none', conflicts: false } }) as any;
  const facts = (readForge: () => any) => gatherFacts('/w', { projects: { '/w': { forge: 'gitlab' } } }, T, { gitFs, readForge, readFleet: () => ({ fetchedAt: T, fleet: empty }), readMerged: () => merged, refresh: () => {} }).facts.forge;
  const other = facts(forge(300));
  assert.equal(other?.open?.number, 300);
  assert.equal(other?.merged, null);
  const same = facts(forge(219));
  assert.equal(same?.open, null, 'the cache still shows the MR that just merged: the merge wins');
  assert.equal(same?.merged?.number, 219);
  assert.equal(facts(() => null)?.merged?.number, 219);
});
