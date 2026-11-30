import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE, dayStartOf, laneCells, mrCells, panEnd, pipeCells, rulerText, stretches, timelineData, timelineLines, timeWindow, WORKING_CAP_MS, type TimelineData } from '../src/dash/timeline.ts';
import type { ReportEvent } from '../src/cost/report.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, type UiState } from '../src/dash/keys.ts';
import { layoutFrame } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { strWidth, visibleWidth } from '../src/dash/text.ts';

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
  assert.equal(glyphs(cells), '  ══════════⇡═══◆       ', 'the !iid is in the name column, not in the bar');
  assert.equal(mrCells([{ session: 's', iid: 1, createdAt: at(7), trainAt: null, mergedAt: at(8) }], win, 24, NOW), null);
});

test('the default-branch lane: each pipeline at its creation, the worst when two share a cell; the ruler labels the hours and marks now', () => {
  const win = { start: at(9), end: at(11) };
  const cells = pipeCells([{ project: 'p', at: at(9, 1), status: 'failed' }, { project: 'p', at: at(9, 3), status: 'success' }, { project: 'p', at: at(10), status: 'manual' }], win, 24);
  assert.equal(glyphs(cells).trimEnd(), '✗           ‖');
  // labels sit 14 cells apart at least: the step is the smallest (5 min … 4 h) that leaves them that room, on the local clock
  assert.equal(rulerText({ start: at(9), end: at(11) }, 48, at(10, 30)), '09:00'.padEnd(24) + '10:00'.padEnd(12) + '▼'.padEnd(12), '2h over 48 cells: hours, the 10:30 mark');
  assert.equal(rulerText({ start: at(9), end: at(17) }, 96, at(14, 1)), ' '.repeat(12) + '10:00'.padEnd(24) + '12:00'.padEnd(24) + '▼'.padEnd(24) + '16:00'.padEnd(12), '8h over 96 cells: every 2 h on the even hours; the 14:00 label yields to the now marker');
  const hour = rulerText({ start: at(16), end: at(17) }, 64, NOW + 5 * H);
  assert.equal(hour.slice(0, 5) + hour.slice(16, 21) + hour.slice(32, 37), '16:0016:1516:30', 'the 1h zoom: quarter hours');
  const dense = rulerText({ start: at(9, 20), end: at(10, 40) }, 210, NOW + 99 * H);
  assert.deepEqual(dense.trim().split(/\s+/), ['09:20', '09:30', '09:40', '09:50', '10:00', '10:10', '10:20', '10:30'], 'a short window on a wide screen: every 10 min, never every cell');
  assert.ok(visibleWidth(dense) === 210);
});

test('zoom windows: the day from the hour of the first activity to the next hour; 4h and 1h end at now (15 min up) and move by half a window, never past now', () => {
  const d = { events: FEES, dayStart: DAY, mrs: [], master: [] };
  assert.deepEqual(timeWindow(d, 'day', NOW), { start: at(8, 30), end: at(17) }, 'first activity 09:00, now 16:30: a 10 min pad, rounded out to the half hour');
  assert.deepEqual(timeWindow(d, 'day', at(10, 23)), { start: at(8, 55), end: at(10, 30) }, 'the day zoom fits the activity: 09:00 to 10:23 is a 5 min grid, not the whole day');
  assert.deepEqual(timeWindow({ ...d, events: [] }, 'day', at(10, 23)), { start: at(9, 50), end: at(10, 25) }, 'an empty day: the last half hour');
  assert.deepEqual(timeWindow({ ...d, events: [FEES[0]] }, 'day', at(9, 1)), { start: at(8, 55), end: at(9, 25) }, 'just started: at least 30 minutes');
  assert.deepEqual(timeWindow(d, '4h', NOW), { start: at(12, 30), end: at(16, 30) });
  assert.deepEqual(timeWindow(d, '1h', NOW + 5 * M), { start: at(15, 45), end: at(16, 45) });
  assert.equal(panEnd('4h', null, NOW, -1), at(14, 30));
  assert.equal(panEnd('4h', at(14, 30), NOW, 1), null, 'back at now');
  assert.equal(panEnd('day', null, NOW, -1), null);
});

test('timelineData: an ended session with no live record is named by its transcript title (titleOf), else by its directory', () => {
  const events = [ev(at(8), 's-gone', 'UserPromptSubmit', 'working'), ev(at(9), 's-gone', 'SessionEnd', 'ended'), ev(at(8), 's-none', 'UserPromptSubmit', 'working'), ev(at(9), 's-none', 'SessionEnd', 'ended')];
  const d = timelineData({ events, now: NOW, sessions: [], links: foldLinks([]), fleet: [], merged: {}, master: {}, titleOf: (id) => (id === 's-gone' ? 'Feat - Tests Refactor' : null) });
  assert.deepEqual(d.lanes.map((l) => l.label).sort(), ['Feat - Tests Refactor', 's-none (unnamed)'].sort());
});

test('timelineData: one lane per session active today (numbered when listed), its state carried in from before midnight, its MRs from the ledger', () => {
  const events = [ev(DAY - 2 * H, 's-old', 'Stop', 'done'), ev(DAY - 30 * M, 's-tests', 'UserPromptSubmit', 'working'), ev(at(8), 's-tests', 'Stop', 'done'), ...FEES];
  const links = foldLinks([{ session: 's-tests', project: 'lokki-app/lokki-caisse', iid: 227, source: 'created', at: at(10) }]);
  const merged = { 'lokki-app/lokki-caisse!227': { iid: 227, projectPath: 'lokki-app/lokki-caisse', sourceBranch: 'b', targetBranch: 'master', title: 't', url: 'u', mergedAt: at(11), seenAt: at(11), confirmed: true, checks: 1 } };
  const d = timelineData({ events, now: NOW, sessions: [{ id: 's-fees', number: 1, title: 'Absences and fees' }], links, fleet: [], merged, master: { 'lokki-app/lokki-caisse': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10, 5), webUrl: 'w' }, { id: 0, iid: 0, status: 'failed', sha: 'b', ref: 'master', createdAt: DAY - H, webUrl: 'w' }] } });
  assert.deepEqual(d.lanes.map((l) => l.label), ['Absences and fees', 's-tests (unnamed)']);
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
    assert.ok(lines.some((l) => l.startsWith(' Absences and') && l.includes('✋')));
    assert.match(lines[0], /^ TODAY 09:00 → 16:30 now {3}zoom:  day ·4h·1h \(\+\/−\)/);
  }
  assert.equal(timelineLines(DATA, { w: 120, h: 2, now: NOW, zoom: 'day', c: plain }).length, 2);
  const many = { ...DATA, lanes: ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id })) };
  const cut = timelineLines(many, { w: 120, h: 4, now: NOW, zoom: 'day', c: plain });
  assert.equal(cut.length, 4);
  assert.match(cut[3], /… 3 more lines/, 'the lanes that do not fit are counted');
  const ascii = timelineLines(DATA, { w: 120, h: 20, now: NOW, zoom: 'day', c: plain, ascii: true }).find((l) => l.startsWith(' Absences'))!;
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
  assert.equal(reduceDash(ui, { t: 'tab' }, ctx, NOW).ui.tab, 'insights', 'tab: the Insights tab follows the Day tab');
  assert.equal(reduceDash({ ...initialUi(), tab: 'insights' }, { t: 'tab' }, ctx, NOW).ui.tab, 'board', 'and the Board comes after it');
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
  const legend = f.lines.findIndex((l) => l.includes('▓ working'));
  const lane = f.lines.findIndex((l) => l.startsWith(' Absences'));
  assert.ok(legend > 0 && legend < lane, 'the legend (on the header line) sits above the lanes');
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

test('the header: the window, the zoom and the legend on one line when it fits; the legend names only what this frame draws', () => {
  const only = timelineData({ events: [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 20), 's', 'Stop', 'done')], now: NOW, sessions: [sp('s', 1, 'x', 'x')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  const head = lines(only)[0];
  assert.equal(head, ' TODAY 09:00 → 16:30 now   zoom:  day ·4h·1h (+/−)    ▓ working  ░ done');
  assert.equal(lines(only, { c: tag })[0], ' <1>TODAY</><90> 09:00 → 16:30 now   zoom: </><1;7> day </><90>·</><90>4h</><90>·</><90>1h</><90> (+/−)</>    <32>▓</><90> working</>  <37>░</><90> done</>', 'painted in each state\'s colour');
  assert.ok(!/waiting|idle|failed|merged|train|master/.test(head), 'states and marks not drawn are not explained');
  assert.match(lines(only, { zoom: '4h' })[0], /^ TODAY 12:30 → 16:30 {3}zoom: day· 4h ·1h \(\+\/− ←→ move\)/, 'zoomed: the window, and the move keys');
  // waiting + asked, an MR that merged and joined the train, a master lane: the marks that are drawn
  const full = timelineData({ events: FEES, now: NOW, sessions: [sp('s-fees', 1, 'Fees', 'Fees')], links: foldLinks([{ session: 's-fees', project: 'p/x', iid: 7, source: 'created', at: at(9, 20) }]), fleet: [], merged: { 'p/x!7': { iid: 7, projectPath: 'p/x', sourceBranch: 'b', targetBranch: 'master', title: 't', url: 'u', mergedAt: at(11), seenAt: at(11), confirmed: true, checks: 1 } }, master: { 'p/x': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10), webUrl: 'w' }, { id: 2, iid: 2, status: 'failed', sha: 'b', ref: 'master', createdAt: at(12), webUrl: 'w' }] } });
  const f = lines(full, { w: 220 })[0];
  assert.ok(f.includes('▓ working  ▒ waiting on you  ✋ asked  ░ done'), f);
  assert.ok(f.includes('◆ merged'), f);
  assert.ok(f.endsWith('master ✓ passed  ✗ failed'), f);
  assert.ok(!f.includes('⇡'), 'nothing joined the train: no ⇡');
  const a = lines(full, { ascii: true, w: 220 })[0];
  assert.match(a.slice(a.indexOf('  working') - 2), /^[\x20-\x7e]+$/, 'ascii legend: ' + a);
  // too narrow for one line: the legend goes under the title, then one group per line; nothing is wider than the screen
  const mid = lines(full, { w: 100 });
  assert.ok(mid[0].startsWith(' TODAY') && !mid[0].includes('working') && mid[1].includes('▓ working') && mid[1].includes('master'), mid.slice(0, 3).join('\n'));
  const tiny = lines(full, { w: 60 });
  assert.ok(tiny[1].includes('▓ working') && !tiny[1].includes('master') && tiny[3].includes('master'), tiny.slice(0, 5).join('\n'));
  for (const w of [40, 60, 100, 220]) for (const x of lines(full, { w })) assert.ok(visibleWidth(x) <= w, w + ': ' + x);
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
  assert.ok(l.some((x) => x.startsWith(' Live work ') && !x.includes('ended')));
  assert.ok(l.some((x) => x.includes('<90>· Old work (ended 08:40)</>')), l.join('\n'));
  assert.ok(l.some((x) => x.includes('<90>· s-dir (unnamed) (ended 07:30)</>')));
  const at_ = (re: RegExp) => l.findIndex((x) => re.test(x));
  assert.ok(at_(/Live work/) < at_(/s-dir/) && at_(/s-dir/) < at_(/Old work/));
  // a name too long for the column loses "(unnamed)" first, then is clipped; the suffix stays
  const long = timelineData({ events: [ev(at(9), 's-long', 'UserPromptSubmit', 'working'), ev(at(9, 30), 's-long', 'SessionEnd', 'ended')], now: NOW, sessions: [sp('s-long', 1, '🧾 Feat - Employee absences and fees and more', null)], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  const ll = lines(long, { w: 200 }).find((x) => x.includes('(ended 09:30)'))!;
  assert.match(ll, /^ · 🧾 Feat - Employee.*… \(ended 09:30\)/, ll);
  assert.ok(!ll.includes('(unnamed)'));
  // a short name that only misses by its "(unnamed)": that part goes, the name stays whole
  const lokki = timelineData({ events: [ev(at(9), 's-l', 'UserPromptSubmit', 'working'), ev(at(9, 32), 's-l', 'SessionEnd', 'ended')], now: NOW, sessions: [sp('s-l', 1, 'LokkiApp', null)], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  assert.ok(lines(lokki, { w: 120 }).some((x) => x.startsWith(' · LokkiApp (ended 09:32) ')), lines(lokki, { w: 120 }).join('\n'));
});

test('lanes say what they are: an unnamed session shows "<dir> (unnamed)", never "· <dir>"; a named one is just its name', () => {
  const events = [ev(at(9), 's-a', 'UserPromptSubmit', 'working'), ev(at(9), 's-b', 'UserPromptSubmit', 'working'), ev(at(9), 'frontend', 'UserPromptSubmit', 'working')];
  const d = timelineData({ events, now: NOW, sessions: [sp('s-a', 1, 's-a', null), sp('s-b', 2, 'Fees', 'Fees')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  assert.deepEqual(d.lanes.map((x) => x.label), ['s-a (unnamed)', 'Fees', 'frontend (unnamed)']);
  assert.ok(lines(d).some((x) => x.includes('frontend (unnamed)')) && !lines(d).some((x) => x.includes('· frontend ·')));
});

test('master lanes read "master · <project>"', () => {
  const d = timelineData({ events: FEES, now: NOW, sessions: [], links: foldLinks([]), fleet: [], merged: {}, master: { 'lokki-app/lokki-caisse': [{ id: 1, iid: 1, status: 'success', sha: 'a', ref: 'master', createdAt: at(10), webUrl: 'w' }] } });
  const l = lines(d);
  assert.ok(l.some((x) => x.startsWith(' master · lokki-caisse ') && x.includes('✓')), l.join('\n'));
  assert.ok(!l.some((x) => x.includes('master lokki-caisse')));
});
test('lanes sit between a name column and a totals column: same width on every row, totals right-aligned under a "work cost" header, the bars fill the rest up to now', () => {
  const now = at(10, 23);
  const events = [ev(at(9), 's-a', 'UserPromptSubmit', 'working'), ev(at(9, 30), 's-b', 'UserPromptSubmit', 'working')];
  const d = timelineData({ events, now, sessions: [sp('s-a', 1, '📦 Switchboard upgrades', 'x'), sp('s-b', 2, 'Fees', 'x')], links: foldLinks([]), fleet: [], merged: {}, master: {} });
  const totals = { 's-a': { work: '18m', cost: '$18.01' }, 's-b': { work: '<1m', cost: '$0.32' } };
  const l = timelineLines(d, { w: 200, h: 30, now, zoom: 'day', c: plain, totals });
  const a = l.find((x) => x.startsWith(' 📦 Switchboard upgrades'))!;
  const b = l.find((x) => x.startsWith(' Fees'))!;
  const ruler = l.find((x) => x.includes('▼'))!;
  assert.deepEqual([visibleWidth(a), visibleWidth(b), visibleWidth(ruler)], [199, 199, 199], 'one grid');
  assert.ok(a.endsWith('18m  $18.01') && b.endsWith('<1m   $0.32'), a + '\n' + b);
  assert.ok(ruler.endsWith('work    cost'));
  // the name column is 22 wide (the longest name, no more); the bars take the other 161 cells of the 200 and reach the now marker
  const bars = [...a].slice(24, 24 + 161).join('');
  assert.ok(bars.trimEnd().length > 161 * 0.85, 'the bars fill the width: ' + bars.trimEnd().length);
  assert.ok([...ruler].indexOf('▼') > 24 + 161 * 0.85, 'now sits near the right edge');
  assert.ok(visibleWidth(ruler) === 199 && ruler.indexOf('09:') > 0);
  // without totals (the recap not read yet) the bars take the freed room
  assert.ok(!timelineLines(d, { w: 200, h: 30, now, zoom: 'day', c: plain }).some((x) => /work {4}cost/.test(x)));
  // narrow: the name keeps its start (emoji and words), never a bare "…"
  const narrow = timelineLines(d, { w: 60, h: 30, now, zoom: 'day', c: plain, totals }).find((x) => x.startsWith(' 📦'))!;
  assert.match(narrow, /^ 📦 Switchb/);
  assert.ok(visibleWidth(narrow) <= 60);
});

test('an MR lane sits under its session, labelled: !iid and open / on the train / merged hh:mm; one line per MR', () => {
  const events = [ev(at(9), 's-a', 'UserPromptSubmit', 'working'), ev(at(9), 's-b', 'UserPromptSubmit', 'working')];
  const d: TimelineData = {
    lanes: [{ id: 's-a', label: 'Fees' }, { id: 's-b', label: 'Tests' }],
    events: events.map((e) => ({ t: e.t, session: e.session, state: e.state })),
    mrs: [
      { session: 's-a', iid: 227, createdAt: at(9, 10), trainAt: at(9, 50), mergedAt: at(10) },
      { session: 's-a', iid: 228, createdAt: at(9, 40), trainAt: null, mergedAt: null },
      { session: 's-b', iid: 235, createdAt: at(9, 20), trainAt: at(10, 5), mergedAt: null },
    ],
    master: [],
    dayStart: DAY,
  };
  const l = timelineLines(d, { w: 160, h: 30, now: at(10, 30), zoom: 'day', c: plain });
  const i = l.findIndex((x) => x.startsWith(' Fees'));
  assert.ok(l[i + 1].startsWith('   └ !227 merged 10:00 ') && l[i + 1].includes('◆') && l[i + 1].includes('⇡'), l[i + 1]);
  assert.ok(l[i + 2].startsWith('   └ !228 open ') && !l[i + 2].includes('◆'), l[i + 2]);
  assert.ok(l[i + 3].startsWith(' Tests') && l[i + 4].startsWith('   └ !235 on the train '), l.join('\n'));
  assert.ok(!l.some((x) => /═!\d+═/.test(x)), 'no unlabelled full-width MR line');
  assert.match(l[0], /◆ merged {2}⇡ train/, 'the legend names the MR marks');
});
test('every lane row (session with emoji, its MR, master) sits on the ruler\'s grid: same origin, same cell for the same time, now under the ▼', () => {
  const now = at(10, 2);
  const d: TimelineData = {
    lanes: [{ id: 's-a', label: '📦 Switchboard upgrades' }, { id: 's-b', label: '🧾 Fees' }, { id: 's-c', label: '🧪 Tests' }],
    // s-a and s-b carry a state in from before midnight (idle dots from the origin on); s-a and s-c start working at 09:12
    events: [{ t: DAY - H, session: 's-a', state: 'working' }, { t: DAY - H, session: 's-b', state: 'done' }, { t: at(9, 12), session: 's-a', state: 'working' }, { t: at(10), session: 's-a', state: 'working' }, { t: at(9, 12), session: 's-c', state: 'working' }],
    mrs: [{ session: 's-a', iid: 235, createdAt: at(9, 12), trainAt: null, mergedAt: null }],
    master: [{ project: 'p/lokki-caisse', at: at(9, 12), status: 'success' }],
    dayStart: DAY,
  };
  const win = timeWindow(d, 'day', now);
  assert.equal(win.start, at(9, 10), 'the window starts on 09:10: the ruler has its 09:10 label in cell 0');
  const l = timelineLines(d, { w: 115, h: 30, now, zoom: 'day', c: plain, totals: null });
  const nameW = strWidth('📦 Switchboard upgrades'); // the longest name (emoji = 2 cells): 23
  const origin = 1 + nameW + 1;
  const n = 115 - origin - 1;
  const per = (win.end - win.start) / n;
  const cell = (t: number) => origin + Math.floor((t - win.start) / per);
  /** Display columns (emoji = 2) of the characters of `row` that match `re`. */
  const cols = (row: string, re: RegExp) => { let col = 0; const hit: number[] = []; for (const ch of [...row]) { if (col >= 1 && re.test(ch)) hit.push(col); col += strWidth(ch); } return hit; };
  const row = (k: string) => l.find((x) => (k === 'master' ? x.startsWith(' master · ') : x.includes(k)) && !x.includes('▼'))!;
  const ruler = l.find((x) => x.includes('▼'))!;
  assert.deepEqual([...ruler].slice(0, 5).join('').trim(), '', 'nothing of the ruler in the name column');
  assert.equal(ruler.slice(origin, origin + 5), '09:10', 'ruler origin label');
  assert.equal(cols(ruler, /▼/)[0], cell(now), 'now');
  for (const k of ['📦', '🧾', '└', 'master']) assert.equal(strWidth(row(k)), strWidth(ruler), 'one grid width: ' + k);
  // the same time lands in the same display column on every kind of row
  assert.equal(cols(row('📦'), /[·▓]/)[0], origin, 'a carried-in state starts on the origin');
  assert.equal(cols(row('🧾'), /[·░]/)[0], origin);
  assert.equal(cols(row('📦'), /▓/)[0], cell(at(9, 12)), 'working from 09:12');
  assert.equal(cols(row('🧪'), /▓/)[0], cell(at(9, 12)), 'the emoji of the name does not shift it');
  assert.equal(cols(row('└'), /═/)[0], cell(at(9, 12)), 'the MR lane starts where its MR was created');
  assert.equal(cols(row('master'), /✓/)[0], cell(at(9, 12)), 'so does the master pipeline');
  assert.equal(cols(row('📦'), /▓/).pop(), cell(now), 'a working lane ends under the now marker');
  assert.equal(cols(row('└'), /═/).pop(), cell(now), 'so does the MR lane');
});