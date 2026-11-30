import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { readNeeds } from '../src/gitlab/cache.ts';
import { afterFleet, resetClassifierState } from '../src/gitlab/extras.ts';
import { readReleaseState, writeReleaseState } from '../src/gitlab/release-watch.ts';
import type { CliResult } from '../src/project/forge.ts';
import type { Fleet, PipelineNeeds } from '../src/gitlab/types.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { graphBlocks, graphBlocksFor, graphGrid, mrGraphInput } from '../src/dash/glgraph.ts';
import { emptyHistory, glItems, type GlTabData } from '../src/dash/gltab.ts';
import { initialUi, itemKeys, reduceDash, type UiState } from '../src/dash/keys.ts';
import { laneGraphDetail, laneGraphHead, laneRows, laneTreeCtx, laneViews, type LaneView } from '../src/dash/lane.ts';
import { lanePipeline, snapPipeline, type LanePipeSource } from '../src/dash/lanegraph.ts';
import { renderDashboard } from '../src/dash/layout.ts';
import { shownTestJobs } from '../src/dash/shardcounts.ts';
import { caisseGl, glData as mrData } from './glgraph-fixture.ts';
import { CAISSE, NOW, caisseWorld, failAs, iso, masterRaw, ownerOf, runs, settle, setJob, tagRaw } from './release-world.ts';
import { cleanup, tempDir } from './helpers.ts';

// The default-branch line's detail draws its release pipeline as the stage columns the MR detail has (owner request 2026-11-30).
// Jobs are the recorded REST jobs of lokki-caisse master #1381 (test/fixtures/gitlab/release-jobs-master-caisse.real.json, 40 jobs,
// 12 stages); only statuses change.

let dir = '';
beforeEach(() => { dir = tempDir('sb-lanegraph-'); process.env.SWITCHBOARD_STATE_DIR = dir; resetClassifierState(); });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const plain = (_c: string, s: string) => s;
const STAGES = ['.pre', 'lint', 'test', 'test:e2e', 'build', 'approve', 'package', 'deploy', 'publish', 'release', 'smoke', 'notify'];

type Mode = 'idle' | 'flight' | 'failed';
async function lane(mode: Mode = 'idle'): Promise<LaneView> {
  const raw = masterRaw();
  let status = 'manual';
  let history: ReturnType<typeof runs> = [];
  if (mode !== 'idle') {
    setJob(raw, 'approve:staging', { status: 'success' });
    setJob(raw, 'version:staging', { status: 'success' });
    setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 60_000), finished_at: null, duration: null });
    history = [...runs('build:macos:staging', 120), ...runs('deploy:staging', 30)];
    status = 'running';
  }
  if (mode === 'failed') { failAs(raw, 'build:android:staging', NOW - 30_000); status = 'failed'; }
  const w = caisseWorld({ master: raw, masterStatus: status, history });
  const r = await settle(w, [CAISSE]);
  return laneViews([CAISSE], r.state, w.beyond, NOW, ownerOf)[CAISSE];
}

const frameOf = (v: LaneView, ui: UiState) => {
  const d: GlTabData = { mrs: [], lines: [{ text: 'lokki-caisse master', ref: { kind: 'master', id: CAISSE }, project: CAISSE, tone: 'ok' }], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [CAISSE], lanes: { [CAISSE]: v } };
  return { d, fr: buildFrame([], d.lines, ui, NOW, null, d) };
};
const uiOn = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), tab: 'gitlab', glSel: 'master:' + CAISSE, focus: 'detail', glGraph: true, writeActions: true, ...o });
const key = (ch: string) => ({ t: 'char', ch }) as const;

// ---------- the pipeline the lane draws ----------

test('snapPipeline: REST lists jobs newest id first and names no stages: they come back in creation order, one column each (12 here), the needs order wins when cached', async () => {
  const v = await lane();
  const p = snapPipeline(v.master!)!;
  assert.deepEqual(p.stages.map((s) => s.name), STAGES);
  assert.equal(p.stages.reduce((n, s) => n + s.jobs.length, 0), 40);
  assert.deepEqual(p.stages[0].jobs.map((j) => j.name), ['notify:master:start']);
  assert.equal(p.id, v.master!.id);
  assert.equal(p.status, 'manual');
  assert.equal(snapPipeline({ ...v.master!, jobs: null }), null, 'jobs not read yet: no columns');
  assert.equal(snapPipeline({ ...v.master!, jobs: [] }), null);
  const needs: PipelineNeeds = { fetchedAt: NOW, pipelineId: v.master!.id, pipelineIid: 1, stages: [...STAGES].reverse(), jobs: [] };
  assert.deepEqual(snapPipeline(v.master!, needs)!.stages.map((s) => s.name), [...STAGES].reverse());
  assert.deepEqual(snapPipeline(v.master!, { ...needs, pipelineId: 1 })!.stages.map((s) => s.name), STAGES, 'needs of another pipeline are not used');
});

test('lanePipeline: the release in flight when there is one (master chain, tag chain), else the latest default-branch pipeline; a side without its jobs falls back', async () => {
  const idle = await lane('idle');
  assert.deepEqual([lanePipeline(idle)!.side, lanePipeline(idle)!.inFlight], ['master', false]);
  const flight = await lane('flight');
  assert.deepEqual([lanePipeline(flight)!.side, lanePipeline(flight)!.inFlight], ['master', true]);
  const failed = await lane('failed');
  assert.deepEqual([lanePipeline(failed)!.side, lanePipeline(failed)!.inFlight], ['master', true], 'a failed chain still shows its pipeline');
  const tagSnap = { ...idle.master!, id: 99, ref: 'v1.108.0', jobs: tagRaw().jobs.map((j: any) => ({ ...idle.master!.jobs![0], id: j.id, name: j.name, stage: j.stage })) };
  const src = (chain: any[], over: Partial<LanePipeSource> = {}): LanePipeSource => ({ project: CAISSE, lane: { ...idle.lane, chainInFlight: chain, failedRelease: null }, master: idle.master, tag: tagSnap, ...over });
  assert.equal(lanePipeline(src([{ pipeline: 'tag', job: 'deploy:production', status: 'running' }]))!.side, 'tag', 'a tag pipeline in flight: same treatment');
  assert.equal(lanePipeline(src([{ pipeline: 'master', job: 'x', status: 'running' }, { pipeline: 'tag', job: 'y', status: 'running' }]))!.side, 'tag', 'production is the last step');
  assert.equal(lanePipeline(src([{ pipeline: 'tag', job: 'y', status: 'failed' }, { pipeline: 'master', job: 'x', status: 'running' }]))!.side, 'master', 'a running chain before a failed one');
  assert.equal(lanePipeline(src([{ pipeline: 'tag', job: 'y', status: 'running' }], { tag: { ...tagSnap, jobs: null } }))!.side, 'master', 'the tag jobs are not read: the master pipeline');
  assert.equal(lanePipeline(src([], { master: null, tag: null })), null);
});

// ---------- the lane under the columns ----------

test('laneRows: with the columns drawn the release chain folds to its head line (a failed job keeps its verdict); without them the vertical job list is unchanged', async () => {
  const v = await lane('failed');
  const tall = laneRows(v, NOW);
  assert.ok(tall.some((r) => r.key === 'job:build:macos:staging@chain-master'), 'narrow pane: the vertical list');
  const folded = laneRows(v, NOW, undefined, true);
  assert.ok(!folded.some((r) => r.key?.includes('@chain-')), 'no chain job rows');
  assert.match(folded.find((r) => r.text.startsWith('RELEASE IN FLIGHT'))!.text, /^RELEASE IN FLIGHT → staging · master #1381 · .* · 1 failed$/);
  assert.ok(folded.some((r) => /^ {2}✗ build:android:staging · verdict: .* · v reads its log/.test(r.text) && r.tone === 'bad' && r.key === null));
  assert.ok(folded.some((r) => r.key === 'gate:staging'), 'the gate row and the rail stay');
  assert.ok(folded.some((r) => r.text.startsWith('RAIL ')));
  assert.ok(folded.some((r) => r.key === 'pos:master'));
});

test('laneTreeCtx with the columns: keys are the cells then the lane lines; grid = the columns then one block of the lane lines; refs, urls, retry like the MR detail; a manual gate copies its play command', async () => {
  const idle = await lane('idle');
  const t = laneTreeCtx(idle, NOW, { graph: true });
  assert.equal(t.mrKey, 'lane:' + CAISSE);
  assert.ok(t.keys.includes('job:test:migrations') && t.keys.includes('shard:test:unit:desktop') && t.keys.includes('gate:staging') && t.keys.includes('pos:master'));
  assert.ok(t.keys.indexOf('job:test:migrations') < t.keys.indexOf('gate:staging'), 'cells first');
  assert.deepEqual(t.shards.sort(), ['shard:test:unit:api', 'shard:test:unit:desktop']);
  const blocks = t.grid!;
  assert.equal(blocks.length, 2, 'the pipeline, then the lane');
  assert.equal(blocks[0].length, 12, 'twelve columns');
  assert.ok(blocks[1][0].includes('pos:production'));
  assert.deepEqual(t.jobs!['job:test:migrations'], { id: 18434651118, projectPath: CAISSE, name: 'test:migrations', status: 'success' });
  assert.equal(t.urls['job:test:migrations'], 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651118');
  assert.equal(t.initial, 'gate:staging', 'nothing failed: the cursor opens on the gate, as before');
  assert.deepEqual(t.copies!['job:approve:staging'], { text: 'glab api -X POST projects/lokki-app%2Flokki-caisse/jobs/18434651125/play', label: 'the play command of approve:staging' });
  assert.equal(t.copies!['gate:staging'].text, t.copies!['job:approve:staging'].text);
  assert.equal(t.copies!['job:build:ios:preview'], undefined, 'only the release gates copy');
  // without the columns: the old keys, no grid
  const narrow = laneTreeCtx(idle, NOW);
  assert.equal(narrow.grid, undefined);
  assert.ok(!narrow.keys.includes('job:test:migrations'));

  const failed = laneTreeCtx(await lane('failed'), NOW, { graph: true });
  assert.equal(failed.initial, 'job:build:android:staging', 'the cursor opens on the failed cell');
  assert.deepEqual(failed.retry!['job:build:android:staging'].target, { projectPath: CAISSE, jobId: 18434651129, name: 'build:android:staging', stage: 'package', status: 'failed', manual: false });
  assert.equal(failed.retry!['job:build:android:staging'].verdict, 'new failure');
  assert.equal(failed.jobs!['job:build:android:staging'].id, 18434651129);
});

test('the columns need the lane to have a pipeline with its jobs: no jobs read, the ctx stays the lane\'s own', async () => {
  const v = await lane('idle');
  const bare: LaneView = { ...v, master: { ...v.master!, jobs: null }, tag: null };
  const t = laneTreeCtx(bare, NOW, { graph: true });
  assert.equal(t.grid, undefined);
  assert.ok(!t.keys.some((k) => k.startsWith('job:test')));
});

// ---------- keys ----------

test('cursor: ←→ move between stage columns, ↓ from a column\'s last cell goes into the lane below, ↑ back; shards expand with → like the MR detail', async () => {
  const v = await lane('idle');
  let ui = uiOn({ glTree: 'job:test:migrations' });
  let { fr } = frameOf(v, ui);
  const first = fr.ctx.tree!.grid!.at(-1)![0][0];
  assert.equal(first, 'gate:staging');
  const step = (k: any) => { ui = reduceDash(ui, k, fr.ctx, NOW).ui; fr = frameOf(v, ui).fr; return ui.glTree; };
  assert.equal(step({ t: 'right' }), 'job:gate:e2e-unproven', 'next column, same row (clamped)');
  assert.equal(step({ t: 'left' }), 'job:test:unit: [@lokki/caisse-core]', 'previous column, the same row (the first)');
  ui = { ...ui, glTree: 'job:test:migrations' };
  fr = frameOf(v, ui).fr;
  assert.equal(step({ t: 'down' }), first, 'down from the last cell of a column: the first line of the lane');
  assert.equal(step({ t: 'up' }), 'job:notify:master:start', 'up from it: the last cell of the first column');
  // a shard folds its jobs: → expands it, the member joins the grid
  ui = { ...ui, glTree: 'shard:test:unit:desktop' };
  fr = frameOf(v, ui).fr;
  assert.equal(step({ t: 'right' }), 'shard:test:unit:desktop');
  assert.deepEqual(ui.glOpen, ['lane:' + CAISSE + ' shard:test:unit:desktop']);
  assert.ok(fr.ctx.tree!.keys.includes('job:test:unit:desktop 1/4'));
  assert.equal(fr.ctx.tree!.parent['job:test:unit:desktop 1/4'], 'shard:test:unit:desktop');
});

test('r on a failed cell asks first (the verdict, the guards of the MR detail), y on a manual gate copies its play command, o opens the job, v the log; a running cell says why not', async () => {
  const v = await lane('failed');
  let ui = uiOn({ glTree: 'job:build:android:staging' });
  let { fr } = frameOf(v, ui);
  const r = reduceDash(ui, key('r'), fr.ctx, NOW);
  assert.match(r.ui.confirm!.text, /^retry build:android:staging\? .*new failure/);
  assert.deepEqual((r.ui.confirm!.action as any).target, { projectPath: CAISSE, jobId: 18434651129, name: 'build:android:staging', stage: 'package', status: 'failed', manual: false });
  assert.equal(r.action, null, 'nothing is sent before the y');
  assert.deepEqual(itemKeys(ui, fr.ctx).map((k) => k.key), ['r', 'v', 'o']);
  // guards: writeActions off, a running job, a shipping job
  ui = uiOn({ glTree: 'job:build:android:staging', writeActions: false });
  assert.match(reduceDash(ui, key('r'), frameOf(v, ui).fr.ctx, NOW).ui.flash!, /writeActions/);
  ui = uiOn({ glTree: 'job:build:macos:staging' });
  assert.match(reduceDash(ui, key('r'), frameOf(v, ui).fr.ctx, NOW).ui.flash!, /only a failed job can be retried \(build:macos:staging is running\)/);
  ui = uiOn({ glTree: 'job:approve:staging' });
  assert.match(reduceDash(ui, key('r'), frameOf(v, ui).fr.ctx, NOW).ui.flash!, /only a failed job/);
  // o / v on a cell
  ui = uiOn({ glTree: 'job:build:macos:staging' });
  fr = frameOf(v, ui).fr;
  const o = reduceDash(ui, key('o'), fr.ctx, NOW);
  assert.deepEqual(o.action, { t: 'gl-link', kind: 'open', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651128', label: 'job build:macos:staging' });
  const lg = reduceDash(ui, key('v'), fr.ctx, NOW).ui.glLog!;
  assert.deepEqual([lg.jobId, lg.projectPath, lg.follow], [18434651128, CAISSE, true], 'the log follows a running job');
  // the idle lane: its gate cell copies the play command, never plays it
  const idle = await lane('idle');
  ui = uiOn({ glTree: 'job:approve:staging' });
  const y = reduceDash(ui, key('y'), frameOf(idle, ui).fr.ctx, NOW);
  assert.deepEqual(y.action, { t: 'copy', text: 'glab api -X POST projects/lokki-app%2Flokki-caisse/jobs/18434651125/play', label: 'the play command of approve:staging' });
});

// ---------- the drawing ----------

const render = (v: LaneView, ui: UiState, cols: number, rows = 50) => {
  const { d, fr } = frameOf(v, ui);
  return renderDashboard({ items: fr.av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: fr.ctx, glTab: { items: glItems(d), data: d } }, ui, { cols, rows }, false);
};

test('wide pane: header, stage columns of the pipeline, then the lane (summary, gates, the chain on ONE line, the RAIL, positions); narrow pane: the lane alone with its vertical job list', async () => {
  const v = await lane('flight');
  const lines = render(v, uiOn({ focus: 'list' }), 200);
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  const head = at(/lokki-caisse · master f0caaff3 #1381 · ● running · 25m ago/);
  const heads = at(/test 12 .*test:e2e 1 .*build 2/);
  const summary = at(/release lane · read/);
  const flight = at(/RELEASE IN FLIGHT → staging · master #1381 · ●○{7}/);
  const rail = at(/RAIL master → staging → production/);
  const pos = at(/master ● f0caaff3 #1381 · 25m ago · running/);
  assert.ok(head >= 0 && head < heads && heads < summary && summary < flight && flight < rail && rail < pos, [head, heads, summary, flight, rail, pos].join(' < ') + '\n' + lines.join('\n'));
  assert.ok(lines.some((l) => /● build:macos:staging +1m/.test(l)), 'the running job is a cell, with its elapsed time');
  assert.ok(!lines.some((l) => /○ deploy:staging {2}waiting ~/.test(l)), 'the vertical list is gone');
  assert.ok(!lines.some((l) => /RELEASE IN FLIGHT/.test(l) && /build:macos/.test(l)));
  const narrow = render(v, uiOn({ focus: 'list' }), 110);
  assert.ok(narrow.some((l) => /○ deploy:staging waiting ~30s/.test(l)), 'a narrow pane keeps the vertical list');
  assert.ok(!narrow.some((l) => /test 12/.test(l)));
});

test('laneGraphDetail: every line fits the width, the cursor cell is marked, the mouse boxes name the cells, the columns open on the running stage', async () => {
  const v = await lane('flight');
  const lp = lanePipeline(v)!;
  const d = { history: emptyHistory() };
  const w = 120;
  const g = laneGraphDetail(v, lp, d, { w, h: 40, cursor: 'job:build:macos:staging', c: plain, now: NOW, stale: false, open: [] });
  assert.equal(g.lines.length, g.keys.length);
  assert.ok(g.lines.length <= 40);
  for (const l of g.lines) assert.ok([...l].length <= w, l.length + ': ' + l);
  assert.ok(g.lines.some((l) => l.includes('▸● build:macos:staging')));
  assert.ok(g.cells.some((x) => x.key === 'job:build:macos:staging'));
  for (const x of g.cells) assert.ok(x.x1 <= w && x.x0 < x.x1);
  const heading = g.lines.find((l) => /test:e2e 1|build 2|approve 5|package 5/.test(l))!;
  assert.match(heading, /package 5/, 'the running stage is in view though the pipeline has 12 stages');
  const short = laneGraphDetail(v, lp, d, { w, h: 14, cursor: null, c: plain, now: NOW, stale: false, open: [] });
  assert.equal(short.lines.length, 14, 'a short pane: graph and lane share it');
  assert.ok(short.lines.some((l) => /package 5/.test(l)));
  assert.equal(laneGraphHead(v, lp, NOW).text, 'lokki-caisse · master f0caaff3 #1381 · ● running · 25m ago');
  const idle = await lane('idle');
  assert.equal(laneGraphHead(idle, lanePipeline(idle)!, NOW).text, 'lokki-caisse · master f0caaff3 #1381 · ⏸ waiting on approve:staging (manual · healthy) · 25m ago');
});

test('the same graph code serves the MR detail: graphBlocks(m) is graphBlocksFor(mrGraphInput(m)); the lane\'s blocks key their shards under "lane:<project>"', async () => {
  const m = caisseGl();
  const d = mrData([m]);
  assert.deepEqual(graphBlocks(m, d, [], NOW), graphBlocksFor(mrGraphInput(m), d, [], NOW));
  const v = await lane('idle');
  const lp = lanePipeline(v)!;
  const open = ['lane:' + CAISSE + ' shard:test:unit:desktop'];
  const blocks = graphBlocksFor({ key: 'lane:' + CAISSE, projectPath: CAISSE, pipeline: lp.pipeline }, { history: emptyHistory() }, open, NOW);
  assert.ok(graphGrid(blocks)[0].flat().includes('job:test:unit:desktop 2/4'), 'an expanded shard shows its jobs');
  assert.ok(!graphGrid(graphBlocksFor({ key: 'lane:' + CAISSE, projectPath: CAISSE, pipeline: lp.pipeline }, { history: emptyHistory() }, [], NOW))[0].flat().includes('job:test:unit:desktop 2/4'));
});

// ---------- test counts ----------

test('shownTestJobs on a default-branch line: the running (and just finished) test jobs of the pipeline its columns draw', async () => {
  const raw = masterRaw();
  setJob(raw, 'test:unit:desktop 2/4', { status: 'running', started_at: iso(NOW - 30_000), finished_at: null, duration: null });
  const w = caisseWorld({ master: raw, masterStatus: 'running' });
  const r = await settle(w, [CAISSE]);
  const v = laneViews([CAISSE], r.state, w.beyond, NOW, ownerOf)[CAISSE];
  const d: GlTabData = { mrs: [], lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [CAISSE], lanes: { [CAISSE]: v } };
  const got = shownTestJobs(d, 'gitlab', 'master:' + CAISSE);
  assert.deepEqual(got.find((j) => j.jobId === 18434651111), { jobId: 18434651111, projectPath: CAISSE, running: true });
  assert.ok(got.every((j) => j.projectPath === CAISSE) && got.length > 5 && got.filter((j) => j.running).length === 1);
  assert.deepEqual(shownTestJobs(d, 'gitlab', 'project:' + CAISSE).length, got.length);
  assert.deepEqual(shownTestJobs(d, 'agents', 'master:' + CAISSE), []);
  assert.deepEqual(shownTestJobs(d, 'gitlab', 'master:other/project'), []);
});

// ---------- the watcher's one extra read ----------

const needsAnswer = () => readFileSync(new URL('./fixtures/gitlab/pipeline-needs-caisse.real.json', import.meta.url).pathname, 'utf8');
const http = (status: number, body: string) => 'HTTP/2.0 ' + status + ' X\r\n\r\n' + body;
function fakeGlab(answer: () => string | null) {
  const calls: string[] = [];
  return {
    calls,
    deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
      const last = args[args.length - 1];
      calls.push(last);
      const body = /pipeline\(iid/.test(last) ? answer() : null;
      return body !== null ? { code: 0, stdout: http(200, body), stderr: '' } : { code: 1, stdout: http(404, '{"message":"404"}'), stderr: '404 Not Found' };
    } },
  };
}
const NEEDS = /pipeline\(iid: "(\d+)"\)/;
const emptyFleet = (): Fleet => ({ username: 'me', fetchedAt: NOW, mrs: [] });
const pinned = (on: boolean) => [{ root: '/w/caisse', projectPath: CAISSE, cfg: { pinned: on } as any }];
const tick = (g: ReturnType<typeof fakeGlab>, now: number, on = true) => afterFleet({ glab: g.deps, now, prev: emptyFleet(), next: emptyFleet(), events: [], deps: { projects: () => pinned(on) } });

test('watcher: a pinned project\'s release pipeline gets its needs read once per pipeline id (ONE read a tick), cached under needs/<id>.json; unpinned projects and pipelines without jobs are not read', async () => {
  const w = caisseWorld();
  const s = await settle(w, [CAISSE]);
  const snap = readReleaseState().watch[CAISSE].master!;
  assert.ok(snap.jobs?.length && typeof snap.iid === 'number', 'the release watcher read the jobs');
  assert.equal(s.state.watch[CAISSE].master!.id, snap.id);
  const g = fakeGlab(() => needsAnswer());
  await tick(g, NOW, false);
  assert.equal(g.calls.filter((c) => NEEDS.test(c)).length, 0, 'not pinned: nothing');
  await tick(g, NOW);
  const calls = g.calls.filter((c) => NEEDS.test(c));
  assert.equal(calls.length, 1);
  assert.equal(NEEDS.exec(calls[0])![1], String(snap.iid));
  assert.match(calls[0], /project\(fullPath: "lokki-app\/lokki-caisse"\)/);
  assert.equal(readNeeds(snap.id)!.pipelineId, snap.id);
  await tick(g, NOW + 3600_000);
  assert.equal(g.calls.filter((c) => NEEDS.test(c)).length, 1, 'needs do not change inside a pipeline: never read again');
  for (const c of g.calls) assert.doesNotMatch(c, /mutation|POST|retry|cancel|play/);
});

test('watcher: a failed release needs read waits five minutes; a pipeline whose jobs are not read yet is not asked about', async () => {
  const w = caisseWorld();
  await settle(w, [CAISSE]);
  const bad = fakeGlab(() => null);
  await tick(bad, NOW);
  await tick(bad, NOW + 60_000);
  assert.equal(bad.calls.filter((c) => NEEDS.test(c)).length, 1, 'a failed read waits');
  await tick(bad, NOW + 6 * 60_000);
  assert.equal(bad.calls.filter((c) => NEEDS.test(c)).length, 2);
  // no jobs read: no needs read
  const st = readReleaseState();
  st.watch[CAISSE].master!.jobs = null;
  st.watch[CAISSE].tag!.jobs = null;
  writeReleaseState(st);
  const g = fakeGlab(() => needsAnswer());
  await tick(g, NOW + 3600_000);
  assert.equal(g.calls.filter((c) => NEEDS.test(c)).length, 0);
});
