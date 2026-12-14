import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CELEBRATION_MS, celebrationActive, celebrationFor, paintAt, paintCelebration, type Celebration } from '../src/dash/celebrate.ts';
import { dashSettings, DASH_DEFAULTS } from '../src/dash/settings.ts';
import { renderMenubar, justMerged, slackMenu, type MenubarOptions } from '../src/menubar.ts';
import { suggest, dayKey } from '../src/slack/packs.ts';
import { updateSlackState } from '../src/slack/state.ts';
import { resolveConfig } from '../src/config.ts';
import { stripSgr, strWidth, visibleWidth } from '../src/dash/text.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const T = 1_700_000_000_000;
const conf = (kind: 'confetti' | 'train', seed = 'abc'): Celebration => ({ kind, start: T, seed });

/** A screen: a coloured header, plain rows, a row with wide emoji, a row of dim text. */
function screen(cols: number, rows: number): string[] {
  const out: string[] = [];
  for (let y = 0; y < rows; y++) {
    if (y === 0) out.push('\x1b[1m switchboard\x1b[0m' + ' '.repeat(cols - 12));
    else if (y === 3) out.push(' 🚀 launch ✅ done 🎉 party ' + '·'.repeat(cols - 29));
    else if (y === 5) out.push('\x1b[90m' + 'dim text '.repeat(Math.floor(cols / 9)) + '\x1b[0m');
    else out.push(' row ' + y + ' ' + 'x'.repeat(Math.max(0, cols - 8)));
  }
  return out;
}

test('celebrationFor: merged and a production release are confetti, a car joining the train is the train, the rest nothing', () => {
  assert.equal(celebrationFor('merged'), 'confetti');
  assert.equal(celebrationFor('release-production'), 'confetti');
  assert.equal(celebrationFor('train-joined'), 'train');
  for (const k of ['needs-you', 'done', 'failed', 'train-dropped', 'train-jam', 'release-staging', 'ci-failed', '']) assert.equal(celebrationFor(k), null, k);
});

test('celebrationActive: from its start until its duration is over', () => {
  const c = conf('confetti');
  assert.equal(celebrationActive(null, T), false);
  assert.equal(celebrationActive(c, T - 1), false);
  assert.equal(celebrationActive(c, T), true);
  assert.equal(celebrationActive(c, T + CELEBRATION_MS.confetti - 1), true);
  assert.equal(celebrationActive(c, T + CELEBRATION_MS.confetti), false);
});

test('paintAt: the colours of the line come back right after the glyph, a half-covered wide emoji becomes a space', () => {
  const red = '\x1b[31mAAAAAAAAAA\x1b[0m';
  const p = paintAt(red, 4, '*', 1, '\x1b[33m');
  assert.equal(stripSgr(p), 'AAAA*AAAAA');
  assert.ok(p.includes('\x1b[0m\x1b[31mAAAAA'), 'the red is back for the rest of the row');
  assert.ok(p.startsWith('\x1b[31mAAAA'));
  // a wide emoji under the glyph: both halves must not be left dangling
  const wide = paintAt('ab🚀cd', 3, '*', 1, '');
  assert.equal(stripSgr(wide), 'ab *cd');
  assert.equal(strWidth(stripSgr(wide)), strWidth('ab🚀cd'));
  const wide2 = paintAt('ab🚀cd', 2, '*', 1, '');
  assert.equal(stripSgr(wide2), 'ab* cd');
  // a wide glyph painted over two narrow cells and over half of another wide one
  assert.equal(strWidth(stripSgr(paintAt('🚀🚀🚀', 1, '🚂', 2, ''))), 6);
  assert.equal(stripSgr(paintAt('🚀🚀🚀', 1, '🚂', 2, '')), ' 🚂 🚀');
  // off the end: unchanged
  assert.equal(paintAt('abc', 3, '*', 1, ''), 'abc');
  assert.equal(paintAt('abc', -1, '*', 1, ''), 'abc');
  // the trailing reset of a coloured row survives
  assert.ok(paintAt('\x1b[32mgreen\x1b[0m', 0, '*', 1, '').endsWith('\x1b[0m'));
});

test('paintCelebration: nothing before the start or after the end, the same frame back', () => {
  const lines = screen(80, 20);
  assert.equal(paintCelebration(lines, conf('confetti'), T - 1, 80), lines);
  assert.equal(paintCelebration(lines, conf('train'), T + CELEBRATION_MS.train, 80), lines);
  assert.equal(paintCelebration(lines.slice(0, 3), conf('confetti'), T + 500, 80).length, 3, 'a tiny screen is left alone');
});

test('paintCelebration: every row keeps its width and the screen height, over many times, sizes and both kinds', () => {
  for (const kind of ['confetti', 'train'] as const) {
    for (const [cols, rows] of [[40, 8], [80, 24], [120, 40], [200, 12]] as const) {
      const lines = screen(cols, rows);
      for (let ms = 0; ms < CELEBRATION_MS[kind]; ms += 97) {
        const out = paintCelebration(lines, conf(kind, 's' + ms), T + ms, cols);
        assert.equal(out.length, rows);
        // a row is untouched, or padded with spaces out to the screen width (never wider, never narrower than it was)
        out.forEach((l, y) => {
          const w = visibleWidth(l), o = visibleWidth(lines[y]);
          assert.ok(w === o || w === Math.max(o, cols), kind + ' ' + cols + 'x' + rows + ' t=' + ms + ' row ' + y + ': ' + o + ' -> ' + w);
        });
      }
    }
  }
});

test('confetti: falls over the screen (more of it once it has started), is the same for the same seed, differs for another, and thins out at the end', () => {
  const lines = screen(100, 30);
  const count = (out: string[]) => out.reduce((n, l, y) => n + [...stripSgr(l)].filter((ch, i) => ch !== [...stripSgr(lines[y])][i]).length, 0);
  const early = paintCelebration(lines, conf('confetti'), T + 300, 100);
  const mid = paintCelebration(lines, conf('confetti'), T + 1200, 100);
  const late = paintCelebration(lines, conf('confetti'), T + CELEBRATION_MS.confetti - 40, 100);
  assert.ok(count(early) > 0, 'something is drawn');
  assert.ok(count(mid) > count(early), 'more of it once it has been falling for a while');
  assert.ok(count(late) < count(mid), 'it thins out at the end');
  assert.deepEqual(paintCelebration(lines, conf('confetti'), T + 1200, 100), mid);
  assert.notDeepEqual(paintCelebration(lines, conf('confetti', 'other'), T + 1200, 100), mid);
  // the pieces are coloured, and the untouched part of a coloured row keeps its colour
  assert.ok(mid.some((l) => /\x1b\[(1;)?(3|9)[1-6]m[*·✦•+o~°]/.test(l)));
});

test('train: rails under the whole crossing, the locomotive and its cars come in from the right and leave on the left', () => {
  const lines = screen(100, 24);
  const at = (ms: number) => paintCelebration(lines, conf('train'), T + ms, 100).map(stripSgr).join('\n');
  assert.doesNotMatch(at(10), /🚂/, 'still off screen to the right');
  assert.match(at(1700), /🚂🚃🚃🚃/);
  // the rails run along the gaps of the screen, and never replace anything written there
  const empty = Array.from({ length: 24 }, () => '');
  assert.match(paintCelebration(empty, conf('train'), T + 1700, 100).map(stripSgr).join('\n'), /─{90}/);
  const painted = paintCelebration(lines, conf('train'), T + 1700, 100).map(stripSgr);
  const rail = painted.findIndex((l, y) => l !== stripSgr(lines[y]) && /─/.test(l) && !l.includes('🚂'));
  assert.equal(rail, -1, 'a full row of text is left as it was (this screen has no gap)');
  const x = (ms: number) => { const l = at(ms).split('\n').find((r) => r.includes('🚂'))!; return strWidth(l.slice(0, l.indexOf('🚂'))); };
  assert.ok(x(1200) > x(1700) && x(1700) > x(2300), 'moving left');
  assert.doesNotMatch(at(CELEBRATION_MS.train - 5), /🚂🚃🚃🚃/, 'gone by the end');
});

test('settings: dashboard.celebrate is on by default and can be turned off', () => {
  assert.equal(DASH_DEFAULTS.celebrate, true);
  assert.equal(dashSettings(resolveConfig({})).celebrate, true);
  assert.equal(dashSettings(resolveConfig({ dashboard: { celebrate: false } })).celebrate, false);
  assert.equal(dashSettings(resolveConfig({ dashboard: { celebrate: 'no' } })).celebrate, true, 'a wrong type falls back');
});

/* ---------- menu bar ---------- */

const base: MenubarOptions = { node: '/n/node', sb: '/x/sb.ts' };

test('menu bar: the Slack submenu lists the numbered suggestions as sb status commands, with others and clear', () => {
  const now = new Date(2026, 5, 10, 10, 0).getTime();
  const slack = { current: '🚂 Riding the merge train', items: suggest('mix', now, 0).slice(0, 3).map((it, i) => ({ n: i + 1, glyph: it.glyph, text: it.text })) };
  const out = renderMenubar([], { ...base, slack }).split('\n');
  const head = out.findIndex((l) => l.startsWith('Slack status · 🚂 Riding the merge train'));
  assert.ok(head > 0);
  assert.match(out[head + 1], /^--\S+ .+ \| bash=\/n\/node param1=\/x\/sb\.ts param2=status param3=1 terminal=false refresh=true$/);
  assert.match(out[head + 3], /param3=3 /);
  assert.equal(out[head + 4], '-----');
  assert.match(out[head + 5], /^--Show others \| .*param3=more /);
  assert.match(out[head + 6], /^--Clear status \| .*param3=clear /);
  const none = renderMenubar([], { ...base, slack: { current: null, items: slack.items } });
  assert.match(none, /^Slack status \|/m);
  assert.doesNotMatch(none, /Clear status/);
  assert.doesNotMatch(renderMenubar([], base), /Slack status/);
});

test('menu bar: a suggestion text with a pipe or a newline cannot break the line', () => {
  const out = renderMenubar([], { ...base, slack: { current: null, items: [{ n: 1, glyph: '🚀', text: 'a | b\nc' }] } });
  assert.match(out, /^--🚀 a ¦ b c \| bash=/m);
});

test('menu bar: the title gets a party popper right after a merge, only then', () => {
  assert.match(renderMenubar([], { ...base, celebrate: true }).split('\n')[0], /^🎉 /);
  assert.doesNotMatch(renderMenubar([], base).split('\n')[0], /🎉/);
  const inbox = [{ kind: 'merged', at: T - 60_000 }, { kind: 'needs-you', at: T - 5_000 }];
  assert.equal(justMerged(inbox, T), true);
  assert.equal(justMerged(inbox, T + 90_000), false, 'after two minutes it is over');
  assert.equal(justMerged([{ kind: 'needs-you', at: T }], T), false);
  assert.equal(justMerged([{ kind: 'merged', at: T + 5_000 }], T), false, 'a clock skew into the future is not a merge');
  assert.equal(justMerged([], T), false);
});

test('menu bar: slackMenu is off with slack.enabled off, else six suggestions numbered like sb status, the stored roll and status included', () => {
  const now = new Date(2026, 5, 10, 10, 0).getTime();
  assert.equal(slackMenu(resolveConfig({}), now), null);
  const on = resolveConfig({ slack: { enabled: true } });
  const m = slackMenu(on, now)!;
  assert.deepEqual(m.items.map((i) => i.n), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(m.items.map((i) => i.text), suggest('mix', now, 0).slice(0, 6).map((i) => i.text));
  assert.equal(m.current, null);
  updateSlackState((s) => ({ ...s, rollDay: dayKey(now), roll: 2, status: { text: 'Lunch. Back in a bit', code: 'fork_and_knife', at: now, until: now + 3_600_000 } }));
  const m2 = slackMenu(on, now)!;
  assert.deepEqual(m2.items.map((i) => i.text), suggest('mix', now, 2).slice(0, 6).map((i) => i.text));
  assert.equal(m2.current, '🍴 Lunch. Back in a bit');
});
