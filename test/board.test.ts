import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { boardCols, boardLines, boardView, stationsOf, trackText, type BoardView } from '../src/dash/board.ts';
import { boardAs } from '../src/dash/board-keys.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { panelEntries, runPanelEntry } from '../src/dash/actions-panel.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { emptyHistory, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { laneViews, releaseLine, type LaneView } from '../src/dash/lane.ts';
import { actionsPanelLines, layoutFrame } from '../src/dash/layout.ts';
import { keepShipping, shipOf } from '../src/dash/ship.ts';
import { DASH_DEFAULTS, dashSettings } from '../src/dash/settings.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { linkKey, rowLinks, type Link } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import type { Mr } from '../src/gitlab/types.ts';
import type { Session } from '../src/state/model.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { CAISSE, NOW, caisseWorld, ownerOf, settle } from './release-world.ts';
import { CAISSE_MASTER, json } from './gitlab-release-fixtures.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-board-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const plain = (_c: string, s: string) => s;
const sess = (n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p', name: title, title, state, reason: null, since: NOW - n * 60_000, ageMs: n * 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
});
const fleet = (): Mr[] => parseFleet(json('fleet.real.json'), NOW)!.mrs;
/** !228 merged on master f0caaff3 (the real lane's newest commit), as merged.json records it. */
const merged228: MergedEntry = { iid: 228, projectPath: CAISSE, sourceBranch: 'feat/ci-whole-tree', targetBranch: 'master', title: 'feat(ci): run the whole-tree specs', url: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/228', mergedAt: NOW - 30 * 60_000, seenAt: NOW - 29 * 60_000, confirmed: true, checks: 1, commitSha: CAISSE_MASTER };
const link = (session: string, project: string, iid: number, at = NOW - 3600_000): Link => ({ session, project, iid, key: linkKey(project, iid), source: 'created', at });

interface World { rows: DashRow[]; gl: GlTabData; lane: LaneView; mrs: Mr[] }
async function world(): Promise<World> {
  const r = await settle(caisseWorld(), [CAISSE]);
  const lane = laneViews([CAISSE], r.state, caisseWorld().beyond, NOW, ownerOf)[CAISSE];
  const mrs = fleet();
  const merged = { [CAISSE + '!228']: merged228 };
  const mk = (s: Session, links: Link[]): DashRow => {
    const base = buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW, links: rowLinks(links, mrs, merged) });
    const ships = (base.links ?? []).map((l) => shipOf({ link: l, mr: mrs.find((m) => linkKey(m.projectPath, m.iid) === l.key) ?? null, merged: l.iid === 228 ? merged228 : null, lane: l.projectPath.toLowerCase() === CAISSE.toLowerCase() ? lane : null, masterPipes: caisseWorld().beyond[CAISSE].master!.pipelines, now: NOW }));
    return { ...base, ship: keepShipping(ships, NOW, { read: () => ({}), write: false }) };
  };
  const rows = [
    mk(sess(1, 'Absences and fees', 'needs-you', { reason: { kind: 'permission', detail: 'pnpm db:migrate', tool: 'Bash' } }), [link('id-1', CAISSE, 219)]),
    mk(sess(3, 'Switchboard upgrades', 'working', { lastMessage: 'editing dash/overview.ts' }), []),
    mk(sess(6, 'CI whole-tree specs', 'done'), [link('id-6', CAISSE, 228)]),
    mk(sess(7, 'Old idea', 'idle'), []),
    mk(sess(4, 'Atelier online store', 'needs-you', { reason: { kind: 'question', detail: 'keep the old route?' } }), []),
  ];
  const glMrs: GlMr[] = mrs.map((m) => ({ mr: m, ci: null, agent: m.iid === 219 ? { id: 'id-1', number: 1, title: 'Absences and fees' } : null }));
  const review: SectionLine = { text: 'todo: !9741 LokkiApp fix: hub pricing — review requested by @paul', tone: 'wait', url: 'https://gitlab.com/lokki-app/LokkiApp/-/merge_requests/9741', ref: { kind: 'todo', id: '5501' } };
  const master: SectionLine = { text: 'lokki-caisse master ✓✓⏸', ref: { kind: 'master', id: CAISSE }, project: CAISSE, url: 'https://gitlab.com/' + CAISSE + '/-/pipelines/1', tone: 'ok' };
  const gl: GlTabData = { mrs: glMrs, lines: [master, review], counts: { reviews: 1, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [CAISSE], lanes: { [CAISSE]: lane } };
  return { rows, gl, lane, mrs };
}

test('board: one strip per unit of work, most urgent first; idle work with nothing in flight stays off; an unowned MR and a review close it; the release line under', async () => {
  const w = await world();
  const b = boardView(w.rows, w.gl, NOW);
  assert.deepEqual(b.rows.map((r) => r.key), ['b:id-1', 'b:id-4', 'b:id-3', 'b:id-6', 'b:mr:' + linkKey('lokki-app/LokkiApp', 9709), 'b:todo:5501']);
  const [fees, atelier, sw, ci, app, rev] = b.rows;
  assert.equal(fees.now, 'allow? pnpm db:migrate');
  assert.equal(fees.mr, '!219');
  assert.equal(trackText(fees.track, plain), '●━━◐┄┄○┄┄○┄┄○┄┄○', 'its pipeline runs');
  assert.equal(atelier.now, 'asks: keep the old route?');
  assert.equal(sw.where, 'no MR yet');
  assert.equal(trackText(sw.track, plain), '○┄┄○┄┄○┄┄○┄┄○┄┄○');
  assert.equal(trackText(ci.track, plain), '●━━✓━━✓━━✓━━‖┄┄○', 'merged, master green, the staging gate waits');
  assert.match(ci.where, /master f0caaff3 ✓ · staging ⏸ approve:staging waiting$/);
  assert.equal(app.name, '(no session)');
  assert.match(app.where, /· LokkiApp$/);
  assert.equal(rev.now, 'review requested by paul');
  assert.equal(rev.where, 'fix: hub pricing · LokkiApp');
  assert.deepEqual(b.releases, [{ key: 'b:rel:' + CAISSE, project: CAISSE, text: releaseLine(w.lane, NOW).text, tone: releaseLine(w.lane, NOW).tone }]);
  assert.deepEqual(b.keys.slice(-1), ['b:rel:' + CAISSE]);
});

test('board: merged work stays until production (✓ on the last station), leaves a day after; a done session with nothing else in flight leaves with it', async () => {
  const w = await world();
  const at = (seenAt: number) => w.rows.map((r) => (r.s.id === 'id-6' ? { ...r, ship: keepShipping(r.ship!.map((s) => ({ ...s, onProduction: true })), NOW, { read: () => ({ [s228]: seenAt }), write: false }) } : r));
  const fresh = boardView(at(NOW - 3600_000), w.gl, NOW).rows.find((r) => r.key === 'b:id-6');
  assert.equal(fresh?.track[5].g, '✓', 'on production an hour ago: still on the board');
  assert.ok(!boardView(at(NOW - 2 * 86_400_000), w.gl, NOW).rows.some((r) => r.key === 'b:id-6'), 'a day later it is gone');
});
const s228 = linkKey(CAISSE, 228);

test('board stations: a manual gate draws ‖, an MR that needs action shows ! on the train station, no MR is six empty stations', () => {
  const open = { key: 'k', projectPath: 'g/p', iid: 1, title: 't', url: null, urgency: 'action' as const, state: 'conflicts', glyph: '!', tone: 'bad' as const, source: 'created' as const, at: 0, open: true };
  const ship = { key: 'k', iid: 1, title: 't', track: [{ g: '✓', tone: 'ok' }, { g: '○', tone: 'none' }, { g: '○', tone: 'none' }, { g: '○', tone: 'none' }] as never, text: 'ci ✓ success ▸ train ○', onProduction: false };
  assert.equal(trackText(stationsOf(open, ship), plain), '●━━✓┄┄!┄┄○┄┄○┄┄○');
  assert.equal(trackText(stationsOf(null, null), plain), '○┄┄○┄┄○┄┄○┄┄○┄┄○');
  assert.equal(trackText(stationsOf(open, ship), plain, { ascii: true }), '*==v--!--o--o--o', 'ASCII fallback keeps one cell per glyph');
});

test('board lines: never wider than the screen, the header names the six stations, the cursor row is marked', async () => {
  const w = await world();
  const b = boardView(w.rows, w.gl, NOW);
  for (const cols of [80, 120, 200]) {
    const d = boardLines(b, 'b:id-6', cols, plain, { now: NOW });
    for (const l of d.lines) assert.ok(visibleWidth(l) <= cols, cols + ': ' + l);
    assert.ok(d.lines[1].includes('mr ci tr ma st pr'));
    assert.equal(d.keys[d.sel], 'b:id-6');
    assert.match(d.lines[d.sel], /▸ +6 ✓ +CI whole/);
    assert.equal(d.keys.length, d.lines.length);
  }
  assert.equal(boardCols(80).now, 0, 'narrow: the "now" column goes first');
  assert.ok(boardCols(200).now > 0);
});

function frame(w: World, ui: UiState): DashCtx {
  return buildFrame(w.rows, w.gl.lines, ui, NOW, null, w.gl).ctx;
}
const press = (w: World, ui: UiState, ...keys: Array<Parameters<typeof reduceDash>[1]>) => {
  let r = { ui, action: null as ReturnType<typeof reduceDash>['action'] };
  for (const k of keys) r = reduceDash(r.ui, k, frame(w, r.ui), NOW);
  return r;
};
const ch = (c: string) => ({ t: 'char' as const, ch: c });

test('board keys: ↑↓ move, enter goes to the session tab, → its Agents detail, m its MR, tab cycles Board → Agents → GitLab → Board', async () => {
  const w = await world();
  const ui: UiState = { ...initialUi(), tab: 'board' };
  assert.equal(press(w, ui, { t: 'down' }, ch('j')).ui.boardSel, 'b:id-3');
  assert.deepEqual(press(w, ui, { t: 'enter' }).action, { t: 'focus', id: 'id-1' });
  const d = press(w, ui, { t: 'right' }).ui;
  assert.deepEqual([d.tab, d.focus, d.selectedId], ['agents', 'detail', 'id-1']);
  const m = press(w, ui, ch('m')).ui;
  assert.deepEqual([m.tab, m.glSel], ['gitlab', 'mr:' + CAISSE + '!219']);
  const onMr: UiState = { ...ui, boardSel: 'b:mr:' + linkKey('lokki-app/LokkiApp', 9709) };
  assert.deepEqual(press(w, onMr, { t: 'enter' }).action, { t: 'gl-link', kind: 'open', url: w.mrs.find((x) => x.iid === 9709)!.webUrl, label: '!9709' });
  const md = press(w, onMr, { t: 'right' }).ui;
  assert.deepEqual([md.tab, md.focus, md.glSel], ['gitlab', 'detail', 'mr:lokki-app/LokkiApp!9709']);
  const rel = press(w, { ...ui, boardSel: 'b:rel:' + CAISSE }, ch('m')).ui;
  assert.deepEqual([rel.tab, rel.glSel], ['gitlab', 'master:' + CAISSE]);
  const t1 = press(w, ui, { t: 'tab' }).ui;
  const t2 = press(w, t1, { t: 'tab' }).ui;
  const t3 = press(w, t2, { t: 'tab' }).ui;
  const t4 = press(w, t3, { t: 'tab' }).ui;
  const t5 = press(w, t4, { t: 'tab' }).ui;
  assert.deepEqual([t1.tab, t2.tab, t3.tab, t4.tab, t5.tab], ['agents', 'gitlab', 'day', 'insights', 'board']);
  assert.deepEqual(itemKeys(ui, frame(w, ui)).map((k) => k.key), ['enter', '→', 'm']);
});

test('board keys: space walks the attention queue on the Board; ? and e act on the row\'s session; s, o on an MR row act on that MR', async () => {
  const w = await world();
  const ui: UiState = { ...initialUi(), tab: 'board', boardSel: 'b:id-3' };
  const sp = press(w, ui, ch(' ')).ui;
  assert.deepEqual([sp.tab, sp.boardSel], ['board', 'b:id-4'], 'the oldest needs-you first, on the Board');
  assert.equal(press(w, sp, ch(' ')).ui.boardSel, 'b:id-1');
  const menu = press(w, { ...ui, boardSel: 'b:id-6' }, ch('?')).ui;
  assert.equal(menu.tab, 'board');
  assert.ok(menuEntries(boardAs(menu, frame(w, menu)), frame(w, menu)).some((e) => e.cmd === 'rename'), 'the menu offers the session\'s actions');
  const pick = press(w, { ...ui, boardSel: 'b:id-6' }, ch('e')).ui;
  assert.deepEqual([pick.tab, pick.picker?.id], ['board', 'id-6']);
  const o = press(w, { ...ui, boardSel: 'b:mr:' + linkKey('lokki-app/LokkiApp', 9709) }, ch('o'));
  assert.equal(o.action?.t, 'gl-link');
  assert.equal(o.ui.tab, 'board');
});

test('board: drawn full width, a click selects a row, a click on the selected row goes there', async () => {
  const w = await world();
  const ui: UiState = { ...initialUi(), tab: 'board' };
  const ctx = frame(w, ui);
  const f = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx }, ui, { cols: 160, rows: 30 }, false);
  assert.equal(f.geo.listW, 160, 'no detail pane beside the Board');
  assert.match(f.lines[f.geo.tabRow], /^ \[?.?Board/);
  const y = f.geo.bodyY + f.geo.listKeys.indexOf('b:id-6');
  const sel = reduceMouse(ui, { t: 'mouse', kind: 'press', x: 5, y }, ctx, f.geo, NOW);
  assert.equal(sel.ui.boardSel, 'b:id-6');
  assert.deepEqual(reduceMouse(sel.ui, { t: 'mouse', kind: 'press', x: 5, y }, ctx, f.geo, NOW).action, { t: 'focus', id: 'id-6' });
});

test('landing tab: dashboard.landingTab picks the first tab (agents by default, a bad value falls back) and the settings screen cycles it', () => {
  assert.equal(dashSettings(undefined).landingTab, 'agents');
  assert.equal(dashSettings({ dashboard: { landingTab: 'board' } } as never).landingTab, 'board');
  assert.equal(dashSettings({ dashboard: { landingTab: 'nope' } } as never).landingTab, 'agents');
  assert.deepEqual(SETTINGS.find((s) => s.id === 'dashboard.landingTab')?.options, ['agents', 'board', 'gitlab', 'day', 'insights']);
  assert.equal(dashSettings({ dashboard: { landingTab: 'insights' } } as never).landingTab, 'insights');
});

/* ---------- the ACTIONS panel (actions-panel.ts) ---------- */

const cmdsOf = (list: Array<{ cmd?: string; value?: string }>) => list.map((e) => e.cmd ?? e.value!.replace(/^cmd:/, '')).sort();
const panelCmds = (ui: UiState, ctx: DashCtx) => cmdsOf(panelEntries(ui, ctx).filter((e) => e.value.startsWith('cmd:')));

test('actions panel: its entries are the ? menu\'s for the same selection, on every tab; a write action is dim with why', async () => {
  const w = await world();
  const agents: UiState = { ...initialUi(), tab: 'agents', selectedId: 'id-1' };
  const ca = frame(w, agents);
  assert.deepEqual(panelCmds(agents, ca), cmdsOf(menuEntries(agents, ca)));
  assert.ok(panelEntries(agents, ca).some((e) => e.key === 'n' && /^rename/.test(e.label) && e.group === 'Session'));
  assert.ok(panelEntries(agents, ca).some((e) => e.key === 'm' && e.group === 'Go'), 'id-1 owns !219: m jumps to it');
  const board: UiState = { ...initialUi(), tab: 'board', boardSel: 'b:id-6' };
  const cb = frame(w, board);
  assert.deepEqual(panelCmds(board, cb), cmdsOf(menuEntries(boardAs(board, cb), cb)));
  const glKey = cb.gl.find((t) => t.ref.kind === 'mr' && t.ref.id === linkKey(CAISSE, 219).toLowerCase())!.key;
  const gl: UiState = { ...initialUi(), tab: 'gitlab', glSel: glKey };
  const cg = frame(w, gl);
  assert.deepEqual(panelCmds(gl, cg), cmdsOf(menuEntries(gl, cg)));
  const rev = panelEntries(gl, cg).find((e) => e.value === 'cmd:write:reviewer')!;
  assert.equal(rev.disabled, 'writeActions off');
  assert.equal(rev.label, 'add a reviewer');
  assert.equal(panelEntries({ ...gl, writeActions: true }, cg).find((e) => e.value === 'cmd:write:reviewer')!.disabled, undefined);
  assert.ok(panelEntries(gl, cg).some((e) => e.key === 'T' && e.short === 'day'), 'T opens the Day tab from the GitLab tab too');
  assert.deepEqual(panelEntries(agents, ca).filter((e) => e.group === 'Keys').map((e) => e.key), ['T', 'space', 'tab', '?']);
});

test('actions panel: a box at the bottom of the left column, keyed entries in short words, a click runs the entry as the menu would; collapses when short or turned off', async () => {
  const w = await world();
  const ui: UiState = { ...initialUi(), tab: 'agents', selectedId: 'id-1' };
  const ctx = frame(w, ui);
  const inp = { items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx };
  const f = layoutFrame(inp, ui, { cols: 160, rows: 44 }, false);
  const left = f.lines.map((l) => l.slice(0, f.geo.listW!));
  const at = (re: RegExp) => left.findIndex((l) => re.test(l));
  const top = at(/^ ╭─ actions ─+╮/);
  const bottom = at(/^ ╰─+╯/);
  assert.ok(top > 0 && bottom > top, 'a titled, rounded box');
  assert.equal(bottom, f.geo.bodyY + f.geo.bodyH - 1, 'anchored to the bottom of the body');
  assert.equal(left[top - 1].trim(), '', 'blank rows between the list and the box');
  assert.ok(bottom - top + 1 <= 12, 'capped height');
  const box = left.slice(top, bottom + 1);
  assert.ok(box.some((l) => /│ e +set phase +│/.test(l) || /│ e +set phase {2}/.test(l)), 'short words, no explanation');
  assert.ok(!box.some((l) => /\(|archive|link an MR/.test(l)), 'no parenthetical, no keyless entry (they stay in ?)');
  assert.match(box[box.length - 2], /│ .*\? all +│/, 'a narrow list keeps "? all" on the keys line');
  const y = at(/ n +rename/); // a wide list lays the entries out in two columns
  const spot = f.geo.panel!.find((e) => e.y === y - f.geo.bodyY && e.value === 'cmd:rename')!;
  assert.ok(spot, 'rename is a clickable spot');
  const click = (yy: number, x: number) => reduceMouse(ui, { t: 'mouse', kind: 'press', x, y: yy }, ctx, f.geo, NOW);
  const viaMenu = reduceDash({ ...ui, menu: { q: '', cmd: 'rename' } }, { t: 'enter' }, ctx, NOW);
  assert.equal(click(y, spot.x0).ui.prompt?.kind, 'rename');
  assert.deepEqual(click(y, spot.x0).ui.prompt, viaMenu.ui.prompt);
  const keysY = top + box.length - 2;
  assert.ok(click(keysY, left[keysY].indexOf('? all')).ui.menu, '? opens the menu');
  assert.deepEqual(runPanelEntry(ui, 'tab', ctx, NOW).ui.tab, reduceDash(ui, { t: 'tab' }, ctx, NOW).ui.tab);
  const short = layoutFrame(inp, ui, { cols: 160, rows: 10 }, false); // 7 body rows, the list's 1 and a blank: 5 free
  assert.ok(!short.lines.some((l) => /╭─ actions/.test(l)), 'fewer than 6 free rows: the footer alone');
  assert.equal(short.geo.panel, undefined);
  const off = layoutFrame({ ...inp, actionsPanel: false }, ui, { cols: 160, rows: 44 }, false);
  assert.ok(!off.lines.some((l) => /╭─ actions/.test(l)), 'dashboard.actionsPanel false');
  assert.equal(dashSettings(undefined).actionsPanel, true);
  assert.ok(SETTINGS.some((d) => d.id === 'dashboard.actionsPanel'));
  // the Board draws it too; the GitLab tab dims a write action that has a key, with (off)
  const bUi: UiState = { ...initialUi(), tab: 'board', boardSel: 'b:id-6' };
  const b = layoutFrame(inp, bUi, { cols: 160, rows: 44 }, false);
  const ky = b.lines.findIndex((l) => /│ T day · space next · tab switch · \? all +│/.test(l));
  assert.ok(ky > 0, 'wide enough: every global key on one dim line');
  const bclick = (x: number) => reduceMouse(bUi, { t: 'mouse', kind: 'press', x, y: ky }, frame(w, bUi), b.geo, NOW);
  assert.equal(bclick(b.lines[ky].indexOf('T day')).ui.tab, 'day', 'a global key runs as if pressed');
  assert.equal(bclick(b.lines[ky].indexOf(' · tab') + 1).ui.tab, 'board', 'between two keys: nothing');
  assert.ok(b.lines.some((l) => /│ (Go|Session) +│/.test(l)) || b.lines.some((l) => /enter +go to its tab {2,}m +jump/.test(l)), 'two columns or group headings');
  const glUi: UiState = { ...initialUi(), tab: 'gitlab', glSel: ctx.gl.find((t) => t.ref.kind === 'mr' && t.ref.id === linkKey(CAISSE, 219).toLowerCase())!.key };
  const g = layoutFrame({ ...inp, ctx: frame(w, glUi) }, glUi, { cols: 160, rows: 60 }, false);
  assert.ok(g.lines.some((l) => /╭─ actions/.test(l)));
  const wide = actionsPanelLines(panelEntries(glUi, frame(w, glUi)), 120, 30, (_c, s) => s);
  assert.ok(wide.lines.some((l) => /R +add reviewer \(off\)/.test(l)), 'disabled, says why');
  assert.ok(wide.lines.length <= 12);
});
