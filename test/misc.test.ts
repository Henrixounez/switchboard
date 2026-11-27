import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePs, findAncestor } from '../src/proc.ts';
import { parseTabs, validTty, frontmostOf } from '../src/terminal/terminal-app.ts';
import { parseKeys, reduce, visible, type PickerState } from '../src/picker.ts';
import { formatAge, formatDuration, stateGlyph, formatSummary } from '../src/render.ts';
import { resolveRef } from '../src/focus.ts';
import { transcriptPathGuess } from '../src/paths.ts';

const mk = (n: number, title: string, state = 'working', extra: any = {}): any => ({ id: 'id-' + n, number: n, title, project: 'p', state, unseen: false, reason: null, lastMessage: null, tab: null, ...extra });

test('parseTabs reads tab-separated rows, strips /dev/, keeps tabs inside titles', () => {
  const out = '1401\t1\t/dev/ttys002\ttrue\ttrue\ttrue\t◐ Feat\n666\t2\t/dev/ttys001\ttrue\tfalse\ttrue\ta\tb\n\nbroken\n';
  const tabs = parseTabs(out);
  assert.equal(tabs.length, 2);
  assert.deepEqual(tabs[0], { windowId: 1401, tabIndex: 1, tty: 'ttys002', selected: true, windowFrontmost: true, appFrontmost: true, title: '◐ Feat' });
  assert.equal(tabs[1].title, 'a\tb');
  assert.equal(frontmostOf(tabs), 'ttys002');
  assert.equal(frontmostOf(tabs.map((t) => ({ ...t, appFrontmost: false }))), null);
});

test('only bare tty names reach AppleScript', () => {
  assert.equal(validTty('ttys002'), true);
  assert.equal(validTty('/dev/ttys002'), false);
  assert.equal(validTty('ttys002"; do shell script "x'), false);
});

test('ps parsing and the parent-chain walk find the claude process', () => {
  const rows = parsePs('  100     1 ??\n  200   100 ttys002\n  300   200 ttys002\n  400   300 ttys002\n');
  assert.equal(rows.find((r) => r.pid === 100)!.tty, null);
  assert.equal(findAncestor(rows, 400, (p) => p === 200)!.tty, 'ttys002');
  assert.equal(findAncestor(rows, 400, () => false), null);
  assert.equal(findAncestor(rows, 999, () => true), null);
});

test('transcript path guess matches Claude Code\'s folder naming', () => {
  process.env.SWITCHBOARD_CLAUDE_DIR = '/c';
  assert.equal(transcriptPathGuess('/Users/a/lokki/x/.claude/worktrees/w', 'sid'), '/c/projects/-Users-a-lokki-x--claude-worktrees-w/sid.jsonl');
  delete process.env.SWITCHBOARD_CLAUDE_DIR;
});

test('picker: arrows move and clamp, enter selects, esc cancels', () => {
  const items = [mk(1, 'alpha'), mk(2, 'beta'), mk(3, 'gamma')];
  let st: PickerState = { filter: '', cursor: 0 };
  const step = (k: any) => { const r = reduce(items, st, k); if (r.kind === 'continue') st = r.state; return r; };
  step({ t: 'down' }); step({ t: 'down' }); step({ t: 'down' });
  assert.equal(st.cursor, 2);
  step({ t: 'up' });
  assert.equal(st.cursor, 1);
  const pick = step({ t: 'enter' });
  assert.ok(pick.kind === 'select' && pick.session.id === 'id-2');
  assert.equal(step({ t: 'cancel' }).kind, 'cancel');
});

test('picker: digits jump at once while the filter is empty, then type into the filter', () => {
  const items = [mk(1, 'alpha'), mk(2, 'beta 2024'), mk(3, 'gamma')];
  const jump = reduce(items, { filter: '', cursor: 0 }, { t: 'char', ch: '3' });
  assert.ok(jump.kind === 'select' && jump.session.title === 'gamma');
  const typed = reduce(items, { filter: 'beta ', cursor: 0 }, { t: 'char', ch: '2' });
  assert.ok(typed.kind === 'continue' && typed.state.filter === 'beta 2');
  assert.equal(reduce(items, { filter: '', cursor: 0 }, { t: 'char', ch: '9' }).kind, 'continue');
});

test('picker: type-to-filter narrows rows, resets the cursor, backspace widens', () => {
  const items = [mk(1, 'alpha'), mk(2, 'beta'), mk(3, 'gamma', 'needs-you')];
  assert.deepEqual(visible(items, 'ta').map((s) => s.title), ['beta']);
  assert.deepEqual(visible(items, 'needs-you').map((s) => s.title), ['gamma']);
  assert.deepEqual(visible(items, 'a  m').map((s) => s.title), ['gamma']);
  const r = reduce(items, { filter: 'be', cursor: 1 }, { t: 'backspace' });
  assert.ok(r.kind === 'continue' && r.state.filter === 'b' && r.state.cursor === 0);
  const sel = reduce(items, { filter: 'gam', cursor: 0 }, { t: 'enter' });
  assert.ok(sel.kind === 'select' && sel.session.title === 'gamma');
  assert.equal(reduce(items, { filter: 'zzz', cursor: 0 }, { t: 'enter' }).kind, 'continue');
});

test('picker key parsing: arrows, enter, backspace, ctrl-c, lone escape, unknown CSI skipped', () => {
  assert.deepEqual(parseKeys('\x1b[A\x1b[B'), [{ t: 'up' }, { t: 'down' }]);
  assert.deepEqual(parseKeys('a1\r\x7f\x03'), [{ t: 'char', ch: 'a' }, { t: 'char', ch: '1' }, { t: 'enter' }, { t: 'backspace' }, { t: 'cancel' }]);
  assert.deepEqual(parseKeys('\x1b'), [{ t: 'cancel' }]);
  assert.deepEqual(parseKeys('\x1b[3~x'), [{ t: 'char', ch: 'x' }]);
});

test('resolveRef: number, exact id and unique prefix', () => {
  const s = [mk(1, 'a'), mk(2, 'b')];
  assert.equal(resolveRef('2', s)!.id, 'id-2');
  assert.equal(resolveRef('id-1', s)!.id, 'id-1');
  assert.equal(resolveRef('id-', s), null);
  assert.equal(resolveRef('7', s), null);
});

test('render helpers', () => {
  assert.equal(formatAge(45_000), '45s');
  assert.equal(formatAge(4 * 60_000), '4m');
  assert.equal(formatAge(133 * 60_000), '2h', 'an hour or more: whole hours, no minutes');
  assert.equal(formatAge(22 * 3600_000 + 11 * 60_000), '22h');
  assert.equal(formatAge(24 * 3600_000 - 1), '23h');
  assert.equal(formatAge(24 * 3600_000), '1d');
  assert.equal(formatAge(50 * 3600_000), '2d');
  assert.equal(formatDuration(30_000), '0m');
  assert.equal(formatDuration(133 * 60_000), '2h13', 'totals keep their minutes');
  assert.equal(formatDuration(30 * 3600_000), '30h00', 'and never turn into days');
  assert.equal(stateGlyph({ state: 'done', unseen: true }), '✅');
  assert.equal(stateGlyph({ state: 'done', unseen: false }), '✓');
  assert.equal(formatSummary([mk(1, 'a', 'needs-you'), mk(2, 'b')]), '✋ 1 need you · ● 1 working');
  assert.equal(formatSummary([]), 'nothing needs you');
});
