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
  ':coffee: Brewing espresso for the sprint ahead',
  ':handshake: Aligning on alignment metrics',
];

test('freshPrompt: the LinkedIn-parody brief, the count, a closed list of shortcodes, the examples; a theme keeps the voice but stays on topic', () => {
  const p = freshPrompt(themeOf('meeting'), 12);
  assert.match(p, /ultra-caricatured LinkedIn content creator/);
  assert.match(p, /Generate 12 Slack statuses, a third short, a third medium and a third long/);
  assert.match(p, /Theme of this batch: meetings, emails and alignment/);
  assert.match(p, /Stay on the theme of this batch \(meetings, emails and alignment\)/);
  assert.doesNotMatch(p, /fit a whole working day/, 'a themed batch is not asked for whole-day lines');
  assert.match(p, /output ONLY the 12 statuses/);
  assert.match(p, /SHORT \(5 to 7 words, a single clause\)/);
  assert.match(p, /never more than 100 characters/);
  assert.match(p, /FORMS, in equal parts/);
  for (const code of knownCodes()) assert.ok(p.includes(code), code);
  assert.match(p, /:rocket: Shipping an AI-native MVP on our SaaS API/);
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
  assert.deepEqual(parseFresh(':gem: Je trace le cap, mon équipe ajuste les voiles.\n:gem: Penser global, agir local, livrer vite. ').map((i) => i.text), ['Je trace le cap, mon équipe ajuste les voiles', 'Penser global, agir local, livrer vite'], 'a full stop at the end is dropped, like the hand-written lines');
});

test('generateFresh: asks once, keeps the usable lines newest first, says how many; failures are sentences', async () => {
  const seen: string[] = [];
  const run = async (stdin: string) => { seen.push(stdin); return GOOD.join('\n') + '\n:rocket: ' + 'way too long to be a status line at all and so it goes on '.repeat(2); };
  const r = await generateFresh('focus', { run, now: () => WED });
  assert.equal(r.ok, true);
  assert.match(r.message, /^4 fresh lines from Haiku \(focus\)$/);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /fake productivity and deep work/);
  assert.deepEqual(freshItems(readSlackState()).map((i) => i.text), ['Leveraging my core bandwidth', 'Executing a lunchtime synergy pivot', 'Brewing espresso for the sprint ahead', 'Aligning on alignment metrics']);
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


/* ---------- fresh batches that are really fresh, and the library search ---------- */

import { libraryItems, packItems, packTexts, searchLibrary } from '../src/slack/packs.ts';
import { nearDuplicate } from '../src/slack/fresh.ts';
import { statusPane, statusItems } from '../src/dash/status-pane.ts';

test('suggest: the fresh page shows the newest lines first, and r pages on through the older ones', () => {
  const drawer = freshItems(withFresh({ roll: 0, rollDay: '' }, Array.from({ length: 20 }, (_, i) => ({ code: 'gem', text: 'Fresh line number ' + i })), WED));
  assert.deepEqual(suggest(FRESH_PACK, WED, 0, drawer).map((x) => x.text), drawer.slice(0, 9).map((x) => x.text), 'the first nine, in drawer order');
  assert.deepEqual(suggest(FRESH_PACK, WED, 1, drawer).map((x) => x.text), drawer.slice(9, 18).map((x) => x.text));
  assert.equal(suggest(FRESH_PACK, WED, 2, drawer).length, 9, 'wraps round to the newest ones');
  assert.equal(new Set(suggest(FRESH_PACK, WED, 3, drawer.slice(0, 4)).map((x) => x.text)).size, 4);
});

test('generateFresh: a batch resets the page counter, so the new lines are what the fresh page shows', async () => {
  const day = (t: number) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  updateSlackState((s) => ({ ...s, roll: 5, rollDay: day(WED) }));
  const r = await generateFresh('mix', { now: () => WED, run: async () => GOOD.join('\n') });
  assert.ok(r.ok);
  assert.equal(readSlackState().roll, 0);
  assert.deepEqual(suggest(FRESH_PACK, WED, readSlackState().roll, freshItems(readSlackState())).map((x) => x.text).slice(0, 4), GOOD.map((g) => g.replace(/^:\w+: /, '')));
});

test('nearDuplicate and parseFresh: a reworded existing line is dropped, a different one stays', () => {
  const w = (s: string) => new Set(s.toLowerCase().split(/[^a-z]+/).filter((x) => x.length >= 4));
  assert.equal(nearDuplicate(w('Caffeinating for peak performance today'), w('Caffeinating for peak performance')), true);
  assert.equal(nearDuplicate(w('Boiling the ocean quietly'), w('Unlocking a brand new runway today')), false);
  assert.equal(nearDuplicate(w('Quarterly alignment'), w('Alignment sprint')), false, 'one shared word is not enough');
  const out = ':ocean: Boiling the ocean again today\n:key: Unlocking a brand new runway today\n:key: Unlocking a brand new runway for tomorrow';
  assert.deepEqual(parseFresh(out, ['Boiling the ocean again']).map((i) => i.text), ['Unlocking a brand new runway today'], 'paraphrase of avoid and of a line kept earlier in the batch');
});

test('generateFresh: the prompt lists the pack to stay away from (the startup list for a mix), not just twelve fresh lines', async () => {
  const seen: string[] = [];
  await generateFresh('mix', { now: () => WED, run: async (p) => { seen.push(p); return GOOD.join('\n'); } });
  const startup = packTexts('startup', 'en');
  assert.ok(startup.length > 60);
  const inPrompt = startup.filter((t) => seen[0].includes(t));
  assert.ok(inPrompt.length >= 40, 'a good part of the startup list is in the prompt: ' + inPrompt.length);
  assert.ok(inPrompt.length < startup.length, 'but only a random part of it, the prompt stays short');
  const themed: string[] = [];
  await generateFresh('food', { now: () => WED + 1, run: async (p) => { themed.push(p); return GOOD[0]; } });
  assert.ok(packTexts('food', 'en').every((t) => themed[0].includes(t)), 'a themed batch lists its own pack');
});

test('library: every pack line once (the day-bound packs and the drawer too), searched by words, accents and case aside, in the language shown', () => {
  const lib = libraryItems('en');
  assert.ok(lib.length > 250);
  assert.equal(new Set(lib.map((i) => i.text.toLowerCase())).size, lib.length, 'no text twice');
  assert.ok(lib.some((i) => i.pack === 'christmas' || i.pack === 'xmas'), 'a pack that is not on today is still in the library');
  const drawer = freshItems(withFresh({ roll: 0, rollDay: '' }, [{ code: 'gem', text: 'Zebra crossing the roadmap' }], WED));
  assert.equal(libraryItems('en', drawer)[0].text, 'Zebra crossing the roadmap', 'the drawer leads');
  // latest first: the line written last in the startup pack comes right after the drawer, the first line written comes last of that pack
  const frStartup = packItems('startup', 'fr');
  const frLib = libraryItems('fr');
  assert.equal(frLib[0].text, frStartup[frStartup.length - 1].text, 'the last line added leads the library');
  assert.equal(frLib[frStartup.length - 1].text, frStartup[0].text, 'the startup pack comes first, newest to oldest');
  assert.equal(searchLibrary('', 'fr')[0].text, frLib[0].text, 'the empty search shows the same order');
  assert.deepEqual(searchLibrary('ZEBRA road', 'en', drawer).map((i) => i.text), ['Zebra crossing the roadmap']);
  assert.equal(searchLibrary('', 'en').length, lib.length);
  assert.equal(searchLibrary('zzzqqq', 'en').length, 0);
  const fr = searchLibrary('ecosysteme', 'fr');
  assert.ok(fr.length > 0 && fr.every((i) => /cosyst/i.test(i.text.normalize('NFD').replace(/\p{M}/gu, ''))), 'accent-free query finds the accented text');
  assert.ok(searchLibrary('food', 'en').length > 0, 'the pack name is searched too');
});

test('page: / opens the library search, typing filters, digits are typed, enter sets the highlighted match, tab edits it, esc goes back', () => {
  const ctx = ctxOf();
  const open = press(initialUi(), 'Y', ctx).ui;
  const s0 = press(open, '/', ctx).ui;
  assert.equal(s0.status!.q, '');
  const key = (ui: typeof s0, k: Parameters<typeof reduceDash>[1]) => reduceDash(ui, k, ctx, WED);
  let ui = s0;
  for (const ch of 'lunch') ui = press(ui, ch, ctx).ui;
  assert.equal(ui.status!.q, 'lunch');
  ui = press(ui, '1', ctx).ui;
  assert.equal(ui.status!.q, 'lunch1', 'a digit is typed, it does not set a line');
  ui = key(ui, { t: 'backspace' }).ui;
  assert.equal(ui.status!.q, 'lunch');
  const matches = searchLibrary('lunch', 'en');
  assert.ok(matches.length > 1);
  const down = key(ui, { t: 'down' }).ui;
  assert.equal(down.status!.at, 1);
  const set = key(down, { t: 'enter' });
  assert.deepEqual(set.action, { t: 'slack', op: 'set', code: matches[1].code, text: matches[1].text, until: (set.action as { until: number | null }).until });
  const edit = key(down, { t: 'tab' });
  assert.equal(edit.ui.prompt?.buf, ':' + matches[1].code + ': ' + matches[1].text);
  assert.equal(key(ui, { t: 'clear' }).ui.status!.q, '');
  const t = press(ui, 't', ctx).ui;
  assert.equal(t.status!.q, 'luncht', 't is typed in the search');
  assert.equal(key(ui, { t: 'right' }).ui.status!.dur, 1, 'the arrows change the duration instead');
  assert.equal(key(key(ui, { t: 'right' }).ui, { t: 'left' }).ui.status!.dur, 0);
  assert.equal(key(ui, { t: 'right' }).ui.status!.q, 'lunch', 'and keep the query');
  const back = key(ui, { t: 'esc' }).ui;
  assert.ok(back.status && back.status.q === null, 'esc closes the search, not the page');
  assert.equal(key(back, { t: 'esc' }).ui.status, null, 'the next esc closes the page');
  assert.deepEqual(key(ui, { t: 'cancel' }).action, { t: 'quit' });
});

test('page: the library view draws the query, the count and a window around the cursor with each line\'s pack', () => {
  const c = (_c: string, s: string) => s;
  const total = searchLibrary('', 'en').length;
  const top = statusPane({ at: 0, pack: 0, dur: 0, roll: 0, q: '' }, view(), 100, 20, c, WED).lines.join('\n');
  assert.match(top, /\/ ▏ +\d+ lines/);
  assert.match(top, /▸ \S+ .+ {2}· \w+/);
  const far = statusPane({ at: total - 1, pack: 0, dur: 0, roll: 0, q: '' }, view(), 100, 20, c, WED);
  assert.ok(far.entries.some((e) => e.value === String(total - 1)), 'the cursor row is on screen');
  assert.ok(far.entries.length <= 16);
  assert.match(statusPane({ at: 0, pack: 0, dur: 0, roll: 0, q: 'zzzqqq' }, view(), 100, 20, c, WED).lines.join('\n'), /no line matches/);
  assert.equal(statusItems({ at: 0, pack: 0, dur: 0, roll: 0, q: 'zzzqqq' }, WED).length, 0);
});


/* ---------- the reworked brief: examples from the pasted list, a ranked pool, worn-out words ---------- */

import { jargonScore, overusedWords, pickBest, pickExamples, POOL_FACTOR, tierOf } from '../src/slack/fresh.ts';

test('freshPrompt: the mechanism and length rules, a ranked pool, the given examples instead of the stock ones, the worn-out words only when there are some, rules numbered without gaps', () => {
  const plain = freshPrompt(themeOf('mix'), 12);
  assert.match(plain, /Play it deadpan and sincere, never winking/);
  assert.match(plain, /no self-mockery, no gratitude, no predictions, no maxims/);
  assert.match(plain, /Vary the openings of the lines/);
  assert.match(plain, /THREE LENGTHS, mixed: SHORT \(5 to 7 words, a single clause\), MEDIUM \(9 to 12 words\) and LONG \(13 to 16 words/);
  assert.match(plain, /verb \+ pompous abstract concept/);
  assert.match(plain, /vary the terms from one line to the next: flywheel/);
  assert.match(plain, /Every line has a hyphenated compound and an acronym/);
  // what the code checks afterwards (sizes, jargon quotas, ranking) is not left to the model: no counting asked of it
  assert.doesNotMatch(plain, /count the characters|no term more than|at least \d jargon terms|Rank them/);
  assert.doesNotMatch(plain, /worn out/);
  assert.doesNotMatch(plain, /franglais|jargon-free/i, 'the startup jargon stays asked for');
  const p = freshPrompt(themeOf('mix'), 12, ['Old line one'], 'en', { pool: 30, examples: [':gem: Polishing the unpolishable'], overused: ['mindset', 'impact'] });
  assert.match(p, /Generate 30 Slack statuses/);
  assert.match(p, /output ONLY the 30 statuses/);
  assert.match(p, /use each at most once in the whole batch \(mindset, impact\)/);
  assert.match(p, /Examples of the density[\s\S]*:gem: Polishing the unpolishable/);
  assert.doesNotMatch(p, /Shipping an AI-native MVP/, 'the stock examples give way to the given ones');
  const nums = [...p.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(nums, nums.map((_, i) => i + 1), 'numbered 1..n with the avoid list last');
  const fr = freshPrompt(themeOf('mix'), 12, [], 'fr', { pool: 30, overused: ['mindset'] });
  assert.match(fr, /Joue-le pince-sans-rire et sincère/);
  assert.match(fr, /utilise chacun au plus une fois dans tout le lot \(mindset\)/);
  assert.match(fr, /Génère 30 statuts/);
  assert.match(fr, /FRANGLAIS MASSIF/, 'French keeps asking for franglais');
});

test('overusedWords: the words three lines or more lean on, stop words and short words left out, most used first', () => {
  const lines = ['Mindset licorne activé', 'Mon mindset est data-driven', 'Un mindset de gagnant', 'Chaque impact compte', 'Chaque impact scale', 'Chaque impact ici', 'Impact de ouf', 'Les gens du coin'];
  assert.deepEqual(overusedWords(lines), ['impact', 'mindset']);
  assert.deepEqual(overusedWords(['Un mot ici', 'Un mot la']), []);
  assert.equal(overusedWords(Array.from({ length: 30 }, (_, i) => 'alpha bravo charlie delta foxtrot hotel india juliet november oscar ' + i)).length, 8, 'at most eight');
});

test('pickExamples: shortcode lines from the startup list, a different draw each time, a themed batch adds its own lines', () => {
  const seq = (seed: number) => { let x = seed; return () => { x = (x * 16807) % 2147483647; return x / 2147483647; }; };
  const a = pickExamples('mix', themeOf('mix'), 'fr', seq(1));
  const b = pickExamples('mix', themeOf('mix'), 'fr', seq(2));
  assert.equal(a.length, 13);
  assert.ok(a.every((e) => /^:[a-z0-9_+'-]+: .+/.test(e)));
  assert.ok(a.every((e) => packTexts('startup', 'fr').includes(e.replace(/^:[^:]+: /, ''))));
  assert.ok(a.every((e) => jargonScore(e.replace(/^:[^:]+: /, '')) >= 3), 'the examples are the dense ones');
  assert.deepEqual(['short', 'medium', 'long'].map((t) => a.filter((e) => tierOf(e.replace(/^:[^:]+: /, '')) === t).length), [4, 4, 5], 'the three sizes');
  assert.notDeepEqual(a, b);
  const en = pickExamples('mix', themeOf('mix'), 'en', seq(4));
  assert.equal(en.length, 13);
  assert.ok(en.some((e) => /AI-native MVP|OKR deep dive/.test(e)), 'the English pack is not in this voice: the dense hand-written examples fill in');
  const food = pickExamples('food', themeOf('food'), 'fr', seq(3));
  assert.equal(food.length, 13);
  assert.equal(food.filter((e) => packTexts('food', 'fr').includes(e.replace(/^:[^:]+: /, ''))).length, 3);
});

test('generateFresh: asks for a bigger pool with random examples and the worn-out words, keeps the best n in the order given', async () => {
  const lines = Array.from({ length: 15 }, (_, i) => ':gem: wobble' + i + ' frazzle' + i + ' plinth' + i);
  updateSlackState((s) => withFresh(s, Array.from({ length: 4 }, (_, i) => ({ code: 'gem', text: 'Relentless mindset number' + i + ' for good' })), WED));
  const seen: string[] = [];
  const r = await generateFresh('mix', { now: () => WED + 1, run: async (p) => { seen.push(p); return lines.join('\n'); } });
  assert.ok(r.ok);
  assert.equal(POOL_FACTOR, 1.25);
  assert.match(seen[0], /Generate 15 Slack statuses/);
  assert.match(seen[0], /worn out[^\n]*mindset/);
  assert.equal(seen[0].split('Examples of the density')[1].split('\n').filter((l) => /^:\w+: /.test(l)).length, 13, 'thirteen drawn examples, not the five stock ones');
  assert.deepEqual(r.ok && r.items.map((i) => i.text), lines.slice(0, 12).map((l) => l.replace(/^:\w+: /, '')), 'twelve kept, the first twelve of the ranking');
});


test('jargonScore and tierOf: the terms a line carries (verbs by stem, acronyms, compounds), the three sizes', () => {
  assert.equal(jargonScore('Shipper un MVP data-driven pour hacker le CAC'), 5);
  assert.equal(jargonScore("En mode full ownership sur le playbook B2B pour onboarder un ARR best-in-class"), 6);
  assert.equal(jargonScore("Le sommet n'est qu'un camp de base"), 0);
  assert.equal(jargonScore('Je plante des graines de valeur, la récolte viendra seule'), 0);
  assert.equal(jargonScore('Leveraging our synergies'), 2, 'English works too: a stem and a plural');
  assert.equal(tierOf('x'.repeat(55)), 'short');
  assert.equal(tierOf('x'.repeat(56)), 'medium');
  assert.equal(tierOf('x'.repeat(80)), 'medium');
  assert.equal(tierOf('x'.repeat(81)), 'long');
});

test('pickBest: up to a third of each size, dense lines only, the most jargon first, the model order kept; a weak line never takes the place of a dense one', () => {
  const mk = (text: string) => ({ code: 'gem', glyph: '💎', text, pack: FRESH_PACK });
  const short = (i: number, dense: boolean) => mk(dense ? 'Shipper un MVP data-driven pour hacker le CAC ' + i : 'Le sommet est un camp de base ' + i);
  const medium = (i: number, dense: boolean) => mk((dense ? 'En mode full ownership sur le playbook B2B pour onboarder un ARR ' : 'Je plante des graines de valeur et la récolte viendra seule ') + i);
  const long = (i: number, dense: boolean) => mk((dense ? 'Je catalyse une roadmap product-market fit full-stack afin de challenger chaque bottleneck B2C ' : 'Je plante des graines de valeur pour que la récolte vienne seule, un jour, quand il fera beau ') + i);
  const pool = [short(0, false), medium(0, false), long(0, false), short(1, true), medium(1, true), long(1, true), short(2, true), medium(2, true), long(2, true), short(3, false), medium(3, false), long(3, false)];
  assert.deepEqual(pool.map((p) => tierOf(p.text)), ['short', 'medium', 'long', 'short', 'medium', 'long', 'short', 'medium', 'long', 'short', 'medium', 'long']);
  const best = pickBest(pool, 6);
  assert.deepEqual(best.map((b) => b.text), [pool[3], pool[4], pool[5], pool[6], pool[7], pool[8]].map((b) => b.text), 'the six dense ones, two of each size, in the model order');
  assert.equal(pickBest(pool, 20).length, 12, 'fewer lines than asked: all of them');
  const lopsided = [...Array.from({ length: 5 }, (_, i) => long(i, true)), short(9, true)];
  assert.equal(pickBest(lopsided, 3).length, 3);
  assert.ok(pickBest(lopsided, 3).some((b) => tierOf(b.text) === 'short'), 'the short one is kept: its size has a share');
});

test('parseFresh: up to 100 characters and 16 words, the library limits', () => {
  const hundred = ':gem: ' + 'a'.repeat(30) + ' ' + 'b'.repeat(30) + ' ' + 'c'.repeat(38);
  assert.equal(parseFresh(hundred).length, 1, '100 characters are kept');
  assert.equal(parseFresh(':gem: ' + 'a'.repeat(30) + ' ' + 'b'.repeat(30) + ' ' + 'c'.repeat(39)).length, 0, '101 are not');
  assert.equal(parseFresh(':gem: ' + Array.from({ length: 16 }, () => 'ab').join(' ')).length, 1, '16 words are kept');
  assert.equal(parseFresh(':gem: ' + Array.from({ length: 17 }, () => 'ab').join(' ')).length, 0, '17 are not');
});

test('generateFresh: a pool of many sizes comes back balanced and dense, however the model ranked it', async () => {
  const dense = ['Shipper un MVP data-driven pour hacker le CAC', 'Leverager notre flywheel growth en hyper-scale', 'Timeboxer un deep dive OKR cross-fonctionnel', 'Pitcher un moat user-first aux stakeholders de la série A'];
  const flat = ['Je plante des graines de valeur et la récolte viendra seule', 'Le sommet n est qu un camp de base pour nous', 'La clarté se forge sous la pression des jours', 'Une boussole claire vaut mieux qu un plan'];
  const out = [...flat, ...dense].map((t, i) => ':gem: ' + t + (i % 2 ? '' : '')).join('\n');
  const r = await generateFresh('mix', { n: 6, lang: 'fr', now: () => WED, run: async () => out });
  assert.ok(r.ok);
  const kept = r.ok ? r.items.map((i) => i.text) : [];
  assert.equal(kept.length, 6);
  assert.ok(dense.every((d) => kept.includes(d)), 'the four jargon-laden lines are all kept although the flat ones came first');
  assert.equal(kept.filter((t) => flat.includes(t)).length, 2, 'only two flat lines make up the number');
});
