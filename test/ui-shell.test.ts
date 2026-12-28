// The shell around the five views, on stand-in views: which key goes where, what each answer does, what is always on screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseKeys, type Action, type Key } from '../src/dash/keys.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { stripSgr } from '../src/dash/text.ts';
import { Canvas } from '../src/ui/canvas.ts';
import { resetNote } from '../src/ui/runner.ts';
import { commitDigits, initShell, PLACES, shellDraw, shellKey, shellMouse, type Bar, type Env, type ShellState, type Views } from '../src/ui/shell.ts';
import { VIEWS, type Act, type View, type ViewId } from '../src/ui/view.ts';

interface S { got: string[]; opened: string | null; typing: boolean }
let answer: Act | null = null;
const stub = (id: ViewId): View<string, S> => ({
  id, title: id[0].toUpperCase() + id.slice(1),
  init: () => ({ got: [], opened: null, typing: false }),
  model: () => id,
  draw: (m, s, w, h) => { const cv = new Canvas(w, h); cv.text(0, 0, m + ' body ' + (s.opened ?? '')); return { cv, state: s, hits: [{ x: 0, y: 0, w: 10, h: 1, id: 'row' }], hints: s.typing ? [] : [['enter', 'go'], ['x', 'a'.repeat(200)]] }; },
  key: (_m, s, k) => ({ state: { ...s, got: [...s.got, k.t === 'char' ? k.ch : k.t] }, act: answer }),
  typing: (s) => s.typing,
  click: (_m, s, hit) => ({ state: { ...s, opened: 'clicked ' + hit } }),
  open: (_m, s, what) => ({ ...s, opened: what }),
  commands: () => [{ cmd: 'pin', label: 'Pin in ' + id, act: { t: 'do', action: { t: 'pin', id } } }],
});
const views = Object.fromEntries(VIEWS.map((v) => [v, stub(v)])) as unknown as Views;
const models = Object.fromEntries(VIEWS.map((v) => [v, v])) as Record<ViewId, unknown>;
const env: Env = { calls: [{ view: 'board', id: 's1' }, { view: 'ship', id: 'mr:a!1' }], numbers: new Map([[1, 's1'], [2, 's2'], [12, 's12']]), extra: [] };
const bar: Bar = { clock: '15:27', awake: '1h 40m', five: { pct: 82, note: 'back 17:10' }, week: { pct: 34, note: 'resets Mon' }, message: null, toast: null };
const pin: NonNullable<Action> = { t: 'pin', id: 'z' };

function press(st: ShellState, keys: string): { st: ShellState; actions: Array<NonNullable<Action>>; flash?: string; quit?: boolean } {
  let r: ReturnType<typeof press> = { st, actions: [] };
  for (const k of parseKeys(keys)) {
    const n = shellKey(views, models, r.st, k, env);
    r = { ...n, actions: [...r.actions, ...n.actions] };
  }
  return r;
}
const body = (st: ShellState, v: ViewId): S => st.states[v] as S;
const screen = (st: ShellState, w = 140, h = 42, b: Bar = bar) => shellDraw(views, models, st, b, env, w, h).lines.map(stripSgr);

test('usage and keep awake are on every view; a reset time shows once the limit is near; narrow screens keep the figures', () => {
  for (const v of VIEWS) {
    const top = screen({ ...initShell(views), view: v })[0];
    for (const s of ['awake 1h 40m', '5h 82% back 17:10', 'week 34%', '15:27']) assert.ok(top.includes(s), v + ': ' + s);
    assert.ok(!top.includes('resets Mon'), top);
  }
  const narrow = screen(initShell(views), 100, 30)[0];
  for (const s of ['1h 40m', '82%', '34%', '15:27', 'Desk']) assert.ok(narrow.includes(s), s);
  const off = screen(initShell(views), 140, 42, { ...bar, awake: null, five: null })[0];
  assert.ok(off.includes('5h not known') && !off.includes('awake'), off);
});

test('every line fills the screen exactly, at any size and under any overlay', () => {
  const long = 'x'.repeat(300) + ' éà 🧪 '.repeat(20);
  const overs: Array<ShellState['over']> = [null, { t: 'confirm', text: long, action: pin }, { t: 'ask', label: long, buf: long, secret: false, then: () => null }, { t: 'pick', title: 'Pick', options: Array.from({ length: 60 }, (_, i) => ({ label: i + long, note: long, act: { t: 'flash', text: '' } })), at: 59, off: 0 }, { t: 'find', st: { q: '', at: 0, off: 0 } }];
  for (const [w, h] of [[30, 8], [70, 16], [100, 30], [140, 42], [220, 70]]) for (const over of overs) {
    const f = shellDraw(views, models, { ...initShell(views), over }, { ...bar, message: over ? null : long }, env, w, h);
    assert.equal(f.lines.length, h);
    for (const l of f.lines) assert.equal(visibleWidth(l), w);
  }
});

test('keys: tab walks the views, space the calls in turn, everything else reaches the view shown', () => {
  let st = initShell(views);
  assert.equal(press(st, '\t').st.view, 'ship');
  assert.equal(press(st, '\x1b[Z').st.view, 'desk');
  st = press(st, ' ').st;
  assert.deepEqual([st.view, body(st, 'board').opened], ['board', 's1']);
  st = press(st, ' ').st;
  assert.deepEqual([st.view, body(st, 'ship').opened], ['ship', 'mr:a!1']);
  assert.equal(press(st, ' ').st.view, 'board', 'and round again');
  assert.equal(shellKey(views, models, st, { t: 'char', ch: ' ' }, { ...env, calls: [] }).flash, 'nothing waits for you');
  assert.deepEqual(body(press(initShell(views), 'ax\x1b[A\r').st, 'board').got, ['a', 'x', 'up', 'enter']);
  assert.equal(press(initShell(views), 'q').quit, true, 'q leaves at once');
});

test('keys: while the view is being typed in, it gets every key but ctrl+c', () => {
  const st = initShell(views);
  st.states.board = { got: [], opened: null, typing: true };
  const r = press(st, 'q 1?\t\x0b');
  assert.deepEqual(body(r.st, 'board').got, ['q', ' ', '1', '?', 'tab', 'find']);
  assert.equal(r.quit ?? false, false);
  assert.equal(press(st, '\x03').quit, true);
});

test('g goes to any page, its menu says which letter; backspace goes back where the user was, as it was', () => {
  const menu = press(initShell(views), 'g').st;
  const shown = screen(menu, 70, 16 + 8).join('\n');
  for (const p of PLACES) assert.ok(shown.includes(p.key + '    ' + p.label), p.label + '\n' + shown);
  assert.equal(new Set(PLACES.map((p) => p.key)).size, PLACES.length);
  let st = press(initShell(views), 'x').st;
  st = press(st, 'gu').st;
  assert.deepEqual([st.view, body(st, 'desk').opened, st.over], ['desk', 'usage', null]);
  st = press(st, 'ga').st;
  assert.equal(body(st, 'desk').opened, 'keep');
  st = press(st, '\x7f').st;
  assert.equal(body(st, 'desk').opened, 'usage', 'also between two tools of one page');
  st = press(st, 'gs').st;
  st = press(st, '\x7f').st;
  assert.deepEqual([st.view, body(st, 'desk').opened], ['desk', 'usage']);
  st = press(st, '\x7f').st;
  assert.deepEqual([st.view, body(st, 'board').got], ['board', ['x']]);
  assert.deepEqual(body(press(st, '\x7f').st, 'board').got, ['x', 'backspace'], 'nowhere to go back to: the view gets the key');
  assert.equal(press(initShell(views), 'gz').st.over, null, 'any other key closes the menu');
});

test('digits: a session is reached by its number; 1 waits while 12 is possible', () => {
  assert.deepEqual(press(initShell(views), '2').actions, [{ t: 'focus', id: 's2' }]);
  assert.deepEqual(press(initShell(views), '12').actions, [{ t: 'focus', id: 's12' }]);
  const one = press(initShell(views), '1');
  assert.deepEqual(one.actions, []);
  assert.deepEqual(commitDigits(one.st, env).actions, [{ t: 'focus', id: 's1' }]);
  assert.equal(press(initShell(views), '7').flash, 'no session 7');
  // the same keys without shift on a French keyboard
  assert.deepEqual(press(initShell(views), 'é').actions, [{ t: 'focus', id: 's2' }]);
  assert.deepEqual(press(initShell(views), '&é').actions, [{ t: 'focus', id: 's12' }]);
});

test('a question runs its action on y only; enter, esc and any other key do nothing', () => {
  answer = { t: 'confirm', text: 'Close 4 tabs?', action: pin };
  const st = press(initShell(views), 'x').st;
  answer = null;
  assert.ok(screen(st).some((l) => l.includes('Close 4 tabs?')));
  assert.deepEqual(press(st, 'y').actions, [pin]);
  for (const k of ['\r', '\x1b', 'n', ' ', '1']) {
    const r = press(st, k);
    assert.deepEqual(r.actions, [], JSON.stringify(k));
    assert.equal(r.st.over, null);
  }
});

test('a typed line: sent trimmed on enter, dropped on esc or when empty; a secret is never drawn', () => {
  answer = { t: 'ask', label: 'Token', secret: true, then: (text) => ({ t: 'do', action: { t: 'slack', op: 'token', token: text } }) };
  const st = press(initShell(views), 'x').st;
  answer = null;
  const typed = press(st, ' q1?ab\x7f ').st;
  assert.ok(!screen(typed).join('\n').includes('q1?a'), 'the secret is not on screen');
  assert.deepEqual(press(typed, '\r').actions, [{ t: 'slack', op: 'token', token: 'q1?a' }]);
  assert.deepEqual(press(typed, '\x1b\r').actions, []);
  assert.deepEqual(press(st, '\r').actions, []);
  answer = { t: 'ask', label: 'Filter', value: 'old', empty: true, then: (text) => ({ t: 'go', view: 'ship', open: 'f:' + text }) };
  const filter = press(initShell(views), 'x').st;
  answer = null;
  assert.equal(body(press(filter, '\x15\r').st, 'ship').opened, 'f:', 'an emptied filter is an answer');
});

test('ctrl+k and ? find a command of any view and run it', () => {
  for (const open of ['\x0b', '?']) assert.deepEqual(press(initShell(views), open + 'pin in insi\r').actions, [{ t: 'pin', id: 'insights' }]);
});

test('ctrl+k: the name of a page finds the page, in English and in French', () => {
  const to = (q: string): string => { const st = press(initShell(views), '\x0b' + q + '\r').st; return st.view + ' ' + (body(st, st.view).opened ?? ''); };
  for (const [q, want] of [['ship', 'ship '], ['quota', 'desk usage'], ['reglages', 'desk settings'], ['ne pas dormir', 'desk keep'], ["don't sleep", 'desk keep'], ['statut', 'desk slack'], ['journee', 'day ']]) assert.equal(to(q), want, q);
});

test('the finder starts with the commands of the view on screen', () => {
  const lines = screen(press({ ...initShell(views), view: 'day' }, '\x0b').st);
  const here = lines.findIndex((l) => /\bHere\b/.test(l));
  assert.ok(here > 0 && lines[here + 1].includes('Pin in day'), lines.join('\n'));
});

test('mouse: a tab switches the view, a row reaches the view with its own id, the notification opens', () => {
  const st = initShell(views);
  const b = { ...bar, toast: { text: '!226 failed', action: pin } };
  const f = shellDraw(views, models, st, b, env, 140, 42);
  const at = (id: string): Extract<Key, { t: 'mouse' }> => { const h = f.hits.find((x) => x.id === id)!; return { t: 'mouse', kind: 'press', x: h.x, y: h.y }; };
  assert.equal(shellMouse(views, models, st, at('view:day'), f.hits, env, b).st.view, 'day');
  assert.equal(body(shellMouse(views, models, st, at('body:row'), f.hits, env, b).st, 'board').opened, 'clicked row');
  assert.deepEqual(shellMouse(views, models, st, at('toast'), f.hits, env, b).actions, [pin]);
});

test('reset times: the usage file gives epoch seconds; a time already past is not shown', () => {
  const now = Date.parse('2026-12-28T15:27:00');
  const p = (at: number) => ({ pct: 1, resetsAt: at, ratePerHour: null, hitAt: null, endPct: null, fullAt: null });
  assert.equal(resetNote(p(Date.parse('2026-12-28T17:10:00') / 1000), now), 'back 17:10');
  assert.equal(resetNote(p(Date.parse('2027-01-04T03:00:00') / 1000), now), 'resets Mon');
  assert.equal(resetNote(p(now / 1000 - 60), now), '');
});

test('no command of the classic look was lost: each one is offered by a view', async () => {
  const src = readFileSync(new URL('../src/dash/keys.ts', import.meta.url), 'utf8');
  const type = /export type Cmd =([\s\S]*?);/.exec(src)![1];
  const cmds = [...type.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(cmds.length >= 49);
  const code = ['board', 'line', 'ship', 'mr', 'day', 'insights', 'desk'].map((f) => readFileSync(new URL('../src/ui/views/' + f + '.ts', import.meta.url), 'utf8')).join('\n');
  assert.deepEqual(cmds.filter((c) => !code.includes("'" + c + "'")), []);
});
