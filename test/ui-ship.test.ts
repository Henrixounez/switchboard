import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { settingDefs } from '../src/dash/config-edit.ts';
import { emptyHistory, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import type { Key } from '../src/dash/keys.ts';
import type { LaneView } from '../src/dash/lane.ts';
import type { LogData } from '../src/dash/logpane.ts';
import type { Recap } from '../src/dash/recap.ts';
import type { Collector } from '../src/dash/run.ts';
import { visibleWidth } from '../src/dash/text.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import { RELEASE_PROFILES } from '../src/gitlab/release-profile.ts';
import type { PipeSnap } from '../src/gitlab/release-watch.ts';
import { ciView } from '../src/gitlab/session.ts';
import type { Job, Mr, Pipeline, Stage, TestReport, TrainCarInfo } from '../src/gitlab/types.ts';
import { CORD, cordOf } from '../src/ui/theme.ts';
import type { Act, Source } from '../src/ui/view.ts';
import { runWindow, stageKey, ticks } from '../src/ui/views/mr.ts';
import { fitJob, ship, type ShipModel, type ShipState } from '../src/ui/views/ship.ts';

const NOW = 1_795_776_400_000;
const TILL = 'acme/till-app';
const WEB = 'acme/web-shop';
const MIN = 60_000;
const HOUR = 60 * MIN;

// the till-app has a staging gate, like a real release profile; the name is invented, so it is added for these tests only
RELEASE_PROFILES[TILL] = { staging: { kind: 'deployments', environment: 'staging' }, production: { kind: 'deployments', environment: 'prod' }, defaultBranch: 'master', stagingGate: 'approve:staging', productionGateOn: 'tag', candidate: 'tag' };
after(() => { delete RELEASE_PROFILES[TILL]; });

let nextId = 900;
function job(name: string, stage: string, status: Job['status'], o: Partial<Job> = {}): Job {
  const ran = status === 'success' || status === 'failed' || status === 'running';
  const done = status === 'success' || status === 'failed';
  return { id: nextId++, name, stage, status, startedAt: ran ? NOW - 10 * MIN : null, finishedAt: done ? NOW - 6 * MIN : null, queuedDuration: 3, duration: done ? 240 : null, retried: false, allowFailure: false, manual: status === 'manual', failureReason: status === 'failed' ? 'script_failure' : null, webUrl: 'https://gitlab.com/acme/till-app/-/jobs/' + nextId, ...o };
}
const stage = (name: string, jobs: Job[]): Stage => ({ name, status: jobs.some((j) => j.status === 'failed') ? 'failed' : 'success', jobs });
function pipe(status: Pipeline['status'], stages: Stage[], o: Partial<Pipeline> = {}): Pipeline {
  return { id: nextId++, iid: 12, status, sha: 'a'.repeat(40), createdAt: NOW - 20 * MIN, startedAt: NOW - 19 * MIN, finishedAt: status === 'success' || status === 'failed' ? NOW - 12 * MIN : null, duration: null, queuedDuration: 2, stages, downstream: [], eventType: 'merged_result', ...o };
}
function mr(project: string, iid: number, title: string, p: Pipeline | null, o: Partial<Mr> = {}): Mr {
  return {
    key: project + '!' + iid, iid, projectPath: project, title, webUrl: 'https://gitlab.com/' + project + '/-/merge_requests/' + iid, draft: false, sourceBranch: 'feat/b' + iid, targetBranch: 'master',
    diffHeadSha: 'b'.repeat(40), mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: false, approvedBy: [], approvalsRequired: 0, approvalsLeft: 0,
    discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - HOUR, reviewers: [], labels: [], pipeline: p, train: null, ...o,
  };
}

const green = () => pipe('success', [stage('build', [job('build:api', 'build', 'success'), job('build:till', 'build', 'success')]), stage('test', [job('unit', 'test', 'success'), job('types', 'test', 'success')]), stage('end to end', [1, 2].map((i) => job('e2e ' + i + '/2', 'end to end', 'success')))]);
const red = () => pipe('failed', [
  stage('build', [job('build:api', 'build', 'success'), job('build:till', 'build', 'success')]),
  stage('test', [job('unit', 'test', 'success'), job('types', 'test', 'success')]),
  stage('end to end', [1, 2, 3, 4].map((i) => job('e2e ' + i + '/4', 'end to end', i === 3 ? 'failed' : 'success'))),
]);

const redMr = mr(TILL, 226, 'Barcode scanner on iPad', red());
const report: TestReport = { total: 39, failed: 1, errors: 0, suites: [], failedCases: [{ suite: 'e2e', name: 'adds a scanned item', classname: 'scanner.spec.ts', status: 'failed', output: null }] };
function redEntry(m: Mr): CiEntry {
  const view = ciView({ mr: m, now: NOW, headSha: null, pushedAt: null, durations: null, jobs: null, report, verdicts: null, masterReports: [], masterFailedJobs: ['e2e 3/4'], knownFlakes: [], signatures: [], history: null, project: {} });
  return { view, mr: m, root: null, logPath: null };
}
const gm = (m: Mr, o: Partial<GlMr> = {}): GlMr => ({ mr: m, ci: null, agent: null, ...o });

const sha = (i: number) => String(i).repeat(40);
const railOf = (titles: string[], first: number) => titles.map((title, i) => ({ sha: sha(i + 1), title, mrIid: first - i, at: NOW - (i + 1) * HOUR }));

function lane(project: string, o: { gate?: boolean; status: Pipeline['status']; titles: string[] }): LaneView {
  const rail = railOf(o.titles, project === TILL ? 223 : 884);
  const jobs = o.gate ? [job('unit', 'test', 'success'), job('approve:staging', 'release', 'manual')] : [job('unit', 'test', 'running')];
  const snap: PipeSnap = { id: 5000, iid: 88, status: o.status, sha: sha(1), ref: 'master', webUrl: 'https://gitlab.com/' + project + '/-/pipelines/5000', createdAt: NOW - 3 * MIN, listedAt: NOW, jobs, jobsAt: NOW, jobsStatus: o.status };
  return {
    project,
    lane: {
      project, fetchedAt: NOW - 15_000, complete: true, errors: [], stale: false,
      master: { sha: sha(1), pipelineStatus: o.status, gate: o.gate ? { job: 'approve:staging', status: 'manual' } : null },
      staging: { sha: sha(3), tag: 'v1.115' }, production: { sha: sha(5), tag: 'v1.114' },
      notOnStaging: rail.slice(0, 2), notOnStagingKnown: true, candidate: null, chainInFlight: [], failedRelease: null,
    },
    master: snap, tag: null, base: 'https://gitlab.com/' + project, owners: {}, tags: [], rail,
    runs: [1, 2, 3, 4, 5, 6].map((i) => ({ id: 4000 + i, iid: i, sha: sha(i), status: 'success' as const, createdAt: NOW - i * HOUR, ciSecs: 540, jobs: [{ n: 'unit', s: 'success' as const, d: 130 }] })),
  };
}

const car = (iid: number, title: string, user: string, carId: number): TrainCarInfo => ({ carId, iid, title, user, target: 'master', status: 'fresh', pipelineId: 7000 + carId, pipelineStatus: 'running', startedAt: NOW - 4 * MIN, createdAt: NOW - 4 * MIN });

interface Opts { writes?: boolean; lines?: GlTabData['lines']; mrs?: GlMr[]; off?: boolean; logs?: Record<number, LogData>; forMe?: Recap['forMe'] }

const recapOf = (forMe: Recap['forMe']): Recap => ({ dayStart: NOW - 8 * HOUR, until: NOW, merged: [], releases: [], opened: [], sessions: [], activeMs: 0, mineWaiting: [], forMe, resume: [], waitingToShip: [], costUsd: null });

export function source(o: Opts = {}): Source {
  const mine = gm(mr(TILL, 224, 'Export for accountants', green(), { approvedBy: ['ana'], train: { position: 2, carId: 2, status: 'fresh', pipelineId: 7002, pipelineStatus: 'running', createdAt: NOW - 4 * MIN } }), { agent: { id: 's4', number: 4, title: 'Export' } });
  const mrs = o.mrs ?? [
    gm(redMr, { ci: redEntry(redMr), jobs: null }),
    gm(mr(TILL, 231, 'Online payments 🧾 for the café counter, with a very long title here', pipe('running', [stage('build', [job('build:api', 'build', 'success')]), stage('test', [job('unit', 'test', 'running'), job('types', 'test', 'success')])]), { draft: true }), { agent: { id: 's2', number: 2, title: 'Payments' } }),
    gm(mr(TILL, 228, 'Refund rounding', green(), { reviewers: ['Ana'], discussions: { user: 2, resolvable: 2, resolved: 0, unresolved: 2 }, conflicts: true }), { agent: { id: 's1', number: 1, title: 'Refunds' } }),
    mine,
  ];
  const lines: GlTabData['lines'] = o.lines ?? [
    { text: 'till-app master ✓✓⏸', tone: 'ok', url: 'https://gitlab.com/acme/till-app/-/pipelines/5000', ref: { kind: 'master', id: TILL }, project: TILL },
    { text: 'todo: !204 till-app Offline receipts — review requested by @Ana', tone: 'wait', url: 'https://gitlab.com/acme/till-app/-/merge_requests/204', ref: { kind: 'todo', id: '1' } },
    { text: 'todo: !229 web-shop Shorter login — review requested by @Marc', tone: 'wait', url: 'https://gitlab.com/acme/web-shop/-/merge_requests/229', ref: { kind: 'todo', id: '2' } },
    { text: 'todo: !233 web-shop Bump the router — review requested by @renovate-bot', tone: 'wait', url: 'https://gitlab.com/acme/web-shop/-/merge_requests/233', ref: { kind: 'todo', id: '3' } },
    { text: 'todos: 14 other pending', dim: true, url: 'https://gitlab.com/dashboard/todos', ref: { kind: 'todos', id: 'other' } },
    { text: '  ⚠ known flake past its deadline 2026-12-15: audit.spec.ts › keeps the trail — it licenses no retry', tone: 'bad', project: TILL },
  ];
  const gl: GlTabData = {
    mrs, lines, counts: { reviews: 3, todos: 14 }, history: emptyHistory(), masterReports: {}, pinned: [TILL, WEB],
    lanes: {
      [TILL]: lane(TILL, { gate: true, status: 'manual', titles: ['Receipt logo size', 'Faster stock search', 'Stop reporting resize noise', 'Closing titles', 'Tax rounding notes', 'Printer retry', 'Drawer opens twice'] }),
      [WEB]: lane(WEB, { status: 'running', titles: ['Map loads on scroll', 'Shorter booking form', 'Fix price on two days', 'New partner page', 'Lighter fonts'] }),
    },
    trains: { [TILL]: [car(218, 'Batch print', 'Marc', 1), car(224, 'Export for accountants', 'me', 2), car(227, 'Login copy', 'Ines', 3)] },
  };
  gl.history.trains[TILL] = [600, 620, 640, 660, 680];
  gl.grids = { [TILL]: { project: TILL, ref: 'master', runs: lane(TILL, { status: 'success', titles: ['x'] }).runs!, history: [] } };
  const cfg = { ...DEFAULT_CONFIG, gitlab: { ...DEFAULT_CONFIG.gitlab!, writeActions: o.writes ?? true } };
  const col: Pick<Collector, 'health' | 'defs'> = { health: null, defs: settingDefs([{ key: 'till-app', projectPath: TILL }]) };
  return {
    now: NOW, cfg, col: col as Collector, ctx: { order: [], nav: [], visible: [], gl: [], queue: [] }, gl: o.off ? null : gl,
    peek: () => [], recap: () => (o.forMe ? recapOf(o.forMe) : null), timeline: () => null, insights: () => null, log: (j) => o.logs?.[j.jobId] ?? null,
  };
}

const SIZES: Array<[number, number]> = [[100, 30], [140, 38], [200, 55]];
const k = (ch: string): Key => ({ t: 'char', ch });

/** Draws, then applies the keys one at a time, redrawing between them as the shell does. */
function run(m: ShipModel, keys: Key[], size: [number, number] = [140, 38], from?: ShipState) {
  let state = ship.draw(m, from ?? ship.init(), ...size).state;
  let act: Act | null | undefined;
  for (const key of keys) {
    const step = ship.key(m, state, key);
    act = step?.act;
    state = ship.draw(m, step?.state ?? state, ...size).state;
  }
  const d = ship.draw(m, state, ...size);
  return { state: d.state, act, text: d.cv.plain().join('\n'), drawn: d };
}

const at = (m: ShipModel, sel: string) => ship.draw(m, { ...ship.init(), sel }, 140, 38).state;
const press = (m: ShipModel, sel: string, ch: string) => ship.key(m, at(m, sel), k(ch))?.act;
const m0 = () => ship.model(source());

test('ship: the list says it all in a row each; moving down it changes the detail beside it, nothing to open', () => {
  const m = m0();
  const first = run(m, []);
  for (const s of ['till-app ─', 'master', '!226', '!228', 'end to end failed', 'staging     ‖ waits for you', 'production 2 behind staging', 'web-shop ─', 'train', '3 cars', 'Reviews asked of you', 'Jobs on master', 'Known flaky test past its deadline']) assert.ok(first.text.includes(s), s + '\n' + first.text);
  assert.equal(first.state.sel, m.mrs[0].key);
  const beside = (text: string) => text.split('\n').map((l) => l.slice(l.indexOf('│') + 1)).join('\n');
  const pipeline = beside(first.text);
  // the pipeline itself, not a summary: its stages, its jobs, its bars
  assert.ok(pipeline.includes('!226 Barcode scanner on iPad') && pipeline.includes('▆') && pipeline.includes('shard 3'), pipeline);
  const next = beside(run(m, [{ t: 'down' }]).text);
  assert.ok(next.includes('!224') && !next.includes('!226'), next);
});

test('ship: drafts come last in their project, under a label, in grey even when their pipeline is red', () => {
  const till = (iid: number, p: Pipeline, draft = false) => gm(mr(TILL, iid, 'Change ' + iid, p, { draft }));
  const m = ship.model(source({ mrs: [till(301, red(), true), till(302, green()), till(303, green(), true), till(304, red())] }));
  assert.deepEqual(m.mrs.map((r) => r.iid), [304, 302, 301, 303]);
  for (const size of [[100, 30], [200, 55]] as Array<[number, number]>) {
    const d = run(m, [], size).drawn;
    const list = d.cv.plain().map((l) => l.split('│')[0]);
    const colored = d.cv.lines().map((l) => l.split('│')[0]);
    const at = (what: RegExp) => list.findIndex((l) => what.test(l));
    assert.ok(at(/!302/) < at(/^ +drafts *$/) && at(/^ +drafts *$/) < at(/!301/) && at(/!301/) < at(/!303/), list.join('\n'));
    const redInk = '38;2;' + [1, 3, 5].map((i) => parseInt(CORD.red.slice(i, i + 2), 16)).join(';') + ';';
    assert.ok(colored[at(/!304/)].includes(redInk), 'a red merge request that is not a draft stays red');
    assert.ok(!colored[at(/!301/)].includes(redInk), 'a red draft is grey');
    assert.match(list[at(/!301/)], /✗/, 'and still says it failed');
    assert.doesNotMatch(list[at(/!303/)], /draft/, 'the label says it once');
  }
  const none = run(ship.model(source({ mrs: [till(302, green())] })), []).text;
  assert.doesNotMatch(none, /drafts/);
});

test('ship: every row is reached with right, down and left, in sight, at every size', () => {
  for (const size of SIZES) {
    const m = m0();
    const seen = new Set<string>();
    let state = run(m, [], size).state;
    for (const h of m.heads) {
      state = run(m, [], size, { ...state, sel: h.key }).state;
      for (const key of [h.key, ...h.kids]) {
        const d = ship.draw(m, state, ...size);
        for (const l of d.cv.lines()) assert.equal(visibleWidth(l), size[0]);
        assert.equal(d.state.sel, key);
        assert.ok(d.hits.some((x) => x.id === key), size + ': ' + key + ' is off screen');
        seen.add(key);
        state = ship.key(m, d.state, { t: key === h.key ? 'right' : 'down' })!.state;
        if (!h.kids.length) state = { ...state, open: null };
      }
      if (h.kids.length) assert.equal(ship.key(m, state, { t: 'left' })!.state.sel, h.key);
    }
    assert.deepEqual([...seen], m.order);
  }
});

test('ship: the arrows stay on their side: the list never runs into what a row holds', () => {
  const m = m0();
  let state = ship.key(m, run(m, []).state, { t: 'home' })!.state;
  const walked = [state.sel];
  for (let i = 0; i < 20; i++) { state = ship.key(m, state, { t: 'down' })!.state; if (state.sel !== walked.at(-1)) walked.push(state.sel); }
  assert.deepEqual(walked, m.heads.map((h) => h.key));
});

test('ship: a release row stands for its pipeline: y copies the gate, its detail says what is where', () => {
  const m = m0();
  const s = at(m, 'rail:' + TILL);
  const act = ship.key(m, s, k('y'))!.act;
  assert.ok(act?.t === 'do' && act.action.t === 'copy' && /\/play$/.test(act.action.text));
  const text = run(m, [], [140, 60], s).text;
  for (const x of ['Production', 'v1.114', 'Staging', 'v1.115', '2 behind', 'Closing titles', 'on staging v1.115']) assert.ok(text.includes(x), x + '\n' + text);
});

test('ship: long job names are cut in the middle, so matrix jobs stay apart', () => {
  const names = ['test:unit: [@shop/admin-web, 24]', 'test:unit: [@shop/tokens, 24]'].map((n) => fitJob(n, 22));
  assert.notEqual(names[0], names[1]);
  for (const n of names) assert.equal(n.length, 22);
  assert.equal(fitJob('static', 22), 'static');
});

test('ship: an unreviewed conflict, a draft and open threads are said in words', () => {
  const m = m0();
  const text = m.mrs.map((r) => run(m, [], [200, 55], at(m, r.key)).text).join('\n');
  for (const s of ['Conflicts with master', 'Draft.', '2 unresolved threads', 'end to end failed', 'no reviewer yet']) assert.ok(text.includes(s), s + '\n' + text);
});

test('ship: on the gate, y copies the play command and runs nothing', () => {
  const m = m0();
  const r = run(m, [k('y')], [140, 38], at(m, 'g:' + TILL + ':staging'));
  assert.equal(r.act?.t, 'do');
  assert.ok(r.act?.t === 'do' && r.act.action.t === 'copy' && /\/play$/.test(r.act.action.text));
});

test('ship: enter goes deeper like right, never out of the terminal; o opens GitLab; y copies the link', () => {
  const m = m0();
  for (const id of ['mr:' + TILL + '!228', 'mr:' + redMr.key]) {
    const r = ship.key(m, at(m, id), { t: 'enter' })!;
    assert.deepEqual([r.act, r.state.open?.id], [undefined, id]);
  }
  const none = press(m, 'mr:' + redMr.key, 'o');
  assert.deepEqual(none, { t: 'do', action: { t: 'gl-link', kind: 'open', url: redMr.webUrl, label: '!226' } });
  assert.deepEqual(press(m, 'mr:' + TILL + '!228', 'y'), { t: 'do', action: { t: 'gl-link', kind: 'copy-url', url: 'https://gitlab.com/' + TILL + '/-/merge_requests/228', label: '!228' } });
  assert.deepEqual(press(m, 'mr:' + TILL + '!228', 'm'), { t: 'go', view: 'board', open: 's1' });
});

test('ship: CI, snooze and write actions go through the runner with the MR id', () => {
  const m = m0();
  const sel = 'mr:' + TILL + '!228';
  const id = sel;
  assert.deepEqual(press(m, sel, 's'), { t: 'do', action: { t: 'ci', id, kind: 'brief' } });
  assert.deepEqual(press(m, sel, 'M'), { t: 'do', action: { t: 'ci', id, kind: 'merge' } });
  assert.deepEqual(press(m, sel, 'z'), { t: 'do', action: { t: 'snooze', id, mode: 'time' } });
  const reviewer = press(m, sel, 'R');
  assert.ok(reviewer?.t === 'ask');
  assert.deepEqual(reviewer.then('marc'), { t: 'do', action: { t: 'write', id, kind: 'reviewer', arg: 'marc' } });
  assert.equal(reviewer.then(''), null);
  const threads = press(m, sel, 't');
  assert.ok(threads?.t === 'pick');
  assert.equal(threads.options.length, 2);
  assert.deepEqual(threads.options[1].act, { t: 'do', action: { t: 'write', id, kind: 'resolve', arg: '2' } });
});

test('ship: with write actions off, nothing writes and each says why', () => {
  const m = ship.model(source({ writes: false }));
  const sel = 'mr:' + TILL + '!228';
  for (const ch of ['R', 't']) {
    const act = press(m, sel, ch);
    assert.ok(act?.t === 'flash' && act.text.includes('gitlab.writeActions'), ch);
  }
  for (const c of ship.commands(m, at(m, sel)).filter((c) => c.cmd.startsWith('write:'))) assert.equal(c.act.t, 'flash', c.cmd);
});

test('ship: every command of the view is offered on a merge request with an owner', () => {
  const m = m0();
  const got = new Set(ship.commands(m, at(m, 'mr:' + TILL + '!224')).map((c) => c.cmd));
  for (const cmd of ['ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge', 'snooze:time', 'snooze:change', 'open', 'copy-url', 'write:draft', 'write:reviewer', 'write:label-add',
    'write:label-remove', 'write:resolve', 'log', 'log:auto', 'jump', 'pin-project', 'retry-job', 'job-grid', 'train'] as const) assert.ok(got.has(cmd), cmd);
});

test('ship: pin-project writes the setting of a project with a checkout, and says so otherwise', () => {
  const m = m0();
  assert.deepEqual(press(m, 'mr:' + TILL + '!228', 'P'), { t: 'do', action: { t: 'setting', id: 'pin:' + TILL, value: false } });
  const other = press(m, 'c:' + WEB + ':' + sha(1), 'P');
  assert.ok(other?.t === 'flash' && other.text.includes('no local checkout'));
});

test('ship: the train command lands on the car of the merge request', () => {
  const m = m0();
  const sel = 'mr:' + TILL + '!224';
  const train = ship.commands(m, at(m, sel)).find((c) => c.cmd === 'train')!.act;
  assert.deepEqual(train, { t: 'go', view: 'ship', open: 'train:' + TILL + '!224' });
  assert.equal(ship.open(m, at(m, sel), 'train:' + TILL + '!224').sel, 't:' + TILL + '!224');
});

test('ship: bots fold into a count that opens as a list; reviews from people come first', () => {
  const m = m0();
  assert.deepEqual(m.people.map((p) => p.author), ['Ana', 'Marc']);
  assert.equal(m.bots.length, 1);
  const act = ship.key(m, at(m, 'bots'), { t: 'right' })!.act;
  assert.ok(act?.t === 'pick' && act.options[0].label.startsWith('!233'));
});

test('ship: the selection that vanished moves to its neighbour', () => {
  const m = m0();
  const s = at(m, 'mr:' + TILL + '!228');
  const smaller = ship.model(source({ mrs: source().gl!.mrs.filter((x) => x.mr.iid !== 228) }));
  const after = ship.draw(smaller, s, 140, 38).state;
  assert.equal(after.sel, smaller.order[s.at]);
});

test('ship: GitLab off and nothing read say so and take no key', () => {
  const m = ship.model(source({ off: true }));
  const d = ship.draw(m, ship.init(), 100, 30);
  assert.match(d.cv.plain().join('\n'), /GitLab is off/);
  assert.equal(ship.key(m, d.state, { t: 'down' }), null);
  assert.deepEqual(ship.commands(m, d.state), []);
  const empty = ship.model(source({ mrs: [], lines: [] }));
  assert.match(run(empty, [{ t: 'end' }], [140, 55]).text, /no open merge request/);
});

test('ship: opening a red merge request shows stages, shards open on the failure, and the failing line of the log first', () => {
  const base = ship.model(source());
  const failed = base.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).flatMap((r) => ('members' in r ? r.members : [r])).find((j) => j.status === 'failed')!;
  const logLines = [...Array.from({ length: 60 }, (_, i) => 'setup step ' + i), '  ✘ scanner.spec.ts › adds a scanned item', 'expected 1 item in the basket, received 0', ...Array.from({ length: 60 }, (_, i) => 'teardown ' + i)];
  const m = ship.model(source({ logs: {} }));
  const logs: Record<number, LogData> = {};
  const job = m.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).flatMap((r) => ('members' in r ? r.members : [r])).find((j) => j.name === failed.name)!;
  logs[job.log!.jobId] = { lines: logLines, totalBytes: 100, truncated: false, fetchedAt: NOW, error: null, loading: false };
  const withLog: ShipModel = { ...m, log: (j) => logs[j.jobId] ?? null };
  for (const size of SIZES) {
    const r = run(withLog, [{ t: 'right' }], size, at(withLog, 'mr:' + redMr.key));
    for (const l of r.drawn.cv.lines()) assert.equal(visibleWidth(l), size[0]);
    assert.ok(r.text.includes('!226 Barcode scanner on iPad'), r.text);
    assert.ok(r.text.includes('probably not your change'), r.text);
    assert.ok(r.text.includes('shard 3'), r.text);
    assert.ok(r.text.includes('✘ scanner.spec.ts'), size + '\n' + r.text);
    assert.ok(!r.text.includes('teardown 59'), 'it opens on the failure, not on the end');
  }
});

/** The red MR opened, its log loaded, the cursor on the failed shard. */
function opened(o: Opts = {}) {
  const m = ship.model(source(o));
  const s = run(m, [{ t: 'right' }], [140, 38], at(m, 'mr:' + redMr.key)).state;
  return { m, s };
}

test('ship: r asks first and names the verdict; never on a passing job or with writes off', () => {
  const { m, s } = opened();
  const act = ship.key(m, s, k('r'))!.act;
  assert.ok(act?.t === 'confirm', JSON.stringify(act));
  assert.match(act.text, /retry e2e 3\/4\? also red on master/);
  assert.ok(!act.text.includes('—'));
  assert.ok(act.action.t === 'retry-job' && act.action.target.name === 'e2e 3/4');
  const up = run(m, [{ t: 'up' }, k('r')], [140, 38], s).act;
  assert.equal(up?.t, 'flash');
  const off = opened({ writes: false });
  const refused = ship.key(off.m, off.s, k('r'))!.act;
  assert.ok(refused?.t === 'flash' && refused.text.includes('gitlab.writeActions'));
});

test('ship: in the opened view o opens the job under the cursor, and left goes back one level at a time', () => {
  const { m, s } = opened();
  const o = ship.key(m, s, k('o'))!.act;
  assert.ok(o?.t === 'do' && o.action.t === 'gl-link' && o.action.label === 'job e2e 3/4');
  const focused = run(m, [k('v')], [140, 38], s).state;
  assert.equal(focused.open?.log?.focus, true);
  const back = run(m, [{ t: 'left' }], [140, 38], focused).state;
  assert.equal(back.open?.log?.focus, false, 'first the log gives the keys back');
  const closed = run(m, [{ t: 'left' }], [140, 38], back).state;
  assert.equal(closed.open, null);
  assert.equal(closed.sel, 'mr:' + redMr.key);
});

test('ship: the log search is typed at the shell and lands on the match; f follows', () => {
  const m0_ = ship.model(source());
  const jobId = m0_.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).flatMap((r) => ('members' in r ? r.members : [r])).find((j) => j.status === 'failed')!.log!.jobId;
  const logs = { [jobId]: { lines: Array.from({ length: 100 }, (_, i) => (i === 80 ? 'the needle 12 q' : 'line ' + i)), totalBytes: 1, truncated: false, fetchedAt: NOW, error: null, loading: false } };
  const m: ShipModel = { ...m0_, log: (j) => logs[j.jobId] ?? null };
  const s = run(m, [{ t: 'right' }], [140, 38], at(m, 'mr:' + redMr.key)).state;
  const ask = ship.key(m, s, k('/'))!.act;
  assert.ok(ask?.t === 'ask');
  const go = ask.then('needle 12 q');
  assert.deepEqual(go, { t: 'go', view: 'ship', open: 'search:needle 12 q' });
  const found = ship.open(m, s, 'search:needle 12 q');
  const text = ship.draw(m, found, 140, 38).cv.plain().join('\n');
  assert.ok(text.includes('the needle 12 q') && text.includes('1 of 1'), text);
  assert.equal(ship.key(m, ship.draw(m, found, 140, 38).state, k('f'))!.state.open?.log?.follow, true);
});

test('ship: a log line cannot write to the terminal', () => {
  const m0_ = ship.model(source());
  const jobId = m0_.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).flatMap((r) => ('members' in r ? r.members : [r])).find((j) => j.status === 'failed')!.log!.jobId;
  const data: LogData = { lines: ['\x1b]0;stolen\x07\x1b[2Jplain\rtext'], totalBytes: 1, truncated: false, fetchedAt: NOW, error: null, loading: false };
  const m: ShipModel = { ...m0_, log: (j) => (j.jobId === jobId ? data : null) };
  const r = run(m, [{ t: 'right' }], [140, 38], at(m, 'mr:' + redMr.key));
  const out = r.drawn.cv.lines().join('');
  assert.ok(r.text.includes('plaintext'), r.text);
  assert.ok(!r.text.includes('stolen') && !r.text.includes('2J'), r.text);
  assert.ok(!out.includes('\x1b]') && !out.includes('\x1b[2J') && !out.includes('\x07') && !out.includes('\r'));
});

test('ship: a pipeline and a car open, the master gate copies its play command', () => {
  const m = m0();
  const master = run(m, [{ t: 'right' }], [140, 38], at(m, 'g:' + TILL + ':staging')).state;
  assert.equal(master.open?.id, 'master:' + TILL);
  const r = run(m, [k('y')], [140, 38], master);
  assert.ok(r.act?.t === 'do' && r.act.action.t === 'copy', 'the cursor starts on the gate');
  const carOpen = run(m, [{ t: 'right' }], [140, 38], at(m, 't:' + TILL + '!224'));
  assert.match(carOpen.text, /Car 2 of 3 on the till-app train, yours, line 4/);
  assert.match(carOpen.text, /Waits on !218\. If it fails, !227 restart/);
});

test('ship: ids from other views open the right thing, whatever their case', () => {
  const m = m0();
  assert.equal(ship.open(m, ship.init(), 'mr:' + (TILL + '!226').toUpperCase()).open?.id, 'mr:' + redMr.key);
  assert.equal(ship.open(m, ship.init(), 'todo:2').sel, 'rev:2');
  assert.equal(ship.open(m, ship.init(), 'grid:' + TILL).sel, 'grid:' + TILL);
  assert.equal(ship.open(m, ship.init(), 'mr:acme/gone!1').open, null);
});

test('ship: a click selects first, then opens', () => {
  const m = m0();
  const id = 'mr:' + TILL + '!228';
  const picked = ship.click(m, at(m, m.order[0]), id)!.state;
  assert.equal(picked.sel, id);
  assert.equal(picked.open, null);
  assert.equal(ship.click(m, picked, id)!.state.open?.id, id);
});

test('ship: a failed job on a rail offers the retry, after a question', () => {
  const src = source();
  const till = src.gl!.lanes![TILL];
  till.master!.jobs = [job('unit', 'test', 'failed')];
  till.master!.status = 'failed';
  till.lane.master.pipelineStatus = 'failed';
  const m = ship.model(src);
  assert.match(run(m, []).text, /staging +✗ 1 job failed/);
  const act = press(m, 'j:' + TILL + ':unit', 'r');
  assert.ok(act?.t === 'confirm' && act.action.t === 'retry-job' && act.action.target.name === 'unit', JSON.stringify(act));
  const log = run(m, [k('v')], [140, 38], at(m, 'j:' + TILL + ':unit')).state.open;
  assert.equal(log?.log?.focus, true, 'v goes straight to the log of that job');
});

test('ship: before the first poll nothing is said to be empty', () => {
  const src = source({ mrs: [], lines: [] });
  src.col.health = { master: null, reviews: 0, ageMs: null, stale: 'fresh', auth: false };
  const text = run(ship.model(src), [{ t: 'end' }], [140, 55]).text;
  assert.match(text, /GitLab not read yet/);
  assert.ok(!text.includes('no open merge request'));
});

/** Five bot requests listed upstream out of 22, as the GitLab section cuts them. */
const botLines: GlTabData['lines'] = [1, 2, 3, 4, 5].map((i) => ({ text: 'todo: !' + (300 + i) + ' web-shop Bump library ' + i + ' — review requested by @project_1234_bot_ab12', tone: 'wait', url: 'https://gitlab.com/acme/web-shop/-/merge_requests/' + (300 + i), ref: { kind: 'todo', id: String(i) } }));
const manyAsked = () => source({ lines: botLines, forMe: [
  ...Array.from({ length: 17 }, (_, i) => ({ ref: 'web-shop!' + (301 + i), title: 'Bump library ' + i, author: i % 2 ? 'project_1234_bot_ab12' : 'release-bot', url: 'https://gitlab.com/acme/web-shop/-/merge_requests/' + (301 + i) })),
  ...['Ana', 'Marc', 'Ines', 'Ana', 'Marc'].map((author, i) => ({ ref: 'till-app!' + (400 + i), title: 'Human change ' + i, author, url: 'https://gitlab.com/acme/till-app/-/merge_requests/' + (400 + i) })),
] });
const asked22 = (src: Source): Source => ({ ...src, gl: { ...src.gl!, counts: { reviews: 22, todos: 14 } } });

test('ship: reviews come from the full list, people apart from bots', () => {
  const m = ship.model(asked22(manyAsked()));
  assert.equal(m.people.length, 5);
  assert.equal(m.bots.length, 17);
  assert.equal(m.unlisted, 0);
  const text = run(m, [], [140, 55], at(m, 'reviews')).text;
  assert.ok(text.includes('5 from people') && text.includes('17 from bots'), text);
  assert.ok(text.includes('Human change 4'), text);
  // a bot's todo lands on the folded line
  assert.equal(ship.open(m, ship.init(), 'todo:1').sel, 'bots');
  // and a person's keeps its own id, so that space lands on it
  const line: GlTabData['lines'][number] = { text: 'todo: !400 till-app Human change 0 — review requested by @Ana', tone: 'wait', url: 'https://gitlab.com/acme/till-app/-/merge_requests/400', ref: { kind: 'todo', id: '900' } };
  const listed = manyAsked();
  const one = ship.model(asked22({ ...listed, gl: { ...listed.gl!, lines: [line] } }));
  assert.equal(ship.open(one, ship.init(), 'todo:900').sel, 'rev:900');
});

test('ship: without the full list it says how many are not listed, never "0 from people"', () => {
  const m = ship.model(asked22(source({ lines: botLines })));
  const text = run(m, [], [140, 55], at(m, 'reviews')).text;
  assert.ok(text.includes('5 from bots') && text.includes('17 not listed'), text);
  assert.ok(!text.includes('from people'), text);
});

/** The master pipeline with an old job two days before, a gate and a deploy played hours later. */
function longPipeline() {
  const src = source();
  const till = src.gl!.lanes![TILL];
  const ran = (name: string, stage: string, fromMin: number, mins: number): Job => job(name, stage, 'success', { startedAt: NOW - 10 * HOUR + fromMin * MIN, finishedAt: NOW - 10 * HOUR + (fromMin + mins) * MIN, duration: mins * 60 });
  till.master!.jobs = [ran('lint', 'check', -48 * 60, 3), ran('build', 'build', 0, 30), ran('unit', 'test', 31, 25), ran('e2e', 'test', 57, 33), ran('deploy', 'deploy', 7 * 60, 4)];
  return ship.model(src);
}

test('ship: a pipeline spread over days keeps its bars apart, its ticks apart and says the outliers in words', () => {
  const m = longPipeline();
  for (const size of [[100, 30], [140, 38], [200, 55]] as Array<[number, number]>) {
    // the bars of each job, with the finished stages opened
    const from = ship.open(m, ship.init(), 'master:' + TILL);
    const text = run(m, [], size, { ...from, open: { ...from.open!, toggled: m.details['master:' + TILL].blocks.map(stageKey) } }).text;
    // a wide window has the log beside the jobs: only the jobs are read
    const rows = text.split('\n').map((l) => l.split('│')[0].trimEnd());
    const axis = rows.find((r) => /\bJobs +0 /.test(r))!;
    const labels = axis.slice(axis.lastIndexOf('Jobs') + 4).trim().split(/ {2,}/);
    assert.equal(labels.pop(), 'minutes', axis);
    assert.ok(labels.length >= 3 && labels.every((l) => /^\d+$/.test(l)), axis);
    const bar = (name: string) => rows.find((r) => r.includes(' ' + name + ' ') && r.includes('▆'))!;
    assert.ok(bar('build').indexOf('▆') < bar('unit').indexOf('▆') && bar('unit').indexOf('▆') < bar('e2e').indexOf('▆'), text);
    assert.ok((bar('e2e').match(/▆/g) ?? []).length > 8, 'a third of the window is a third of the width\n' + text);
    assert.match(rows.find((r) => / deploy /.test(r) && r.includes('later'))!, /ran 5h later/);
    assert.match(rows.find((r) => / lint /.test(r))!, /ran 1d earlier|ran 2d earlier/);
  }
});

test('ship: the time window leaves one stuck job out', () => {
  const at = (min: number) => min * MIN;
  const run_ = runWindow([{ start: at(0), secs: 300 }, { start: at(5), secs: 2 * 86_400 }, { start: at(6), secs: 240 }]);
  assert.deepEqual(run_, { t0: 0, end: at(10) });
  assert.ok(ticks(2880, 60).marks.every((t) => /^\d+h$/.test(t.text)), 'two days are counted in hours');
  for (const mins of [0.5, 7, 90, 600, 2880, 40_000]) {
    for (const cells of [30, 80, 150]) {
      const { marks } = ticks(mins, cells);
      marks.slice(1).forEach((t, i) => assert.ok(t.x > marks[i].x + marks[i].text.length + 1, mins + ' ' + cells + ' ' + JSON.stringify(marks)));
    }
  }
});

test('ship: five-digit ids never touch the title, in the table, the rails and what is asked', () => {
  const big = gm(mr(TILL, 10098, 'Refund rounding', green()));
  const src = source({ mrs: [big], forMe: [{ ref: 'web-shop!10233', title: 'Shorter login', author: 'Ana', url: 'https://gitlab.com/acme/web-shop/-/merge_requests/10233' }] });
  src.gl!.lanes![TILL].rail![0].mrIid = 10097;
  const m = ship.model(src);
  for (const size of [[100, 70], [140, 55], [200, 55]] as Array<[number, number]>) {
    const text = [m.mrs[0].key, 'rail:' + TILL, 'reviews'].map((x) => run(m, [], size, at(m, x)).text).join('\n');
    for (const s of [/!10098 {2}Refund rounding/, /!10097 {2}Receipt logo size/, /!10233 {2}Shorter login/]) assert.match(text, s, size + '\n' + text);
    // the shorter ids stay in the same column
    const rows = text.split('\n');
    assert.equal(rows.find((r) => r.includes('Receipt logo'))!.indexOf('Receipt'), rows.find((r) => r.includes('Faster stock'))!.indexOf('Faster'));
  }
});

test('ship: a rail mark keeps its whole version, and both marks show on one commit', () => {
  const src = source();
  const till = src.gl!.lanes![TILL];
  till.lane.staging = { sha: sha(3), tag: 'v1.250.0' };
  till.lane.production = { sha: sha(5), tag: 'v1.249.12' };
  const web = src.gl!.lanes![WEB];
  web.lane.staging = { sha: sha(3), tag: 'v1.250.0' };
  web.lane.production = { sha: sha(3), tag: 'v1.250.0' };
  const m = ship.model(src);
  for (const size of SIZES) {
    const text = ['rail:' + TILL, 'rail:' + WEB].map((x) => run(m, [], [size[0], 60], at(m, x)).text).join('\n');
    for (const s of ['on staging v1.250.0', 'on prod v1.249.12', 'on staging and production v1.250.0']) assert.ok(text.includes(s), size[0] + ' ' + s + '\n' + text);
  }
});

test('ship: a title that does not fit loses its conventional prefix before anything else', () => {
  const long = 'fix(accounting): round the VAT of every line before the total is added up for the export';
  const src = source({ mrs: [gm(mr(TILL, 77, long, green()))] });
  src.gl!.lanes![TILL].rail![0].title = long;
  const m = ship.model(src);
  const narrow = [...run(m, [], [100, 70], at(m, 'rail:' + TILL)).text.split('\n')].filter((r) => r.includes('round the VAT'));
  assert.equal(narrow.length, 2, narrow.join('\n'));
  for (const r of narrow) assert.ok(!r.includes('fix('), r);
  assert.ok(run(m, [], [220, 70]).text.includes(long), 'the whole title where it fits');
});

test('ship: the page opens on my first merge request, and right shows its pipeline', () => {
  const m = m0();
  assert.equal(run(m, []).state.sel, m.mrs[0].key);
  assert.equal(run(m, [{ t: 'right' }]).state.open?.id, m.mrs[0].key);
});

test('ship: n and N walk my merge requests inside a pipeline; back lands on the one on screen', () => {
  const m = m0();
  const one = run(m, [{ t: 'right' }]).state;
  const two = run(m, [k('n')], [140, 38], one).state;
  assert.equal(two.open?.id, m.mrs[1].key);
  assert.equal(run(m, [k('N')], [140, 38], two).state.open?.id, m.mrs[0].key);
  assert.equal(run(m, [k('N')], [140, 38], one).state.open?.id, m.mrs.at(-1)!.key);
  assert.equal(run(m, [{ t: 'left' }], [140, 38], two).state.sel, m.mrs[1].key);
});

test('ship: in a window too short for the list, the selected row stays in sight and the rest is counted', () => {
  const m = m0();
  for (const h of m.heads) {
    const d = ship.draw(m, at(m, h.key), 140, 14);
    assert.ok(d.hits.some((x) => x.id === h.key), h.key + '\n' + d.cv.plain().join('\n'));
    assert.match(d.cv.plain().join('\n'), /[↑↓] \d/);
  }
});

test('ship: the log opens by itself on a failed job, and only on v for a passed one', () => {
  const { m, s } = opened();
  const rows = m.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).flatMap((r) => ('members' in r ? r.members : [r]));
  const passed = rows.find((j) => j.status === 'success' && j.log)!;
  const withLog: ShipModel = { ...m, log: () => ({ lines: ['only line of the log'], totalBytes: 1, truncated: false, fetchedAt: NOW, error: null, loading: false }) };
  const text = (st: ShipState) => ship.draw(withLog, st, 140, 50).cv.plain().join('\n');
  assert.ok(text(s).includes('only line of the log'), text(s));
  const onPassed = { ...s, open: { ...s.open!, job: passed.key } };
  assert.ok(!text(onPassed).includes('only line of the log'), text(onPassed));
  assert.ok(text(ship.key(withLog, onPassed, k('v'))!.state).includes('only line of the log'));
});

test('ship: a job that failed on master opens the pipeline where it last failed', () => {
  const src = source();
  const runs = src.gl!.grids![TILL].runs;
  // it failed twice: the newest of the two is the one to open
  const ids = [...runs].map((r) => r.id).sort((a, b) => a - b);
  for (const run of runs) if (ids.slice(-3, -1).includes(run.id)) run.jobs = run.jobs.map((j, i) => (i ? j : { ...j, s: 'failed' }));
  const m = ship.model(src);
  const g = m.grids[0];
  const r = g.rows.find((x) => x.failed)!;
  const id = 'run:' + g.project + ':' + r.name;
  assert.ok(m.heads.find((h) => h.key === 'grid')!.kids.includes(id));
  assert.ok(r.failed!.endsWith('/' + ids.at(-2)), r.failed!);
  assert.match(r.failed!, new RegExp('^https://gitlab\\.com/' + g.project + '/-/pipelines/\\d+$'));
  for (const act of [press(m, id, 'o'), ship.key(m, at(m, id), { t: 'enter' })!.act]) assert.ok(act?.t === 'do' && act.action.t === 'gl-link' && act.action.url === r.failed);
});

test('ship: the parts of a job show at once, passed ones too; enter on the job folds them', () => {
  const { m, s } = opened();
  const shard = m.details['mr:' + redMr.key].blocks.flatMap((b) => b.rows).find((r) => 'members' in r)!;
  assert.ok('members' in shard);
  const calm: ShipModel = { ...m, details: { ...m.details, ['mr:' + redMr.key]: { ...m.details['mr:' + redMr.key], blocks: [{ name: 'test', rows: [{ ...shard, members: shard.members.map((j) => ({ ...j, status: 'success' as const })) }] }] } } };
  const at0 = { ...s, open: { ...s.open!, job: shard.key } };
  const text = (st: ShipState) => ship.draw(calm, st, 140, 40).cv.plain().join('\n');
  assert.ok(text(at0).includes('shard 1') && text(at0).includes('shard 2'), text(at0));
  assert.ok(!text(ship.key(calm, at0, { t: 'enter' })!.state).includes('shard 1'));
});

test('ship: each project has its block, its release first, then its merge requests with their stages by name', () => {
  const till = (iid: number, title: string) => gm(mr(TILL, iid, title, green()));
  const shop = (iid: number, title: string) => gm(mr(WEB, iid, title, green()));
  const m = ship.model(source({ mrs: [shop(880, 'Map pins'), till(224, 'Export'), shop(881, 'Booking form'), till(228, 'Refunds')] }));
  assert.deepEqual(m.heads.map((h) => h.key).filter((k) => /^(rail|mr):/.test(k)), ['rail:' + TILL, 'mr:' + TILL + '!224', 'mr:' + TILL + '!228', 'rail:' + WEB, 'mr:' + WEB + '!880', 'mr:' + WEB + '!881'].map((k) => (k.startsWith('mr:') ? m.mrs.find((r) => k === 'mr:' + r.project + '!' + r.iid)!.key : k)));
  const wide = run(m, [], [260, 55]).text.split('\n').map((l) => l.split('│')[0]);
  const at = (what: RegExp) => wide.findIndex((l) => what.test(l));
  assert.ok(at(/^ +till-app ─/) < at(/!224/) && at(/!228/) < at(/^ +web-shop ─/) && at(/^ +web-shop ─/) < at(/!880/), wide.join('\n'));
  assert.match(wide[at(/!224/)], /build ✓ +test ✓ +end to end ✓/);
  assert.match(run(m, [], [100, 30]).text, /✓ 3\/3/, 'no room for names: how many stages passed');
});

/** The till released: its tag pipeline is deploying, the branch's own has finished. */
function releasing(running: Job['status'] = 'running') {
  const src = source();
  const till = src.gl!.lanes![TILL];
  till.master!.status = 'success';
  till.lane.master.pipelineStatus = 'success';
  till.master!.jobs = [job('unit', 'test', 'success'), job('types', 'test', 'success'), job('api', 'deploy', 'success'), job('web', 'deploy', 'success')];
  till.tag = { ...till.master!, id: 6000, ref: 'v1.115', status: 'running', jobs: [job('package:api', 'package', 'success'), job('package:web', 'package', 'success'), job('deploy:api', 'deploy', running), job('deploy:web', 'deploy', 'created')] };
  return src;
}
const column = (text: string) => text.split('\n').map((l) => l.slice(l.indexOf('│') + 1)).join('\n');

test('ship: a release reads as staging then production, each with its stages, what runs and its commits', () => {
  const m = ship.model(releasing());
  const text = column(run(m, [], [200, 55], at(m, 'rail:' + TILL)).text);
  const order = [/Staging +v1\.115/, /✓ test +✓ deploy/, /not on staging yet/, /Receipt logo size/, /Production +v1\.114/, /✓ package +◐ deploy 0\/2/, /◐ +deploy:api/, /on staging, not in production/, /Stop reporting resize noise/, /\n +in production/, /Tax rounding notes/];
  const found = order.map((r) => text.search(r));
  assert.ok(found.every((x, i) => x >= 0 && (i === 0 || x > found[i - 1])), found.join(' ') + '\n' + text);
  // → on production's line opens the pipeline on what is running there
  const open = run(m, [{ t: 'right' }], [200, 55], at(m, 'p:' + TILL + ':production'));
  assert.equal(open.state.open?.job, 'job:deploy:api@6000');
});

test('ship: a finished stage is one line until opened, and never folds the job under the cursor', () => {
  const m = ship.model(releasing());
  const from = run(m, [{ t: 'right' }], [200, 55], at(m, 'p:' + TILL + ':production')).state;
  const text = (st: ShipState, of: ShipModel = m) => ship.draw(of, st, 200, 55).cv.plain().join('\n');
  assert.match(text(from), /staging and checks, master[^]*✓ 2 jobs[^]*production, v1\.115[^]*deploy:api/);
  assert.ok(!/ unit | package:web /.test(text(from)), text(from));
  const first = { ...from, open: { ...from.open!, job: stageKey(m.details['master:' + TILL].blocks[0]) } };
  const opened = ship.key(m, first, { t: 'enter' })!.state;
  assert.match(text(opened), / unit /);
  assert.ok(!/ unit /.test(text(ship.key(m, opened, { t: 'enter' })!.state)));
  // the deploy it was watching finishes: it stays on screen, under the cursor
  const later = releasing('success');
  later.gl!.lanes![TILL].tag!.jobs![3].status = 'success';
  const after = ship.model(later);
  const drawn = ship.draw(after, from, 200, 55);
  assert.equal(drawn.state.open?.job, 'job:deploy:api@6000');
  assert.match(drawn.cv.plain().join('\n'), / deploy:api /);
});

test('ship: the log keeps its place whether the job has one or not, beside the jobs when the window is wide', () => {
  const m: ShipModel = { ...ship.model(releasing()), log: () => ({ lines: ['only line of the log'], totalBytes: 1, truncated: false, fetchedAt: NOW, error: null, loading: false }) };
  for (const size of [[140, 38], [200, 55]] as Array<[number, number]>) {
    const on = run(m, [{ t: 'right' }], size, at(m, 'p:' + TILL + ':production')).state;
    const place = (job: string) => ship.draw(m, { ...on, open: { ...on.open!, job } }, ...size).hits.find((h) => h.id === 'log');
    const [running, waiting] = [place('job:deploy:api@6000'), place('job:deploy:web@6000')];
    assert.deepEqual(waiting, running, size.join('x'));
    assert.equal(running!.x > 0, size[0] >= 170);
  }
});

test('ship: a production gate on the branch pipeline waits under production, whatever its name', () => {
  // the web-shop gates production by hand on master, like a project whose job is called "release"
  RELEASE_PROFILES[WEB] = { staging: { kind: 'deployments', environment: 'staging' }, production: { kind: 'deployments', environment: 'prod' }, defaultBranch: 'master', productionGate: 'release', productionGateOn: 'master', candidate: 'staging' };
  try {
    const src = source();
    const web = src.gl!.lanes![WEB];
    web.master!.status = 'success';
    web.lane.master.pipelineStatus = 'success';
    web.master!.jobs = [job('unit', 'test', 'success'), job('release', 'release', 'manual')];
    web.lane.notOnStaging = [];
    web.lane.candidate = { tag: null, sha: sha(3), notOnProduction: web.rail!.slice(2, 4), known: true, gate: null };
    const m = ship.model(src);
    const rail = m.rails.find((r) => r.project === WEB)!;
    assert.equal(rail.say, 'production waits for you');
    assert.deepEqual(rail.tracks.map((t) => t.state.text), ['✓ up to date', '‖ waits for you, 2 behind']);
    assert.ok(m.items['g:' + WEB + ':production'].copy && !m.items['g:' + WEB + ':staging']);
  } finally {
    delete RELEASE_PROFILES[WEB];
  }
});

test('ship: production behind staging with no release tag yet is not called up to date', () => {
  const m = ship.model(source());
  const till = m.rails.find((r) => r.project === TILL)!;
  assert.equal(till.tracks[1].state.text, '2 behind staging');
});

test('ship: a stage that finishes under the cursor keeps its shard line', () => {
  const src = releasing();
  const till = src.gl!.lanes![TILL];
  till.tag!.jobs = [job('package', 'package', 'success'), job('e2e 1/2', 'deploy', 'running'), job('e2e 2/2', 'deploy', 'success')];
  const from = run(ship.model(src), [{ t: 'right' }], [200, 55], at(ship.model(src), 'p:' + TILL + ':production')).state;
  const on = { ...from, open: { ...from.open!, job: 'shard:e2e@6000' } };
  till.tag!.jobs[1].status = 'success';
  assert.equal(ship.draw(ship.model(src), on, 200, 55).state.open?.job, 'shard:e2e@6000');
});

test('ship: a running job says its count and the time left beside its bar, the longest one of the pipeline', () => {
  const src = source();
  const m231 = src.gl!.mrs.find((m) => m.mr.iid === 231)!;
  src.gl!.history.jobs[m231.mr.projectPath] = Array.from({ length: 6 }, () => ({ name: 'unit', status: 'success', duration: 14 * 60 })) as never;
  src.gl!.testProgress = () => ({ done: 164, total: 293, failed: 0 });
  const m = ship.model(src);
  for (const size of [[100, 30], [140, 38], [200, 55]] as Array<[number, number]>) {
    const text = run(m, [], size, ship.open(m, ship.init(), 'mr:' + m231.mr.key)).text;
    const row = text.split('\n').find((l) => / unit /.test(l) && l.includes('▆'))!;
    assert.match(row, /▆ +~4m left +164\/293/, size.join('x') + '\n' + text);
  }
});

test('ship: a job whose log is closed is shown ended before the pipeline poll says so', () => {
  const src = source();
  const m231 = src.gl!.mrs.find((m) => m.mr.iid === 231)!;
  src.gl!.logEnd = () => ({ status: 'success', at: NOW });
  const m = ship.model(src);
  const text = run(m, [], [140, 38], ship.open(m, ship.init(), 'mr:' + m231.mr.key)).text;
  assert.match(text, /✓ unit +10m/, text);
});
