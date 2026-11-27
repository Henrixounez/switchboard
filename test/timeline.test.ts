import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayStartOf, laneCells, mrCells, panEnd, pipeCells, rulerText, stretches, timelineData, timelineLines, timeWindow, WORKING_CAP_MS, type TimelineData } from '../src/dash/timeline.ts';
import type { ReportEvent } from '../src/cost/report.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { initialUi, itemKeys, reduceDash, type UiState } from '../src/dash/keys.ts';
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
  assert.deepEqual(d.lanes.map((l) => l.label), ['1 Absences and fees', '· s-tests']);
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

test('T opens the timeline on the Agents and Board tabs (not GitLab); + / − zoom day ⇄ 4h ⇄ 1h; ←→ move; T or esc closes; other keys stay inside it', () => {
  const ui = press(initialUi(), ch('T'));
  assert.deepEqual(ui.timeline, { zoom: 'day', endAt: null });
  assert.deepEqual(press({ ...initialUi(), tab: 'board' }, ch('T')).timeline, { zoom: 'day', endAt: null });
  const gl = press({ ...initialUi(), tab: 'gitlab' }, ch('T'));
  assert.equal(gl.timeline ?? null, null);
  assert.match(gl.flash ?? '', /^T: the day timeline/);
  assert.equal(press(ui, ch('+')).timeline?.zoom, '4h');
  assert.equal(press(ui, ch('+'), ch('+'), ch('+')).timeline?.zoom, '1h');
  assert.equal(press(ui, ch('+'), ch('-')).timeline?.zoom, 'day');
  assert.equal(press(ui, ch('+'), { t: 'left' }).timeline?.endAt, at(14, 30));
  assert.equal(press(ui, { t: 'esc' }).timeline, null);
  assert.equal(press(ui, ch('T')).timeline, null);
  const j = press(ui, ch('j'));
  assert.ok(j.timeline && /timeline:/.test(j.flash ?? ''), 'j stays in the timeline');
  assert.equal(reduceDash(ui, ch('q'), ctx, NOW).action?.t, 'quit');
  assert.deepEqual(itemKeys(ui, ctx).map((k) => k.key), ['+/−', 'esc']);
});

test('the timeline is drawn full width over the body; a tab click closes it', () => {
  const ui: UiState = { ...initialUi(), timeline: { zoom: 'day', endAt: null } };
  const f = layoutFrame({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx, timeline: DATA }, ui, { cols: 140, rows: 24 }, false);
  assert.equal(f.geo.listW, 140);
  assert.equal(f.geo.detailX, null);
  assert.ok(f.lines.some((l) => l.includes('TODAY')));
  const tab = f.geo.tabs.find((t) => t.tab === 'gitlab')!;
  const r = reduceMouse(ui, { t: 'mouse', kind: 'press', x: tab.x0, y: f.geo.tabRow }, ctx, f.geo, NOW);
  assert.deepEqual([r.ui.tab, r.ui.timeline], ['gitlab', null]);
});
