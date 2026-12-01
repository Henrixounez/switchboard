import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { fetchTrainHistory } from '../src/gitlab/api.ts';
import { readJobs } from '../src/gitlab/cache.ts';
import { readBeyond } from '../src/gitlab/lot3-cache.ts';
import { parseTrainDone, parseTrainDurations } from '../src/gitlab/parse.ts';
import { GitlabPoller } from '../src/gitlab/poller.ts';
import { mergeLeft, trainDepartures, TRAIN_LEFT_KEEP } from '../src/gitlab/train-ledger.ts';
import type { TrainCarInfo, TrainLeft } from '../src/gitlab/types.ts';
import type { CliResult } from '../src/project/forge.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { glItems, glTargets, mrHead, treeCtx, type GlTabData } from '../src/dash/gltab.ts';
import { initialUi, menuEntries, reduceDash, treeCursor, type UiState } from '../src/dash/keys.ts';
import { layoutFrame } from '../src/dash/layout.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { mrTrainBlock, stageSpans, trainDetail, trainListLine, trainTreeCtx, trainViewOf } from '../src/dash/trainview.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { cleanup, tempDir } from './helpers.ts';
import { CAISSE, MIN, NOW, SAMPLES, car, e2eRed, jobsOf, trainData } from './train-fixture.ts';
import { caisseMr, caissePipeline, caisseNeeds } from './glgraph-fixture.ts';
import type { Job } from '../src/gitlab/types.ts';

// The merge train as a place of its own (owner request 2026-11-30): what the watcher keeps (merged cars, the departure ledger, the jobs of
// the cars' pipelines), the view the detail draws, its keys, and the one TRAIN block of an MR.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const json = (f: string) => JSON.parse(raw(f));
const plain = (_c: string, s: string) => s;
const TRAIN_KEY = 'train:' + CAISSE;
const MR227 = 'mr:' + CAISSE + '!227';
const HHMM = /\d\d:\d\d/;

// ---------- what the watcher keeps ----------

test('merged cars: the same complete read gives the ETA sample and the history (newest first, who, when, how long); a car that never merged is left out', async () => {
  const body = json('trains-complete.real.json');
  const done = parseTrainDone(body);
  assert.equal(done.length, parseTrainDurations(body).length, 'every merged car with a ride time');
  assert.ok(done.length >= 5);
  for (let i = 1; i < done.length; i++) assert.ok((done[i - 1].mergedAt ?? 0) >= (done[i].mergedAt ?? 0), 'newest first');
  const c219 = done.find((c) => c.iid === 219)!;
  assert.deepEqual([c219.user, c219.target, c219.secs > 0, c219.mergedAt !== null, typeof c219.pipelineId], ['Henrixounez', 'master', true, true, 'number']);
  assert.deepEqual(parseTrainDone(body.map((c: any) => ({ ...c, status: 'idle' }))), [], 'only merged cars');
  assert.deepEqual(parseTrainDone(body.map((c: any) => ({ ...c, duration: null }))), [], 'no ride time, no history entry');
  const calls: string[] = [];
  const r = await fetchTrainHistory(CAISSE, { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => { calls.push(args[args.length - 1]); return { code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify(body), stderr: '' }; } });
  assert.equal(calls.length, 1, 'one read');
  assert.match(calls[0], /merge_trains\?scope=complete/);
  assert.deepEqual([r.value?.length, r.done?.length], [done.length, done.length]);
});

const L = (carId: number, o: Partial<TrainLeft> = {}): TrainLeft => ({ carId, iid: carId + 1000, title: 't', user: 'u', target: 'master', at: NOW, lastPipeline: 'running', pipelineId: carId, ...o });

test('departure ledger: the cars the next poll no longer holds, one entry per car id, a week, at most 40', () => {
  const a = car(1, 11, 'a'), b = car(2, 12, 'b'), c = car(3, 13, 'c');
  assert.deepEqual(trainDepartures([a, b, c], [b], NOW).map((l) => [l.carId, l.iid, l.at, l.lastPipeline]), [[11, 1, NOW, 'running'], [13, 3, NOW, 'running']]);
  assert.deepEqual(trainDepartures(undefined, [a], NOW), []);
  assert.deepEqual(trainDepartures([a], [], NOW).map((l) => l.carId), [11], 'the last car leaving empties the train');
  assert.deepEqual(trainDepartures([a], [a, b], NOW), [], 'a car joining is no departure');
  const old = L(5, { at: NOW - 8 * 24 * 3600_000 });
  assert.deepEqual(mergeLeft([L(1, { at: NOW - 1000 }), old], [L(2)], NOW).map((l) => l.carId), [2, 1], 'new first, older than a week dropped');
  assert.deepEqual(mergeLeft([L(1, { at: NOW - 1000 })], [L(1)], NOW).length, 1, 'one entry per car id');
  const many = Array.from({ length: 60 }, (_, i) => L(i + 100));
  assert.equal(mergeLeft(undefined, many, NOW).length, TRAIN_LEFT_KEEP);
});

let dir: string;
let clock: number;
let calls: string[][];
let routes: Array<[RegExp, () => CliResult]>;
const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
const ok = (body: string): CliResult => ({ code: 0, stdout: http(200, body), stderr: '' });
const T = 1_795_700_000_000;
beforeEach(() => {
  dir = tempDir('sb-train-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  clock = T;
  calls = [];
  routes = [
    [/^query=/, () => ok(raw('fleet.real.json'))],
    [/merge_trains\?scope=active/, () => ok(raw('trains.real.json'))],
    [/merge_trains\?scope=complete/, () => ok(raw('trains-complete.real.json'))],
    [/\/pipelines\/\d+\/jobs/, () => ok(raw('jobs.real.json'))],
    [/\/test_report$/, () => ok(raw('test-report.real.json'))],
    [/\/merge_requests\/\d+$/, () => ok(JSON.stringify({ ...JSON.parse(raw('mr219.real.json')), state: 'opened' }))],
  ];
});
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });
const poller = () => new GitlabPoller({ ...DEFAULT_GITLAB }, { bin: '/fake/glab', run: async (_b, args) => { calls.push(args); const hit = routes.find(([re]) => re.test(args[args.length - 1])); return hit ? hit[1]() : { code: 1, stdout: '', stderr: 'no route' }; } }, () => clock);
const route = (re: RegExp, fn: () => CliResult) => { routes[routes.findIndex(([r]) => r.source === re.source)] = [re, fn]; };
const completeReads = () => calls.filter((a) => /merge_trains\?scope=complete/.test(a[a.length - 1])).map((a) => a[a.length - 1]);

test('the watcher: a car that left the active train is noted for the history, the merged cars are read once per 15 minutes while cars ride', async () => {
  const p = poller();
  await p.tick();
  assert.ok(completeReads().length >= 1, 'a project with a car on its train keeps its merged-car history');
  const beyond = Object.values(readBeyond());
  assert.ok(beyond.some((b) => (b.trainDurations?.done ?? []).length > 0), 'the merged cars are cached whole, not just their ride times');
  clock += 14 * MIN;
  await p.tick();
  const seen = completeReads();
  assert.equal(new Set(seen).size, seen.length, 'no project read twice before 15 minutes: ' + seen.join(' '));
  clock += 2 * MIN;
  await p.tick();
  assert.ok(new Set(completeReads()).size < completeReads().length, 'a project read again once 15 minutes have passed');
  route(/merge_trains\?scope=active/, () => ok('[]'));
  clock += 1 * MIN;
  await p.tick();
  const left = Object.values(readBeyond()).flatMap((b) => b.trainLeft ?? []);
  assert.deepEqual(left.map((l) => [l.carId, l.iid, l.lastPipeline]).slice(0, 1), [[11802171, 219, 'running']], 'the car the empty read no longer holds');
  assert.equal(left[0].at, clock);
});

test('the watcher: a project whose train carries only other people\'s cars keeps its history too', async () => {
  const others = json('trains.real.json').map((c: any) => ({ ...c, merge_request: { ...c.merge_request, iid: 9000 + c.merge_request.iid } }));
  route(/merge_trains\?scope=active/, () => ok(JSON.stringify(others)));
  await poller().tick();
  assert.ok(completeReads().length >= 1, 'no MR of mine rides, a car does: the merged cars are read');
});

test('the watcher: the jobs of a car\'s pipeline are read for the stage columns (running: every minute, two a tick), once when it is over', async () => {
  // a car of someone else's: its pipeline is not the head pipeline of any MR of ours
  const body = json('trains.real.json').slice(0, 1).map((c: any) => ({ ...c, pipeline: { ...c.pipeline, id: 4242, status: 'running' } }));
  route(/merge_trains\?scope=active/, () => ok(JSON.stringify(body)));
  const jobReads = () => calls.filter((a) => /\/pipelines\/4242\/jobs/.test(a[a.length - 1])).length;
  const p = poller();
  await p.tick();
  assert.equal(jobReads(), 1);
  assert.equal(readJobs(4242)?.status, 'running');
  assert.ok((readJobs(4242)?.jobs.length ?? 0) > 0);
  clock += 30_000;
  await p.tick();
  assert.equal(jobReads(), 1, 'a running car is read again after a minute, not before');
  clock += 61_000;
  await p.tick();
  assert.equal(jobReads(), 2);
  route(/merge_trains\?scope=active/, () => ok(JSON.stringify(body.map((c: any) => ({ ...c, pipeline: { ...c.pipeline, id: 4242, status: 'success' } })))));
  clock += 61_000;
  await p.tick();
  assert.equal(jobReads(), 3, 'its status moved: read once more');
  clock += 10 * MIN;
  await p.tick();
  assert.equal(jobReads(), 3, 'a finished pipeline is not read again');
});

test('the watcher: a car whose pipeline is the head pipeline of an MR of ours needs no read of its own (its stages came with the fleet)', async () => {
  const fleet = JSON.parse(raw('fleet.real.json'));
  const head = fleet.data.currentUser.authoredMergeRequests.nodes[0].headPipeline;
  // not red: nothing else reads this pipeline's jobs
  for (const j of head.stages.nodes.flatMap((s: any) => s.jobs.nodes)) j.status = 'SUCCESS';
  head.status = 'RUNNING';
  route(/^query=/, () => ok(JSON.stringify(fleet)));
  const pid = Number(String(head.id).split('/').pop());
  const body = json('trains.real.json').slice(0, 1).map((c: any) => ({ ...c, pipeline: { ...c.pipeline, id: pid, status: 'running' } }));
  route(/merge_trains\?scope=active/, () => ok(JSON.stringify(body)));
  routes.unshift([/LokkiApp%2Fmerge_trains|LokkiApp\/merge_trains/, () => ok('[]')]); // the fixture answers every project alike: only lokki-caisse has the car
  await poller().tick();
  assert.equal(calls.filter((a) => new RegExp('/pipelines/' + pid + '/jobs').test(a[a.length - 1])).length, 0);
});

// ---------- the view ----------

test('the view: ETA from the median ride and the time on the train, never before the car ahead; who waits on whom; mine; the stats', () => {
  const d = trainData();
  const v = trainViewOf(CAISSE, d, NOW);
  const med = 14 * 60 + 7;
  assert.deepEqual(v.cars.map((c) => [c.car.iid, c.mine, c.index, c.n, c.word, c.ahead.map((x) => x.iid), c.behind.map((x) => x.iid)]), [
    [301, false, 0, 3, 'running', [], [227, 240]], [227, true, 1, 3, 'running', [301], [240]], [240, false, 2, 3, 'queued', [301, 227], []],
  ]);
  assert.deepEqual(v.cars.map((c) => c.etaAt), [NOW + (med - 9 * 60) * 1000, NOW + (med - 4 * 60) * 1000, NOW + (med - 60) * 1000]);
  assert.equal(v.stats?.median, med);
  assert.equal(v.stats?.n, 20);
  // a car ahead that started late holds the cars behind it back
  const late = { ...d, trains: { [CAISSE]: [car(301, 1, 'bob', { createdAt: NOW - 1 * MIN }), car(227, 2, 'me', { createdAt: NOW - 9 * MIN }), car(240, 3, 'carol', { createdAt: NOW - 5 * MIN })] } };
  const lv = trainViewOf(CAISSE, late, NOW);
  assert.deepEqual(lv.cars.map((c) => c.etaAt), [NOW + (med - 60) * 1000, NOW + (med - 60) * 1000, NOW + (med - 60) * 1000]);
  // fewer than five merged cars read: no estimate at all
  const few = trainViewOf(CAISSE, { ...d, history: { ...d.history, trains: { [CAISSE]: SAMPLES.slice(0, 4) } } }, NOW);
  assert.deepEqual([few.stats, few.cars.map((c) => c.etaAt)], [null, [null, null, null]]);
  // the busiest target branch first; another train is its own section
  const two = trainViewOf(CAISSE, { ...d, trains: { [CAISSE]: [...d.trains![CAISSE], car(500, 9, 'dan', { target: 'release/1.2' })] } }, NOW);
  assert.deepEqual(two.sections.map((s) => [s.target, s.cars.length]), [['master', 3], ['release/1.2', 1]]);
  assert.equal(two.target, 'master');
  assert.deepEqual(trainViewOf(CAISSE, { ...d, trains: {} }, NOW).cars, []);
  assert.deepEqual(v.ready.map((m) => m.mr.iid), [250], 'approved, green, not on the train');
});

test('the view: what became of the cars that left — merged (the ✓ is the merged list\'s), restarted (nothing), dropped with its reason', () => {
  const d = trainData();
  const left: TrainLeft[] = [
    L(90, { iid: 233, lastPipeline: 'failed', pipelineId: 6900, at: NOW - 3 * 3600_000, title: 'red one' }),
    L(91, { iid: 227, lastPipeline: 'failed', at: NOW - 5 * MIN }),
    L(92, { iid: 200, at: NOW - 10 * 3600_000 + 5 * MIN }),
    L(93, { iid: 260, at: NOW - 1 * MIN }),
    L(94, { iid: 261, at: NOW - 30 * MIN, title: 'vanished' }),
    L(95, { iid: 250, at: NOW - 2 * MIN, title: 'mine, open, off the train' }),
    L(96, { iid: 262, lastPipeline: 'canceled', at: NOW - 2 * MIN, pipelineId: null }),
  ];
  const v = trainViewOf(CAISSE, { ...d, trainHist: { [CAISSE]: { done: d.trainHist![CAISSE].done, left } } }, NOW);
  const dropped = v.ends.filter((e) => e.kind === 'dropped');
  assert.deepEqual(dropped.map((e) => [e.iid, e.reason, e.mine]), [
    [250, 'left the train', true],
    [262, 'pipeline canceled', false],
    [261, 'left the train', false],
    [233, 'test:e2e 3/6 failed', false],
  ], 'riding now (restarted), merged (in the list), and too fresh to tell are not drops');
  assert.equal(v.drops, 4);
  assert.equal(v.ends.filter((e) => e.kind === 'merged').length, 9);
  for (let i = 1; i < v.ends.length; i++) assert.ok(v.ends[i - 1].at >= v.ends[i].at, 'newest first');
});

// ---------- the list entry, the MR block ----------

test('the list entry: the chain with each car\'s state, then my car (else the first) with its progress and ETA; a short form for a narrow list; dim when empty', () => {
  const d = trainData();
  const l = trainListLine(trainViewOf(CAISSE, d, NOW));
  assert.match(l.text, /^lokki-caisse {2}━\[1 ●\]━\[2 ●\]━\[3 ○\]━▶ master {2}!227 \(you\) running 3m\/~14m · ETA \d\d:\d\d$/);
  assert.match(l.short, /^lokki-caisse \[1●\]\[2●\]\[3○\]▶ !227 you 3m\/~14m ~\d\d:\d\d$/);
  assert.equal(l.tone, 'wait');
  const theirs = trainListLine(trainViewOf(CAISSE, { ...d, mrs: [] }, NOW));
  assert.match(theirs.text, /━▶ master {2}!301 running 8m\/~14m · ETA /, 'none of mine: the head car');
  const failing = trainListLine(trainViewOf(CAISSE, { ...d, trains: { [CAISSE]: [car(301, 1, 'bob', { pipelineStatus: 'failed' })] } }, NOW));
  assert.equal(failing.tone, 'bad');
  const empty = trainListLine(trainViewOf(CAISSE, { ...d, trains: {} }, NOW));
  assert.match(empty.text, /^lokki-caisse {2}━▶ master {2}no car · last merge \d\d:\d\d$/);
  assert.equal(empty.dim, true);
});

test('the MR\'s TRAIN block: one line — car n of m, what it waits on, the pipeline against the median, when it merges, the key; red when it fails or was dropped', () => {
  const d = trainData();
  const mine = d.mrs[0];
  const b = mrTrainBlock(mine, d, NOW);
  assert.equal(b.length, 1);
  assert.match(b[0].text, /^TRAIN {2}car 2 of 3 · waits on !301 · pipeline 3m of ~14m · merges ~\d\d:\d\d \(±2m\) {3}→ w opens the train$/);
  assert.deepEqual([b[0].tone, b[0].bold], ['wait', true]);
  const head = trainData({ trains: { [CAISSE]: [car(227, 1, 'me', { pipelineId: mine.mr.pipeline!.id, createdAt: NOW - 4 * MIN, startedAt: NOW - 3 * MIN })] } });
  assert.match(mrTrainBlock(head.mrs[0], head, NOW)[0].text, /^TRAIN {2}car 1 of 1 · nothing ahead · pipeline 3m of ~14m/);
  // the car's pipeline red: the train drops it, and restarts the cars behind
  const redPipe = caissePipeline(caisseNeeds(), e2eRed);
  redPipe.status = 'failed';
  const red = trainData();
  red.mrs[0] = { ...red.mrs[0], mr: { ...red.mrs[0].mr, pipeline: redPipe, train: { ...red.mrs[0].mr.train!, pipelineStatus: 'failed' } } };
  red.trains![CAISSE][1] = { ...red.trains![CAISSE][1], pipelineStatus: 'failed', pipelineId: redPipe.id };
  const rb = mrTrainBlock(red.mrs[0], red, NOW);
  assert.match(rb[0].text, /^TRAIN {2}car 2 of 3 · pipeline failed: test:e2e 3\/6 · the train drops this car and restarts !240/);
  assert.equal(rb[0].tone, 'bad');
  // dropped and still open: red, with why; gone after three hours; nothing for an MR that was never on a train
  const off = trainData();
  off.mrs[0] = { ...off.mrs[0], mr: { ...caisseMr(redPipe, { iid: 227 }), train: null }, dropped: { carId: 2, at: NOW - 10 * MIN } };
  const ob = mrTrainBlock(off.mrs[0], off, NOW);
  assert.match(ob[0].text, /^TRAIN {2}dropped from the train \d\d:\d\d: test:e2e 3\/6 failed {3}→ w opens the train$/);
  assert.equal(ob[0].tone, 'bad');
  assert.deepEqual(mrTrainBlock({ ...off.mrs[0], dropped: { carId: 2, at: NOW - 4 * 3600_000 } }, off, NOW), []);
  assert.deepEqual(mrTrainBlock({ ...off.mrs[0], dropped: null }, off, NOW), []);
  // the head of the MR's detail carries that block and nothing of the old strip
  const head2 = mrHead(mine, d, NOW).map((x) => x.text);
  assert.ok(head2.some((t) => t.startsWith('TRAIN ')), head2.join('\n'));
  assert.ok(!head2.some((t) => /◀━|you merge|if !\d+ drops|🚆/.test(t)), 'the messy strip is gone: ' + head2.join('\n'));
});

test('the stage strip of a car: stage name and one dot per job, a stage that is one group of shards as its count', () => {
  const j = (name: string, stage: string, status: Job['status']): Job => ({ id: null, name, stage, status, startedAt: null, finishedAt: null, queuedDuration: null, duration: null, retried: false, allowFailure: false, manual: false, failureReason: null, webUrl: null });
  const shards = ['success', 'success', 'failed', 'running', 'running', 'created'].map((s, i) => j('test:e2e ' + (i + 1) + '/6', 'test:e2e', s as Job['status']));
  const p = caissePipeline(caisseNeeds(), () => 'success');
  p.stages = [
    { name: 'lint', status: 'running', jobs: [j('a', 'lint', 'success'), j('b', 'lint', 'success'), j('c', 'lint', 'running'), j('d', 'lint', 'running'), j('e', 'lint', 'created')] },
    { name: 'test', status: 'running', jobs: [j('big ' + 1, 'test', 'success'), ...Array.from({ length: 12 }, (_, i) => j('t' + i, 'test', 'success'))] },
    { name: 'test:e2e', status: 'failed', jobs: shards },
  ];
  assert.equal(stageSpans(p).map((s) => s[0]).join('').trim(), 'lint ✓✓●●○ test 13/13 test:e2e 3/6');
  assert.deepEqual(stageSpans(p).filter((s) => s[0].startsWith('test:e2e')), [['test:e2e 3/6', '31']], 'a failed shard paints the count red');
  assert.deepEqual(stageSpans(null), []);
});

// ---------- the list and the keys ----------

const ui = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), tab: 'gitlab', glSel: TRAIN_KEY, ...o });
const ctxOf = (u: UiState, d: GlTabData = trainData()) => buildFrame([], [], u, NOW, null, d).ctx;
const press = (u: UiState, t: 'left' | 'right' | 'up' | 'down' | 'enter' | { ch: string }, d?: GlTabData) => reduceDash(u, typeof t === 'string' ? { t } : { t: 'char', ch: t.ch }, ctxOf(u, d), NOW);

test('the list: the train is a selectable line (key train:<project>), → or enter opens its detail, ↑↓ moves on to the next line', () => {
  const d = trainData();
  const items = glItems(d, [], NOW);
  const t = glTargets(items).find((x) => x.key === TRAIN_KEY)!;
  assert.deepEqual([t.ref.kind, t.ref.id], ['train', CAISSE]);
  for (const k of ['right', 'enter'] as const) {
    const r = press(ui(), k);
    assert.equal(r.ui.focus, 'detail', k);
    assert.equal(r.action, null, 'enter on the train line opens the detail, it does not open a page');
  }
});

test('the detail without columns: ↑↓ walk the cars then the ready MRs; the cursor opens on my car', () => {
  const u = ui({ focus: 'detail' });
  const c = ctxOf(u);
  assert.deepEqual(c.tree?.keys, ['car:301', 'car:227', 'car:240', 'rdy:250']);
  assert.equal(treeCursor(u, c), 'car:227');
  const up = press(u, 'up').ui;
  assert.equal(up.glTree, 'car:301');
  assert.equal(press(up, 'up').ui.glTree, 'car:301', 'clamped');
  assert.equal(press({ ...u, glTree: 'car:240' }, 'down').ui.glTree, 'rdy:250');
});

test('the detail with columns: the selected car\'s cells sit under its line in the walk; → goes in, ← comes back to the car; ↓ leaves its last cell for the next car', () => {
  const u = ui({ focus: 'detail', glGraph: true, glTree: 'car:227' });
  const c = ctxOf(u);
  const keys = c.tree!.keys;
  const at = keys.indexOf('car:227');
  assert.deepEqual(keys.slice(0, at + 1), ['car:301', 'car:227']);
  assert.ok(keys[at + 1].startsWith('job:') && keys[at + 1].endsWith('#227'), 'the car\'s cells follow its line: ' + keys[at + 1]);
  assert.deepEqual(keys.slice(-2), ['car:240', 'rdy:250']);
  assert.ok(keys.every((k) => !k.endsWith('#301')), 'no cell of the cars that are not selected');
  const first = c.tree!.into!['car:227'];
  assert.equal(first, keys[at + 1]);
  assert.equal(press(u, 'right').ui.glTree, first, '→ on a car goes into its pipeline');
  assert.equal(press(u, 'down').ui.glTree, first, '↓ too');
  const inside = ui({ focus: 'detail', glGraph: true, glTree: first });
  assert.equal(treeCursor(inside, ctxOf(inside)), first, 'the selected car follows the cursor');
  assert.equal(press(inside, 'left').ui.glTree, 'car:227', '← from the first column back to its car');
  assert.equal(press(inside, 'up').ui.glTree, 'car:227', '↑ from the top of a column too');
  // another car: its pipeline's cells replace the first one's
  const other = ctxOf(ui({ focus: 'detail', glGraph: true, glTree: 'car:301' }));
  assert.ok(other.tree!.keys.some((k) => k.endsWith('#301')) && !other.tree!.keys.some((k) => k.endsWith('#227')));
  assert.equal(other.tree!.mrKey, TRAIN_KEY);
  // the last cell of the grid's column goes down to the next car
  const g = c.tree!.grid!;
  const lastCol = g[1][g[1].length - 1];
  const lastCell = lastCol[lastCol.length - 1];
  assert.equal(press(ui({ focus: 'detail', glGraph: true, glTree: lastCell }), 'down').ui.glTree, 'car:240');
  // a car with no pipeline read: no cells
  assert.deepEqual(ctxOf(ui({ focus: 'detail', glGraph: true, glTree: 'car:240' })).tree!.keys, ['car:301', 'car:227', 'car:240', 'rdy:250']);
});

test('enter on a car of mine goes to its MR in the list; on someone else\'s it opens the car\'s page; m names the owning session; o and y act on the car', () => {
  const u = ui({ focus: 'detail', glTree: 'car:227' });
  const e = press(u, 'enter');
  assert.deepEqual([e.ui.glSel, e.ui.focus, e.ui.glTree], [MR227, 'list', null]);
  const theirs = press({ ...u, glTree: 'car:301' }, 'enter');
  assert.deepEqual(theirs.action, { t: 'gl-link', kind: 'open', url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/301', label: '!301' });
  assert.equal(press({ ...u, glTree: 'rdy:250' }, 'enter').ui.glSel, 'mr:' + CAISSE + '!250');
  assert.match(press(u, { ch: 'm' }).ui.flash ?? '', /not listed/, 'my car\'s MR has a session: it is looked up (none listed in this test)');
  assert.match(press({ ...u, glTree: 'car:301' }, { ch: 'm' }).ui.flash ?? '', /this car's MR has no session/);
  assert.deepEqual(press({ ...u, glTree: 'car:301' }, { ch: 'y' }).action, { t: 'gl-link', kind: 'copy-url', url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/301', label: '!301' });
});

test('v opens the log of a job of the selected car (the log pane\'s gates apply); r retries a failed one only after the confirm line, with writeActions', () => {
  const d = trainData();
  const open = ['train:' + CAISSE + ' shard:test:e2e#301'];
  // car 301's pipeline has one e2e shard red
  const red = { ...d, carJobs: { ...d.carJobs, 7001: jobsOf(e2eRed, 14_000_000_000) } };
  const u = ui({ focus: 'detail', glGraph: true, glOpen: open, glTree: 'job:test:e2e 3/6#301' });
  const c = ctxOf(u, red);
  assert.ok(c.tree!.keys.includes('job:test:e2e 3/6#301'), 'an expanded shard shows its jobs');
  const ref = c.tree!.jobs!['job:test:e2e 3/6#301'];
  assert.deepEqual([ref.name, ref.status, typeof ref.id, ref.projectPath], ['test:e2e 3/6', 'failed', 'number', CAISSE]);
  const v = press(u, { ch: 'v' }, red).ui;
  assert.deepEqual([v.glLog?.jobId, v.glLog?.projectPath, v.glLog?.label], [ref.id, CAISSE, 'test:e2e 3/6']);
  const off = press(u, { ch: 'r' }, red);
  assert.equal(off.ui.confirm, undefined, 'writeActions off: no confirm line');
  assert.match(off.ui.flash ?? '', /writeActions/);
  const on = press({ ...u, writeActions: true }, { ch: 'r' }, red);
  assert.equal(on.ui.confirm?.action && (on.ui.confirm.action as any).t, 'retry-job');
  assert.equal((on.ui.confirm!.action as any).target.jobId, ref.id);
  // a job that is not failed names why not
  assert.match(press({ ...u, glTree: 'job:typecheck#301', writeActions: true }, { ch: 'r' }, red).ui.flash ?? '', /only a failed job/);
});

test('w: from an MR row (or any line of its project) the project\'s train opens focused, the cursor on that MR\'s car; elsewhere it says why not', () => {
  const r = press(ui({ glSel: MR227 }), { ch: 'w' });
  assert.deepEqual([r.ui.glSel, r.ui.focus, r.ui.glTree], [TRAIN_KEY, 'detail', 'car:227']);
  const onTrain = press(ui(), { ch: 'w' });
  assert.equal(onTrain.ui.focus, 'detail');
  const none = trainData({ pinned: [], trains: {} });
  assert.match(press(ui({ glSel: MR227 }), { ch: 'w' }, none).ui.flash ?? '', /no merge train listed/);
  assert.match(reduceDash({ ...initialUi(), tab: 'agents' }, { t: 'char', ch: 'w' }, { order: [], nav: [], visible: [], gl: [], queue: [] }, NOW).ui.flash ?? '', /GitLab tab/);
  // t keeps resolving a thread: w is a new key, nothing was taken over
  assert.equal(press(ui({ glSel: MR227 }), { ch: 't' }).ui.prompt?.kind ?? null, null, 'writeActions off: t still refuses');
});

test('the ? menu and the ACTIONS panel list w on an MR and on its project, with the car keys in the train detail', () => {
  const onMr = menuEntries(ui({ glSel: MR227 }), ctxOf(ui({ glSel: MR227 })));
  const w = onMr.find((e) => e.cmd === 'train')!;
  assert.equal(w.key, 'w');
  assert.match(w.label, /merge train of lokki-caisse/);
  assert.ok(panelEntries(ui({ glSel: MR227 }), ctxOf(ui({ glSel: MR227 }))).some((e) => e.key === 'w' && e.value === 'cmd:train' && e.short === 'open its merge train'));
  assert.ok(!menuEntries(ui(), ctxOf(ui())).some((e) => e.cmd === 'train'), 'on the train line itself → opens it');
  const inCar = menuEntries(ui({ focus: 'detail', glTree: 'car:227' }), ctxOf(ui({ focus: 'detail', glTree: 'car:227' })));
  assert.deepEqual(inCar.filter((e) => ['focus', 'jump', 'open', 'copy-url'].includes(e.cmd)).map((e) => e.key), ['enter', 'm', 'o', 'y']);
  // the menu entry does what the key does
  const viaMenu = reduceDash({ ...ui({ glSel: MR227 }), menu: { q: '', cmd: 'train' } }, { t: 'enter' }, ctxOf(ui({ glSel: MR227 })), NOW);
  assert.deepEqual([viaMenu.ui.glSel, viaMenu.ui.focus], [TRAIN_KEY, 'detail']);
});

// ---------- the pane ----------

function frame(u: UiState, cols: number, rows = 46, d: GlTabData = trainData()) {
  const f = buildFrame([], [], u, NOW, null, d);
  const out = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d } }, u, { cols, rows }, false);
  return { f, out };
}

test('the pane at 170 columns: header, the track with every car, the cars with their pipeline strip, the selected car as stage columns, ready, history', () => {
  const { out } = frame(ui({ focus: 'detail', glGraph: true, glTree: 'car:227' }), 170, 60);
  const text = out.lines.join('\n');
  for (const must of ['MERGE TRAIN · lokki-app/lokki-caisse → master', '3 cars · median car 14m ±2m (n=20)', 'merged today 9', 'dropped 1 of the last 10 cars (10%)',
    'master ◀━[ 1 ]', '[ 2 ]', '[ 3 ]', '!301 bob', '!227 you', '!240 carol', '● running', '○ queued', '8m / ~14m', 'next to merge', 'waits on !301, !227', 'ETA ',
    'CARS', '1 !301 ●', '2 !227 ●', '3 !240 ○', 'you · 3 🧪 Tests Refactor (m jumps)', 'if it fails: !227, !240 restart (+~14m)', 'no pipeline yet',
    'lint 5', 'test:e2e 11', 'READY TO BOARD', '!250 fix(till)', 'HISTORY', '✗ ', 'test:e2e 3/6 failed']) {
    assert.ok(text.includes(must), 'missing "' + must + '" in:\n' + text);
  }
  assert.equal(out.geo.graph, true);
  assert.ok(out.geo.detailCells!.some((x) => x.key.endsWith('#227')), 'the columns are clickable cells of the selected car');
  assert.ok(out.geo.detailKeys!.includes('car:301') && out.geo.detailKeys!.includes('car:240') && out.geo.detailKeys!.includes('rdy:250'), 'the car lines are clickable rows');
  for (const l of out.lines) assert.ok(visibleWidth(l) <= 170, l);
  assert.equal(out.lines.length, 60);
  // the selected car decides the columns: the cursor on the first car draws its pipeline instead
  const other = frame(ui({ focus: 'detail', glGraph: true, glTree: 'car:301' }), 170, 60).out;
  assert.ok(other.geo.detailCells!.some((x) => x.key.endsWith('#301')) && !other.geo.detailCells!.some((x) => x.key.endsWith('#227')));
});

test('the pane: a car with no pipeline read draws no columns; a narrow pane keeps the cars without them; an empty train still shows its history', () => {
  const none = frame(ui({ focus: 'detail', glGraph: true, glTree: 'car:240' }), 170, 60).out;
  assert.equal(none.geo.graph, false);
  assert.ok(!none.lines.join('\n').includes('lint 5'));
  const narrow = frame(ui({ focus: 'detail' }), 120, 44);
  assert.equal(narrow.out.geo.graph, false);
  const nt = narrow.out.lines.join('\n');
  assert.ok(nt.includes('CARS') && nt.includes('1 !301') && nt.includes('HISTORY'));
  for (const l of narrow.out.lines) assert.ok(visibleWidth(l) <= 120, l);
  const small = frame(ui({ focus: 'detail', glTree: 'rdy:250' }), 90, 24);
  for (const l of small.out.lines) assert.ok(visibleWidth(l) <= 90, l);
  assert.ok(small.out.lines.join('\n').includes('READY TO BOARD'), 'the pane scrolls to keep the cursor in view');
  const empty = frame(ui(), 170, 40, trainData({ trains: {}, mrs: [] })).out.lines.join('\n');
  assert.ok(empty.includes('no car on the train') && empty.includes('HISTORY') && empty.includes('✓ '), empty);
  assert.ok(!empty.includes('CARS'));
});

test('the MR detail: the TRAIN block replaces the strip; the list shows the project\'s entry with the chain', () => {
  const { out } = frame(ui({ glSel: MR227 }), 170, 40);
  const text = out.lines.join('\n');
  assert.match(text, /TRAIN car 2 of 3 · waits on !301 · pipeline 3m of ~14m · merges ~\d\d:\d\d \(±2m\) → w opens the train/);
  assert.ok(!/◀━|you merge/.test(text));
  // the dim restart hint may ride the list row (there is room now that the stage strip has its own line); the detail never carries it
  assert.ok(!/if !\d+ drops/.test(out.lines.map((l) => l.split('│').slice(1).join('│')).join('\n')));
  assert.match(text, /lokki-caisse \[1●\]\[2●\]\[3○\]▶ !227 you 3m\/~14m ~\d\d:\d\d/, 'the narrow list shows the short form');
  const wide = frame(ui({ glSel: MR227 }), 230, 40).out.lines.join('\n');
  assert.match(wide, /TRAINS/);
  void HHMM;
  void treeCtx;
  void trainTreeCtx;
  void trainDetail;
});
