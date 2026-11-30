import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE, dayStartOf, laneCells, mrCells, panEnd, pipeCells, rulerText, stretches, timelineData, timelineLines, timeWindow, WORKING_CAP_MS, type TimelineData } from '../src/dash/timeline.ts';
import type { ReportEvent } from '../src/cost/report.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, type UiState } from '../src/dash/keys.ts';
import { layoutFrame } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { visibleWidth } from '../src/dash/text.ts';

const H = 3600_000;
const M = 60_000;
/** Local midnight of the test day, and "now" at 16:30 that day: hours are local, as the dashboard draws them. */
const DAY = dayStartOf(Date.parse('2026-11-27T12:00:00'));
const NOW = DAY + 16.5 * H;
const at = (h: number, m = 0) => DAY + h * H + m * M;
const plain = (_c: string, s: string) => s;
/** One events.jsonl line as the hooks write it (src/hooks/handle.ts: t, session, event, state, reason, cwd). */
const ev = (t: number, session: string, event: string, state: string, reason: string | null = null): ReportEvent => ({ t, session, event, state, reason, cwd: '/Users/me/delivery/lokki-caisse/.claude/worktrees/' + session });

const FEES: ReportEvent[] = [
  ev(at(9), 's-fees', 'UserPromptSubmit', 'working'),
  ev(at(9, 30), 's-fees', 'PermissionRequest', 'needs-you', 'permission'),
  ev(at(9, 40), 's-fees', 'PostToolUse', 'working'),
  ev(at(10), 's-fees', 'Stop', 'done'),
];
const glyphs = (cells: Array<{ g: string }>) => cells.map((x) => x.g).join('');

test('a session lane: working ▓, ✋ where it asked (the wait itself ▒), done ░; each cell shows the most urgent state it saw', () => {
  const win = { start: at(9), end: at(11) };
  assert.equal(glyphs(laneCells(FEES, 's-fees', win, 12, NOW)), '▓▓▓✋▓▓░░░░░░');
  const long = [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 10), 's', 'Notification', 'needs-you', 'question'), ev(at(9, 40), 's', 'UserPromptSubmit', 'working')];
  assert.equal(glyphs(laneCells(long, 's', win, 12, NOW)).slice(0, 5), '▓✋▒▒▓', 'a long wait: ✋ then ▒');
});

test('a working stretch with no event for 45 minutes turns idle (Esc fires no Stop hook); "ended" draws nothing after it', () => {
  const s = stretches([ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(12), 's', 'SessionEnd', 'ended')], 's', NOW);
  assert.deepEqual(s, [{ from: at(9), to: at(9) + WORKING_CAP_MS, state: 'working' }, { from: at(9) + WORKING_CAP_MS, to: at(12), state: 'idle' }]);
  const cells = glyphs(laneCells([ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(10), 's', 'SessionEnd', 'ended')], 's', { start: at(9), end: at(11) }, 8, NOW));
  assert.equal(cells, '▓▓▓·    ');
});

test('an MR line: ══ from creation to merge with !iid inside, ⇡ where it joined the train, ◆ at the merge; nothing in the window draws no line', () => {
  const win = { start: at(9), end: at(11) };
  const cells = mrCells([{ session: 's', iid: 227, createdAt: at(9, 10), trainAt: at(10), mergedAt: at(10, 20) }], win, 24, NOW)!;
  assert.equal(glyphs(cells), '  ═════!227═⇡═══◆       ');
  assert.equal(mrCells([{ session: 's', iid: 1, createdAt: at(7), trainAt: null, mergedAt: at(8) }], win, 24, NOW), null);
});

test('the default-branch lane: each pipeline at its creation, the worst when two share a cell; the ruler labels the hours and marks now', () => {
  const win = { start: at(9), end: at(11) };
  const cells = pipeCells([{ project: 'p', at: at(9, 1), status: 'failed' }, { project: 'p', at: at(9, 3), status: 'success' }, { project: 'p', at: at(10), status: 'manual' }], win, 24);
  assert.equal(glyphs(cells).trimEnd(), '✗           ‖');
  assert.equal(rulerText(win, 24, at(10, 30)), '09:00 09:30 10:00 ▼     ', '2h: half hours; no label under the now marker');
  assert.equal(rulerText({ start: at(9), end: at(17) }, 48, NOW), '09:00 10:00 11:00 12:00 13:00 14:00 15:00    ▼  ', 'the 16:00 label yields to the marker');
  assert.equal(rulerText({ start: at(16), end: at(17) }, 24, NOW).slice(0, 11), '16:00 16:15', 'the 1h zoom: quarter hours');
});

test('zoom windows: the day from the hour of the first activity to the next hour; 4h and 1h end at now (15 min up) and move by half a window, never past now', () => {
  const d = { events: FEES, dayStart: DAY, mrs: [], master: [] };
  assert.deepEqual(timeWindow(d, 'day', NOW), { start: at(9), end: at(17) });
  assert.deepEqual(timeWindow(d, '4h', NOW), { start: at(12, 30), end: at(16, 30) });
  assert.deepEqual(timeWindow(d, '1h', NOW + 5 * M), { start: at(15, 45), end: at(16, 45) });
  assert.equal(panEnd('4h', null, NOW, -1), at(14, 30));
  assert.equal(panEnd('4h', at(14, 30), NOW, 1), null, 'back at now');
  assert.equal(panEnd('day', null, NOW, -1), null);
});

test('timelineData: one lane per session active today (numbered when listed), its state carried in from before midnight, its MRs from the ledger', () => {
  const events = [ev(DAY - 2 * H, 's-old', 'Stop', 'done'), ev(DAY - 30 * M, 's-tests', 'UserPromptSubmit', 'working'), ev(at(8), 's-tests', 'Stop', 'done'), ...FEES];
  const links = foldLinks([{ session: 's-tests', project: 'lokki-app/lokki-caisse', iid: 227, source: 'created', at: at(10) }]);
  const merged = { 'lokki-app/lokki-caisse!227': { iid: 227, projectPath: 'lokki-app/lokki-caisse', sourceBranch: 'b', targetBranch: 'master', title: 't', url: 'u', mergedAt: at(11), seenAt: at(11), confirmed: true, checks: 1 } };
  const d = timelineData({ events, now: NOW, sessions: [{ id: 's-fees', number: 1, title: 'Absences and fees' }], links, fleet: [], merged, master: { 'lokki-app/lokki-caisse': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10, 5), webUrl: 'w' }, { id: 0, iid: 0, status: 'failed', sha: 'b', ref: 'master', createdAt: DAY - H, webUrl: 'w' }] } });
  assert.deepEqual(d.lanes.map((l) => l.label), ['1 Absences and fees', 's-tests (unnamed)']);
  assert.ok(d.events.some((e) => e.session === 's-tests' && e.t === DAY - 30 * M), 'the state it carried into the day');
  assert.ok(!d.events.some((e) => e.session === 's-old'));
  assert.deepEqual(d.mrs, [{ session: 's-tests', iid: 227, createdAt: at(10), trainAt: null, mergedAt: at(11) }]);
  assert.deepEqual(d.master, [{ project: 'lokki-app/lokki-caisse', at: at(10, 5), status: 'success' }], 'yesterday\'s pipeline is not today\'s');
});

const DATA: TimelineData = timelineData({ events: FEES, now: NOW, sessions: [{ id: 's-fees', number: 1, title: 'Absences and fees' }], links: foldLinks([]), fleet: [], merged: {}, master: {} });

test('timeline lines: ruler, lanes and legend, never wider than the screen nor taller than the body', () => {
  for (const w of [70, 120, 200]) {
    const lines = timelineLines(DATA, { w, h: 20, now: NOW, zoom: 'day', c: plain });
    for (const l of lines) assert.ok(visibleWidth(l) <= w, w + ': ' + l);
    assert.ok(lines.some((l) => l.startsWith(' 1 Absences and') && l.includes('✋')));
    assert.match(lines[0], /TODAY 09:00–17:00 · \[?.?day/);
  }
  assert.equal(timelineLines(DATA, { w: 120, h: 4, now: NOW, zoom: 'day', c: plain }).length, 4);
  const ascii = timelineLines(DATA, { w: 120, h: 20, now: NOW, zoom: 'day', c: plain, ascii: true }).find((l) => l.startsWith(' 1 Absences'))!;
  assert.match(ascii, /^[\x20-\x7e]+$/, 'ASCII fallbacks only');
});

const ch = (c: string) => ({ t: 'char' as const, ch: c });
const ctx = { order: [], nav: [], visible: [], gl: [], queue: [] };
const press = (ui: UiState, ...keys: Array<Parameters<typeof reduceDash>[1]>): UiState => keys.reduce((u, k) => reduceDash(u, k, ctx, NOW).ui, ui);

test('T opens the Day tab from any tab (GitLab too) and T or esc go back there; + / − zoom day ⇄ 4h ⇄ 1h; ←→ move; ↑↓ scroll; y copies the recap', () => {
  const ui = press(initialUi(), ch('T'));
  assert.deepEqual([ui.tab, ui.dayFrom, ui.listOff], ['day', 'agents', 0]);
  assert.deepEqual(ui.timeline, { zoom: 'day', endAt: null });
  assert.equal(press({ ...initialUi(), tab: 'board' }, ch('T')).dayFrom, 'board');
  const gl = press({ ...initialUi(), tab: 'gitlab' }, ch('T'));
  assert.deepEqual([gl.tab, gl.dayFrom], ['day', 'gitlab']);
  assert.equal(press(gl, ch('T')).tab, 'gitlab', 'T goes back to the tab it was pressed on');
  assert.equal(press(gl, { t: 'esc' }).tab, 'gitlab', 'esc too');
  assert.equal(press(ui, ch('+')).timeline?.zoom, '4h');
  assert.equal(press(ui, ch('+'), ch('+'), ch('+')).timeline?.zoom, '1h');
  assert.equal(press(ui, ch('+'), ch('-')).timeline?.zoom, 'day');
  assert.equal(press(ui, ch('+'), { t: 'left' }).timeline?.endAt, at(14, 30));
  const back = press(ui, ch('+'), ch('T'));
  assert.equal(back.tab, 'agents');
  assert.equal(press(back, ch('T')).timeline?.zoom, '4h', 'the zoom is kept for the next visit');
  assert.equal(press(ui, ch('j'), ch('j')).listOff, 2, 'j scrolls the tab');
  assert.equal(press(ui, { t: 'pgdn' }, { t: 'up' }).listOff, 9);
  assert.equal(press(ui, ch('j'), ch('k'), ch('k')).listOff, 0, 'never above the top');
  const z = press(ui, ch('z'));
  assert.ok(z.tab === 'day' && /^Day:/.test(z.flash ?? ''), 'another key stays on the Day tab and says its keys');
  assert.equal(reduceDash(ui, ch('q'), ctx, NOW).action?.t, 'quit');
  assert.deepEqual(reduceDash(ui, ch('y'), ctx, NOW).action, { t: 'copy-recap' });
  assert.equal(reduceDash(ui, { t: 'tab' }, ctx, NOW).ui.tab, 'board', 'tab: the Day tab is the last one, then the Board');
  assert.equal(reduceDash({ ...initialUi(), tab: 'gitlab' }, { t: 'tab' }, ctx, NOW).ui.tab, 'day');
  assert.ok(reduceDash(ui, ch('?'), ctx, NOW).ui.menu, '? opens the menu there too');
  assert.deepEqual(menuEntries(ui, ctx).map((e) => e.cmd).slice(0, 1), ['copy-recap']);
  assert.ok(!menuEntries(ui, ctx).some((e) => e.cmd === 'phase'), 'no session action on the Day tab');
  assert.deepEqual(itemKeys(ui, ctx).map((k) => k.key), ['+/−', '↑↓', 'y', 'T']);
});

test('the Day tab is drawn full width, the legend above the lanes, the recap under the timeline; it scrolls; a tab click leaves it', () => {
  const ui: UiState = { ...initialUi(), tab: 'day', timeline: { zoom: 'day', endAt: null } };
  const inp = { items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx, timeline: DATA };
  const f = layoutFrame(inp, ui, { cols: 140, rows: 60 }, false);
  assert.equal(f.geo.listW, 140);
  assert.equal(f.geo.detailX, null);
  assert.ok(f.lines.some((l) => l.includes('TODAY')));
  const legend = f.lines.findIndex((l) => l.includes('LEGEND'));
  const lane = f.lines.findIndex((l) => l.startsWith(' 1 Absences'));
  assert.ok(legend > 0 && legend < lane, 'the legend sits above the lanes');
  assert.ok(f.lines.some((l) => l.includes('recap: reading')), 'the recap follows the timeline');
  const short = layoutFrame(inp, { ...ui, listOff: 999 }, { cols: 140, rows: 7 }, false);
  assert.ok(short.listOff > 0 && short.listOff < 999, 'scrolled, clamped to the last page: ' + short.listOff);
  assert.ok(short.lines.some((l) => l.includes('recap: reading')), 'the last page shows the end of the recap');
  const tab = f.geo.tabs.find((t) => t.tab === 'gitlab')!;
  const r = reduceMouse(ui, { t: 'mouse', kind: 'press', x: tab.x0, y: f.geo.tabRow }, ctx, f.geo, NOW);
  assert.equal(r.ui.tab, 'gitlab');
  const ag = layoutFrame(inp, initialUi(), { cols: 140, rows: 30 }, false);
  const dayTab = ag.geo.tabs.find((t) => t.tab === 'day')!;
  const toDay = reduceMouse(initialUi(), { t: 'mouse', kind: 'press', x: dayTab.x0, y: ag.geo.tabRow }, ctx, ag.geo, NOW).ui;
  assert.deepEqual([toDay.tab, toDay.dayFrom], ['day', 'agents'], 'a click on Day opens it, T comes back');
});

// --- the day timeline explains itself: caption, legend with words, ended sessions, unnamed lanes, master lanes ---
const lines = (d: TimelineData, o: Partial<Parameters<typeof timelineLines>[1]> = {}) => timelineLines(d, { w: 200, h: 30, now: NOW, zoom: 'day', c: plain, ...o });
const sp = (id: string, number: number, title: string, name: string | null) => ({ id, number, title, name });
const tag = (code: string, s: string) => '<' + code + '>' + s + '</>';

test('caption under the ruler: one lane per Claude session today · colour = what it was doing (not on an empty day)', () => {
  const l = lines(DATA);
  const ruler = l.findIndex((x) => /09:00/.test(x) && !x.includes('TODAY'));
  assert.equal(l[ruler + 1].trim(), 'one lane per Claude session today · colour = what it was doing');
  assert.ok(!lines({ ...DATA, lanes: [], events: [] }).some((x) => x.includes('one lane per')));
});

test('legend: coloured chips with words, only for the states this frame draws; MR and master marks on their own lines only when drawn', () => {
  const only = timelineData({ events: [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 20), 's', 'Stop', 'done')], now: NOW, sessions: [sp('s', 1, 'x', 'x')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  const l = lines(only, { c: tag });
  const leg = l.filter((x) => x.includes(' working') && x.includes(' done'));
  assert.equal(leg.length, 1);
  assert.equal(leg[0], ' <1;7> LEGEND </> <32>▓▓</><90> working</><90>  </><37>░░</><90> done</>', 'painted in each state\'s colour, after a LEGEND label');
  assert.ok(!l.some((x) => /waiting for you|idle|failed|merge train|master:/.test(x)), 'states and marks not drawn are not explained');
  // waiting + asked, with an MR line and a master lane: three legend lines
  const full = timelineData({ events: FEES, now: NOW, sessions: [sp('s-fees', 1, 'Fees', 'Fees')], links: foldLinks([{ session: 's-fees', project: 'p/x', iid: 7, source: 'created', at: at(9, 20) }]), fleet: [], merged: {}, master: { 'p/x': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10), webUrl: 'w' }] } });
  const f = lines(full);
  assert.ok(f.some((x) => x === '  LEGEND  ▓▓ working  ▒▒ waiting for you (✋ where it asked)  ░░ done'), f.join('\n'));
  assert.ok(f.includes(' '.repeat(10) + '═!N═ MR open  ⇡ merge train  ◆ merged'), f.join('\n'));
  assert.ok(f.includes(' '.repeat(10) + 'master: ✓ passed  ✗ failed  ‖ waiting on a manual job  ● running'));
  const a = lines(full, { ascii: true });
  for (const x of a.filter((y) => /working|MR open|master:/.test(y))) assert.match(x, /^[\x20-\x7e]+$/, 'ascii legend: ' + x);
  assert.ok(a.some((x) => x.startsWith('  LEGEND  ## working  == waiting for you (! where it asked)  -- done')));
  for (const w of [60, 120]) for (const x of lines(full, { w })) assert.ok(visibleWidth(x) <= w, w + ': ' + x);
});

test('working and waiting for you are painted in different colours (and glyphs)', () => {
  const win = { start: at(9), end: at(11) };
  const cells = laneCells(FEES, 's-fees', win, 12, NOW);
  const working = cells.find((x) => x.g === '▓')!;
  const waiting = laneCells([ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 10), 's', 'Notification', 'needs-you', 'question'), ev(at(9, 40), 's', 'UserPromptSubmit', 'working')], 's', win, 12, NOW).find((x) => x.g === '▒')!;
  assert.notEqual(working.code, waiting.code);
  assert.notEqual(working.g, waiting.g);
  assert.equal(CODE.working, working.code, 'the legend chip uses the lane colour');
  assert.equal(CODE['needs-you'], waiting.code);
});

test('sessions that ended: dim "(ended hh:mm)" after the name and sorted after the live ones', () => {
  const events = [
    ev(at(8), 's-gone', 'UserPromptSubmit', 'working'), ev(at(8, 40), 's-gone', 'SessionEnd', 'ended'),
    ev(at(9), 's-live', 'UserPromptSubmit', 'working'),
    ev(at(7), 's-dir', 'UserPromptSubmit', 'working'), ev(at(7, 30), 's-dir', 'Stop', 'done'),
  ];
  const d = timelineData({ events, now: NOW, sessions: [sp('s-live', 3, 'Live work', 'Live work'), sp('s-gone', 1, 'Old work', 'Old work')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  assert.deepEqual(d.lanes.map((x) => [x.id, x.endedAt ?? null]), [['s-live', null], ['s-dir', at(7, 30)], ['s-gone', at(8, 40)]], 'live first (listed and not ended), then the ended by when they ended');
  const l = lines(d, { c: tag });
  assert.ok(l.some((x) => x.includes(' 3 Live work ') && !x.includes('ended')));
  assert.ok(l.some((x) => x.includes('1 Old work<90> (ended 08:40)</>')), l.join('\n'));
  assert.ok(l.some((x) => x.includes('s-dir (unnamed)<90> (ended 07:30)</>')));
  const at_ = (re: RegExp) => l.findIndex((x) => re.test(x));
  assert.ok(at_(/3 Live work/) < at_(/s-dir/) && at_(/s-dir/) < at_(/1 Old work/));
});

test('lanes say what they are: an unnamed session shows "<dir> (unnamed)", never "· <dir>"; a named one is just its name', () => {
  const events = [ev(at(9), 's-a', 'UserPromptSubmit', 'working'), ev(at(9), 's-b', 'UserPromptSubmit', 'working'), ev(at(9), 'frontend', 'UserPromptSubmit', 'working')];
  const d = timelineData({ events, now: NOW, sessions: [sp('s-a', 1, 's-a', null), sp('s-b', 2, 'Fees', 'Fees')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  assert.deepEqual(d.lanes.map((x) => x.label), ['1 s-a (unnamed)', '2 Fees', 'frontend (unnamed)']);
  assert.ok(!lines(d).some((x) => x.includes('· frontend')));
});

test('master lanes read "master · <project>"', () => {
  const d = timelineData({ events: FEES, now: NOW, sessions: [], links: foldLinks([]), fleet: [], merged: {}, master: { 'lokki-app/lokki-caisse': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10), webUrl: 'w' }] } });
  const l = lines(d);
  assert.ok(l.some((x) => x.startsWith(' master · lokki-caisse ') && x.includes('✓')), l.join('\n'));
  assert.ok(!l.some((x) => x.includes('master lokki-caisse')));
});
