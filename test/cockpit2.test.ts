import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/state/model.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { ensureSelection, filterPhases, initialUi, menuEntries, parseKeys, type Key, phaseChoices, reduceDash, splitPartialMouse, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { reduceMouse, type Geometry } from '../src/dash/mouse.ts';
import { detailPane, headerLine, lastFromAgent, layoutFrame, listNeed, listWidth, scrollTo } from '../src/dash/layout.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { inlineMd, MAX_INLINE, renderMarkdown } from '../src/dash/markdown.ts';
import { readPeek, type PeekItem } from '../src/dash/peek.ts';
import { ENTER_ALL, LEAVE_ALL, LEAVE_ALT, MOUSE_OFF, MOUSE_ON } from '../src/dash/screen.ts';
import { stripSgr, strWidth, visibleWidth, wrapAnsi } from '../src/dash/text.ts';

const NOW = 1_795_700_000_000;
const plain = (_c: string, s: string) => s;
const sgr = (c: string, s: string) => '\x1b[' + c + 'm' + s + '\x1b[0m';

function sess(n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
  };
}
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });

// ---------- list width ----------

test('list width: what the rows need, within [34, 56], never over 40% of the columns', () => {
  assert.equal(listWidth(251), 34, 'no titles: the minimum');
  assert.equal(listWidth(251, 40), 40, 'a need between the bounds is the width');
  assert.equal(listWidth(251, 80), 56, 'capped at 56, not 40% of 251');
  assert.equal(listWidth(100, 80), 40, 'and never over 40% of the columns');
  assert.equal(listWidth(160, 45), 45, 'no more jump to 40% from 160 columns');
  const rows = [row(sess(1, 'short', 'working')), row(sess(2, '🚀 ' + 'x'.repeat(30), 'working', { phase: { id: 'building', emoji: '👷', source: 'e', since: NOW } }))];
  const items = buildFrame(rows, [], initialUi(), NOW, null).av.items;
  assert.equal(listNeed('agents', items), 14 + 30, 'the row columns sized to these rows (1-digit number, 1-wide glyph, 2-wide phase cell, 2-wide age, no MR) + the longest title, its leading emoji stripped');
  assert.equal(listNeed('gitlab', [], [{ text: 'a'.repeat(20) }]), 23);
});

function draw(rows: DashRow[], ui: UiState, cols = 120, nrows = 30, gitlab: SectionLine[] = [], peek: Array<{ k: 'assistant' | 'user' | 'tool' | 'pending'; text: string }> = []) {
  const { av, ctx } = buildFrame(rows, gitlab, ui, NOW, null);
  const f = layoutFrame({ items: av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek, hiddenArchived: 0, gitlab, queue: ctx.queue, ctx }, ui, { cols, rows: nrows }, false);
  return { ...f, ctx };
}

test('list width in the frame: the Agents list takes the GitLab list width (72) whatever its titles, 40% of the screen at most', () => {
  const short = [row(sess(1, 'Reprise', 'working')), row(sess(2, 'Fix cart', 'idle'))];
  const ui = { ...initialUi(), selectedId: 'id-1' };
  const a = draw(short, ui, 251);
  assert.equal(a.geo.listW, 72);
  assert.equal(a.geo.detailX, 73);
  assert.equal(a.lines[a.geo.bodyY][72], '│');
  const long = [row(sess(1, 'Feat - Employee timeclock approval flow with the whole payroll export ' + 'y'.repeat(20), 'working'))];
  assert.equal(draw(long, ui, 251).geo.listW, 72);
  assert.equal(draw(long, ui, 100).geo.listW, 40, '40% at 100 columns');
  const mid = [row(sess(1, 'z'.repeat(30), 'working'))];
  assert.equal(draw(mid, ui, 251).geo.listW, 72, 'short titles too: same width as GitLab');
});

// ---------- mouse: parse ----------

test('mouse parse: SGR press, release, wheel and other buttons; reports never become typed characters', () => {
  assert.deepEqual(parseKeys('\x1b[<0;10;5M'), [{ t: 'mouse', kind: 'press', x: 9, y: 4 }]);
  assert.deepEqual(parseKeys('\x1b[<0;10;5m'), [{ t: 'mouse', kind: 'release', x: 9, y: 4 }]);
  assert.deepEqual(parseKeys('\x1b[<64;1;1M'), [{ t: 'mouse', kind: 'wheel-up', x: 0, y: 0 }]);
  assert.deepEqual(parseKeys('\x1b[<65;120;40M'), [{ t: 'mouse', kind: 'wheel-down', x: 119, y: 39 }]);
  assert.deepEqual(parseKeys('\x1b[<2;3;3M'), [{ t: 'mouse', kind: 'other', x: 2, y: 2 }], 'right button');
  assert.deepEqual(parseKeys('\x1b[<32;3;3M'), [{ t: 'mouse', kind: 'other', x: 2, y: 2 }], 'motion');
  assert.deepEqual(parseKeys('\x1b[<4;3;3M'), [{ t: 'mouse', kind: 'other', x: 2, y: 2 }], 'shift-click');
  assert.deepEqual(parseKeys('a\x1b[<0;10;5Mb\x1b[A'), [{ t: 'char', ch: 'a' }, { t: 'mouse', kind: 'press', x: 9, y: 4 }, { t: 'char', ch: 'b' }, { t: 'up' }]);
  assert.ok(parseKeys('\x1b[<0;1000;2000M\x1b[<0;7;7m').every((k) => k.t === 'mouse'));
  assert.deepEqual(parseKeys('\x1b[<0;10;5M').filter((k) => k.t === 'char'), []);
});

test('mouse parse: a report cut at the end of a chunk is held back, so its digits are never typed', () => {
  assert.deepEqual(splitPartialMouse('ab\x1b[<0;12'), { whole: 'ab', rest: '\x1b[<0;12' });
  assert.deepEqual(splitPartialMouse('ab\x1b[<'), { whole: 'ab', rest: '\x1b[<' });
  assert.deepEqual(splitPartialMouse('\x1b[<0;1;1M'), { whole: '\x1b[<0;1;1M', rest: '' });
  assert.deepEqual(splitPartialMouse('q\x1b'), { whole: 'q', rest: '\x1b' }, 'a trailing ESC is held (the runner flushes it as Esc after ESC_FLUSH_MS)');
  assert.deepEqual(splitPartialMouse('q\x1b['), { whole: 'q', rest: '\x1b[' });
  assert.deepEqual(splitPartialMouse('\x1b[M'), { whole: '', rest: '\x1b[M' }, 'an X10 report still missing its bytes');
  assert.deepEqual(splitPartialMouse('\x1b[M !'), { whole: '', rest: '\x1b[M !' });
  assert.deepEqual(splitPartialMouse('\x1b[M !!'), { whole: '\x1b[M !!', rest: '' });
  assert.deepEqual(splitPartialMouse('\x1b[A'), { whole: '\x1b[A', rest: '' });
  const joined = splitPartialMouse('\x1b[<0;12'.slice(0) ).rest + ';3M';
  assert.deepEqual(parseKeys(joined), [{ t: 'mouse', kind: 'press', x: 11, y: 2 }]);
});

test('mouse as a key never reaches the filter, a prompt or the menu text', () => {
  const rows = [row(sess(1, 'a', 'working'))];
  const click = { t: 'mouse', kind: 'press', x: 3, y: 3 } as const;
  const ctx = buildFrame(rows, [], initialUi(), NOW, null).ctx;
  const filtering: UiState = { ...initialUi(), filter: { q: 'ab', editing: true } };
  assert.deepEqual(reduceDash(filtering, click, ctx, NOW).ui.filter, { q: 'ab', editing: true });
  const prompting: UiState = { ...initialUi(), prompt: { kind: 'reviewer', id: 'id-1', label: 'reviewer @', buf: 'x' } };
  assert.equal(reduceDash(prompting, click, ctx, NOW).ui.prompt?.buf, 'x');
  const menu: UiState = { ...initialUi(), menu: { q: 'p', cmd: null } };
  assert.equal(reduceDash(menu, click, ctx, NOW).ui.menu?.q, 'p');
});

// ---------- mouse: hit-testing against the drawn geometry ----------

const ROWS3 = [row(sess(1, 'alpha waits', 'needs-you')), row(sess(2, 'bravo works', 'working', { phase: { id: 'harden', emoji: '🧪', source: 'tool', since: NOW } })), row(sess(3, 'charlie done', 'done'))];
const yOf = (g: Geometry, key: string): number => g.bodyY + g.listKeys.indexOf(key);

test('hit-test geometry is the drawn one: every key sits on the screen line that shows its row, and the tabs sit where the tab line draws them', () => {
  for (const cols of [80, 120, 251]) {
    const ui = { ...initialUi(), selectedId: 'id-1' };
    const { lines, geo } = draw(ROWS3, ui, cols);
    for (const id of ['id-1', 'id-2', 'id-3']) {
      const at = geo.listKeys.indexOf(id);
      assert.ok(at >= 0, cols + ': ' + id + ' is in the viewport');
      assert.ok(lines[geo.bodyY + at].includes(ROWS3[Number(id.slice(3)) - 1].s.title), cols + ': ' + lines[geo.bodyY + at]);
    }
    assert.ok(geo.listKeys.some((k) => k === null), 'a group header is a null key');
    for (const t of geo.tabs) assert.equal(lines[geo.tabRow].slice(t.x0, t.x1).trim(), ({ board: 'Board', agents: 'Agents', gitlab: 'GitLab', day: 'Day', insights: 'Insights' })[t.tab], cols + ' ' + t.tab);
    assert.equal(geo.bodyY + geo.bodyH + 1, lines.length, 'one footer line under the body');
  }
});

test('click: a row selects it, the selected row goes to its tab, a header or a blank only focuses the list', () => {
  const ui0: UiState = { ...initialUi(), selectedId: 'id-1', focus: 'detail' };
  const { geo, ctx } = draw(ROWS3, ui0);
  const press = (x: number, y: number) => ({ t: 'mouse', kind: 'press', x, y }) as const;
  const r1 = reduceMouse(ui0, press(5, yOf(geo, 'id-2')), ctx, geo, NOW);
  assert.equal(r1.ui.selectedId, 'id-2');
  assert.equal(r1.ui.focus, 'list');
  assert.equal(r1.action, null);
  const r2 = reduceMouse(r1.ui, press(5, yOf(geo, 'id-2')), ctx, geo, NOW);
  assert.deepEqual(r2.action, { t: 'focus', id: 'id-2' }, 'click on the selected row = enter');
  const header = reduceMouse(r1.ui, press(5, geo.bodyY + geo.listKeys.indexOf(null)), ctx, geo, NOW);
  assert.equal(header.ui.selectedId, 'id-2');
  assert.equal(header.action, null);
  const blank = reduceMouse(r1.ui, press(5, geo.bodyY + geo.bodyH - 1), ctx, geo, NOW);
  assert.equal(blank.ui.selectedId, 'id-2');
  assert.equal(blank.action, null);
  assert.equal(reduceMouse(r1.ui, { t: 'mouse', kind: 'release', x: 5, y: yOf(geo, 'id-3') }, ctx, geo, NOW).ui, r1.ui, 'a release does nothing');
  assert.equal(reduceMouse(r1.ui, { t: 'mouse', kind: 'other', x: 5, y: yOf(geo, 'id-3') }, ctx, geo, NOW).ui, r1.ui, 'neither does another button');
});

test('click: a tab name switches tab; the detail focuses it; the header and the footer do nothing', () => {
  const ui0: UiState = { ...initialUi(), selectedId: 'id-1' };
  const gl: SectionLine[] = [{ text: 'shop master ✓', tone: 'ok', ref: { kind: 'master', id: 'g/shop' }, url: 'https://x/y' }];
  const { geo, ctx } = draw(ROWS3, ui0, 120, 30, gl);
  const gitlab = geo.tabs.find((t) => t.tab === 'gitlab')!;
  const toGl = reduceMouse(ui0, { t: 'mouse', kind: 'press', x: gitlab.x0 + 1, y: geo.tabRow }, ctx, geo, NOW);
  assert.equal(toGl.ui.tab, 'gitlab');
  assert.equal(toGl.ui.focus, 'list');
  const back = draw(ROWS3, toGl.ui, 120, 30, gl);
  const agents = back.geo.tabs.find((t) => t.tab === 'agents')!;
  assert.equal(reduceMouse(toGl.ui, { t: 'mouse', kind: 'press', x: agents.x0, y: back.geo.tabRow }, back.ctx, back.geo, NOW).ui.tab, 'agents');
  assert.equal(reduceMouse(ui0, { t: 'mouse', kind: 'press', x: 100, y: geo.tabRow }, ctx, geo, NOW).ui, ui0, 'beside the tab names');
  assert.equal(reduceMouse(ui0, { t: 'mouse', kind: 'press', x: 5, y: 0 }, ctx, geo, NOW).ui, ui0, 'the header line');
  assert.equal(reduceMouse(ui0, { t: 'mouse', kind: 'press', x: 5, y: geo.rows - 1 }, ctx, geo, NOW).ui, ui0, 'the footer line');
  const inDetail = reduceMouse(ui0, { t: 'mouse', kind: 'press', x: geo.detailX! + 3, y: geo.bodyY + 2 }, ctx, geo, NOW);
  assert.equal(inDetail.ui.focus, 'detail');
  // on the GitLab tab a click selects the line, a second one opens it
  const gOn = draw(ROWS3, toGl.ui, 120, 30, gl);
  const line = reduceMouse({ ...toGl.ui, glSel: null }, { t: 'mouse', kind: 'press', x: 2, y: gOn.geo.bodyY }, gOn.ctx, gOn.geo, NOW);
  assert.equal(line.ui.glSel, gOn.geo.listKeys[0]);
  assert.deepEqual(reduceMouse(line.ui, { t: 'mouse', kind: 'press', x: 2, y: gOn.geo.bodyY }, gOn.ctx, gOn.geo, NOW).action, { t: 'gl-link', kind: 'open', url: 'https://x/y', label: 'shop master' });
});

test('wheel: over the list it moves the selection one row; over the detail it does nothing (the detail does not scroll)', () => {
  const ui0: UiState = { ...initialUi(), selectedId: 'id-1' };
  const { geo, ctx } = draw(ROWS3, ui0);
  const down = reduceMouse(ui0, { t: 'mouse', kind: 'wheel-down', x: 5, y: geo.bodyY + 3 }, ctx, geo, NOW);
  assert.equal(down.ui.selectedId, 'id-2');
  const up = reduceMouse(down.ui, { t: 'mouse', kind: 'wheel-up', x: 5, y: geo.bodyY + 3 }, ctx, geo, NOW);
  assert.equal(up.ui.selectedId, 'id-1');
  assert.equal(reduceMouse(ui0, { t: 'mouse', kind: 'wheel-down', x: geo.detailX! + 2, y: geo.bodyY + 3 }, ctx, geo, NOW).ui, ui0);
  assert.equal(reduceMouse(ui0, { t: 'mouse', kind: 'wheel-down', x: 5, y: 0 }, ctx, geo, NOW).ui, ui0, 'over the header');
});

test('click: a menu entry is selected and run, like enter on it; a click elsewhere or on a footer line does nothing; narrow screens too', () => {
  for (const cols of [120, 80]) {
    const ui0: UiState = { ...initialUi(), selectedId: 'id-1' };
    const ctx0 = buildFrame(ROWS3, [], ui0, NOW, null).ctx;
    const open = reduceDash(ui0, { t: 'char', ch: '?' }, ctx0, NOW).ui;
    const { lines, geo, ctx } = draw(ROWS3, open, cols);
    assert.equal(geo.overlay, 'menu');
    const pin = geo.entries.find((e) => e.value === 'pin')!;
    assert.ok(lines[geo.bodyY + pin.y].includes('pin (stays on top)'), cols + ': the entry is drawn where the geometry says: ' + lines[geo.bodyY + pin.y]);
    const x = geo.detailX! + 4;
    const run = reduceMouse(open, { t: 'mouse', kind: 'press', x, y: geo.bodyY + pin.y }, ctx, geo, NOW);
    assert.deepEqual(run.action, { t: 'pin', id: 'id-1' });
    assert.equal(run.ui.menu, null);
    assert.equal(reduceMouse(open, { t: 'mouse', kind: 'press', x, y: geo.bodyY + 1 }, ctx, geo, NOW).action, null, 'the filter line');
    assert.equal(reduceMouse(open, { t: 'mouse', kind: 'press', x: 2, y: geo.tabRow }, ctx, geo, NOW).ui, open, 'a tab click under a menu');
    const wheel = reduceMouse(open, { t: 'mouse', kind: 'wheel-down', x, y: geo.bodyY + 4 }, ctx, geo, NOW);
    assert.notEqual(wheel.ui.menu?.cmd, open.menu?.cmd, 'the wheel moves the highlight');
  }
});

test('click: a phase picker entry sets that phase; a press while typing a filter or a prompt is ignored', () => {
  const ui0: UiState = { ...initialUi(), selectedId: 'id-2' };
  const ctx0 = buildFrame(ROWS3, [], ui0, NOW, null).ctx;
  const open = reduceDash(ui0, { t: 'char', ch: 'e' }, ctx0, NOW).ui;
  const { lines, geo, ctx } = draw(ROWS3, open);
  assert.equal(geo.overlay, 'picker');
  const harden = geo.entries.find((e) => e.value === 'harden')!;
  assert.match(lines[geo.bodyY + harden.y], /🧪 harden/);
  const r = reduceMouse(open, { t: 'mouse', kind: 'press', x: geo.detailX! + 3, y: geo.bodyY + harden.y }, ctx, geo, NOW);
  assert.deepEqual(r.action, { t: 'phase', id: 'id-2', arg: 'harden' });
  assert.equal(r.ui.picker, null);
  const typing: UiState = { ...ui0, filter: { q: 'a', editing: true } };
  const { geo: g2, ctx: c2 } = draw(ROWS3, typing);
  assert.equal(reduceMouse(typing, { t: 'mouse', kind: 'press', x: 5, y: yOf(g2, 'id-3') }, c2, g2, NOW).ui, typing);
  const prompting: UiState = { ...ui0, prompt: { kind: 'reviewer', id: 'id-2', label: 'reviewer @', buf: '' } };
  assert.equal(reduceMouse(prompting, { t: 'mouse', kind: 'press', x: 5, y: yOf(g2, 'id-3') }, c2, g2, NOW).ui, prompting);
});

test('screen: mouse reporting is switched on with the alternate screen and off before leaving it', () => {
  assert.equal(MOUSE_ON, '\x1b[?1000h\x1b[?1006h');
  assert.equal(MOUSE_OFF, '\x1b[?1006l\x1b[?1000l');
  assert.ok(ENTER_ALL.endsWith(MOUSE_ON));
  assert.equal(LEAVE_ALL, MOUSE_OFF + LEAVE_ALT);
  assert.ok(LEAVE_ALL.indexOf(MOUSE_OFF) < LEAVE_ALL.indexOf(LEAVE_ALT));
});

// ---------- the phase picker ----------

test('phase picker: e opens it on the session\'s phase, typing filters, enter sets it, esc closes; red is pipeline-red; auto is last', () => {
  const choices = phaseChoices();
  assert.deepEqual(choices.map((c) => c.arg), ['exploring', 'building', 'harden', 'accept', 'shipping', 'red', 'conflicts', 'merged', 'parked', 'auto']);
  assert.deepEqual(choices.map((c) => c.emoji).slice(0, 3), ['🔍', '👷', '🧪']);
  assert.equal(choices.find((c) => c.arg === 'red')!.id, 'pipeline-red');
  assert.deepEqual(filterPhases(choices, 'pa').map((c) => c.arg), ['parked']);
  const ui0: UiState = { ...initialUi(), selectedId: 'id-2' };
  const ctx = buildFrame(ROWS3, [], ui0, NOW, null).ctx;
  const open = reduceDash(ui0, { t: 'char', ch: 'e' }, ctx, NOW);
  assert.deepEqual(open.ui.picker, { id: 'id-2', q: '', at: 'harden' }, 'starts on the current phase');
  assert.equal(open.action, null);
  assert.deepEqual(reduceDash(open.ui, { t: 'char', ch: 'j' }, ctx, NOW).ui.picker?.at, 'accept', 'j moves while the filter is empty');
  assert.deepEqual(reduceDash(open.ui, { t: 'up' }, ctx, NOW).ui.picker?.at, 'building');
  let ui = open.ui;
  for (const ch of 'pa') ui = reduceDash(ui, { t: 'char', ch }, ctx, NOW).ui;
  assert.deepEqual(ui.picker, { id: 'id-2', q: 'pa', at: 'parked' });
  assert.equal(reduceDash(ui, { t: 'char', ch: 'j' }, ctx, NOW).ui.picker?.q, 'paj', 'once there is text, j is text');
  const set = reduceDash(ui, { t: 'enter' }, ctx, NOW);
  assert.deepEqual(set.action, { t: 'phase', id: 'id-2', arg: 'parked' });
  assert.equal(set.ui.picker, null);
  assert.equal(reduceDash(open.ui, { t: 'esc' }, ctx, NOW).ui.picker, null);
  assert.equal(reduceDash(open.ui, { t: 'char', ch: 'q' }, ctx, NOW).action, null, 'q is text in the picker, never quit');
  assert.deepEqual(reduceDash(open.ui, { t: 'cancel' }, ctx, NOW).action, { t: 'quit' });
  const nothing = reduceDash({ ...open.ui, picker: { id: 'id-2', q: 'zzz', at: null } }, { t: 'enter' }, ctx, NOW);
  assert.equal(nothing.action, null);
  const red = reduceDash({ ...ui0, selectedId: 'id-1' }, { t: 'char', ch: 'e' }, ctx, NOW);
  assert.equal(red.ui.picker?.at, 'exploring', 'no phase: the first entry');
});

test('phase picker: it is in the ? menu with its key; on the GitLab tab or a fold e only says why; the picker pane shows the emoji', () => {
  const ui0: UiState = { ...initialUi(), selectedId: 'id-1' };
  const ctx = buildFrame(ROWS3, [], ui0, NOW, null).ctx;
  const entry = menuEntries(ui0, ctx).find((e) => e.cmd === 'phase');
  assert.ok(entry && entry.key === 'e' && /set phase/.test(entry.label));
  const viaMenu = reduceDash({ ...ui0, menu: { q: 'phase', cmd: 'phase' } }, { t: 'enter' }, ctx, NOW);
  assert.equal(viaMenu.ui.menu, null);
  assert.equal(viaMenu.ui.picker?.id, 'id-1');
  const onGl = reduceDash({ ...ui0, tab: 'gitlab' }, { t: 'char', ch: 'e' }, ctx, NOW);
  assert.equal(onGl.ui.picker, null);
  assert.match(onGl.ui.flash ?? '', /sessions only/);
  const none = reduceDash({ ...ui0, selectedId: 'fold:IDLE' }, { t: 'char', ch: 'e' }, ctx, NOW);
  assert.equal(none.ui.picker, null);
  assert.match(none.ui.flash ?? '', /no session selected/);
  const pane = draw(ROWS3, viaMenu.ui, 120).lines.join('\n');
  for (const [e, name] of [['🔍', 'exploring'], ['👷', 'building'], ['🧪', 'harden'], ['🧾', 'accept'], ['📦', 'shipping'], ['🚨', 'red'], ['⚔️', 'conflicts'], ['✅', 'merged'], ['💤', 'parked'], ['↺', 'auto']]) assert.ok(new RegExp(e.replace('\u{FE0F}', '') + ' +' + name).test(pane), e + ' ' + name); // VS16 is dropped from cells (⚔️ shows as ⚔)
});

// ---------- markdown ----------

const REPORT = [
  '## Summary',
  '',
  'I fixed the **flaky e2e** in `checkout.spec.ts`. The cause was a race between *two* things, see [the MR](https://gitlab.example/g/shop/-/merge_requests/12):',
  '',
  '- the `waitForResponse` on `/api/cart` resolving before the form had finished its second render',
  '  - a nested point',
  '* __snake_case_name__ stays a word',
  '1. Run `pnpm test:e2e`',
  '2. Check the pipeline afterwards, which takes about eleven minutes on the shared runners',
  '',
  '> Note: this does not touch prod, only the test fixture',
  '',
  '```ts',
  "const veryLong = await page.waitForResponse((r) => r.url().includes('/api/cart') && r.status() === 200);",
  '  indented();',
  '```',
  '',
  '| file          | change      |',
  '|---------------|-------------|',
  '| checkout.spec |    fixed    |',
].join('\n');

test('markdown: headings, bold, code, lists, quotes, fences, links and tables read as terminal text', () => {
  const out = renderMarkdown(REPORT, 44, plain);
  const text = out.join('\n');
  const flat = text.replace(/\s+/g, ' ');
  assert.equal(out[0], 'Summary', 'no # left');
  assert.ok(flat.includes('I fixed the flaky e2e in checkout.spec.ts.'), 'bold and code lose their markers');
  assert.ok(flat.includes('between two things, see the MR:'), 'italic is plain, a link is its text');
  assert.ok(!text.includes('](') && !text.includes('**') && !text.includes('__') && !text.includes('`'), text);
  const bullet = out.findIndex((l) => l.startsWith('• the waitForResponse'));
  assert.ok(bullet >= 0);
  assert.match(out[bullet + 1], /^ {2}\S/, 'a wrapped list item hangs under its text');
  assert.ok(out.includes('  • a nested point'), 'nested bullets are indented');
  assert.ok(out.includes('• snake_case_name stays a word'), '* is a bullet and an underscore inside a word survives');
  assert.ok(out.includes('1. Run pnpm test:e2e'));
  const two = out.findIndex((l) => l.startsWith('2. Check the pipeline'));
  assert.match(out[two + 1], /^ {3}\S/, 'numbered items hang under their text');
  assert.ok(out.includes('│ Note: this does not touch prod, only the') && out.includes('│ test fixture'), 'a quote is behind a bar on every wrapped line: ' + text);
  assert.ok(!out.some((l) => l.includes('```')), 'no fence lines');
  const long = out.find((l) => l.startsWith('│ const veryLong'))!;
  assert.equal(strWidth(long), 44, 'code is clipped, not wrapped');
  assert.ok(long.endsWith('…'));
  assert.ok(out.includes('│   indented();'), 'code keeps its indentation');
  assert.ok(out.includes('| file | change |'), 'table rows keep their cells, runs of spaces compressed');
  assert.ok(out.includes('| checkout.spec | fixed |'));
  assert.ok(!out.some((l) => /^\|[-| ]+\|$/.test(l)), 'the separator row is dropped');
  for (const l of out) assert.ok(strWidth(l) <= 44, l);
  assert.ok(!out.some((l, i) => l === '' && out[i - 1] === ''), 'blank runs collapse');
});

test('markdown: with colour the styles are SGR codes, the wrapping ignores them and every line fits', () => {
  const coloured = renderMarkdown(REPORT, 44, sgr);
  assert.equal(coloured[0], sgr('1', 'Summary'));
  assert.ok(coloured.join('\n').includes(sgr('1', 'flaky e2e')));
  assert.ok(coloured.join('\n').includes(sgr('36', 'checkout.spec.ts')));
  assert.ok(coloured.some((l) => l.startsWith(sgr('90', '│ ') + sgr('90', 'Note'))) || coloured.some((l) => l.includes(sgr('90', '│ '))));
  assert.deepEqual(coloured.map(stripSgr), renderMarkdown(REPORT, 44, plain), 'same text, same breaks: wrapping measures what is visible');
  for (const l of coloured) assert.ok(visibleWidth(l) <= 44, l);
  assert.equal(renderMarkdown('# Fix **race**', 30, sgr)[0], sgr('1', 'Fix ') + sgr('1;1', 'race'), 'a heading composes with inline bold');
  assert.deepEqual(renderMarkdown('see `a b` and **x**', 30, sgr, '36'), [sgr('36', 'see ') + sgr('36;36', 'a b') + sgr('36', ' and ') + sgr('36;1', 'x')], 'the base style carries (user lines)');
});

test('markdown: a bold run broken across lines is reopened on the next line and closed at the end of this one', () => {
  const lines = renderMarkdown('**one two three four five six**', 10, sgr);
  assert.deepEqual(lines.map(stripSgr), ['one two', 'three four', 'five six']);
  for (const l of lines) assert.ok(l.startsWith('\x1b[1m') && l.endsWith('\x1b[0m'), JSON.stringify(l));
  assert.deepEqual(wrapAnsi('\x1b[1mone two three four\x1b[0m', 9), ['\x1b[1mone two\x1b[0m', '\x1b[1mthree\x1b[0m', '\x1b[1mfour\x1b[0m']);
  assert.deepEqual(wrapAnsi('ab \x1b[31mcd\x1b[0m ef', 5), ['ab cd', 'ef'].map((s, i) => (i === 0 ? 'ab \x1b[31mcd\x1b[0m' : s)));
  assert.deepEqual(wrapAnsi('', 5), ['']);
  assert.equal(wrapAnsi('x'.repeat(30), 8)[0], 'xxxxxxx…');
  assert.deepEqual(wrapAnsi('a\nb', 5), ['a', 'b']);
  assert.equal(inlineMd('2 * 3 * 4 and snake_case', plain), '2 * 3 * 4 and snake_case', 'math and snake_case are not emphasis');
});

test('last from agent: the text is rendered as markdown, user lines too; tool calls collapse under the last text', () => {
  const items = [
    { k: 'user', text: 'Fix the `checkout` spec **please**\nand then the other one, which is also flaky and long enough to wrap around' },
    { k: 'assistant', text: '## Done\n\nFixed **it** in [the MR](https://x/y).\n\n- one\n- two' },
    { k: 'tool', text: 'Bash {"command":"ls"}' },
    { k: 'tool', text: 'Read {}' },
  ] as const;
  assert.deepEqual(lastFromAgent([...items], 40, plain), ['› Fix the checkout spec please', '› and then the other one, which is also', 'Done', '', 'Fixed it in the MR.', '', '• one', '• two', '⚙ 2 tool calls']);
  const c = lastFromAgent([...items], 40, sgr);
  assert.ok(c[0].startsWith(sgr('36', '› ')), 'the cyan prompt marker');
  assert.ok(c.join('\n').includes(sgr('36;1', 'please')), 'bold inside a cyan user line');
});

// ---------- the detail pane ----------

const peekLong = [{ k: 'assistant', text: 'First paragraph of a long answer.\n\nSecond paragraph of the same answer.' }] as const;

test('detail: mid-turn, the last assistant text still shows, with the tool-call count under it', () => {
  const r = row(sess(1, 'w', 'working'));
  const pane = detailPane(r, [{ k: 'user', text: 'go' }, { k: 'assistant', text: 'I will start with the cart.' }, { k: 'tool', text: 'Read {}' }, { k: 'tool', text: 'Edit {}' }, { k: 'tool', text: 'Bash {}' }], 80, 30, plain).map((l) => l.trim());
  const at = pane.indexOf('I will start with the cart.');
  assert.ok(at > 0);
  assert.equal(pane[at + 1], '⚙ 3 tool calls');
});

test('detail: "Last from agent" takes the remaining height anchored at the bottom, and the meters stay on the very last row', () => {
  const r = row(sess(1, 'w', 'working'), { ctxPct: 40, ctxLevel: 'ok', ctxTokens: 80_000, costUsd: 1.2 });
  const short = detailPane(r, [...peekLong], 80, 30, plain);
  assert.equal(short.length, 30, 'fills the pane');
  assert.match(short[29], /ctx .*40%/, 'meters on the last row');
  assert.equal(short[28], '', 'one blank row above them');
  assert.equal(short[27].trim(), 'Second paragraph of the same answer.', 'the text ends right above');
  const heading = short.findIndex((l) => l.includes('Last from agent'));
  assert.equal(short[heading + 1].trim(), 'First paragraph of a long answer.');
  assert.ok(short.slice(3, heading).some((l) => l === ''), 'the free rows are above the heading');
  const many = Array.from({ length: 60 }, (_, i) => ({ k: 'assistant', text: 'line ' + i }) as const);
  const full = detailPane(r, many, 80, 30, plain);
  assert.equal(full.length, 30);
  assert.match(full[29], /ctx/);
  assert.match(full[27], /line 59/, 'a long transcript shows its tail');
  const idle = detailPane({ ...r, s: { ...r.s, state: 'idle' }, info: { handoff: { path: '/h', nextStep: 'ship it', ageMs: 1000, stale: false } } as never }, [...peekLong], 80, 30, plain);
  assert.match(idle[29], /ctx/, 'meters last even with a handoff line');
  assert.match(idle[28 - 1 + 0] ?? '', /next: ship it|^$/);
});

// ---------- the header ----------

test('header: "✋0" and "⎵0" are left out when zero; "all clear" shows when both are', () => {
  const base = { pending: false, health: null, quota: { five: null, seven: null }, now: NOW };
  const working = [row(sess(1, 'a', 'working'))];
  const clear = headerLine({ ...base, rows: working, queue: 0 }, 200, plain);
  assert.ok(!clear.includes('✋') && !clear.includes('⎵'), clear);
  assert.ok(clear.includes('all clear'));
  const need = headerLine({ ...base, rows: [row(sess(1, 'a', 'needs-you'))], queue: 0 }, 200, plain);
  assert.ok(need.includes('✋1 need you') && !need.includes('⎵') && !need.includes('all clear'), need);
  const queued = headerLine({ ...base, rows: working, queue: 2 }, 200, plain);
  assert.ok(queued.includes('⎵2') && !queued.includes('✋') && !queued.includes('all clear'), queued);
  const both = headerLine({ ...base, rows: [row(sess(1, 'a', 'needs-you'))], queue: 3 }, 200, plain);
  assert.ok(both.includes('✋1 need you · ⎵3'), both);
});

// ---------- the transcript window ----------

test('peek: a tail made only of tool calls and big results still finds the last assistant text further back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-peek-'));
  try {
    const asst = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const use = (id: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/a' } }] } });
    const res = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(60_000) }] } });
    const lines = [asst('The plan is to fix the cart first.'), ...Array.from({ length: 20 }, (_, i) => [use('t' + i), res('t' + i)]).flat()];
    const path = join(dir, 't.jsonl');
    writeFileSync(path, lines.join('\n') + '\n');
    const items = readPeek(path);
    assert.ok(items.some((i) => i.k === 'assistant' && i.text.startsWith('The plan')), 'the text 1.2 MB back is found');
    assert.equal(items.filter((i) => i.k === 'tool').length, 20);
    assert.deepEqual(lastFromAgent(items, 60, plain), ['The plan is to fix the cart first.', '⚙ 20 tool calls']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The runner's carry loop, without the timer: a flush is a final chunk with nothing held back. */
function feed(chunks: string[], flush = false): Key[] {
  let carry = '';
  const keys: Key[] = [];
  for (const c of chunks) {
    const s = splitPartialMouse(carry + c);
    carry = s.rest;
    keys.push(...parseKeys(s.whole));
  }
  if (flush) keys.push(...parseKeys(carry));
  return keys;
}

test('mouse parse: a wheel burst split at every byte never types its digits, an Esc alone still arrives once flushed', () => {
  const burst = '\x1b[<64;12;5M\x1b[<65;12;5Mx';
  for (let cut = 1; cut < burst.length; cut++) {
    assert.deepEqual(feed([burst.slice(0, cut), burst.slice(cut)], true), parseKeys(burst), 'cut at ' + cut);
  }
  assert.deepEqual(feed([...burst], true), parseKeys(burst), 'one byte per chunk');
  assert.ok(feed(['\x1b', '[<64;12;5M']).every((k) => k.t === 'mouse'));
  assert.ok(feed(['\x1b[', '<64;12;5M']).every((k) => k.t === 'mouse'));
  assert.deepEqual(feed(['\x1b']), [], 'held while nothing follows');
  assert.deepEqual(feed(['\x1b'], true), [{ t: 'esc' }], 'flushed: the Esc key');
});

test('mouse parse: a legacy X10 report "ESC [ M b x y" is consumed, never typed', () => {
  assert.deepEqual(parseKeys('\x1b[M #$'), [{ t: 'mouse', kind: 'press', x: 2, y: 3 }]);
  assert.deepEqual(parseKeys('\x1b[M`!!'), [{ t: 'mouse', kind: 'wheel-up', x: 0, y: 0 }]);
  assert.deepEqual(parseKeys('\x1b[Ma!!'), [{ t: 'mouse', kind: 'wheel-down', x: 0, y: 0 }]);
  assert.deepEqual(parseKeys('\x1b[M#!!'), [{ t: 'mouse', kind: 'release', x: 0, y: 0 }]);
  assert.deepEqual(parseKeys('a\x1b[M #$b'), [{ t: 'char', ch: 'a' }, { t: 'mouse', kind: 'press', x: 2, y: 3 }, { t: 'char', ch: 'b' }]);
  assert.deepEqual(parseKeys('\x1b[M\u{fffd}!!x'), [{ t: 'char', ch: 'x' }], 'a mangled coordinate is dropped, the three bytes still eaten');
  assert.deepEqual(parseKeys('\x1b[M #'), [], 'a cut report types nothing');
});

test('markdown: a heading keeps a # glued to its text, drops a closing run, and is linear on a pathological line', () => {
  const plain = (s: string) => renderMarkdown(s, 80, (_c, t) => t);
  assert.deepEqual(plain('# Learn C#'), ['Learn C#']);
  assert.deepEqual(plain('## Title ##'), ['Title']);
  assert.deepEqual(plain('### Title #  '), ['Title']);
  assert.deepEqual(plain('# ###'), []);
  assert.deepEqual(plain('#nospace'), ['#nospace']);
  const pathological: Record<string, string> = {
    heading: '# a' + ' '.repeat(3000) + 'b',
    heading2: '# a' + ' '.repeat(5000) + '#b',
    stars: '*a '.repeat(1700),
    bold: '**a '.repeat(1250),
    underscores: '_a '.repeat(1700),
    links: '['.repeat(5000),
    links2: '[a]('.repeat(1250),
    ticks: '`a '.repeat(1700),
    hr: '- '.repeat(2500) + 'x',
    table: '|' + ' '.repeat(5000) + 'x',
    tableSep: '|' + '-: '.repeat(1600) + 'x',
    quote: '>'.repeat(5000) + 'x',
    list: '- ' + ' '.repeat(5000) + 'x',
    plain: 'word '.repeat(1000),
  };
  for (const [name, line] of Object.entries(pathological)) {
    const t0 = performance.now();
    const lines = renderMarkdown(line, 80, (c, t) => '\x1b[' + c + 'm' + t + '\x1b[0m');
    const ms = performance.now() - t0;
    assert.ok(ms < 50, name + ' took ' + ms.toFixed(1) + ' ms');
    assert.ok(lines.every((l) => visibleWidth(l) <= 80), name + ' stays within the width');
  }
});

test('markdown: a line over the inline limit is shown unstyled, a short one keeps its bold', () => {
  const c = (code: string, s: string) => '<' + code + '>' + s + '</>';
  assert.equal(inlineMd('**x**', c), '<1>x</>');
  assert.equal(inlineMd('**x**' + 'y'.repeat(MAX_INLINE), c), '**x**' + 'y'.repeat(MAX_INLINE));
});

test('peek: "Last from agent" is rendered once per (transcript items, width, colour), not on every tick', () => {
  const items: PeekItem[] = [{ k: 'assistant', text: '# Done\n\n- one **bold**\n- two' }];
  const on = (code: string, s: string) => '\x1b[' + code + 'm' + s + '\x1b[0m';
  const off = (_c: string, s: string) => s;
  const first = lastFromAgent(items, 60, on);
  assert.equal(lastFromAgent(items, 60, (c, s) => on(c, s)), first, 'same items and width: the very same lines');
  assert.notEqual(lastFromAgent(items, 40, on), first, 'another width renders again');
  assert.notEqual(lastFromAgent(items, 60, off), first, 'colour off renders again');
  assert.ok(lastFromAgent(items, 60, off).every((l) => !l.includes('\x1b')));
  assert.notEqual(lastFromAgent([...items], 60, on), first, 'new items (the transcript changed) render again');
  assert.deepEqual(lastFromAgent([...items], 60, on), first);
});

test('scrollTo: the offset is sticky, it moves only when the selection leaves the viewport', () => {
  const lines = Array.from({ length: 30 }, (_, i) => 'l' + i);
  const keys = lines.map((_, i) => 'k' + i);
  const at = (sel: number, prev: number) => scrollTo(lines, keys, sel, 10, prev);
  assert.equal(at(5, 0).start, 0);
  assert.equal(at(9, 0).start, 0, 'the last visible row does not scroll');
  assert.equal(at(10, 0).start, 1, 'one past the bottom scrolls by one');
  assert.equal(at(14, 8).start, 8, 'inside the window: untouched, not re-centred');
  assert.equal(at(8, 8).start, 8);
  assert.equal(at(7, 8).start, 7, 'above the window: just far enough');
  assert.equal(at(29, 0).start, 20, 'clamped at the end');
  assert.equal(at(3, 99).start, 3, 'a stale offset past the end is clamped, then follows the selection');
  assert.deepEqual(at(12, 8).keys, keys.slice(8, 18));
  assert.equal(scrollTo(lines.slice(0, 5), keys.slice(0, 5), 4, 10, 3).start, 0, 'a list that fits never scrolls');
  const first = at(10, 0);
  assert.equal(scrollTo(lines, keys, 7, 10, first.start).start, first.start, 'selecting what is on screen leaves every row where it was');
  const hdr = ['H', 'a', 'b', 'c', 'H2', 'd'];
  const hk = [null, 'a', 'b', 'c', null, 'd'];
  assert.equal(scrollTo(hdr, hk, 1, 3, 3).start, 0, 'a group header above the first row comes with it');
});

test('layoutFrame: the list does not slide under the cursor between two frames (double click lands on the same row)', () => {
  const rows = Array.from({ length: 25 }, (_, i) => row(sess(i + 1, 'p' + i, 'working')));
  const built = buildFrame(rows, [], initialUi(), NOW, null);
  const frameAt = (sel: string, off: number) => {
    const ui: UiState = { ...initialUi(), selectedId: sel, listOff: off };
    return layoutFrame({ items: built.av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ciLog: [], gitlab: [], glPeek: null, queue: built.ctx.queue, pending: false, health: null, ctx: built.ctx } as any, ui, { cols: 120, rows: 14 }, false);
  };
  const ids = built.ctx.nav;
  const a = frameAt(ids[12], 0);
  assert.ok(a.listOff > 0, 'the first frame had to scroll');
  const b = frameAt(ids[11], a.listOff);
  assert.equal(b.listOff, a.listOff, 'selecting a row that is on screen does not move the list');
  assert.equal(a.geo.listKeys.indexOf(ids[11]), b.geo.listKeys.indexOf(ids[11]), 'the clicked row stays under the cursor: a double click lands on it');
  assert.equal(frameAt(ids[11], b.listOff).listOff, b.listOff, 'redrawing never moves the offset');
});
