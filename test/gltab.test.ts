import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '../src/state/model.ts';
import type { Job, Mr, Pipeline, Stage, TestReport } from '../src/gitlab/types.ts';
import type { JobRun } from '../src/gitlab/parse.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import { ciView } from '../src/gitlab/session.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { initialUi, menuEntries, reduceDash, type UiState } from '../src/dash/keys.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { layoutFrame, mrGlanceLine, mrRowLine, scrollTo } from '../src/dash/layout.ts';
import { buildFrame, observeGl } from '../src/dash/cockpit.ts';
import { collapseShards, glanceStrip, shardOf, emptyHistory, glItems, glTargets, jobDelta, jobTree, MIN_SAMPLES, mrBucket, pipelineHeader, sortMrs, traceWindow, triageLines, triageVerdict, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { cachedTabs } from '../src/dash/tabcache.ts';
import { visibleWidth } from '../src/dash/text.ts';

const NOW = 1_795_776_400_000;
const P = 'lokki-app/lokki-caisse';
const plain = (_c: string, s: string) => s;

// fixtures use the field names of src/gitlab/types.ts and the job names of the real fleet.json (lokki-caisse !227)
function job(name: string, stage: string, status: Job['status'], o: Partial<Job> = {}): Job {
  const started = status === 'created' || status === 'pending' ? null : NOW - 600_000;
  return { id: null, name, stage, status, startedAt: started, finishedAt: status === 'success' || status === 'failed' ? NOW - 60_000 : null, queuedDuration: 4.4, duration: status === 'success' || status === 'failed' ? 540 : null, retried: false, allowFailure: false, manual: false, failureReason: null, webUrl: null, ...o };
}
const stage = (name: string, jobs: Job[]): Stage => ({ name, status: jobs.some((j) => j.status === 'failed') ? 'failed' : jobs.every((j) => j.status === 'success') ? 'success' : 'running', jobs });
function pipe(status: Pipeline['status'], stages: Stage[], o: Partial<Pipeline> = {}): Pipeline {
  return { id: 3122886211, iid: 1366, status, sha: 'da65dc677f649e5ce646aad3f2060cb654d617c3', createdAt: NOW - 900_000, startedAt: NOW - 890_000, finishedAt: status === 'success' || status === 'failed' ? NOW - 60_000 : null, duration: null, queuedDuration: 10, stages, downstream: [], eventType: 'merged_result', ...o };
}
function mr(iid: number, p: Pipeline | null, o: Partial<Mr> = {}): Mr {
  return {
    key: P + '!' + iid, iid, projectPath: P, title: 'MR ' + iid, webUrl: 'https://gitlab.com/' + P + '/-/merge_requests/' + iid, draft: false, sourceBranch: 'feat/b' + iid, targetBranch: 'master',
    diffHeadSha: 'c1558ca8f1e8ca0271041017bcaf39177496e545', mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: true, approvedBy: [], approvalsRequired: 0, approvalsLeft: 0,
    discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - iid * 1000, reviewers: [], labels: [], pipeline: p, train: null, ...o,
  };
}
const e2e = (states: Job['status'][]) => states.map((s, i) => job('test:e2e ' + (i + 1) + '/' + states.length, 'test:e2e', s));
const realTestStage = () => stage('test', [
  job('test:migrations', 'test', 'success'), job('test:unit: [@lokki/admin-web]', 'test', 'success'), job('test:unit:api 1/2', 'test', 'success'), job('test:unit:api 2/2', 'test', 'success'),
  ...[1, 2, 3, 4].map((i) => job('test:unit:desktop ' + i + '/4', 'test', 'success')), job('test:unit:api:coverage', 'test', 'success'),
]);

const data = (mrs: GlMr[], o: Partial<GlTabData> = {}): GlTabData => ({ mrs, lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, ...o });
const gm = (m: Mr, o: Partial<GlMr> = {}): GlMr => ({ mr: m, ci: null, agent: null, ...o });

function redEntry(m: Mr, report: TestReport | null = null): CiEntry {
  const view = ciView({ mr: m, now: NOW, headSha: null, pushedAt: null, durations: null, jobs: null, report, verdicts: null, masterReports: [], knownFlakes: [], signatures: [], history: null, project: {} });
  return { view, mr: m, root: null, logPath: null };
}

// ---------- ordering ----------

test('gitlab tab ordering: red (newest first) → running → train → green and the rest', () => {
  const green = mr(1, pipe('success', [realTestStage()]));
  const running = mr(2, pipe('running', [stage('test:e2e', e2e(['running', 'success']))]));
  const train = mr(3, pipe('running', [stage('test:e2e', e2e(['running', 'running']))]), { train: { position: 2, carId: 9, status: 'fresh', pipelineId: 1, pipelineStatus: 'running', createdAt: NOW - 60_000 } });
  const redOld = mr(4, pipe('failed', [stage('test:e2e', e2e(['failed', 'success']))], { finishedAt: NOW - 3600_000 }));
  const redNew = mr(5, pipe('failed', [stage('test:e2e', e2e(['failed', 'success']))], { finishedAt: NOW - 60_000 }));
  const redWhileRunning = mr(6, pipe('running', [stage('test:e2e', e2e(['failed', 'running']))], { finishedAt: null }));
  const none = mr(7, null);
  const order = sortMrs([green, running, train, redOld, none, redNew, redWhileRunning].map((m) => gm(m))).map((x) => x.mr.iid);
  assert.deepEqual(order.slice(0, 3).sort(), [4, 5, 6], 'every red MR first, a job failed while the rest runs counts as red');
  assert.ok(order.indexOf(5) < order.indexOf(4), 'newest failure first');
  assert.deepEqual(order.slice(3), [2, 3, 1, 7], 'then running, then the train, then green and the rest');
  assert.equal(mrBucket(train), 'train');
  assert.equal(mrBucket(mr(8, pipe('running', [stage('x', [job('lint', 'x', 'failed', { allowFailure: true })])]))), 'running', 'a failure allowed to fail is not red');
});

test('gitlab tab list: per project (heading, master line, its MRs), then the collapsed groups; stale MR lines dropped; a group opens on its key', () => {
  const d = data([gm(mr(227, pipe('running', [])))], {
    lines: [
      { text: 'lokki-caisse master ✓ ✓', tone: 'ok', url: 'https://gitlab.com/x', ref: { kind: 'master', id: P } },
      { text: 'todo: !9661 LokkiApp feat — review requested', tone: 'wait', url: 'https://gitlab.com/t', ref: { kind: 'todo', id: '813113486' } },
      { text: 'todos: 3 other pending', dim: true, url: 'https://gitlab.com/dashboard/todos', ref: { kind: 'todos', id: 'other' } },
      { text: 'stale: !227 x — no activity for 4d', tone: 'wait', url: 'https://gitlab.com/m', ref: { kind: 'mr', id: P + '!227' } },
    ],
    counts: { reviews: 1, todos: 3 },
  });
  assert.deepEqual(glTargets(glItems(d)).map((t) => t.key), ['master:' + P, 'mr:' + P + '!227', 'grp:reviews', 'grp:todos']);
  assert.deepEqual(glTargets(glItems(d, ['grp:reviews'])).map((t) => t.key), ['master:' + P, 'mr:' + P + '!227', 'grp:reviews', 'todo:813113486', 'grp:todos']);
  assert.deepEqual(glItems(d).filter((it) => it.kind === 'header').map((it) => (it as { label: string }).label), ['lokki-caisse'], 'one heading per project, its short name');
  assert.equal(glTargets(glItems(d)).find((t) => t.key === 'grp:todos')!.text, 'Todos (3)');
});

// ---------- shards ----------

test('shards: real "name i/n" jobs collapse per base and total; matrix and coverage jobs stay single', () => {
  const t = realTestStage();
  const out = collapseShards(t.jobs).map((x) => ('base' in x ? 'G:' + x.base + '/' + x.n + ':' + x.jobs.length : x.name));
  assert.deepEqual(out, ['test:migrations', 'test:unit: [@lokki/admin-web]', 'G:test:unit:api/2:2', 'G:test:unit:desktop/4:4', 'test:unit:api:coverage']);
  const e = [...e2e(['success', 'success', 'running', 'failed', 'pending', 'created']), job('test:e2e:admin', 'test:e2e', 'running'), ...[1, 2, 3].map((i) => job('test:e2e:api ' + i + '/3', 'test:e2e', 'running'))];
  const g = collapseShards(e).map((x) => ('base' in x ? 'G:' + x.base : x.name));
  assert.deepEqual(g, ['G:test:e2e', 'test:e2e:admin', 'G:test:e2e:api'], 'test:e2e and test:e2e:api are two groups');
  assert.deepEqual(collapseShards([job('test:e2e 1/6', 's', 'running')]).map((x) => ('base' in x ? 'G' : x.name)), ['test:e2e 1/6'], 'a lone shard is a job');
  assert.equal(shardOf('deploy:v1/2'), null, 'GitLab separates the index with a space: a slash inside a name is not a shard');
});

test('shards: one tree line with a dot per shard and finished/total; → expands it into its jobs', () => {
  const m = mr(227, pipe('running', [stage('test:e2e', e2e(['success', 'success', 'running', 'failed', 'pending', 'created']))]));
  const t = jobTree(gm(m), data([]), [], NOW);
  const line = t.lines.find((l) => l.key === 'shard:test:e2e')!;
  assert.match(line.text, /✗ test:e2e\s+●●▸✗○○ 3\/6/);
  assert.equal(t.lines.filter((l) => l.key?.startsWith('job:test:e2e ')).length, 0, 'folded: no shard job line');
  const open = jobTree(gm(m), data([]), [m.key + ' shard:test:e2e'], NOW);
  assert.equal(open.lines.filter((l) => l.key?.startsWith('job:test:e2e ')).length, 6);
  assert.equal(open.parent['job:test:e2e 4/6'], 'shard:test:e2e');
});

// ---------- the five-sample gates ----------

test('ETA and "vs usual" need 5 green pipelines; a job Δ needs 5 runs of that job', () => {
  const run = job('test:e2e 1/6', 'test:e2e', 'running', { startedAt: NOW - 20 * 60_000 });
  const p = pipe('running', [stage('test:e2e', [run])], { startedAt: NOW - 30 * 60_000 });
  const four = [1200, 1200, 1200, 1200];
  assert.doesNotMatch(pipelineHeader(p, four, null, NOW).text, /ETA/, 'four samples: no ETA');
  assert.match(pipelineHeader(p, [...four, 1200], null, NOW).text, /^● running 30m · ETA late \(\+10m\)$/, 'five, 10 min past the 20 min usual: the ETA is in the past, so it says late, never a time');
  assert.match(pipelineHeader(p, [2400, 2400, 2400, 2400, 2400], null, NOW).text, /^● running 30m · ETA \d\d:\d\d$/, 'five, 10 min before the usual end: a time, not late');
  const hour = [3600, 3600, 3600, 3600, 3600];
  assert.doesNotMatch(pipelineHeader(p, hour, null, NOW).text, /vs usual/, 'on time: no "vs usual"');
  const runs = (n: number): JobRun[] => Array.from({ length: n }, () => ({ name: 'test:e2e 1/6', duration: 600, pipelineId: 1 }));
  assert.equal(jobDelta(run, runs(MIN_SAMPLES - 1), NOW), null, 'four runs: no Δ');
  assert.equal(jobDelta(run, runs(MIN_SAMPLES), NOW), '+10m', 'five: running 20m against a 10m median');
  const lagging = pipelineHeader(p, hour, runs(5), NOW).text;
  assert.match(lagging, /\(\+10m vs usual\)/, 'a running job 10m over its median moves the ETA by 10m');
});

// ---------- triage ----------

test('traceWindow: from 3 lines before the first error marker (max 30), else the tail', () => {
  const noise = (n: number, from = 0) => Array.from({ length: n }, (_, i) => '| src/file' + (from + i) + '.ts | 100 | 100 |');
  const log = [...noise(10), 'running 12 tests', '  ✓ a', 'Error: expected 1 to equal 2', '    at file.ts:3', ...noise(60, 100), 'ERROR: Coverage for lines (79%) does not meet global threshold'];
  const w = traceWindow(log);
  assert.equal(w.around, true);
  assert.equal(w.lines.length, 30);
  assert.equal(w.lines[0], noise(10).at(-1), 'three lines of context before the match');
  assert.equal(w.lines[3], 'Error: expected 1 to equal 2', 'the FIRST marker, not the coverage one at the end');
  assert.ok(!w.lines.some((l) => /threshold/.test(l)), 'the window ends before the trailing coverage error');
  const early = traceWindow(['Error: boom', 'at x', 'at y']);
  assert.deepEqual(early.lines, ['Error: boom', 'at x', 'at y'], 'a match at the top has nothing before it');
  assert.deepEqual(traceWindow(noise(50)), { lines: noise(50).slice(-30), around: false, anchor: null }, 'no marker: the tail');
  for (const m of ['2 failed', 'fail: x', '✗ y', '× z', 'AssertionError', 'UncaughtException', 'coverage threshold', 'npm ERR! code 1']) assert.equal(traceWindow(['ok', m]).around, true, m);
  assert.deepEqual(traceWindow([]), { lines: [], around: false, anchor: null });
});

// a real lokki-caisse test:e2e:api trace: shard-prefixed lines, an expected logged ERROR + stack, then the failing spec far below
const shard = (s: string) => '[shard 2] ' + s;
const e2eTrace = (): string[] => [
  ...Array.from({ length: 8 }, (_, i) => shard('11:57:0' + i + ' INFO: request ' + i + ' ok')),
  shard('11:57:15 ERROR: POSTMARK_WEBHOOK_UNAUTHORIZED invalid token'),
  shard('    at PostmarkGuard.canActivate (src/postmark/guard.ts:21:11)'),
  shard('    at processTicksAndRejections (node:internal/process/task_queues:95:5)'),
  ...Array.from({ length: 12 }, (_, i) => shard('11:57:2' + (i % 10) + ' INFO: after ' + i)),
  shard('  ✘ src/special-order/special-order-notify.e2e.spec.ts › E2E — a s…'),
  shard('    Error: expect(received).toBe(expected)'),
  ...Array.from({ length: 40 }, (_, i) => shard('tail ' + i)),
];
const notifyCase = { name: 'E2E — a special order notifies the renter by email', classname: 'src/special-order/special-order-notify.e2e.spec.ts' };

test('traceWindow: the failing JUnit case beats a logged, expected ERROR + stack that came first', () => {
  const log = e2eTrace();
  const w = traceWindow(log, 30, [notifyCase]);
  assert.equal(w.anchor, 'test');
  assert.equal(w.lines[3], log.find((l) => l.includes('✘'))!, 'three lines of context, then the failing spec (matched by its file / truncated name)');
  assert.ok(!w.lines.some((l) => l.includes('POSTMARK_WEBHOOK_UNAUTHORIZED')), 'the expected ERROR is above the window');
  assert.ok(w.lines.length <= 30);
  // a case named only by its (full) name, no file: the head of the name still finds the truncated trace line
  const byName = traceWindow(log, 30, [{ name: notifyCase.name, classname: null }]);
  assert.equal(byName.anchor, 'test');
  assert.equal(byName.lines[3], w.lines[3]);
  // a plain mention of the file earlier in the log must not beat the runner's failure line
  const withRun = [shard('Running src/special-order/special-order-notify.e2e.spec.ts'), ...log];
  assert.equal(traceWindow(withRun, 30, [notifyCase]).lines[3], w.lines[3]);
});

test('traceWindow: without known cases a test-runner failure line beats an error marker; markers and the tail remain fallbacks', () => {
  const log = e2eTrace();
  const w = traceWindow(log);
  assert.equal(w.anchor, 'failure');
  assert.equal(w.lines[3], log.find((l) => l.includes('✘'))!, 'no cases (or none matching): still the ✘ line, not the ERROR one');
  assert.equal(traceWindow(log, 30, [{ name: 'some other case entirely', classname: 'other/spec.ts' }]).anchor, 'failure', 'cases that never appear in the log fall through to tier 2');
  for (const m of ['✘ x', '✗ x', '× x', 'FAIL src/a.spec.ts', 'AssertionError [ERR_ASSERTION]', 'Expected: 1', '  ● suite › case', '3 failed, 9 passed']) assert.equal(traceWindow(['ERROR: logged', 'at x', 'at y', 'at z', m]).anchor, 'failure', m);
  assert.equal(traceWindow(['ok', 'ERROR: logged', 'at x']).anchor, 'error');
  assert.equal(traceWindow(['ok', 'fine']).anchor, null);
});

test('the triage block shows the lines around the first error, labelled as such', () => {
  const failing = job('test:e2e 4/6', 'test:e2e', 'failed', { failureReason: 'script_failure' });
  const m = mr(227, pipe('failed', [stage('test:e2e', [failing])]));
  const ci = redEntry(m, { total: 1, failed: 1, errors: 0, suites: [], failedCases: [] });
  const trace = [...Array.from({ length: 20 }, (_, i) => 'before ' + i), 'AssertionError: nope', ...Array.from({ length: 60 }, (_, i) => 'coverage row ' + i)];
  const lines = triageLines(gm(m, { ci, trace }), false).map((l) => l.text);
  assert.ok(lines.some((l) => /30 log lines from the first test failure/.test(l)));
  const body = lines.filter((l) => l.includes(' │ '));
  assert.equal(body.length, 30);
  assert.ok(body[3].endsWith('AssertionError: nope'));
});

test('triage block: failure_reason, verdict, failing cases (≤5), log tail; "also red on master" only with master reports', () => {
  const failing = job('test:e2e 4/6', 'test:e2e', 'failed', { failureReason: 'script_failure' });
  const m = mr(227, pipe('failed', [stage('test:e2e', [job('test:e2e 1/6', 'test:e2e', 'success'), failing])]));
  const report: TestReport = { total: 9, failed: 7, errors: 0, suites: [], failedCases: Array.from({ length: 7 }, (_, i) => ({ suite: 'test:e2e', name: 'case ' + i, classname: 'till.spec.ts', status: 'failed' as const, output: null })) };
  const ci = redEntry(m, report);
  const lines = triageLines(gm(m, { ci, trace: Array.from({ length: 40 }, (_, i) => 'log ' + i) }), false).map((l) => l.text);
  assert.match(lines[0], /script_failure · new failure · fix \(script_failure\)/);
  assert.equal(lines.filter((l) => l.includes('✘ till.spec.ts › case')).length, 5);
  assert.ok(lines.some((l) => l.includes('2 more failing tests')));
  assert.equal(lines.filter((l) => / │ log \d+$/.test(l)).length, 30, 'no error marker: the last 30 log lines');
  assert.ok(lines.some((l) => /last 30 log lines/.test(l)));
  assert.ok(lines.at(-1)!.endsWith('log 39'));
  assert.match(triageLines(gm(m, { ci, trace: null }), false).at(-1)!.text, /log not fetched yet/);
  const onMaster = [{ masterFails: 2, known: null }, { masterFails: 1, known: 'known' as const }];
  assert.equal(triageVerdict(onMaster, false), 'new failure', 'without master reports the verdict never says "not yours"');
  assert.equal(triageVerdict(onMaster, true), 'also red on master — not yours');
  assert.equal(triageVerdict([{ masterFails: 0, known: 'known' }], true), 'known flake');
  // the tree opens on the failing job (its shard, folded) with the block under it
  const t = jobTree(gm(m, { ci }), data([]), [], NOW);
  assert.equal(t.lines[t.anchor!].key, 'shard:test:e2e');
  assert.match(t.lines[t.anchor! + 1].text, /┃ script_failure/);
});

test('triageVerdict job rule: same job red on master beats a known flake; unknown (null) or false changes nothing; new failing cases keep it yours', () => {
  const flake = [{ masterFails: 0, known: 'known' as const }];
  assert.equal(triageVerdict(flake, false, true), 'also red on master — not yours', 'master precedence over known flake, with no JUnit reports at all');
  assert.equal(triageVerdict([], false, true), 'also red on master — not yours', 'no failing case in the report: the job name is all there is');
  assert.equal(triageVerdict(flake, false, false), 'known flake');
  assert.equal(triageVerdict(flake, false, null), 'known flake', 'master jobs not read: the old verdicts only');
  assert.equal(triageVerdict([], false, null), 'new failure');
  // master reports were read and one failing case is on none of them: the job is red on master for another reason, this case is new
  assert.equal(triageVerdict([{ masterFails: 2, known: null }, { masterFails: 0, known: null }], true, true), 'new failure');
  assert.equal(triageVerdict([{ masterFails: 0, known: null }], true, true), 'new failure');
  assert.equal(triageVerdict([{ masterFails: 0, known: null }], false, true), 'also red on master — not yours', 'reports not read: nothing says the case is new');
  assert.equal(triageVerdict([{ masterFails: 2, known: null }], true, false), 'also red on master — not yours', 'the case rule still stands alone');
});

// ---------- keys ----------

function frameFor(d: GlTabData, ui: UiState, rows: DashRow[] = []) {
  return buildFrame(rows, d.lines, ui, NOW, null, d);
}
const sess = (n: number): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p', name: 't', title: 'Feat - Tests Refactor', state: 'working', reason: null, since: NOW - 60_000, ageMs: 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null,
});

test('enter on an MR row: its agent\'s Terminal tab when a session owns it, else the MR in the browser', () => {
  const owned = mr(227, pipe('running', []));
  const loose = mr(9774, pipe('running', []));
  const d = data([gm(owned, { agent: { id: 'id-3', number: 3, title: 'Feat - Tests Refactor' } }), gm(loose)]);
  const base: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + owned.key };
  const r1 = reduceDash(base, { t: 'enter' }, frameFor(d, base).ctx, NOW);
  assert.deepEqual(r1.action, { t: 'focus', id: 'id-3' });
  const ui2 = { ...base, glSel: 'mr:' + loose.key };
  const r2 = reduceDash(ui2, { t: 'enter' }, frameFor(d, ui2).ctx, NOW);
  assert.deepEqual(r2.action, { t: 'gl-link', kind: 'open', url: loose.webUrl, label: '!9774' });
});

test('MR keys: s briefs the MR itself, ? lists retry only when the verdict allows it, → / ← walk the tree and its shards', () => {
  const m = mr(227, pipe('failed', [stage('test:e2e', e2e(['success', 'failed']))]));
  const d = data([gm(m, { ci: redEntry(m) })]);
  let ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + m.key };
  let ctx = frameFor(d, ui).ctx;
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: 's' }, ctx, NOW).action, { t: 'ci', id: 'mr:' + m.key, kind: 'brief' });
  const cmds = menuEntries(ui, ctx).map((e) => e.cmd);
  assert.ok(cmds.includes('ci:brief') && cmds.includes('ci:merge') && cmds.includes('snooze:time'));
  assert.ok(!cmds.includes('ci:retry'), 'script_failure: no retry entry');
  assert.ok(!cmds.includes('pin') && !cmds.includes('phase'));
  ui = reduceDash(ui, { t: 'right' }, ctx, NOW).ui;
  assert.equal(ui.focus, 'detail');
  assert.equal(ctx.tree!.initial, 'shard:test:e2e', 'the tree opens on the failing shard');
  ui = reduceDash(ui, { t: 'right' }, ctx, NOW).ui;
  assert.ok(ui.glOpen!.includes(m.key + ' shard:test:e2e'), '→ on a shard expands it');
  ctx = frameFor(d, ui).ctx;
  ui = reduceDash(ui, { t: 'down' }, ctx, NOW).ui;
  assert.equal(ui.glTree, 'job:test:e2e 1/2');
  ui = reduceDash(ui, { t: 'left' }, ctx, NOW).ui;
  assert.deepEqual([ui.glOpen!.length, ui.glTree, ui.focus], [0, 'shard:test:e2e', 'detail'], '← on a shard job folds its shard');
  ui = reduceDash(ui, { t: 'left' }, frameFor(d, ui).ctx, NOW).ui;
  assert.equal(ui.focus, 'list');
});

test('space: a red MR pipeline lands on its MR row in the GitLab tab', () => {
  const m = mr(227, pipe('failed', [stage('test:e2e', e2e(['failed', 'success']))]));
  const d = data([gm(mr(9774, pipe('running', []))), gm(m, { ci: redEntry(m) })]);
  const ui: UiState = { ...initialUi(), tab: 'agents' };
  const { ctx } = frameFor(d, ui, [{ ...buildRow(sess(3), { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ci: null }]);
  const r = reduceDash(ui, { t: 'char', ch: ' ' }, ctx, NOW);
  assert.deepEqual([r.ui.tab, r.ui.glSel], ['gitlab', 'mr:' + m.key]);
  assert.match(r.ui.flash ?? '', /red pipeline !227/);
});

// ---------- drawing and the mouse ----------

test('MR rows are exactly the list width at 100, 160 and 256 columns, and so is every frame line', () => {
  const m = mr(227, pipe('running', [stage('lint', [job('lint', 'lint', 'success')]), realTestStage(), stage('test:e2e', e2e(['success', 'running', 'pending']))]), { title: 'test(infra): rebalance the till e2e shards from measured timings, run the API integration suite on three pods' });
  const d = data([gm(m), gm(mr(9709, pipe('success', [])))]);
  for (const cols of [100, 160, 256]) {
    for (const w of [34, 48, 72, cols]) assert.equal(visibleWidth(mrRowLine(d.mrs[0], true, w, plain, { now: NOW, unseen: true })), w, cols + '/' + w);
    const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + m.key };
    const f = frameFor(d, ui);
    const out = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d } }, ui, { cols, rows: 30 }, false);
    for (const l of out.lines) assert.ok(visibleWidth(l) <= cols, cols + ': ' + l);
    assert.ok(out.lines.some((l) => l.includes('!227')));
  }
  assert.match(mrRowLine(d.mrs[0], false, 72, plain, { now: NOW }), /lint ✓ test ✓ test:e2e 1\/3/, 'the stage strip when there is room');
  assert.doesNotMatch(mrRowLine(d.mrs[0], false, 40, plain, { now: NOW }), /lint ✓/, 'no room: the title keeps it');
});

test('mouse: a click on a tree line puts the tree cursor there; a second click on a shard expands it', () => {
  const m = mr(227, pipe('running', [stage('lint', [job('lint', 'lint', 'success')]), stage('test:e2e', e2e(['success', 'running', 'pending']))]));
  const d = data([gm(m)]);
  let ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + m.key };
  // 100 columns: the detail is narrower than GRAPH_MIN_W, the vertical tree (the stage columns have their own test in glgraph.test.ts)
  const draw = () => { const f = frameFor(d, ui); return { f, out: layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d } }, ui, { cols: 100, rows: 30 }, false) }; };
  let { f, out } = draw();
  const y = out.geo.detailKeys!.indexOf('shard:test:e2e');
  assert.ok(y >= 0, 'the shard line is drawn and keyed');
  const click = { t: 'mouse' as const, kind: 'press' as const, x: out.geo.detailX! + 3, y: out.geo.bodyY + y };
  ui = reduceMouse(ui, click, f.ctx, out.geo, NOW).ui;
  assert.deepEqual([ui.focus, ui.glTree], ['detail', 'shard:test:e2e']);
  ({ f, out } = draw());
  ui = reduceMouse(ui, click, f.ctx, out.geo, NOW).ui;
  assert.ok(ui.glOpen!.includes(m.key + ' shard:test:e2e'));
  ({ f, out } = draw());
  assert.ok(out.geo.detailKeys!.includes('job:test:e2e 2/3'), 'the expanded shard jobs are drawn and clickable');
  assert.equal(out.geo.detailKeys![out.geo.detailKeys!.indexOf('shard:test:e2e')], 'shard:test:e2e');
});

test('unseen dot on an MR row: first sight is seen; a new pipeline state shows the dot until the cursor lands', () => {
  const run = mr(227, pipe('running', []));
  const red = mr(227, pipe('failed', [stage('t', [job('lint', 't', 'failed')])]));
  const known = observeGl({}, glTargets(glItems(data([gm(run)]))));
  const t = glTargets(glItems(data([gm(red)])))[0];
  assert.notEqual(known[t.key], t.sig, 'the red pipeline is unseen');
  const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: null, known };
  const landed = reduceDash(ui, { t: 'down' }, frameFor(data([gm(red)]), ui).ctx, NOW).ui;
  assert.equal(landed.known[t.key], t.sig);
});

// ---------- listTabs throttle ----------

test('listTabs: one osascript per 5 s, shared by concurrent callers; a focus reads the tabs again', async () => {
  let calls = 0;
  let t = 0;
  const inner = { name: 'fake', listTabs: async () => { calls++; return []; }, focusTab: async () => true, setTitle: async () => true, frontmostTty: async () => null };
  const a = cachedTabs(inner, 5000, () => t);
  await Promise.all([a.listTabs(), a.listTabs()]);
  t = 4999;
  await a.listTabs();
  assert.equal(calls, 1);
  t = 5000;
  await a.listTabs();
  assert.equal(calls, 2);
  await a.focusTab('ttys001');
  await a.listTabs();
  assert.equal(calls, 3, 'a focus invalidates');
  await a.frontmostTty();
  assert.equal(calls, 3, 'frontmostTty reads the cache');
});

// ---------- the glance line under an MR row ----------

test('glanceStrip: finished stages fold into ✓, pending into ○, only the stage under way or the failing job is named; green and absent pipelines give nothing', () => {
  const running = pipe('running', [
    stage('.pre', [job('install', '.pre', 'success'), job('notify', '.pre', 'success')]), stage('prepare', [job('lint', 'prepare', 'success')]), stage('build', [job('build:api', 'build', 'success')]),
    stage('test', [job('test:a', 'test', 'running'), job('test:b', 'test', 'running'), job('test:c', 'test', 'success'), job('test:m', 'test', 'manual')]),
    stage('deploy', [job('deploy', 'deploy', 'success')]), stage('later', [job('x', 'later', 'created')]), stage('later2', [job('y', 'later2', 'pending')]),
  ]);
  assert.equal(glanceStrip(running), '✓✓✓ ● test 1/3 ✓ ○○', 'a manual job is not counted; 1 of 3 done');
  const red = pipe('failed', [stage('lint', [job('lint', 'lint', 'success')]), stage('test:e2e', e2e(['failed', 'failed', 'success']))]);
  assert.equal(glanceStrip(red), '✓ ✗ test:e2e 1/3 +1');
  assert.equal(glanceStrip(pipe('success', [realTestStage()])), '');
  assert.equal(glanceStrip(null), '');
  assert.equal(glanceStrip(pipe('running', [stage('t', [job('lint', 't', 'failed', { allowFailure: true }), job('u', 't', 'running')])])), '● t 1/2', 'a failure allowed to fail is not red');
});

test('gitlab list: a running or red MR gets its pipeline on a line under its row (same key); a green one stays one line', () => {
  const run = mr(227, pipe('running', [stage('lint', [job('lint', 'lint', 'success')]), realTestStage(), stage('test:e2e', e2e(['success', 'running', 'pending']))]));
  const green = mr(9709, pipe('success', [stage('lint', [job('lint', 'lint', 'success')])]));
  const d = data([gm(run), gm(green)]);
  const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + run.key };
  const f = frameFor(d, ui);
  const out = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d } }, ui, { cols: 160, rows: 30 }, false);
  const at = out.lines.findIndex((l) => /!227 +MR 227/.test(l));
  assert.ok(at >= 0);
  assert.doesNotMatch(out.lines[at], /lint ✓|test:e2e/, 'the row no longer carries the stage strip');
  assert.match(out.lines[at + 1], /^ {4}✓✓ ● test:e2e 1\/3/, 'the glance line sits right under it: ' + out.lines[at + 1]);
  assert.doesNotMatch(out.lines[out.lines.findIndex((l) => /!9709 +MR 9709/.test(l)) + 1] ?? '', /✓|●/, 'a green MR has no glance line');
  const b = at - out.geo.bodyY;
  assert.equal(out.geo.listKeys[b], 'mr:' + run.key);
  assert.equal(out.geo.listKeys[b + 1], 'mr:' + run.key, 'a click on the glance line selects its MR');
  assert.equal(mrGlanceLine(d.mrs[1], 60, plain, {}), null);
  for (const w of [20, 34, 60]) assert.equal(visibleWidth(mrGlanceLine(d.mrs[0], w, plain, {})!), w);
});

test('scrollTo keeps an MR\'s glance line in view with its row', () => {
  const lines = Array.from({ length: 12 }, (_, i) => 'l' + i);
  const keys: Array<string | null> = ['a', 'b', 'b', 'c', 'c', 'd', 'd', 'e', 'e', 'f', 'f', 'g'];
  assert.deepEqual(scrollTo(lines, keys, 5, 6, 0).lines, ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'], 'the selected row and its second line both fit');
  assert.equal(scrollTo(lines, keys, 11, 6, 0).start, 6, 'a one-line row at the end is unchanged');
});
