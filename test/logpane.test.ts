import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { followLines } from '../src/gitlab/trace-follow.ts';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { logMatches, logPaneLines, logTop, normSgr, reduceLog, LOG_FOLLOW_MS, type LogData, type LogKey, type LogPane } from '../src/dash/logpane.ts';

const fixture = (name: string): string[] => followLines(readFileSync(new URL('./fixtures/gitlab/' + name, import.meta.url), 'utf8'), 1000, false).lines;
const FIXTURES = ['trace-finished.real.txt', 'trace-200-running.real.txt', 'trace-tail.real.txt', 'trace-206.real.txt'];

const plain = (_c: string, s: string): string => s;
const colour = (code: string, s: string): string => '\x1b[' + code + 'm' + s + '\x1b[0m';
const ESC = '\x1b';

const pane = (over: Partial<LogPane> = {}): LogPane => ({
  key: 'job:test:e2e 3/6', jobId: 7, projectPath: 'g/p', label: 'test:e2e 3/6', follow: false, top: null, focus: true, search: null, ...over,
});
const data = (lines: string[], over: Partial<LogData> = {}): LogData => ({ lines, totalBytes: 1000, truncated: false, fetchedAt: 1000, error: null, loading: false, ...over });
const ch = (c: string): LogKey => ({ t: 'char', ch: c });
const typed = (p: LogPane, lines: string[], view: number, text: string): LogPane => {
  let cur: LogPane = p;
  for (const c of text) cur = reduceLog(cur, ch(c), lines, view).pane as LogPane;
  return cur;
};
/** 100 numbered lines: 'line 0'.. 'line 99', every 10th also holds 'Needle', every 7th 'seven'. */
const numbered = (n = 100): string[] => Array.from({ length: n }, (_, i) => 'line ' + i + (i % 10 === 0 ? ' Needle' : '') + (i % 7 === 0 ? ' seven' : ''));

test('normSgr rewrites colon parameters inside SGR sequences only', () => {
  assert.equal(normSgr(ESC + '[38:5:208mhi' + ESC + '[0m'), ESC + '[38;5;208mhi' + ESC + '[0m');
  assert.equal(normSgr(ESC + '[38:2::255:0:0mx'), ESC + '[38;2;;255;0;0mx');
  assert.equal(normSgr('a:b ' + ESC + '[1;31m10:30:45' + ESC + '[m'), 'a:b ' + ESC + '[1;31m10:30:45' + ESC + '[m');
  assert.equal(normSgr('no codes: here'), 'no codes: here');
});

test('normSgr makes the text.ts width helpers see colon sequences as zero-width', () => {
  const line = ESC + '[38:5:208mhello' + ESC + '[0m';
  assert.equal(visibleWidth(normSgr(line)), 5);
});

test('logMatches is case-insensitive for a lowercase query and exact once q has an uppercase letter', () => {
  const lines = fixture('trace-200-running.real.txt');
  const lower = lines.filter((l) => stripSgr(l).toLowerCase().includes('gitlab')).length;
  const exact = lines.filter((l) => stripSgr(l).includes('Gitlab')).length;
  assert.ok(exact > 0, 'the fixture has a capitalised Gitlab line to find');
  assert.equal(logMatches(lines, 'gitlab').length, lower);
  assert.equal(logMatches(lines, 'Gitlab').length, exact);
  assert.ok(exact < lower, 'smart case has to tell the two apart on this fixture');
  assert.deepEqual(logMatches(['Foo', 'foo', 'FOO'], 'foo'), [0, 1, 2]);
  assert.deepEqual(logMatches(['Foo', 'foo', 'FOO'], 'Foo'), [0]);
});

test('logMatches searches the text, not the colour codes, and a blank query matches nothing', () => {
  const lines = ['a' + ESC + '[31mb' + ESC + '[0mc', 'x' + ESC + '[38:5:9my', 'plain'];
  assert.deepEqual(logMatches(lines, 'abc'), [0]);
  assert.deepEqual(logMatches(lines, '31'), []);
  assert.deepEqual(logMatches(lines, '38'), []);
  assert.deepEqual(logMatches(lines, ''), []);
  assert.deepEqual(logMatches(lines, '   '), []);
});

test('logTop pins to the bottom on null and clamps a number into the scrollable range', () => {
  assert.equal(logTop(100, 20, null), 80);
  assert.equal(logTop(100, 20, 30), 30);
  assert.equal(logTop(100, 20, 500), 80);
  assert.equal(logTop(100, 20, -5), 0);
  assert.equal(logTop(5, 20, null), 0);
  assert.equal(logTop(5, 20, 3), 0);
});

test('reduceLog: / opens the prompt with follow off, typing narrows live, backspace and clear edit', () => {
  const lines = numbered();
  const r = reduceLog(pane({ follow: true }), ch('/'), lines, 20);
  assert.deepEqual(r.pane?.search, { q: '', editing: true, cur: 0 });
  assert.equal(r.pane?.follow, false);
  const p = typed(r.pane as LogPane, lines, 20, 'seven');
  assert.equal(p.search?.q, 'seven');
  assert.ok(p.search!.editing);
  const m = logMatches(lines, 'seven');
  // pinned at the bottom (80..99): first match at or after 80 is 84
  assert.equal(m[p.search!.cur], 84);
  const shown = logTop(100, 19, p.top);
  assert.ok(84 >= shown && 84 < shown + 19, 'the match is inside the 19 rows left above the prompt');
  const back = reduceLog(p, { t: 'backspace' }, lines, 20).pane as LogPane;
  assert.equal(back.search?.q, 'seve');
  assert.equal((reduceLog(back, { t: 'clear' }, lines, 20).pane as LogPane).search?.q, '');
});

test('reduceLog: while the prompt is open every key is handled, including the ones the dashboard owns', () => {
  const lines = numbered();
  const p = pane({ search: { q: '', editing: true, cur: 0 } });
  for (const k of [{ t: 'up' }, { t: 'pgdn' }, { t: 'wheel-down' }, ch('q'), ch('f'), ch('n')] as LogKey[]) {
    const r = reduceLog(p, k, lines, 20);
    assert.equal(r.handled, true, JSON.stringify(k));
    assert.notEqual(r.pane, null);
  }
  assert.equal((reduceLog(p, ch('f'), lines, 20).pane as LogPane).follow, false, 'f is a letter in the query, not the follow toggle');
  assert.equal((reduceLog(p, ch('f'), lines, 20).pane as LogPane).search?.q, 'f');
});

test('reduceLog: enter keeps the query and ends editing, esc drops the search, a second esc closes the pane', () => {
  const lines = numbered();
  const p = typed(reduceLog(pane(), ch('/'), lines, 20).pane as LogPane, lines, 20, 'needle');
  const e = reduceLog(p, { t: 'enter' }, lines, 20);
  assert.equal(e.handled, true);
  assert.deepEqual({ q: e.pane?.search?.q, editing: e.pane?.search?.editing }, { q: 'needle', editing: false });
  const x = reduceLog(p, { t: 'esc' }, lines, 20);
  assert.equal(x.handled, true);
  assert.notEqual(x.pane, null, 'esc in the prompt only leaves the prompt');
  assert.equal(x.pane?.search, null);
  const closed = reduceLog(e.pane as LogPane, { t: 'esc' }, lines, 20);
  assert.equal(closed.pane, null);
  assert.equal(closed.handled, true);
});

test('reduceLog: typing a query with no match leaves the view alone', () => {
  const lines = numbered();
  const p = typed(pane({ top: 10 }), lines, 20, '/zzz');
  assert.equal(p.top, 10);
  assert.equal(p.search?.q, 'zzz');
  assert.equal(p.search?.cur, 0);
});

test('reduceLog: n and N walk the matches with wrap-around and put the match a third down the view', () => {
  const lines = numbered();
  const m = logMatches(lines, 'needle'); // 0,10,..90
  assert.equal(m.length, 10);
  let p = pane({ search: { q: 'needle', editing: false, cur: 8 }, top: 50 });
  p = reduceLog(p, ch('n'), lines, 20).pane as LogPane;
  assert.equal(p.search?.cur, 9);
  assert.equal(p.top, logTop(100, 20, 90 - 6));
  p = reduceLog(p, ch('n'), lines, 20).pane as LogPane;
  assert.equal(p.search?.cur, 0, 'wraps forward to the first match');
  assert.equal(p.top, 0);
  p = reduceLog(p, ch('N'), lines, 20).pane as LogPane;
  assert.equal(p.search?.cur, 9, 'wraps backward to the last match');
  p = reduceLog(p, ch('N'), lines, 20).pane as LogPane;
  assert.equal(p.search?.cur, 8);
  assert.equal(p.top, 80 - 6);
  assert.equal(p.follow, false);
  const mid = reduceLog(pane({ follow: true, search: { q: 'needle', editing: false, cur: 3 } }), ch('n'), lines, 20).pane as LogPane;
  assert.equal(mid.top, 40 - 6);
  assert.equal(mid.follow, false, 'jumping to a match stops following');
});

test('reduceLog: n without a search or without a match flashes and changes nothing', () => {
  const lines = numbered();
  const none = pane({ top: 4 });
  const a = reduceLog(none, ch('n'), lines, 20);
  assert.equal(a.flash, 'no match');
  assert.equal(a.handled, true);
  assert.deepEqual(a.pane, none);
  const noMatch = pane({ top: 4, search: { q: 'zzz', editing: false, cur: 0 } });
  const b = reduceLog(noMatch, ch('N'), lines, 20);
  assert.equal(b.flash, 'no match');
  assert.deepEqual(b.pane, noMatch);
});

test('reduceLog: f toggles follow and turning it on pins to the bottom', () => {
  const lines = numbered();
  const on = reduceLog(pane({ follow: false, top: 12 }), ch('f'), lines, 20).pane as LogPane;
  assert.equal(on.follow, true);
  assert.equal(on.top, null);
  const off = reduceLog(on, ch('f'), lines, 20).pane as LogPane;
  assert.equal(off.follow, false);
  assert.equal(off.top, null);
});

test('reduceLog: scrolling up turns follow off, scrolling to the bottom re-pins, steps are 1 / view-1 / 3', () => {
  const lines = numbered(); // view 20 -> max top 80
  let p = reduceLog(pane({ follow: true }), { t: 'up' }, lines, 20).pane as LogPane;
  assert.equal(p.follow, false);
  assert.equal(p.top, 79);
  p = reduceLog(p, ch('k'), lines, 20).pane as LogPane;
  assert.equal(p.top, 78);
  p = reduceLog(p, { t: 'pgup' }, lines, 20).pane as LogPane;
  assert.equal(p.top, 59);
  p = reduceLog(p, { t: 'wheel-up' }, lines, 20).pane as LogPane;
  assert.equal(p.top, 56);
  p = reduceLog(p, { t: 'wheel-down' }, lines, 20).pane as LogPane;
  assert.equal(p.top, 59);
  p = reduceLog(p, ch('j'), lines, 20).pane as LogPane;
  assert.equal(p.top, 60);
  p = reduceLog(p, { t: 'pgdn' }, lines, 20).pane as LogPane;
  assert.equal(p.top, 79);
  p = reduceLog(p, { t: 'down' }, lines, 20).pane as LogPane;
  assert.equal(p.top, null, 'reaching the bottom pins it');
  assert.equal(reduceLog(pane({ top: 0 }), { t: 'up' }, lines, 20).pane?.top, 0, 'cannot scroll above the first line');
});

test('reduceLog: scrolling down does not switch follow on or off by itself', () => {
  const lines = numbered();
  const p = reduceLog(pane({ follow: true, top: null }), { t: 'down' }, lines, 20).pane as LogPane;
  assert.equal(p.follow, true);
  assert.equal(p.top, null);
});

test('reduceLog: g jumps to the first line with follow off, G back to the bottom', () => {
  const lines = numbered();
  const g = reduceLog(pane({ follow: true }), ch('g'), lines, 20).pane as LogPane;
  assert.equal(g.top, 0);
  assert.equal(g.follow, false);
  const big = reduceLog(g, ch('G'), lines, 20).pane as LogPane;
  assert.equal(big.top, null);
});

test('reduceLog: a key the pane does not own comes back unhandled and untouched', () => {
  const lines = numbered();
  const p = pane({ top: 5 });
  for (const k of [ch('q'), ch('x'), { t: 'enter' }, { t: 'backspace' }, { t: 'clear' }] as LogKey[]) {
    const r = reduceLog(p, k, lines, 20);
    assert.equal(r.handled, false, JSON.stringify(k));
    assert.equal(r.pane, p);
  }
  assert.equal(reduceLog(p, { t: 'esc' }, lines, 20).pane, null);
});

test('reduceLog: ← and h close the pane like esc (a typed search keeps its h; ← there does nothing)', () => {
  const lines = numbered();
  assert.deepEqual(reduceLog(pane(), { t: 'left' }, lines, 20), { pane: null, handled: true });
  assert.deepEqual(reduceLog(pane(), ch('h'), lines, 20), { pane: null, handled: true });
  const typing = reduceLog(pane(), ch('/'), lines, 20).pane as LogPane;
  assert.equal((reduceLog(typing, ch('h'), lines, 20).pane as LogPane).search!.q, 'h');
  assert.equal((reduceLog(typing, { t: 'left' }, lines, 20).pane as LogPane).search!.editing, true);
});

test('reduceLog: / starts a fresh search and stops following', () => {
  const lines = numbered();
  const r = reduceLog(pane({ follow: true, search: { q: 'old', editing: false, cur: 3 } }), ch('/'), lines, 20).pane as LogPane;
  assert.deepEqual(r.search, { q: '', editing: true, cur: 0 });
  assert.equal(r.follow, false);
});

for (const name of FIXTURES) {
  for (const w of [40, 120]) {
    test('logPaneLines on ' + name + ' at w=' + w + ': exactly h rows, none wider than w, with colours', () => {
      const lines = fixture(name);
      assert.ok(lines.some((l) => l.includes(ESC)), 'the fixture carries colours');
      for (const h of [1, 2, 12, 40]) {
        for (const pn of [pane(), pane({ follow: true }), pane({ top: 3, focus: false }), pane({ search: { q: 'e', editing: true, cur: 0 } }), pane({ search: { q: 'e', editing: false, cur: 1 } })]) {
          const out = logPaneLines(pn, data(lines, { truncated: true }), w, h, 13_000, colour, { running: true });
          assert.equal(out.length, h);
          out.forEach((row, i) => assert.ok(visibleWidth(row) <= w, 'row ' + i + ' is ' + visibleWidth(row) + ' wide: ' + JSON.stringify(row)));
        }
      }
    });
  }
}

test('logPaneLines: colon SGR in a log line cannot overflow the row', () => {
  const lines = [ESC + '[38:5:208m' + 'x'.repeat(200) + ESC + '[0m'];
  const out = logPaneLines(pane(), data(lines), 40, 3, 5000, colour, { running: false });
  out.forEach((row) => assert.ok(visibleWidth(row) <= 40));
  assert.ok(out[1].includes(ESC + '[38;5;208m'), 'normalised on the way out');
});

test('logPaneLines: rows are padded to exactly w when there is room', () => {
  const out = logPaneLines(pane(), data(['short']), 50, 5, 5000, plain, { running: false });
  assert.equal(out.length, 5);
  out.forEach((row) => assert.equal(visibleWidth(row), 50));
});

test('logPaneLines: the gutter holds right-aligned 1-based line numbers sized for the last line', () => {
  const lines = numbered(120);
  const out = logPaneLines(pane({ top: 0 }), data(lines), 60, 6, 5000, plain, { running: false });
  assert.match(out[1], /^ {2}1 line 0 Needle seven/);
  assert.match(out[2], /^ {2}2 line 1/);
  assert.match(out[5], /^ {2}5 line 4/);
  const bottom = logPaneLines(pane(), data(lines), 60, 4, 5000, plain, { running: false });
  assert.match(bottom[1], /^118 line 117/);
  assert.match(bottom[3], /^120 line 119/);
  const small = logPaneLines(pane(), data(numbered(9)), 60, 4, 5000, plain, { running: false });
  assert.match(small[1], /^7 line 6/);
});

test('logPaneLines: follow shows the bottom whatever top says', () => {
  const lines = numbered(50);
  const out = logPaneLines(pane({ follow: true, top: 0 }), data(lines), 60, 5, 5000, plain, { running: true });
  assert.match(out[4], /^50 line 49/);
});

test('logPaneLines: matching lines get a yellow gutter, the current match a reverse one', () => {
  const lines = numbered(30);
  const p = pane({ top: 0, search: { q: 'needle', editing: false, cur: 1 } });
  const out = logPaneLines(p, data(lines), 60, 14, 5000, colour, { running: false });
  assert.ok(out[1].startsWith(ESC + '[33m'), 'line 1 (index 0) is a match');
  assert.ok(out[11].startsWith(ESC + '[7;33m'), 'index 10 is the current match: ' + JSON.stringify(out[11]));
  assert.ok(out[2].startsWith(ESC + '[90m'), 'a line that does not match keeps the dim gutter');
  assert.ok(!out[1].startsWith(ESC + '[7;33m'));
});

test('logPaneLines: while editing the last row is the prompt and the window shrinks by one', () => {
  const lines = numbered(50);
  const p = pane({ search: { q: 'ab', editing: true, cur: 0 } });
  const out = logPaneLines(p, data(lines), 60, 6, 5000, plain, { running: false });
  assert.equal(out.length, 6);
  assert.ok(out[5].startsWith('/ab▏'), JSON.stringify(out[5]));
  assert.match(out[4], /^50 line 49/, 'the newest line stays visible above the prompt');
  const painted = logPaneLines(p, data(lines), 60, 6, 5000, colour, { running: false });
  assert.ok(painted[5].startsWith(ESC + '[36m/'));
  const notEditing = logPaneLines(pane({ search: { q: 'ab', editing: false, cur: 0 } }), data(lines), 60, 6, 5000, plain, { running: false });
  assert.ok(!notEditing[5].includes('▏'));
});

test('logPaneLines: title status texts', () => {
  const lines = numbered(10);
  const title = (pn: LogPane, d: LogData, w = 100, running = true) => logPaneLines(pn, d, w, 3, 13_000, plain, { running })[0];
  assert.ok(title(pane(), data(lines, { fetchedAt: 1000 })).startsWith('─ log test:e2e 3/6 · fetched 12s ago'));
  assert.ok(title(pane({ follow: true }), data(lines)).startsWith('─ log test:e2e 3/6 · following · ' + LOG_FOLLOW_MS / 1000 + 's'));
  assert.ok(title(pane(), data(lines, { truncated: true })).includes(' · last 10 lines'));
  assert.ok(!title(pane(), data(lines)).includes('last'));
  assert.ok(title(pane(), data([], { fetchedAt: null, loading: true })).includes('reading…'));
  assert.ok(title(pane(), data([], { error: 'HTTP 403' })).includes('HTTP 403'));
  assert.ok(title(pane({ follow: true }), data(lines, { fetchedAt: 1000 }), 100, false).includes('fetched 12s ago'), 'a finished job is not "following"');
  assert.ok(title(pane(), data(lines, { fetchedAt: 13_000 - 5 * 60_000 })).includes('fetched 5m ago'));
});

test('logPaneLines: the error is red inside the bar, the bar is cyan with focus and grey without', () => {
  const err = logPaneLines(pane(), data([], { error: 'boom' }), 80, 2, 5000, colour, { running: false })[0];
  assert.ok(err.includes(ESC + '[31mboom'));
  assert.ok(err.startsWith(ESC + '[36m─ log'));
  assert.ok(logPaneLines(pane({ focus: false }), data(['x']), 80, 2, 5000, colour, { running: false })[0].startsWith(ESC + '[90m─ log'));
});

test('logPaneLines: title shows the search position, or no match', () => {
  const lines = numbered(100);
  const t = (q: string, cur: number) => logPaneLines(pane({ search: { q, editing: false, cur } }), data(lines), 100, 3, 5000, plain, { running: false })[0];
  assert.ok(t('needle', 2).includes(' · /needle 3/10'));
  assert.ok(t('zzz', 0).includes(' · /zzz no match'));
  assert.doesNotMatch(logPaneLines(pane(), data(lines), 100, 3, 5000, plain, { running: false })[0], /· \/\S/);
});

test('logPaneLines: the hint is right-aligned when it fits and dropped when it does not', () => {
  const wide = logPaneLines(pane(), data(['x']), 100, 2, 5000, plain, { running: false })[0];
  assert.ok(wide.endsWith('f follow · / search · ←/esc close'));
  assert.ok(logPaneLines(pane({ focus: false }), data(['x']), 100, 2, 5000, plain, { running: false })[0].endsWith('v keys · esc close'), 'without the keys the hint says how to get them');
  assert.equal(visibleWidth(wide), 100);
  const narrow = logPaneLines(pane(), data(['x']), 40, 2, 5000, plain, { running: false })[0];
  assert.ok(!narrow.includes('esc close'));
  assert.ok(visibleWidth(narrow) <= 40);
});

test('logPaneLines: empty and loading placeholders', () => {
  const empty = logPaneLines(pane(), data([]), 40, 4, 5000, plain, { running: false });
  assert.ok(empty[1].startsWith('(empty log)'));
  const loading = logPaneLines(pane(), data([], { loading: true, fetchedAt: null }), 40, 4, 5000, plain, { running: false });
  assert.ok(loading[1].startsWith('reading the log…'));
  const failed = logPaneLines(pane(), data([], { error: 'nope' }), 40, 4, 5000, plain, { running: false });
  assert.ok(!failed.join('\n').includes('(empty log)'));
  assert.equal(empty.length, 4);
});

test('logPaneLines: a job that has not started says "waiting for log…" (a 404 or an empty read is not a failure); once there are lines they show', () => {
  const waiting = { running: false, waiting: true };
  for (const d of [data([]), data([], { error: 'log read failed (HTTP 404)' }), data([], { loading: true, fetchedAt: null })]) {
    const out = logPaneLines(pane(), d, 80, 4, 5000, plain, waiting);
    assert.match(out[0], /waiting for log…/);
    assert.ok(out[1].startsWith('waiting for log…'));
    assert.doesNotMatch(out.join('\n'), /HTTP 404|reading|empty log/);
  }
  assert.doesNotMatch(logPaneLines(pane(), data(['started']), 80, 4, 5000, plain, waiting).join('\n'), /waiting for log/);
  assert.match(logPaneLines(pane(), data([], { error: 'log read failed (HTTP 404)' }), 80, 4, 5000, plain, { running: false })[0], /HTTP 404/, 'a started job keeps its error');
});

test('reduceLog: typing scrolls to a first match that is off screen, wrapping to the top when none is below', () => {
  const lines = numbered().map((l, i) => (i === 12 ? l + ' uniq' : l));
  const p = typed(reduceLog(pane(), ch('/'), lines, 20).pane as LogPane, lines, 20, 'uniq');
  assert.equal(p.search?.cur, 0);
  assert.equal(p.top, logTop(100, 19, 12 - Math.floor(19 / 3)));
  const shown = logTop(100, 19, p.top);
  assert.ok(12 >= shown && 12 < shown + 19);
});

test('logPaneLines: tabs become spaces and a coloured line that fits still ends on a reset', () => {
  const out = logPaneLines(pane(), data(['a\tb', ESC + '[31mred']), 40, 4, 5000, plain, { running: false });
  assert.ok(!out.join('').includes('\t'));
  assert.ok(out[1].startsWith('1 a    b'));
  assert.ok(out[2].includes(ESC + '[31mred' + ESC + '[0m'));
});
