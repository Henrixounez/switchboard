import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Canvas, depthOf } from '../src/ui/canvas.ts';
import { CORD, INK, cordOf } from '../src/ui/theme.ts';
import { visibleWidth } from '../src/dash/text.ts';

test('canvas: every line is exactly as wide as the canvas, with emoji, joined emoji and accents, and drawing outside is cut', () => {
  const c = new Canvas(12, 3);
  c.text(0, 0, '🧪 é ⚔️ ok');
  c.text(9, 1, '👷‍♀️👷‍♀️👷‍♀️');
  c.text(-3, 2, 'abcdef');
  c.text(0, 9, 'nowhere');
  c.right(40, 2, 'gone');
  for (const l of c.lines()) assert.equal(visibleWidth(l), 12, JSON.stringify(l));
  assert.equal(c.plain()[2], 'def');
  assert.equal(c.plain()[0], '🧪 é ⚔️ ok');
});

test('canvas: writing over half of a wide character leaves no half behind', () => {
  for (const x of [2, 3]) {
    const c = new Canvas(6, 1);
    c.text(2, 0, '🧪');
    c.text(x, 0, 'x');
    assert.equal(visibleWidth(c.lines()[0]), 6);
    assert.equal(c.plain()[0].trim(), 'x');
  }
});

test('canvas: text keeps the background it lands on; max cuts with an ellipsis; right ends before its column', () => {
  const c = new Canvas(10, 1);
  c.fill(0, 0, 10, 1, CORD.sun);
  c.text(0, 0, 'abcdefgh', INK.dark, { max: 4 });
  c.right(10, 0, 'z');
  assert.equal(c.plain()[0], 'abc…     z');
  assert.ok(c.lines()[0].includes('48;2;255;207;86'));
  assert.ok(!c.lines('16')[0].includes(';2;'), 'no 24-bit code when the terminal has 16 colours');
});

test('canvas: a line with colour codes keeps its text and takes the palette', () => {
  const c = new Canvas(20, 1);
  c.ansi(1, 0, '\x1b[31mred\x1b[0m \x1b[1;38;2;1;2;3mrgb\x1b[0m \x1b[90mdim');
  assert.equal(c.plain()[0], ' red rgb dim');
  assert.ok(c.lines()[0].includes('38;2;255;92;92'));
  assert.ok(c.lines()[0].includes('38;2;1;2;3'));
});

test('theme: a session keeps its colour, and none looks like a failure', () => {
  assert.equal(cordOf(1), cordOf(7));
  for (let n = 0; n < 20; n++) assert.notEqual(cordOf(n), CORD.red);
});

test('canvas: a terminal with 256 colours gets the fixed palette, and the three surfaces stay apart', () => {
  assert.equal(depthOf({ COLORTERM: 'truecolor', TERM: 'xterm-256color' }), 'true');
  assert.equal(depthOf({ TERM: 'xterm-256color' }), '256');
  assert.equal(depthOf({ TERM: 'xterm' }), '16');
  const code = (bg: string, fg: string): string => {
    const c = new Canvas(1, 1, bg);
    c.text(0, 0, 'x', fg);
    return c.lines('256')[0];
  };
  assert.ok(code(INK.bg, CORD.sun).includes('38;5;221;48;5;234m'));
  assert.ok(code(INK.up, CORD.coral).includes('38;5;209;48;5;235m'));
  assert.ok(code(INK.hi, CORD.lime).includes('38;5;149;48;5;237m'));
});

test('canvas: see-through leaves the ground to the terminal and still paints the raised surfaces', () => {
  const c = new Canvas(2, 1);
  c.text(1, 0, 'x', INK.ink, { bg: INK.up });
  for (const depth of ['true', '256', '16'] as const) {
    const [ground, raised] = c.lines(depth, true)[0].split('\x1b[0;').slice(1);
    assert.ok(!/;(48;|4[0-7]m|10[0-7]m)/.test(ground), depth + ' ' + ground);
    assert.ok(/;(48;|4[0-7]m|10[0-7]m)/.test(raised), depth + ' ' + raised);
  }
});
