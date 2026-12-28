import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawFinder, finderClick, finderItems, finderKey, openFinder, windowed, type FinderState } from '../src/ui/finder.ts';
import { Canvas } from '../src/ui/canvas.ts';
import { CORD, INK } from '../src/ui/theme.ts';
import { visibleWidth } from '../src/dash/text.ts';
import type { Key } from '../src/dash/keys.ts';
import type { Command } from '../src/ui/view.ts';

const act = (text: string): Command['act'] => ({ t: 'do', action: { t: 'copy', text, label: text } });
const refused = (text: string): Command['act'] => ({ t: 'flash', text });
const cmd = (name: Command['cmd'], label: string, more: Partial<Command> = {}): Command => ({ cmd: name, label, act: act(label), ...more });

const COMMANDS: Command[] = [
  cmd('open', 'Insights: cost per day', { act: { t: 'go', view: 'insights' } }),
  cmd('copy-recap', "Copy today's cost"),
  cmd('caffeinate', 'Keep the Mac awake for 2 hours'),
  cmd('slackstatus', 'Set my Slack status', { key: 'Y', act: { t: 'go', view: 'desk', open: 'slack' } }),
  cmd('services', 'Start or stop dev services', { key: 'S' }),
  cmd('rename', 'Renommer la ligne « Été à la caisse »'),
  cmd('settings', 'All settings', { key: ',' }),
];

const labels = (q: string): string[] => finderItems(COMMANDS, q).map((c) => c.label);
const under = (w: number, h: number): Canvas => {
  const cv = new Canvas(w, h);
  cv.text(0, 0, 'screen underneath', INK.ink);
  return cv;
};

test('finder: an empty query lists everything, grouped', () => {
  assert.equal(labels('').length, COMMANDS.length);
  const out = drawFinder(under(140, 42), COMMANDS, openFinder()).cv.plain().join('\n');
  for (const word of ['screen underneath', 'Open', 'Do', 'Always close by', 'esc closes']) assert.ok(out.includes(word), word + '\n' + out);
  assert.ok(out.indexOf('Insights: cost per day') < out.indexOf("Copy today's cost") && out.indexOf("Copy today's cost") < out.indexOf('Always close by'), out);
});

test('finder: word starts come first, then letters in order, accents and case aside', () => {
  assert.deepEqual(labels('cost').slice(0, 2), ['Insights: cost per day', "Copy today's cost"]);
  assert.equal(labels('da')[0], 'Insights: cost per day', 'a word starting with it beats letters inside one');
  assert.deepEqual(labels('st').slice(0, 2), ['Start or stop dev services', 'Set my Slack status'], 'the label starting with it comes first');
  assert.equal(labels('kma')[0], 'Keep the Mac awake for 2 hours', 'first letters of words');
  assert.equal(labels('ETE caisse')[0], 'Renommer la ligne « Été à la caisse »');
  assert.deepEqual(labels('slk'), [], 'scattered letters are no match: a wrong command is worse than none');
  assert.equal(labels('statut')[0], 'Set my Slack status', 'and in French');
  assert.equal(labels('caffeinate')[0], 'Keep the Mac awake for 2 hours', 'the old command name still finds it');
  assert.deepEqual(labels('zzqx'), []);
  assert.ok(drawFinder(under(100, 30), COMMANDS, { q: 'zzqx', at: 0, off: 0 }).cv.plain().join('\n').includes('Nothing matches "zzqx"'));
});

test('finder: typing narrows, up and down choose, enter returns the act and closes, esc closes', () => {
  let s: FinderState = openFinder();
  const k = (key: Key) => {
    const r = finderKey(COMMANDS, s, key);
    if (r.state) s = r.state;
    return r;
  };
  for (const ch of 'cost') k({ t: 'char', ch });
  assert.equal(s.q, 'cost');
  k({ t: 'down' });
  assert.deepEqual(k({ t: 'enter' }), { state: null, act: act("Copy today's cost") });
  k({ t: 'backspace' });
  assert.equal(s.q, 'cos');
  assert.equal(s.at, 0, 'a new query starts at its best match');
  k({ t: 'up' });
  assert.equal(s.at, 0);
  assert.deepEqual(k({ t: 'esc' }), { state: null });
  s = { q: 'zzqx', at: 0, off: 0 };
  assert.equal(k({ t: 'enter' }).act, undefined, 'nothing to run on an empty result');
});

test('finder: the selection is the yellow row with its direct key, at the three sizes and in a short window it scrolls', () => {
  const many = Array.from({ length: 80 }, (_, i) => cmd('pin', 'Pin line number ' + (i + 1)));
  for (const [w, h] of [[100, 30], [140, 38], [200, 55], [90, 14]]) {
    const d = drawFinder(under(w, h), many, { q: 'pin', at: 60, off: 0 });
    const out = d.cv.plain().join('\n');
    assert.ok(out.includes('▸ Pin line number 61'), w + 'x' + h + '\n' + out);
    assert.ok(/↑ \d+ more/.test(out) && /↓ \d+ more/.test(out), out);
    for (const line of d.cv.lines()) assert.equal(visibleWidth(line), w);
  }
  const d = drawFinder(under(100, 30), COMMANDS, { q: 'slack', at: 0, off: 0 });
  const y = d.cv.plain().findIndex((l) => l.includes('Set my Slack status'));
  assert.ok(/Y *$/.test(d.cv.plain()[y]), d.cv.plain()[y]);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(CORD.sun.slice(i, i + 2), 16));
  assert.ok(d.cv.lines()[y].includes('48;2;' + r + ';' + g + ';' + b));
});

test('finder: a click selects, a click on the selection runs it', () => {
  const s = openFinder();
  const first = finderClick(COMMANDS, s, 'f:2');
  assert.equal(first.state?.at, 2);
  assert.equal(first.act, undefined);
  assert.deepEqual(finderClick(COMMANDS, first.state!, 'f:2'), { state: null, act: finderItems(COMMANDS, '')[2].act });
  assert.deepEqual(finderClick(COMMANDS, s, 'elsewhere'), { state: s });
});

test('finder: with nothing typed the view leads (8 at most), list switches are not "Open", and what cannot run is last and dim', () => {
  const view = Array.from({ length: 10 }, (_, i) => cmd('pin', 'Here line ' + (i + 1)));
  const rest = [
    cmd('show-archived', 'Show archived sessions', { act: { t: 'go', view: 'board' } }),
    cmd('open', 'Open the day', { act: { t: 'go', view: 'day' } }),
    cmd('retry-job', 'Retry the failed job', { act: refused('nothing failed') }),
    cmd('settings', 'All settings'),
  ];
  const all = [...view, ...rest];
  const items = finderItems(all, '', view.length).map((c) => c.label);
  assert.equal(items.length, all.length);
  assert.deepEqual(items.slice(0, 8), view.slice(0, 8).map((c) => c.label));
  assert.deepEqual(items.slice(8), ['Open the day', 'Here line 9', 'Here line 10', 'Show archived sessions', 'All settings', 'Retry the failed job']);
  const d = drawFinder(under(140, 42), all, openFinder(), view.length);
  const lines = d.cv.plain();
  assert.ok(lines.findIndex((l) => l.includes('Here')) < lines.findIndex((l) => l.includes('Here line 1')));
  const y = lines.findIndex((l) => l.includes('Retry the failed job'));
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(INK.dim.slice(i, i + 2), 16));
  assert.ok(d.cv.lines()[y].includes('38;2;' + r + ';' + g + ';' + b));
  assert.equal(finderItems([cmd('pin', 'Pin it', { act: refused('no line') }), cmd('rename', 'Round pin')], 'pin')[0].label, 'Round pin', 'a match that can run comes before one that cannot');
  // the key and the click read the same list as the drawing
  assert.deepEqual(finderKey(all, openFinder(), { t: 'enter' }, view.length).act, view[0].act);
  assert.deepEqual(finderKey(all, { q: '', at: 8, off: 0 }, { t: 'enter' }, view.length).act, rest[1].act);
  assert.deepEqual(finderClick(all, { q: '', at: 8, off: 0 }, 'f:8', view.length).act, rest[1].act);
  assert.deepEqual(finderClick(all, openFinder(), 'panel', view.length), { state: openFinder() });
});

test('finder: the words people use find the command (awake, coffee, caffeinate, usage, limit, weekly, logs)', () => {
  const list = [
    cmd('caffeinate', 'Keep the Mac on for 2 hours'),
    cmd('settings', 'Claude usage: 5-hour and weekly limits'),
    cmd('services', 'Start or stop dev services'),
    cmd('log', 'Job log'),
    cmd('slackstatus', 'Set my Slack status'),
  ];
  const found = (q: string): string[] => finderItems(list, q).map((c) => c.label);
  for (const q of ['awake', 'coffee', 'caffeinate']) assert.equal(found(q)[0], 'Keep the Mac on for 2 hours', q);
  for (const q of ['usage', 'limit', 'weekly']) assert.equal(found(q)[0], 'Claude usage: 5-hour and weekly limits', q);
  assert.deepEqual(found('logs').slice(0, 2), ['Start or stop dev services', 'Job log']);
});

test('finder: one thing among many is listed only once something is typed', () => {
  const list = [cmd('open', '!357 Shared design', { quiet: true, words: 'merge request' }), cmd('settings', 'All settings')];
  assert.deepEqual(finderItems(list, '', 2).map((c) => c.label), ['All settings']);
  for (const q of ['357', '!357', 'design', 'merge']) assert.equal(finderItems(list, q, 2)[0]?.label, '!357 Shared design', q);
  assert.ok(!drawFinder(under(100, 30), list, openFinder(), 2).cv.plain().join('\n').includes('357'));
});

test('windowed: the selection stays in sight, the offset holds, the counts add up', () => {
  for (let n = 3; n < 12; n++) {
    let off = 0;
    for (const sel of [0, 5, 19, 12, 1, 18, 0]) {
      const win = windowed(20, sel, off, n);
      off = win.from;
      assert.ok(sel >= win.from && sel < win.to, 'n=' + n + ' sel=' + sel + ' ' + JSON.stringify(win));
      assert.equal(win.above + (win.to - win.from) + win.below, 20);
      assert.ok(win.to - win.from + (win.above ? 1 : 0) + (win.below ? 1 : 0) <= n, JSON.stringify(win));
    }
  }
  assert.deepEqual(windowed(3, 2, 7, 5), { from: 0, to: 3, above: 0, below: 0 });
});
