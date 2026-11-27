import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { laneJobStatus, laneRows, laneTreeCtx, laneViews, releaseLine, type LaneView } from '../src/dash/lane.ts';
import { keepShipping, shipOf, type Ship } from '../src/dash/ship.ts';
import { initialUi, itemKeys, reduceDash, type UiState } from '../src/dash/keys.ts';
import { attentionQueue, buildFrame } from '../src/dash/cockpit.ts';
import { emptyHistory, glItems, glTargets, type GlTabData } from '../src/dash/gltab.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { detailPane, renderDashboard, rowCols, rowLine, shipLines } from '../src/dash/layout.ts';
import { linkKey, rowLinks } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import type { Session } from '../src/state/model.ts';
import { APP, CAISSE, NOW, OWNER, appWorld, caisseWorld, failAs, iso, masterRaw, ownerOf, runs, settle, setJob, type World } from './release-world.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-relui-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const plain = (_c: string, s: string) => s;
async function view(w: World, p: string): Promise<LaneView> {
  const r = await settle(w, [p]);
  return laneViews([p], r.state, w.beyond, NOW, ownerOf)[p];
}
const masterLine = (p: string, text: string): SectionLine => ({ text, ref: { kind: 'master', id: p }, project: p, url: 'https://gitlab.com/' + p + '/-/pipelines/1', tone: 'ok' });
const data = (lanes: Record<string, LaneView>, lines: SectionLine[]): GlTabData => ({ mrs: [], lines, counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: Object.keys(lanes), lanes });
const sess = (n: number, title: string, extra: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p', name: title, title, state: 'done', reason: null, since: NOW - 60_000, ageMs: 12 * 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
});
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });
const PLAY = 'glab api -X POST projects/lokki-app%2Flokki-caisse/jobs/18434651125/play';

// ---------- the lane (GitLab tab) ----------

test('lane, lokki-caisse (real reads): positions, NOT ON STAGING with MR and owning session, the approve:staging gate; the cursor opens on the gate', async () => {
  const v = await view(caisseWorld(), CAISSE);
  const rows = laneRows(v, NOW);
  const text = rows.map((r) => r.text);
  const pos = (k: string) => rows.find((r) => r.key === 'pos:' + k)!.text;
  assert.match(pos('master'), /^master {6}⏸ f0caaff3 #1381 · 25m ago · waiting on approve:staging \(manual · healthy\)$/);
  assert.equal(pos('staging'), 'staging     ✓ d06534a8 v1.107.0 · 6 behind master');
  assert.match(pos('production'), /^production  ✓ v1\.107\.0 d06534a8 · \d+h ago$/, 'its age from the tag pipeline\'s deploy:production');
  assert.ok(text.includes('6 not on staging · nothing waiting for production (production = staging)'), 'the counts, the rail being the list');
  const c228 = rows.find((r) => r.key === 'r:f0caaff3171e637577b666a151ac446a833da8ab')!;
  assert.match(c228.text, /^● f0caaff3 feat  run the whole-tree specs.* !228 .*  6 CI whole-tree specs$/);
  assert.equal(c228.url, 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/228');
  assert.equal(rows.find((r) => r.key === 'r:7763ba57d840ea538c71b3b27d8c014492ce86c7')!.agent, undefined, 'nobody owns that one');
  const gate = rows.find((r) => r.key === 'gate:staging')!;
  assert.match(gate.text, /^⏸ approve:staging \(manual\) on master #1381 · waiting · o opens the job · y copies the play command \(you run it\)$/);
  assert.ok(rows.findIndex((r) => r.key === 'gate:staging') < rows.findIndex((r) => r.key?.startsWith('r:')), 'the gate above the rail');
  const t = laneTreeCtx(v, NOW);
  assert.equal(t.initial, 'gate:staging');
  assert.deepEqual(t.copies!['gate:staging'], { text: PLAY, label: 'the play command of approve:staging (staging)' });
  assert.equal(t.urls['gate:staging'], 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651125');
  assert.equal(t.agents!['r:f0caaff3171e637577b666a151ac446a833da8ab'], OWNER.id);
  assert.equal(releaseLine(v, NOW).text, 'lokki-caisse   master ⏸ f0caaff3 25m  staging v1.107.0 · 6 waiting');
});

test('lane keys: y copies the play command (copy only); o opens the gate job; enter / o on a commit opens its MR; m on an owned commit jumps to its session', async () => {
  const v = await view(caisseWorld(), CAISSE);
  const d = data({ [CAISSE]: v }, [masterLine(CAISSE, 'lokki-caisse master ✓✓⏸')]);
  const rows = [row(sess(6, 'CI whole-tree specs')), row(sess(3, 'other'))];
  const frame = (ui: UiState) => buildFrame(rows, d.lines, ui, NOW, null, d).ctx;
  let ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'master:' + CAISSE, focus: 'detail' };
  assert.equal(frame(ui).tree?.lane, CAISSE);
  const y = reduceDash(ui, { t: 'char', ch: 'y' }, frame(ui), NOW);
  assert.deepEqual(y.action, { t: 'copy', text: PLAY, label: 'the play command of approve:staging (staging)' });
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: 'o' }, frame(ui), NOW).action, { t: 'gl-link', kind: 'open', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/jobs/18434651125', label: 'job approve:staging' });
  assert.deepEqual(itemKeys(ui, frame(ui)).map((k) => k.key + ' ' + k.label), ['o open job', 'y copy play command']);
  // down to the newest commit (the rail sits under the gate)
  ui = reduceDash(ui, { t: 'down' }, frame(ui), NOW).ui;
  assert.equal(ui.glTree, 'r:f0caaff3171e637577b666a151ac446a833da8ab');
  assert.deepEqual(reduceDash(ui, { t: 'enter' }, frame(ui), NOW).action, { t: 'gl-link', kind: 'open', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/228', label: 'commit f0caaff3' });
  assert.deepEqual(itemKeys(ui, frame(ui)).map((k) => k.key), ['m', 'o']);
  const m = reduceDash(ui, { t: 'char', ch: 'm' }, frame(ui), NOW).ui;
  assert.deepEqual([m.tab, m.selectedId, m.focus], ['agents', 'id-6', 'list']);
  const down = reduceDash(ui, { t: 'down' }, frame(ui), NOW).ui;
  assert.match(reduceDash(down, { t: 'char', ch: 'm' }, frame(down), NOW).ui.flash ?? '', /^m: on a commit whose MR a session owns/);
  assert.equal(reduceDash(down, { t: 'char', ch: 'y' }, frame(down), NOW).action?.t, 'gl-link', 'y on a commit copies its link');
  // the drawn detail: the cursor on the commit
  const lines = renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: frame(ui), glTab: { items: glItems(d), data: d } }, ui, { cols: 180, rows: 30 }, false);
  assert.ok(lines.some((l) => /▸ ● f0caaff3 feat  run the whole-tree/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /6 not on staging/.test(l)));
});

test('lane, LokkiApp (real reads): no staging gate, 30 commits not on production cut to 10, the manual release job is the production gate', async () => {
  const v = await view(appWorld(), APP);
  const rows = laneRows(v, NOW);
  const text = rows.map((r) => r.text);
  assert.match(rows.find((r) => r.key === 'pos:staging')!.text, /^staging {5}✓ d714de48 · 30m ago$/, 'the deployment carries its time');
  assert.equal(rows[1].text, 'staging = master · 30 not in production');
  assert.ok(!rows.some((r) => r.key === 'gate:staging'));
  // the rail is the not-in-production list (15 commits read), the rest counted under it; no second list
  assert.equal(rows.filter((r) => r.key?.startsWith('r:')).length, 15);
  assert.ok(!rows.some((r) => r.key?.startsWith('c:')));
  assert.ok(text.includes('⋮ 15 more not in production'));
  // a merge commit shows its MR title (the message's first body line), not "Merge branch '…' into 'master'"
  assert.match(rows.find((r) => r.key === 'r:d714de485671ecbd43fefcb37e74fa09baf106dc')!.text, /^● d714de48 +\[BEL 2\.0\] Donner un lien/);
  assert.ok(!text.some((t) => t.includes('Merge branch')));
  const g = rows.find((r) => r.key === 'gate:production')!;
  assert.match(g.text, /^⏸ release \(manual\) on master #9001 · waiting/);
  assert.equal(g.copy!.text, 'glab api -X POST projects/lokki-app%2FLokkiApp/jobs/18434651137/play');
  assert.equal(releaseLine(v, NOW).text, 'LokkiApp       master ✓ d714de48 38m  staging ✓ 30m ago · 30 not in prod');
});

test('release in flight: one block with job glyphs, progress and ETA from medians', async () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  setJob(raw, 'version:staging', { status: 'success' });
  setJob(raw, 'build:macos:staging', { status: 'running', started_at: iso(NOW - 60_000), finished_at: null, duration: null });
  const history = [...runs('build:macos:staging', 120), ...runs('deploy:staging', 30), ...runs('build:windows:staging', 100)];
  const v = await view(caisseWorld({ master: raw, masterStatus: 'running', history }), CAISSE);
  const rows = laneRows(v, NOW);
  const head = rows.find((r) => r.text.startsWith('RELEASE IN FLIGHT'))!;
  assert.match(head.text, /^RELEASE IN FLIGHT → staging · master #1381 · ●○{7} · ETA ~\S+ \(\d\d:\d\d\)$/);
  const mac = rows.find((r) => r.key === 'job:build:macos:staging@chain-master')!;
  assert.equal(mac.text, '  ● build:macos:staging  ▰▰▱▱ 1m / ~2m');
  assert.equal(mac.job!.id, 18434651128, 'v reads its log');
  assert.match(rows.find((r) => r.key === 'job:deploy:staging@chain-master')!.text, /○ deploy:staging {2}waiting ~30s$/);
  assert.match(releaseLine(v, NOW).text, /→ staging ●○{7} ~\S+$/);
  assert.equal(laneJobStatus({ [CAISSE]: v }, 18434651128), 'running', 'the log pane follows a chain job while it runs');
  assert.equal(laneJobStatus({ [CAISSE]: v }, 1), null);
});

test('a failed chain job: its verdict in the block, the default-branch line red, the attention queue names it', async () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  failAs(raw, 'build:android:staging', NOW - 30_000);
  const v = await view(caisseWorld({ master: raw, masterStatus: 'failed' }), CAISSE);
  const rows = laneRows(v, NOW);
  const i = rows.findIndex((r) => r.key === 'job:build:android:staging@chain-master');
  assert.equal(rows[i].tone, 'bad');
  assert.equal(rows[i + 1].text, '    verdict: fix (script_failure): do not retry · v reads its log · o opens the job');
  assert.equal(laneTreeCtx(v, NOW).initial, 'job:build:android:staging@chain-master', 'the cursor opens on the failure');
  const d = data({ [CAISSE]: v }, [masterLine(CAISSE, 'lokki-caisse master ✗✓⏸')]);
  const t = glTargets(glItems(d)).find((x) => x.key === 'master:' + CAISSE)!;
  assert.equal(t.tone, 'bad');
  const q = attentionQueue([], {}, glTargets(glItems(d)));
  assert.deepEqual(q.map((e) => [e.kind, e.label]), [['red-master', 'lokki-caisse release: build:android:staging failed']]);
  assert.match(releaseLine(v, NOW).text, /✗ build:android:staging failed$/);
});

// ---------- the Agents tab: RELEASES lines ----------

test('Agents: RELEASES (pinned) close the list; enter and m jump to the lane; the detail shows the lane meanwhile', async () => {
  const c = await view(caisseWorld(), CAISSE);
  const a = await view(appWorld(), APP);
  const d = data({ [CAISSE]: c, [APP]: a }, [masterLine(CAISSE, 'lokki-caisse master'), masterLine(APP, 'LokkiApp master')]);
  const rows = [row(sess(6, 'CI whole-tree specs'))];
  const fr = (ui: UiState) => buildFrame(rows, d.lines, ui, NOW, null, d);
  let ui: UiState = { ...initialUi(), selectedId: 'id-6' };
  const f = fr(ui);
  assert.deepEqual(f.av.items.slice(-3).map((it) => it.kind === 'header' ? 'h ' + it.label : it.kind === 'release' ? 'r ' + it.project : it.kind), ['h RELEASES (pinned)', 'r ' + CAISSE, 'r ' + APP]);
  assert.deepEqual(f.ctx.nav, ['id-6', 'rel:' + CAISSE, 'rel:' + APP]);
  ui = reduceDash(ui, { t: 'down' }, f.ctx, NOW).ui;
  assert.equal(ui.selectedId, 'rel:' + CAISSE);
  assert.deepEqual(itemKeys(ui, fr(ui).ctx), [{ key: 'm', label: 'release lane' }]);
  const lines = renderDashboard({ items: fr(ui).av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: fr(ui).ctx, glTab: { items: glItems(d), data: d } }, ui, { cols: 170, rows: 30 }, false);
  assert.ok(lines.some((l) => /▸ lokki-caisse ⏸ 25m · v1\.107\.0 · 6 waiting/.test(l)), 'the short form beside the detail:\n' + lines.join('\n'));
  assert.equal(releaseLine(a, NOW).short, 'LokkiApp ✓ 38m · ✓ 30m ago · 30 not in prod');
  assert.ok(lines.some((l) => /│.*6 not on staging/.test(l)), 'the detail beside it is the lane');
  for (const k of [{ t: 'enter' } as const, { t: 'char', ch: 'm' } as const]) {
    const go = reduceDash(ui, k, fr(ui).ctx, NOW).ui;
    assert.deepEqual([go.tab, go.glSel, go.focus], ['gitlab', 'master:' + CAISSE, 'list']);
  }
  // a filter narrows the sessions only
  assert.ok(!fr({ ...ui, filter: { q: 'CI', editing: false } }).av.items.some((it) => it.kind === 'release'));
});

// ---------- the ship track ----------

const merged = (iid: number, sha: string, title: string): MergedEntry => ({ iid, projectPath: CAISSE, sourceBranch: 'b' + iid, targetBranch: 'master', title, url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/' + iid, mergedAt: Date.parse('2026-11-27T15:02:00Z'), seenAt: NOW - 1800_000, confirmed: true, checks: 1, commitSha: sha });
const F0 = 'f0caaff3171e637577b666a151ac446a833da8ab';
const S77 = '7763ba57d840ea538c71b3b27d8c014492ce86c7';

async function shipWorld() {
  const w = caisseWorld();
  const v = await view(w, CAISSE);
  const m228 = merged(228, F0, 'feat(ci): run the whole-tree specs');
  const m225 = merged(225, S77, 'fix(desktop): refund heading');
  const links = rowLinks([{ session: 'id-6', project: CAISSE, iid: 228, key: linkKey(CAISSE, 228), source: 'created', at: NOW - 3_600_000 }, { session: 'id-6', project: CAISSE, iid: 225, key: linkKey(CAISSE, 225), source: 'pushed', at: NOW - 7_200_000 }], [], { a: m228, b: m225 });
  const ships = links.map((l) => shipOf({ link: l, mr: null, merged: l.iid === 228 ? m228 : m225, lane: v, masterPipes: w.beyond[CAISSE].master!.pipelines, now: NOW }));
  return { v, links, ships, w };
}

test('ship: merged on master, waiting on approve:staging; an older merge rides with the newest', async () => {
  const { ships } = await shipWorld();
  const [s228, s225] = ships;
  assert.deepEqual(s228.track.map((x) => x.g), ['✓', '✓', '✓', '⏸']);
  assert.match(s228.text, /^merged \d\d:02 ▸ train ✓ ▸ master f0caaff3 ✓ ▸ staging ⏸ approve:staging waiting$/);
  assert.match(s225.text, /▸ master 7763ba57 · ▸ staging ⏸ rides with f0caaff3$/, 'no master pipeline read for that commit: unknown, not green');
  assert.equal(s228.onProduction, false);
});

test('ship: on staging and production once the lane says so; an open MR shows ci and train only', async () => {
  const { v, links, w } = await shipWorld();
  const onStaging: LaneView = { ...v, lane: { ...v.lane, notOnStaging: [], staging: { ...v.lane.production } } };
  const s = shipOf({ link: links[0], mr: null, merged: merged(228, F0, 't'), lane: onStaging, masterPipes: null, now: NOW });
  assert.match(s.text, /▸ staging ✓ v1\.107\.0 ▸ production ✓ v1\.107\.0$/);
  assert.equal(s.onProduction, true);
  const notProd: LaneView = { ...onStaging, lane: { ...onStaging.lane, production: { sha: 'f'.repeat(40), tag: 'v1.106.0' }, candidate: { tag: 'v1.107.0', sha: onStaging.lane.staging.sha!, notOnProduction: [{ sha: F0, title: 't', mrIid: 228 }], known: true, gate: { job: 'approve:production', status: 'manual' } } } };
  const p = shipOf({ link: links[0], mr: null, merged: merged(228, F0, 't'), lane: notProd, masterPipes: null, now: NOW });
  assert.match(p.text, /▸ production ⏸ approve:production waiting \(v1\.107\.0\)$/);
  // approve:staging played: the master pipeline runs the release chain, master itself is green
  const played: LaneView = { ...v, lane: { ...v.lane, master: { ...v.lane.master, pipelineStatus: 'running', gate: { job: 'approve:staging', status: 'success' } } } };
  const runningPipes = [{ ...w.beyond[CAISSE].master!.pipelines[0], status: 'running' as const }];
  assert.match(shipOf({ link: links[0], mr: null, merged: merged(228, F0, 't'), lane: played, masterPipes: runningPipes, now: NOW }).text, /▸ master f0caaff3 ✓ ▸/);
  assert.match(shipOf({ link: links[0], mr: null, merged: merged(228, F0, 't'), lane: v, masterPipes: runningPipes, now: NOW }).text, /▸ master f0caaff3 ◐ running ▸/, 'gate not played: the pipeline itself is running');
  const open = shipOf({ link: { ...links[0], urgency: 'running', open: true }, mr: { iid: 231, train: null, pipeline: { status: 'running' } } as any, merged: null, lane: v, masterPipes: null, now: NOW });
  assert.deepEqual(open.track.map((x) => x.g), ['◐', '○', '○', '○']);
  assert.equal(open.text, 'ci ◐ running ▸ train ○');
});

test('ship: an MR leaves the block a day after it reached production', () => {
  const ship = (key: string, onProduction: boolean | null): Ship => ({ key, iid: 1, title: '', track: [] as any, text: '', onProduction });
  let store: Record<string, number> = {};
  const io = { read: () => store, write: (m: Record<string, number>) => { store = { ...m }; } };
  assert.equal(keepShipping([ship('a', true), ship('b', false)], NOW, io).length, 2);
  assert.deepEqual(store, { a: NOW });
  assert.equal(keepShipping([ship('a', true), ship('b', false)], NOW + 23 * 3600_000, io).length, 2);
  assert.deepEqual(keepShipping([ship('a', true), ship('b', false)], NOW + 25 * 3600_000, io).map((s) => s.key), ['b']);
});

test('Agents row: the 4-glyph track under "ci tr ma st", dropped first when the list is narrow; the SHIP block in the detail', async () => {
  const { links, ships } = await shipWorld();
  const r6 = row(sess(6, 'CI whole-tree specs'), { links, ship: ships });
  const r3 = row(sess(3, 'Switchboard upgrades', { state: 'working' }));
  const k = rowCols([r6, r3]);
  assert.equal(k.track, true);
  assert.match(rowLine(r6, false, 70, plain, { cols: k, beside: true }), /12m ✓!228\+1 ✓ {2}✓ {2}✓ {2}⏸ $/);
  assert.match(rowLine(r3, false, 70, plain, { cols: k, beside: true }), / {10} $/, 'no MR: a blank track');
  const items = [{ kind: 'header' as const, label: 'DONE', count: 2 }, { kind: 'row' as const, row: r6 }, { kind: 'row' as const, row: r3 }];
  const ui: UiState = { ...initialUi(), selectedId: 'id-6' };
  const wide = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 175, rows: 24 }, false);
  const hdr = wide.find((l) => l.includes('DONE'))!;
  const r = wide.find((l) => l.includes('CI whole-tree specs') && l.includes('!228'))!;
  assert.equal(hdr.indexOf('ci tr ma st'), r.indexOf('✓  ✓  ✓  ⏸'), 'the labels sit over the glyphs:\n' + hdr + '\n' + r);
  const narrow = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 44, rows: 24 }, false);
  assert.ok(!narrow.some((l) => l.includes('ci tr ma st')) && !narrow.some((l) => l.includes('✓  ✓  ✓  ⏸')), narrow.join('\n'));
  const det = shipLines(r6, 100, plain, false, false);
  assert.equal(det[0], 'SHIP · m jumps to the MR');
  assert.match(det[1], /^!228 feat\(ci\): run the whole-tree specs \(created by this session \d\d:\d\d\)$/);
  assert.match(det[2], /^ {2}merged \d\d:02 ▸ train ✓ ▸ master f0caaff3 ✓ ▸ staging ⏸ approve:staging waiting$/);
  assert.match(det[4], /rides with f0caaff3/);
  assert.ok(detailPane(r6, [], 100, 30, plain).some((l) => l.includes('SHIP · m jumps')), 'the detail carries it');
});
