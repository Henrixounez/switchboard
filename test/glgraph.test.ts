import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAISSE, FIX, NOW, caisseGl, caisseMr, caissePipeline, glData, history, traceLines } from './glgraph-fixture.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import { logJobRunning, logJobWaiting } from '../src/dash/run.ts';
import { COL_GAP, COL_MIN, GRAPH_MIN_W, brightNames, colFit, colStart, graphBlocks, graphGrid, graphView, gridMove, progressBar, progressCell, type GBlock } from '../src/dash/glgraph.ts';
import { initialUi, itemKeys, menuEntries, parseKeys, reduceDash, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { layoutFrame, mrRowLine } from '../src/dash/layout.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { glItems, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import type { LogData } from '../src/dash/logpane.ts';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { fmtDuration, median } from '../src/gitlab/session.ts';
import { markSuperseded } from '../src/gitlab/rules.ts';
import type { Job, Mr } from '../src/gitlab/types.ts';

// Stage columns, dependency dimming, progress cells and the log pane of the GitLab tab (owner request 2026-11-27), on the
// real-shaped pipeline of glgraph-fixture.ts (the recorded lokki-caisse needs, one e2e shard red, e2e still running).

const plain = (_c: string, s: string) => s;
const paint = (c: string, s: string) => '\x1b[' + c + 'm' + s + '\x1b[0m';
const KEY = 'mr:' + CAISSE + '!227';
const LOG = (lines = traceLines()): LogData => ({ lines, totalBytes: 6000, truncated: false, fetchedAt: NOW - 12_000, error: null, loading: false });
const glUi = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), tab: 'gitlab', glSel: KEY, ...o });
function frame(d: GlTabData, ui: UiState, cols: number, rows = 40, log: LogData | null = null, color = false) {
  const f = buildFrame([], [], ui, NOW, null, d);
  const out = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: f.ctx, glTab: { items: f.glItems!, data: d }, glLog: log }, ui, { cols, rows }, color);
  return { f, out, ctx: { ...f.ctx, log: log ? { lines: log.lines, view: Math.max(1, (out.geo.log?.h ?? 2) - 1) } : null } as DashCtx };
}
const cellsOf = (blocks: GBlock[]) => blocks.flatMap((b) => b.columns.flatMap((c) => c.cells));

test('stage columns: one column per stage headed "name count" from GRAPH_MIN_W of detail; narrower panes keep the vertical tree', () => {
  assert.equal(GRAPH_MIN_W, 2 + 3 * COL_MIN + 2 * COL_GAP);
  assert.equal(colFit(GRAPH_MIN_W, 3).n, 3, 'three columns fit at the threshold');
  assert.equal(colFit(GRAPH_MIN_W - 1, 3).n, 2);
  const d = glData([caisseGl()]);
  const wide = frame(d, glUi({ focus: 'detail' }), 200).out;
  assert.equal(wide.geo.graph, true);
  const head = wide.lines.find((l) => l.includes('lint 5'))!;
  assert.ok(head && head.includes('test 12') && head.includes('test:e2e 11'), 'the three stage headings on one row');
  assert.ok(wide.lines.some((l) => /✓ typecheck +5m +✓ test:migrations +5m +✓ test:seed-conformance +5m/.test(l)), 'the first job of each stage side by side');
  assert.ok(wide.lines.some((l) => /✓ test:unit:api +●● 2\/2/.test(l)), 'a shard folded into one cell');
  assert.ok(wide.geo.detailCells!.length >= 17);
  const narrow = frame(d, glUi({ focus: 'detail' }), 110).out;
  assert.equal(narrow.geo.graph, false);
  assert.deepEqual(narrow.geo.detailCells, []);
  assert.ok(narrow.lines.some((l) => /│ +test:e2e *$/.test(l)), 'the tree: a stage heading alone on its row');
  for (const cols of [110, 150, 200, 256]) for (const l of frame(d, glUi({ focus: 'detail' }), cols, 30, LOG(), true).out.lines) assert.ok(visibleWidth(l) <= cols, cols + ': ' + l);
});

test('stage columns: shards fold into one cell (dots, finished/total), → expands their jobs under it', () => {
  const d = glData([caisseGl()]);
  const e2e = graphBlocks(d.mrs[0], d, [], NOW)[0].columns.find((c) => c.stage === 'test:e2e')!;
  const shard = e2e.cells.find((c) => c.key === 'shard:test:e2e')!;
  assert.deepEqual([shard.glyph, shard.dots, shard.right, shard.names.length], ['✗', '●●✗●▸▸', '4/6', 6]);
  const open = graphBlocks(d.mrs[0], d, [CAISSE + '!227 shard:test:e2e'], NOW)[0].columns.find((c) => c.stage === 'test:e2e')!;
  const at = open.cells.findIndex((c) => c.key === 'shard:test:e2e');
  assert.deepEqual(open.cells.slice(at + 1, at + 7).map((c) => [c.key, c.name, !!c.member]), [1, 2, 3, 4, 5, 6].map((i) => ['job:test:e2e ' + i + '/6', i + '/6', true]));
  assert.equal(e2e.count, 11, 'the heading counts jobs, not cells');
});

test('progress cell: ▰ bar and % against 5+ green runs, elapsed alone under 5, amber "+3m" past the median, nothing unless running', () => {
  const runs = history();
  const name = 'test:unit:desktop 4/4';
  const xs = runs.filter((r) => r.name === name).map((r) => r.duration);
  assert.equal(xs.length, 5, 'the recorded history has exactly the minimum');
  const m = median(xs)!;
  assert.deepEqual(progressCell({ name, status: 'running', startedAt: NOW - Math.ceil((m / 2) * 1000) }, runs, NOW), { text: '▰▰▱▱ 50%', tone: 'wait' });
  assert.deepEqual(progressCell({ name, status: 'running', startedAt: NOW - (m + 180) * 1000 }, runs, NOW), { text: '+' + fmtDuration(180), tone: 'amber' });
  const four = runs.filter((r) => r.name === name).slice(0, 4);
  assert.deepEqual(progressCell({ name, status: 'running', startedAt: NOW - 125_000 }, four, NOW), { text: fmtDuration(125), tone: 'wait' }, 'four runs: no %');
  assert.equal(progressCell({ name, status: 'success', startedAt: NOW - 125_000 }, runs, NOW), null);
  assert.deepEqual([progressBar(0), progressBar(50), progressBar(99)], ['▱▱▱▱', '▰▰▱▱', '▰▰▰▰']);
  // in the column: the running desktop shard 4/4 shows its bar once the shard is expanded
  const d = glData([caisseGl()]);
  const cells = cellsOf(graphBlocks(d.mrs[0], d, [CAISSE + '!227 shard:test:unit:desktop'], NOW));
  assert.match(cells.find((c) => c.key === 'job:' + name)!.right, /^[▰▱]{4} \d+%$|^\+/);
});

test('dependency highlight: the job, its ancestors and descendants stay bright, the rest of its pipeline dims; no needs cached, nothing dims', () => {
  const d = glData([caisseGl()]);
  const blocks = graphBlocks(d.mrs[0], d, [], NOW);
  const b = brightNames(blocks, 'job:test:unit:api:coverage')!;
  assert.deepEqual([...b.names].sort(), ['gate:mr-proof', 'test:unit:api 1/2', 'test:unit:api 2/2', 'test:unit:api:coverage']);
  const g = graphView(blocks, { w: 140, h: 30, cursor: 'job:test:unit:api:coverage', c: paint });
  const row = (name: string) => g.lines.find((l) => l.includes(name + ' ') || l.includes(name + '\x1b'))!;
  const cellOf = (name: string) => { const l = row(name); const i = l.indexOf(name); return l.slice(Math.max(0, l.lastIndexOf('   ', i) ), i + name.length); };
  assert.match(cellOf('typecheck'), /\x1b\[2;32m✓/, 'not on the path: dim');
  assert.doesNotMatch(cellOf('gate:mr-proof'), /\x1b\[2/, 'an ancestor stays bright');
  assert.doesNotMatch(cellOf('test:unit:api'), /\x1b\[2;/, 'the shard holding the ancestors stays bright');
  // the gate: everything else waits for it, nothing dims
  assert.equal(brightNames(blocks, 'job:gate:mr-proof')!.names.size, 28);
  // never guessed: no needs, or needs of another pipeline, dim nothing
  for (const m of [caisseGl({ needs: null }), caisseGl({ needs: { ...caisseGl().needs!, pipelineId: 1 } })]) {
    const bl = graphBlocks(m, d, [], NOW);
    assert.equal(brightNames(bl, 'job:test:unit:api:coverage'), null);
    assert.ok(graphView(bl, { w: 140, h: 30, cursor: 'job:test:unit:api:coverage', c: paint }).lines.every((l) => !l.includes('\x1b[2')));
  }
});

test('grid cursor: ↑↓ walk a column and into the next block, ←→ change column at the same row (clamped); edges stay put', () => {
  const grid = [[['a', 'b'], ['c']], [['d', 'e'], ['f']]];
  assert.equal(gridMove(grid, 'b', 'down'), 'd');
  assert.equal(gridMove(grid, 'c', 'down'), 'f');
  assert.equal(gridMove(grid, 'd', 'up'), 'b', 'the last cell of the same column above');
  assert.equal(gridMove(grid, 'b', 'right'), 'c', 'row clamped to the shorter column');
  assert.equal(gridMove(grid, 'f', 'left'), 'd');
  assert.deepEqual([gridMove(grid, 'a', 'left'), gridMove(grid, 'c', 'right'), gridMove(grid, 'a', 'up'), gridMove(grid, 'f', 'down')], [null, null, null, null]);
  assert.equal(gridMove(grid, 'nope', 'down'), 'a');
  const m = caisseGl();
  m.mr.pipeline!.downstream = [{ iid: 12, status: 'running', projectPath: CAISSE, id: 99 }];
  const g = graphGrid(graphBlocks(m, glData([m]), [], NOW));
  assert.equal(g.length, 2);
  assert.deepEqual(g[0].map((c) => c.length), [5, 8, 4], 'lint 5 jobs; test 8 cells (two shards folded); test:e2e 4 cells');
  assert.deepEqual(g[1], [['child:0']], 'a child with no jobs fetched is one cell, its heading');
});

test('horizontal scroll: the cursor\'s column stays in view, ‹ and › mark the hidden stages', () => {
  assert.deepEqual([colStart(6, 3, -1), colStart(6, 3, 2), colStart(6, 3, 3), colStart(6, 3, 5), colStart(2, 3, 1)], [0, 0, 1, 3, 0]);
  const col = (i: number) => ({ stage: 'stage' + i, count: 1, failed: false, cells: [{ key: 'job:j' + i, glyph: '✓', name: 'job' + i, right: '1m', tone: 'ok' as const, names: ['j' + i] }] });
  const blocks: GBlock[] = [{ title: null, columns: [1, 2, 3, 4, 5, 6].map(col), needs: null }];
  const w = GRAPH_MIN_W;
  const start = stripSgr(graphView(blocks, { w, h: 10, cursor: 'job:j1', c: plain }).lines[0]);
  assert.match(start, /^ stage1 1/);
  assert.match(start, /›$/);
  assert.equal(visibleWidth(start), w);
  const end = graphView(blocks, { w, h: 10, cursor: 'job:j6', c: plain });
  assert.match(end.lines[0], /^‹stage4 1/);
  assert.doesNotMatch(stripSgr(end.lines[0]), /›/, 'nothing hidden on the right');
  assert.ok(end.lines[0].includes('stage6 1') && !end.lines[0].includes('stage3'));
  assert.deepEqual(end.cells.map((c) => c.key), ['job:j4', 'job:j5', 'job:j6'], 'only the drawn cells are clickable');
  for (const l of end.lines) assert.ok(visibleWidth(l) <= w);
});

test('keys on stage columns: → next column (a folded shard expands first), ← previous and from the first column back to the list; the tree keeps its keys', () => {
  const d = glData([caisseGl()]);
  const step = (ui: UiState, t: 'left' | 'right' | 'up' | 'down') => reduceDash(ui, { t }, buildFrame([], [], ui, NOW, null, d).ctx, NOW).ui;
  let ui = glUi({ focus: 'detail', glGraph: true, glTree: 'job:gate:mr-proof' });
  ui = step(ui, 'right');
  assert.equal(ui.glTree, 'shard:test:unit:desktop', 'same row (5th) of the test column');
  ui = step(ui, 'right');
  assert.ok(ui.glOpen!.includes(CAISSE + '!227 shard:test:unit:desktop'), 'a folded shard expands first');
  assert.equal(ui.glTree, 'shard:test:unit:desktop');
  ui = step(ui, 'right');
  assert.equal(ui.glTree, 'shard:test:e2e', 'then on to the next column, row clamped');
  ui = step(ui, 'left');
  assert.equal(ui.glTree, 'job:test:unit:desktop:coverage', 'back at the row it is on now (the 4th)');
  ui = step(step(ui, 'down'), 'left');
  assert.ok(!ui.glOpen!.includes(CAISSE + '!227 shard:test:unit:desktop'), '← on an open shard folds it first');
  assert.equal(ui.glTree, 'shard:test:unit:desktop');
  ui = step(step(ui, 'left'), 'left');
  assert.deepEqual([ui.focus, ui.glTree], ['list', 'job:gate:mr-proof'], 'from the first column ← goes back to the list');
  assert.equal(step(glUi({ focus: 'detail', glGraph: true, glTree: 'job:gate:mr-proof' }), 'down').glTree, 'job:gate:mr-proof', 'bottom of the last block: stays');
  // the tree (narrow): → on a job does nothing, ↓ is the next tree line
  const tree = glUi({ focus: 'detail', glGraph: false, glTree: 'job:gate:mr-proof' });
  assert.equal(step(tree, 'right').glTree, 'job:gate:mr-proof');
  assert.equal(step(tree, 'right').focus, 'detail');
  assert.equal(step(tree, 'down').glTree, 'job:test:migrations');
});

test('v opens the log pane on the job under the cursor (following while it runs); a shard or a job with no id says why; v again closes', () => {
  const d = glData([caisseGl()]);
  const v = (ui: UiState, dd = d) => reduceDash(ui, { t: 'char', ch: 'v' }, buildFrame([], [], ui, NOW, null, dd).ctx, NOW).ui;
  const open = v(glUi({ focus: 'detail', glTree: 'job:test:unit:desktop:coverage' }));
  const id = d.mrs[0].mr.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === 'test:unit:desktop:coverage')!.id;
  assert.deepEqual(open.glLog, { key: 'job:test:unit:desktop:coverage', jobId: id, projectPath: CAISSE, label: 'test:unit:desktop:coverage', follow: true, top: null, focus: true, search: null });
  assert.equal(v(glUi({ focus: 'detail', glTree: 'job:gate:mr-proof' })).glLog!.follow, false, 'a finished job: no follow');
  assert.equal(v(open).glLog, null, 'v on the same job closes it');
  assert.match(v(glUi({ focus: 'detail', glTree: 'shard:test:e2e' })).flash!, /expand the shard/);
  const noIds = caisseGl();
  for (const j of noIds.mr.pipeline!.stages.flatMap((s) => s.jobs)) j.id = null;
  noIds.jobs = null;
  assert.match(v(glUi({ focus: 'detail', glTree: 'job:gate:mr-proof' }), glData([noIds])).flash!, /no job id for gate:mr-proof/);
  assert.match(v({ ...initialUi(), tab: 'agents' }).flash!, /GitLab tab/);
});

/** !228 of the recorded fleet answer (fixtures/gitlab/fleet-job-ids.real.json): a RUNNING pipeline, jobs from GraphQL alone, no REST job list read. */
function liveGl(o: Partial<GlMr> = {}): GlMr {
  const f = parseFleet(JSON.parse(readFileSync(FIX + 'fleet-job-ids.real.json', 'utf8')), NOW)!;
  return { mr: f.mrs[0], ci: null, agent: null, ...o };
}
const JOB = (id: number) => 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/' + id;

test('a running pipeline read from the fleet GraphQL alone: every job has its id and page (no REST read needed), v follows its log, waiting for a job not started', () => {
  const m = liveGl();
  const d = glData([m]);
  const ui0 = glUi({ glSel: 'mr:' + m.mr.key, focus: 'detail' });
  const ctx = (u: UiState) => buildFrame([], [], u, NOW, null, d).ctx;
  assert.equal(m.jobs, undefined, 'no REST jobs: the ids come from the fleet itself');
  assert.equal(ctx(ui0).tree!.urls['job:guards'], JOB(18433922384));
  const run = (u: UiState, ch: string) => reduceDash(u, { t: 'char', ch }, ctx(u), NOW);
  const guards = { ...ui0, glTree: 'job:guards' };
  assert.equal(run(guards, 'v').ui.glLog!.jobId, 18433922384);
  assert.equal(run({ ...ui0, glTree: 'job:test:unit:desktop:coverage' }, 'v').ui.glLog!.jobId, 18433922394, 'a created job too');
});

test('the pane\'s job is "waiting" while it has not started and "running" while it runs, from the pipeline the watcher read (what the pump re-reads on)', () => {
  const m = liveGl();
  const d = glData([m]);
  const pane = (name: string, jobId: number) => ({ key: 'job:' + name, jobId, projectPath: CAISSE, label: name, follow: false, top: null, focus: true, search: null });
  const created = pane('test:unit:desktop:coverage', 18433922394);
  assert.deepEqual([logJobWaiting(d, created), logJobRunning(d, created)], [true, false]);
  const running = pane('test:unit:desktop 1/4', 18433922390);
  assert.deepEqual([logJobWaiting(d, running), logJobRunning(d, running)], [false, true]);
  assert.deepEqual([logJobWaiting(d, pane('guards', 18433922384)), logJobRunning(d, pane('guards', 18433922384))], [false, false]);
  assert.equal(logJobWaiting(d, pane('guards', 1)), false, 'a pane whose job id is not in the pipeline: not waiting');
  m.mr.pipeline!.stages[1].jobs[0].status = 'pending';
  assert.equal(logJobWaiting(d, created), true);
});

test('o, y and enter in the detail act on the job under the cursor (its page), never the MR; on the MR row (list focus) enter keeps going to the agent or the MR', () => {
  const detail = (m: GlMr) => {
    const d = glData([m]);
    const ui0 = glUi({ glSel: 'mr:' + m.mr.key, focus: 'detail', glTree: 'job:guards' });
    const f = (u: UiState, k: Parameters<typeof reduceDash>[1]) => reduceDash(u, k, buildFrame([], [], u, NOW, null, d).ctx, NOW);
    return { ui0, f };
  };
  const m = liveGl();
  const { ui0, f } = detail(m);
  const job = (kind: 'open' | 'copy-url') => ({ t: 'gl-link', kind, url: JOB(18433922384), label: 'job guards' });
  assert.deepEqual(f(ui0, { t: 'char', ch: 'o' }).action, job('open'));
  assert.deepEqual(f(ui0, { t: 'enter' }).action, job('open'), 'enter on a job: there is the job');
  assert.deepEqual(f(ui0, { t: 'char', ch: 'y' }).action, job('copy-url'));
  const mrLink = f({ ...ui0, focus: 'list' }, { t: 'enter' }).action as any;
  assert.deepEqual([mrLink.t, mrLink.url], ['gl-link', m.mr.webUrl], 'MR row, no agent: the browser on the MR');
  assert.equal((f({ ...ui0, focus: 'list' }, { t: 'char', ch: 'o' }).action as any).url, m.mr.webUrl);
  // an agent on the branch: enter on the MR row goes to it, enter on a job still opens the job
  const withAgent = detail(liveGl({ agent: { id: 'sess-1', number: 1, title: 'x' } }));
  assert.deepEqual(withAgent.f({ ...withAgent.ui0, focus: 'list' }, { t: 'enter' }).action, { t: 'focus', id: 'sess-1' });
  assert.deepEqual(withAgent.f(withAgent.ui0, { t: 'enter' }).action, job('open'));
  // a job whose link is unknown (a fleet cached before the query selected it): says so, never opens the MR
  const bare = liveGl();
  for (const j of bare.mr.pipeline!.stages.flatMap((s) => s.jobs)) j.webUrl = null;
  const b = detail(bare);
  for (const k of [{ t: 'enter' }, { t: 'char', ch: 'o' }] as const) {
    const r = b.f(b.ui0, k);
    assert.equal(r.action, null);
    assert.match(r.ui.flash!, /no link for job guards/);
  }
});

test('the ? menu and the footer name the job when the cursor is on one', () => {
  const m = liveGl();
  const d = glData([m]);
  const at = (focus: 'list' | 'detail') => { const u = glUi({ glSel: 'mr:' + m.mr.key, focus, glTree: 'job:guards' }); return { u, ctx: buildFrame([], [], u, NOW, null, d).ctx }; };
  const onJob = at('detail');
  const labels = menuEntries(onJob.u, onJob.ctx).filter((e) => ['focus', 'open', 'copy-url'].includes(e.cmd)).map((e) => e.label);
  assert.deepEqual(labels, ['open the job under the cursor in the browser', 'open the job under the cursor in the browser', 'copy the url of the job under the cursor']);
  assert.ok(itemKeys(onJob.u, onJob.ctx).some((k) => k.key === 'o' && k.label === 'open job'));
  const onMr = at('list');
  assert.ok(menuEntries(onMr.u, onMr.ctx).filter((e) => e.cmd === 'focus')[0].label.includes('in the browser'));
  assert.ok(itemKeys(onMr.u, onMr.ctx).some((k) => k.key === 'o' && k.label === 'open'));
});

test('log pane keys: with the focus, n / f / "/" go to the pane (not rename); esc closes the pane before leaving the detail; tab closes it; PgUp/PgDn parse', () => {
  const d = glData([caisseGl()]);
  const lines = traceLines();
  const pane = { key: 'job:gate:mr-proof', jobId: 1, projectPath: CAISSE, label: 'gate:mr-proof', follow: false, top: null, focus: true, search: null };
  const ctx = { ...buildFrame([], [], glUi(), NOW, null, d).ctx, log: { lines, view: 10 } };
  const k = (ui: UiState, key: Parameters<typeof reduceDash>[1]) => reduceDash(ui, key, ctx, NOW).ui;
  const ui = glUi({ focus: 'detail', glLog: pane });
  assert.equal(k(ui, { t: 'char', ch: 'n' }).flash, 'no match', 'n is the pane\'s next match');
  assert.match(k({ ...ui, glLog: { ...pane, focus: false } }, { t: 'char', ch: 'n' }).flash!, /sessions only/, 'without the focus n is rename (sessions only)');
  let s = k(ui, { t: 'char', ch: '/' });
  for (const ch of 'Job') s = k(s, { t: 'char', ch });
  s = k(s, { t: 'enter' });
  assert.deepEqual([s.glLog!.search!.q, s.glLog!.search!.editing], ['Job', false]);
  assert.equal(k(ui, { t: 'char', ch: 'f' }).glLog!.follow, true);
  assert.equal(k({ ...ui, glLog: { ...pane, focus: false } }, { t: 'char', ch: 'f' }).glLog!.follow, true, 'f toggles follow while the pane is open, focused or not');
  assert.ok(k(ui, { t: 'pgup' }).glLog!.top !== null, 'PgUp scrolls the log');
  const closed = k({ ...ui, glLog: { ...pane, focus: false } }, { t: 'esc' });
  assert.deepEqual([closed.glLog, closed.focus], [null, 'detail'], 'esc closes the pane first');
  assert.equal(k(closed, { t: 'esc' }).focus, 'list');
  assert.equal(k(ui, { t: 'tab' }).glLog, null);
  assert.deepEqual(parseKeys('\x1b[5~\x1b[6~x'), [{ t: 'pgup' }, { t: 'pgdn' }, { t: 'char', ch: 'x' }]);
});

test('mouse: a click picks the job cell under it, a click in the log pane focuses it, the wheel over the log scrolls it', () => {
  const d = glData([caisseGl()]);
  const pane = { key: 'job:gate:mr-proof', jobId: 1, projectPath: CAISSE, label: 'gate:mr-proof', follow: true, top: null, focus: false, search: null };
  const ui = glUi({ focus: 'list', glLog: pane });
  const { out, ctx } = frame(d, ui, 200, 40, LOG());
  const cell = out.geo.detailCells!.find((c) => c.key === 'job:test:migrations')!;
  const press = (x: number, y: number, kind: 'press' | 'wheel-up' = 'press') => reduceMouse(ui, { t: 'mouse', kind, x, y }, ctx, out.geo, NOW).ui;
  const a = press(cell.x0 + 3, out.geo.bodyY + cell.y);
  assert.deepEqual([a.focus, a.glTree, a.glLog!.focus], ['detail', 'job:test:migrations', false]);
  assert.equal(press(cell.x0 - 1, out.geo.bodyY + cell.y).glTree, ui.glTree, 'the gap between two columns is no cell');
  const logRow = out.geo.bodyY + out.geo.log!.y0 + 3;
  assert.equal(press(out.geo.detailX! + 5, logRow).glLog!.focus, true);
  const w = press(out.geo.detailX! + 5, logRow, 'wheel-up').glLog!;
  assert.deepEqual([w.follow, w.top !== null], [false, true], 'scrolling up stops following');
});

test('the frame with the log pane: the rows asked, the bottom 40% of the body to the log, width-safe at 200 and 110 columns on every recorded log', () => {
  const d = glData([caisseGl()]);
  const ui = glUi({ focus: 'detail', glTree: 'job:test:e2e 3/6', glOpen: [CAISSE + '!227 shard:test:e2e'], glLog: { key: 'job:test:e2e 3/6', jobId: 1, projectPath: CAISSE, label: 'test:e2e 3/6', follow: false, top: null, focus: true, search: null } });
  for (const f of ['trace-finished.real.txt', 'trace-200-running.real.txt', 'trace-tail.real.txt', 'trace-206.real.txt']) {
    for (const cols of [200, 110]) {
      const { out } = frame(d, ui, cols, 40, LOG(traceLines(f)), true);
      assert.equal(out.lines.length, 40);
      assert.equal(out.geo.log!.h, Math.round(out.geo.bodyH * 0.4));
      assert.equal(out.geo.log!.y0 + out.geo.log!.h, out.geo.bodyH);
      for (const l of out.lines) assert.ok(visibleWidth(l) <= cols, f + ' ' + cols + ': ' + l);
      assert.ok(out.lines.some((l) => l.includes('log test:e2e 3/6')));
    }
  }
});

test('GitLab list by project: heading, its master line first, then its MRs red → running → train → green; a train car is tagged', () => {
  const APP = 'lokki/LokkiApp';
  const red = caisseGl();
  const run = caisseGl({ mr: caisseMr(caissePipeline(undefined, () => 'running'), { key: CAISSE + '!228', iid: 228 }) });
  const train: GlMr = caisseGl({ mr: caisseMr(caissePipeline(undefined, () => 'running'), { key: CAISSE + '!229', iid: 229, train: { position: 2, carId: 9, status: 'fresh', pipelineId: 1, pipelineStatus: 'running', createdAt: NOW - 60_000 } }) });
  const green = caisseGl({ mr: caisseMr(caissePipeline(undefined, () => 'success'), { key: CAISSE + '!230', iid: 230 }) as Mr });
  green.mr.pipeline!.status = 'success';
  const d = glData([green, train, run, red], {
    lines: [
      { text: 'LokkiApp master ✓', tone: 'ok', ref: { kind: 'master', id: APP }, project: APP },
      { text: 'lokki-caisse master ✓ ✗', tone: 'bad', ref: { kind: 'master', id: CAISSE }, project: CAISSE },
      { text: '  deploys: prod ✓', dim: true, project: CAISSE },
      { text: 'snoozed: !12', dim: true },
    ],
  });
  const shown = glItems(d).map((it) => (it.kind === 'header' ? '# ' + it.label : it.kind === 'mr' ? '!' + it.m.mr.iid : it.kind === 'line' ? it.line.text : it.label));
  assert.deepEqual(shown, ['# lokki-caisse', 'lokki-caisse master ✓ ✗', '  deploys: prod ✓', '!227', '!228', '!229', '!230', '# LokkiApp', 'LokkiApp master ✓', '# OTHER', 'snoozed: !12']);
  assert.match(mrRowLine(train, false, 90, plain, { now: NOW }), /train 2 {2}lint/);
  assert.doesNotMatch(mrRowLine(run, false, 90, plain, { now: NOW }), /train/);
});

test('retried shards: only the newest attempt of each shard counts (dots, 4/6 ↻3), the expanded member shows its chain, a superseded red no longer turns the shard red', () => {
  const p = caissePipeline();
  const e2eStage = p.stages.find((s) => s.name === 'test:e2e')!;
  const at = (n: string) => e2eStage.jobs.find((j) => j.name === n)!;
  const again = (n: string, id: number, status: Job['status']): Job => ({ ...at(n), id, status, retried: false });
  // REST gives no retried flag: 3/6 failed, then passed; 5/6 failed twice, now running (what markSuperseded sets on the older ones)
  const extra = [again('test:e2e 3/6', 14_000_000_001, 'success'), { ...again('test:e2e 5/6', 14_000_000_002, 'failed') }, again('test:e2e 5/6', 14_000_000_003, 'running')];
  e2eStage.jobs = markSuperseded([...e2eStage.jobs, ...extra]);
  const m = caisseGl({ mr: caisseMr(p) });
  const d = glData([m]);
  const col = (open: string[]) => graphBlocks(d.mrs[0], d, open, NOW)[0].columns.find((c) => c.stage === 'test:e2e')!;
  const shard = col([]).cells.find((c) => c.key === 'shard:test:e2e')!;
  assert.deepEqual([shard.glyph, shard.dots, shard.right, shard.names.length], ['●', '●●●●▸▸', '4/6 ↻3', 6], 'six shards, latest attempt each; the old red no longer decides the glyph');
  const members = col([CAISSE + '!227 shard:test:e2e']).cells.filter((c) => c.member);
  assert.deepEqual(members.map((c) => c.name), ['1/6', '2/6', '3/6 ✗→✓', '4/6', '5/6 ●→✗→●', '6/6']);
  assert.equal(col([]).count, 11);
});
