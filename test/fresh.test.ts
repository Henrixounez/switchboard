import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FRESH_COUNT, FRESH_LINE_MAX, freshPrompt, generateFresh, parseFresh, themeOf } from '../src/slack/fresh.ts';
import { FRESH_PACK, glyphOf, knownCodes, packIds, suggest } from '../src/slack/packs.ts';
import { FRESH_KEEP, freshItems, readSlackState, updateSlackState, withFresh } from '../src/slack/state.ts';
import { SlackClient, type Fetch } from '../src/slack/api.ts';
import { runStatus, type StatusIo } from '../src/slack/cli.ts';
import { slackMenu } from '../src/menubar.ts';
import { resolveConfig } from '../src/config.ts';
import { initialUi, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import type { SlackView } from '../src/dash/status-pane.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const WED = new Date(2026, 5, 10, 10, 0).getTime();
const GOOD = [
  ':rocket: Leveraging my core bandwidth',
  ':sandwich: Executing a lunchtime synergy pivot',
  ':coffee: Caffeinating for peak throughput',
  ':handshake: Aligning on alignment metrics',
];

test('freshPrompt: the LinkedIn-parody brief, the count, a closed list of shortcodes, the examples; a theme keeps the voice but stays on topic', () => {
  const p = freshPrompt(themeOf('meeting'), 12);
  assert.match(p, /ultra-caricatured LinkedIn content creator/);
  assert.match(p, /Generate 12 ideas for short Slack statuses \(12 words maximum each\)/);
  assert.match(p, /Theme of this batch: meetings, emails and alignment/);
  assert.match(p, /Stay on the theme of this batch \(meetings, emails and alignment\)/);
  assert.doesNotMatch(p, /fit a whole working day/, 'a themed batch is not asked for whole-day lines');
  assert.match(p, /output ONLY the 12 statuses/);
  assert.match(p, /at most 12 words and 90 characters/);
  assert.match(p, /the visionary who sees the future, the 10x growth obsessive, the humble-bragging well-wisher, and the AI and productivity zealot/);
  for (const code of knownCodes()) assert.ok(p.includes(code), code);
  assert.match(p, /:bulb: I don't solve problems, I iterate on opportunities/);
  assert.doesNotMatch(p, /Do not repeat/, 'no avoid list when there is nothing to avoid');
  assert.match(freshPrompt('x', 5, ['Moving the needle', 'Peeling the onion']), /Do not repeat[\s\S]*Moving the needle\nPeeling the onion/);
  // the mix and the startup pack ask for whole-day lines, and an unknown pack falls back to the mix
  assert.equal(themeOf('nope'), themeOf('mix'));
  for (const pack of ['mix', 'startup', 'nope']) {
    const g = freshPrompt(themeOf(pack), 5);
    assert.match(g, /fit a whole working day/);
    assert.doesNotMatch(g, /Theme of this batch|Stay on the theme/);
  }
});

test('parseFresh: shortcode or glyph lead, bullets and numbers stripped; unknown emoji, bad length, shouting and repeats dropped', () => {
  const out = [
    ':rocket: Leveraging my core bandwidth',
    '- :brain: Ideating next-gen paradigms',
    '3. 🤝 Aligning on north-star metrics',
    ':not_a_real_emoji: Optimizing cross-functional synergies',
    ':bulb: Hi',
    ':fire: ' + 'Scaling '.repeat(14),
    ':dart: Pivoting to outcomes now!',
    ':hourglass: Optimizing synergies (quietly)',
    ':zap: Accelerating 🚀 transformation',
    ':mag: Is this a question?',
    ':gem: Polishing mission-critical assets',
    ':gem: polishing mission-critical assets',
    ':key: Existing line already in the hand-written pack',
    'Just a sentence with no emoji at all',
    ':telescope: Single',
    '',
    ':sparkles: "Quoted nonsense about synergies"',
    ':trophy: Celebrating yesterday failures because they are the soil for tomorrow wins',
  ].join('\n');
  const items = parseFresh(out, ['Existing line already in the hand-written pack']);
  assert.ok(!items.some((i) => /[()]/.test(i.text)), 'a parenthesis is dropped');
  assert.deepEqual(items.map((i) => i.text), ['Leveraging my core bandwidth', 'Ideating next-gen paradigms', 'Aligning on north-star metrics', 'Polishing mission-critical assets', 'Quoted nonsense about synergies', 'Celebrating yesterday failures because they are the soil for tomorrow wins']);
  assert.deepEqual(items.map((i) => i.code), ['rocket', 'brain', 'handshake', 'gem', 'sparkles', 'trophy']);
  assert.ok(items.every((i) => i.pack === FRESH_PACK && i.glyph === glyphOf(i.code) && i.text.length <= FRESH_LINE_MAX));
  assert.equal(parseFresh(out, [], 2).length, 2, 'capped');
  assert.deepEqual(parseFresh('', []), []);
});

test('generateFresh: asks once, keeps the usable lines newest first, says how many; failures are sentences', async () => {
  const seen: string[] = [];
  const run = async (stdin: string) => { seen.push(stdin); return GOOD.join('\n') + '\n:rocket: way too long to be a status line at all and so it goes on'; };
  const r = await generateFresh('focus', { run, now: () => WED });
  assert.equal(r.ok, true);
  assert.match(r.message, /^4 fresh lines from Haiku \(focus\)$/);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /fake productivity and deep work/);
  assert.deepEqual(freshItems(readSlackState()).map((i) => i.text), ['Leveraging my core bandwidth', 'Executing a lunchtime synergy pivot', 'Caffeinating for peak throughput', 'Aligning on alignment metrics']);
  // a second batch goes in front and the model is told what is already in the drawer
  const second = await generateFresh('mix', { run: async (s) => { seen.push(s); return ':key: Unlocking quarterly stakeholder runway\n' + GOOD[0]; }, now: () => WED + 1 });
  assert.equal(second.ok, true);
  assert.match(seen[1], /Do not repeat[\s\S]*Leveraging my core bandwidth/);
  const texts = freshItems(readSlackState()).map((i) => i.text);
  assert.equal(texts[0], 'Unlocking quarterly stakeholder runway');
  assert.equal(texts.filter((t) => t === 'Leveraging my core bandwidth').length, 1, 'a repeat is not kept twice');
  // no answer, nothing usable, a throwing model
  assert.match((await generateFresh('food', { run: async () => null })).message, /^Haiku gave no answer/);
  assert.match((await generateFresh('food', { run: async () => 'Sorry, I cannot help with that.' })).message, /no usable line/);
  assert.match((await generateFresh('food', { run: async () => { throw new Error('spawn claude ENOENT'); } })).message, /could not ask Haiku: spawn claude ENOENT/);
  assert.equal(freshItems(readSlackState()).length, texts.length, 'failures changed nothing');
});

test('generateFresh: a line the hand-written packs already hold is not fresh, and the brief says no parentheses', async () => {
  const seen: string[] = [];
  const r = await generateFresh('startup', { run: async (s) => { seen.push(s); return ':ocean: Boiling the ocean, BRB\n:ocean: boiling the ocean, brb\n:key: Unlocking a brand new runway today'; } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.items.map((i) => i.text), ['Unlocking a brand new runway today']);
  assert.match(seen[0], /no parentheses/);
  assert.match(seen[0], /fit a whole working day/, 'the startup pack asks for whole-day lines');
});

test('generateFresh: two at once are refused, and the real model is never called under test', async () => {
  let release: (v: string) => void = () => {};
  const slow = new Promise<string>((r) => { release = r; });
  const first = generateFresh('mix', { run: () => slow });
  const second = await generateFresh('mix', { run: async () => GOOD[0] });
  assert.deepEqual(second, { ok: false, message: 'a fresh batch is already being written' });
  release(GOOD.join('\n'));
  assert.equal((await first).ok, true);
  assert.deepEqual(await generateFresh('mix'), { ok: false, message: 'no model call under test' });
  assert.equal((await generateFresh('mix', { run: async () => ':key: Unlocking a brand new runway today' })).ok, true, 'free again once the first one ended');
});

test('the drawer: newest first, no text twice, at most FRESH_KEEP, an unknown shortcode is left out when read', () => {
  const many = Array.from({ length: FRESH_KEEP + 15 }, (_, i) => ({ code: 'rocket', text: 'Line number ' + i }));
  const s = withFresh({ roll: 0, rollDay: '' }, many, WED);
  assert.equal(s.fresh!.length, FRESH_KEEP);
  assert.equal(s.fresh![0].text, 'Line number 0');
  const again = withFresh(s, [{ code: 'rocket', text: 'LINE NUMBER 3' }], WED + 5);
  assert.equal(again.fresh![0].text, 'LINE NUMBER 3');
  assert.equal(again.fresh!.filter((f) => f.text.toLowerCase() === 'line number 3').length, 1);
  const odd = freshItems({ roll: 0, rollDay: '', fresh: [{ code: 'gone_emoji', text: 'Orphan line here', at: 1 }, { code: 'gem', text: 'Kept line here', at: 2 }, null as never, { code: 'gem', text: '', at: 3 }] });
  assert.deepEqual(odd.map((i) => i.text), ['Kept line here']);
});

test('suggest: the fresh pack is last, empty without lines, a seeded pick of the drawer; the mix gets one fresh line when there are some', () => {
  const ids = packIds(WED);
  assert.equal(ids[ids.length - 1], FRESH_PACK);
  assert.deepEqual(suggest(FRESH_PACK, WED, 0), []);
  const drawer = freshItems(withFresh({ roll: 0, rollDay: '' }, Array.from({ length: 20 }, (_, i) => ({ code: 'gem', text: 'Fresh line number ' + i })), WED));
  const a = suggest(FRESH_PACK, WED, 0, drawer);
  assert.equal(a.length, 9);
  assert.deepEqual(a, suggest(FRESH_PACK, WED, 0, drawer));
  assert.notDeepEqual(a.map((x) => x.text), suggest(FRESH_PACK, WED, 1, drawer).map((x) => x.text));
  assert.ok(suggest('mix', WED, 0, drawer).some((x) => x.pack === FRESH_PACK));
  assert.ok(!suggest('mix', WED, 0).some((x) => x.pack === FRESH_PACK));
});

/* ---------- sb status fresh ---------- */

const on = resolveConfig({ slack: { enabled: true } });
function io(run: StatusIo['run'], replies: Array<{ body?: unknown }> = []) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Array<{ body: string }> = [];
  const f: Fetch = async (_u, init) => { calls.push({ body: init.body }); const r = replies.shift() ?? { body: { ok: true } }; return { status: 200, headers: { get: () => null }, json: async () => r.body }; };
  const i: StatusIo = { log: (s) => out.push(s), err: (s) => err.push(s), now: () => WED, cfg: on, deps: { client: new SlackClient('xoxp-t', f), now: () => WED }, run };
  return { i, out, err, calls };
}

test('sb status fresh: one call, the lines listed, then --pack fresh numbers them and a number sets one', async () => {
  const a = io(async () => GOOD.join('\n'));
  assert.equal(await runStatus(['fresh', '--pack', 'meeting'], a.i), 0);
  assert.match(a.out[0], /^4 fresh lines from Haiku \(meeting\)$/);
  assert.ok(a.out.some((l) => l.includes('Executing a lunchtime synergy pivot')));
  const list = io(undefined);
  assert.equal(await runStatus(['--pack', 'fresh'], list.i), 0);
  assert.match(list.out.join('\n'), /^ 1 {2}\S+ .+/m);
  assert.match(list.out.join('\n'), /\[fresh\]/);
  const shown = suggest(FRESH_PACK, WED, 0, freshItems(readSlackState()));
  const set = io(undefined, [{ body: { ok: true } }]);
  assert.equal(await runStatus(['2', '--pack', 'fresh'], set.i), 0);
  const p = JSON.parse(new URLSearchParams(set.calls[0].body).get('profile')!);
  assert.equal(p.status_text, shown[1].text);
  assert.equal(p.status_emoji, ':' + shown[1].code + ':');
});

test('sb status fresh: a bad --n is refused before any call, a silent model is exit 1, an empty fresh pack says how to fill it', async () => {
  let calls = 0;
  const a = io(async () => { calls++; return GOOD[0]; });
  assert.equal(await runStatus(['fresh', '--n', '0'], a.i), 2);
  assert.equal(await runStatus(['fresh', '--n'], a.i), 2);
  assert.equal(calls, 0);
  const b = io(async () => null);
  assert.equal(await runStatus(['fresh'], b.i), 1);
  assert.match(b.err[0], /Haiku gave no answer/);
  const c = io(undefined);
  assert.equal(await runStatus(['--pack', 'fresh'], c.i), 0);
  assert.match(c.out.join('\n'), /no fresh lines yet: sb status fresh asks Haiku/);
  const r = io(undefined);
  assert.equal(await runStatus(['random', '--pack', 'fresh'], r.i), 1);
  assert.match(r.err[0], /nothing to pick from/);
});

test('menu bar: its numbers are the ones sb status uses, fresh lines included', () => {
  updateSlackState((s) => withFresh(s, [{ code: 'gem', text: 'Polishing the fresh deliverable' }, { code: 'key', text: 'Unlocking fresh runway today' }], WED));
  const m = slackMenu(on, WED)!;
  const cli = suggest('mix', WED, 0, freshItems(readSlackState())).slice(0, 6).map((i) => i.text);
  assert.deepEqual(m.items.map((i) => i.text), cli);
});

/* ---------- the page ---------- */

const view = (o: Partial<SlackView> = {}): SlackView => ({ enabled: true, roll: 0, current: null, dnd: null, token: 'yes', ...o });
const ctxOf = (v: SlackView = view()): DashCtx => ({ ...toCtx([]), slack: v });
const inp = (ctx: DashCtx): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: WED, peek: [], hiddenArchived: 0, ctx });
const press = (ui: ReturnType<typeof initialUi>, ch: string, ctx: DashCtx) => reduceDash(ui, { t: 'char', ch }, ctx, WED);

test('page: f asks for a batch in the pack on screen; on the fresh pack or the mix it is the mix', () => {
  const ctx = ctxOf();
  const open = press(initialUi(), 'Y', ctx).ui;
  assert.deepEqual(press(open, 'f', ctx).action, { t: 'slack', op: 'fresh', pack: 'mix' });
  const meeting = { ...open, status: { ...open.status!, pack: packIds(WED).indexOf('meeting') } };
  assert.deepEqual(press(meeting, 'f', ctx).action, { t: 'slack', op: 'fresh', pack: 'meeting' });
  assert.match(press(meeting, 'f', ctx).ui.flash!, /asking Haiku/);
});

test('page: the fresh pack says how to fill it when empty, lists the drawer when not, and a digit sets that line', () => {
  const pack = packIds(WED).indexOf(FRESH_PACK);
  const empty = layoutFrame(inp(ctxOf()), { ...initialUi(), status: { at: 0, pack, dur: 0, roll: 0 } }, { cols: 130, rows: 28 }, false).lines.join('\n');
  assert.match(empty, /\[fresh\]/);
  assert.match(empty, /nothing here yet: press f to ask Haiku/);
  const drawer = freshItems(withFresh({ roll: 0, rollDay: '' }, GOOD.map((g) => ({ code: g.split(':')[1], text: g.replace(/^:\w+: /, '') })), WED));
  const full = ctxOf(view({ fresh: drawer }));
  const body = layoutFrame(inp(full), { ...initialUi(), status: { at: 0, pack, dur: 0, roll: 0 } }, { cols: 130, rows: 28 }, false).lines.join('\n');
  assert.ok(drawer.every((d) => body.includes(d.text)));
  assert.doesNotMatch(body, /nothing here yet/);
  assert.match(body, /f fresh/);
  const shown = suggest(FRESH_PACK, WED, 0, drawer);
  const set = reduceDash({ ...initialUi(), status: { at: 0, pack, dur: 0, roll: 0 } }, { t: 'char', ch: '2' }, full, WED);
  assert.deepEqual((set.action as { code: string; text: string }).text, shown[1].text);
});
