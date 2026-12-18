import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GENERATED_MAX, STATUS_MAX, allLineTexts, generateStartup, glyphOf, packIds, packSize, rng, suggest } from '../src/slack/packs.ts';
import { freshPrompt, generateFresh, parseFresh, themeOf } from '../src/slack/fresh.ts';
import { FRESH_KEEP, freshItems, readSlackState, withFresh } from '../src/slack/state.ts';
import { runStatus, type StatusIo } from '../src/slack/cli.ts';
import { slackMenu } from '../src/menubar.ts';
import { resolveConfig } from '../src/config.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import { initialUi, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { statusPane, type SlackView } from '../src/dash/status-pane.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const WED = new Date(2026, 5, 10, 10, 0).getTime();
const MON_DEC = new Date(2026, 11, 14, 10, 0).getTime();
const FRENCH_START = /^[A-ZÉÈÀ]/;

test('the French packs: every pack, over 250 lines, short and deadpan like the English ones, no line twice, the same emoji table', () => {
  let total = 0;
  const french = new Set(allLineTexts('fr'));
  for (const id of packIds(MON_DEC)) {
    if (id === 'mix' || id === 'fresh') continue;
    assert.ok(packSize(id, 'fr') > 0, id + ' has French lines');
    total += packSize(id, 'fr');
    const seen = new Set<string>();
    for (let roll = 0; roll < 60; roll++) for (const it of suggest(id, MON_DEC, roll, [], 'fr')) {
      if (it.pack !== 'startup') seen.add(it.text);
      assert.ok(it.text.length > 0 && it.text.length <= (id === 'startup' ? 100 : 48), id + ' too long (' + it.text.length + '): ' + it.text);
      assert.ok(!/[!?()]/.test(it.text), id + ' punctuation: ' + it.text);
      assert.ok(!/\p{Extended_Pictographic}/u.test(it.text), id + ' emoji in the text: ' + it.text);
      assert.match(it.text, FRENCH_START, id + ' starts like a sentence: ' + it.text);
      assert.equal(glyphOf(it.code), it.glyph, 'the emoji comes from the shared table');
      // an English gerund with no French word beside it is an untranslated line ("Building the plane..., et avec le sourire" is the franglais joke)
      if (/^[A-Z][a-z]+ing\b/.test(it.text)) assert.match(it.text, /\b(le|la|les|un|une|des|de|du|dans|en|et|pour|sur|mon|ma|mes)\b/i, id + ' reads as English: ' + it.text);
      if (it.pack !== 'startup' || french.has(it.text.toLowerCase())) assert.ok(french.has(it.text.toLowerCase()), id + ' is not from the French table: ' + it.text);
    }
    if (id !== 'startup') assert.equal(seen.size, packSize(id, 'fr'), id + ': every line reachable, none twice');
  }
  assert.ok(total > 250, 'French lines: ' + total);
  // it is a French pack, not the English one with the same text
  const en = new Set(allLineTexts('en'));
  assert.ok(allLineTexts('fr').every((t) => !en.has(t)), 'no French line is an English one');
});

test('suggest in French: deterministic, same day and pack structure as English, English stays the default', () => {
  assert.deepEqual(suggest('mix', WED, 0, [], 'fr'), suggest('mix', WED, 0, [], 'fr'));
  assert.deepEqual(suggest('mix', WED, 0), suggest('mix', WED, 0, [], 'en'));
  assert.notDeepEqual(suggest('mix', WED, 0, [], 'fr').map((i) => i.text), suggest('mix', WED, 0, [], 'en').map((i) => i.text));
  assert.deepEqual(suggest('mix', MON_DEC, 0, [], 'fr').map((i) => i.pack), suggest('mix', MON_DEC, 0, [], 'en').map((i) => i.pack));
  assert.equal(suggest('nope', WED, 0, [], 'fr').length, 0);
  // the mix: two made-up lines, then one line from each pack, every one of them from the French table
  const french = new Set(allLineTexts('fr'));
  for (let roll = 0; roll < 20; roll++) for (const it of suggest('mix', MON_DEC, roll, [], 'fr').slice(2)) assert.ok(french.has(it.text.toLowerCase()), 'mix line not in French: ' + it.text);
});

test('the French generator: short, varied, capitalised, and the grammar holds (mon before a vowel, mon propre, plurals)', () => {
  assert.deepEqual(generateStartup(rng('x'), 'fr'), generateStartup(rng('x'), 'fr'));
  const texts = new Set<string>();
  for (let i = 0; i < 800; i++) {
    const t = generateStartup(rng('fr' + i), 'fr').text;
    texts.add(t);
    assert.ok(t.length <= GENERATED_MAX && t.length <= STATUS_MAX, 'concise: ' + t);
    assert.ok(!/[!?()]/.test(t), 'no punctuation: ' + t);
    assert.match(t, FRENCH_START, 'starts like a sentence: ' + t);
    assert.doesNotMatch(t, /\bma [aeiouyhéèêàâîô]/i, 'elision: ' + t);
    assert.doesNotMatch(t, /\bmon (bande|vélocité|boîte|piste|to-do|courbe|synergie|marque|cadence)/, 'gender: ' + t);
    assert.doesNotMatch(t, /transversals|globals|opérationnels? [a-z]*e\b.*opérationnel\b|exponentiels /, 'plural or agreement: ' + t);
  }
  assert.ok(texts.size > 600, 'plenty of variety: ' + texts.size);
  const all = [...texts];
  assert.ok(all.some((x) => /^(Exécuter|Planifier|Lancer|Animer|Organiser|Piloter|Faciliter) (un|une) /.test(x)), 'the mundane kind');
  assert.ok(all.some((x) => / mon propre /.test(x)) && all.some((x) => / ma propre /.test(x)) && all.some((x) => / les .+ /.test(x)));
});

test('config: slack.language is a setting of the settings screen, en by default', () => {
  const s = SETTINGS.find((x) => x.id === 'slack.language')!;
  assert.deepEqual(s.options, ['en', 'fr']);
  assert.equal(s.def, 'en');
});

function io(cfg = resolveConfig({})) {
  const out: string[] = [];
  const err: string[] = [];
  const i: StatusIo = { log: (s) => out.push(s), err: (s) => err.push(s), now: () => WED, cfg, deps: {} };
  return { i, out, err };
}

test('sb status --lang: French or English for one call, the config language is the default, anything else is refused', async () => {
  const en = io();
  assert.equal(await runStatus([], en.i), 0);
  assert.ok(en.out.join('\n').includes(suggest('mix', WED, 0)[0].text));
  assert.match(en.out.join('\n'), /language: en/);
  const fr = io();
  assert.equal(await runStatus(['--lang', 'fr'], fr.i), 0);
  assert.ok(fr.out.join('\n').includes(suggest('mix', WED, 0, [], 'fr')[0].text));
  assert.ok(!fr.out.join('\n').includes(suggest('mix', WED, 0)[0].text));
  assert.match(fr.out.join('\n'), /language: fr/);
  const cfgFr = resolveConfig({ slack: { language: 'fr' } });
  const byConfig = io(cfgFr);
  await runStatus([], byConfig.i);
  assert.deepEqual(byConfig.out, fr.out, 'slack.language fr lists the French lines');
  const over = io(cfgFr);
  await runStatus(['--lang', 'en'], over.i);
  assert.deepEqual(over.out, en.out, '--lang en wins over the config');
  for (const bad of [['--lang', 'de'], ['--lang']]) {
    const b = io();
    assert.equal(await runStatus(bad, b.i), 2);
    assert.match(b.err[0], /--lang takes en or fr/);
  }
});

test('sb status <n> in French sets the French line the listing showed', async () => {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchFake = (async (url: string, init: { body: string }) => { calls.push({ url, body: init.body }); return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) }; }) as never;
  const { SlackClient } = await import('../src/slack/api.ts');
  const out: string[] = [];
  const i: StatusIo = { log: (s) => out.push(s), err: (s) => out.push(s), now: () => WED, cfg: resolveConfig({ slack: { enabled: true, language: 'fr' } }), deps: { client: new SlackClient('xoxp-t', fetchFake), now: () => WED } };
  assert.equal(await runStatus(['2'], i), 0);
  const shown = suggest('mix', WED, 0, [], 'fr')[1];
  assert.equal(JSON.parse(new URLSearchParams(calls[0].body).get('profile')!).status_text, shown.text);
});

test('fresh in French: the brief is French, the twelve-word limit is the same in both languages, the drawers of the two languages stay apart', async () => {
  const p = freshPrompt(themeOf('food'), 12, [], 'fr');
  assert.match(p, /créateur de contenu LinkedIn français ultra-caricatural/);
  assert.match(p, /COURT \(5 à 7 mots, une seule proposition\)/);
  assert.match(p, /Reste sur le thème de ce lot \(lunch, coffee and snacks\)/);
  assert.match(p, /:rocket: Shipper un MVP data-driven pour hacker le CAC/);
  assert.doesNotMatch(p, /ultra-caricatured|Disrupting my own bandwidth/);
  assert.match(freshPrompt(themeOf('mix'), 12, [], 'fr'), /valables pour une journée entière/);
  assert.doesNotMatch(freshPrompt(themeOf('food'), 12), /français|Génère/);
  const out = ':rocket: Aligner les parties prenantes sur la north star\n:gem: Faire un point sur les OKR de la team\n:fire: Faire le point sur les OKR de la team ops et la roadmap globale du jour et le plan\n:key: Débloquer ma bande passante';
  const items = parseFresh(out, []);
  assert.deepEqual(items.map((x) => x.text), ['Aligner les parties prenantes sur la north star', 'Faire un point sur les OKR de la team', 'Débloquer ma bande passante'], 'nineteen words is too many, sixteen is the limit');

  const r = await generateFresh('food', { lang: 'fr', now: () => WED, run: async (prompt) => { assert.match(prompt, /français/); return ':coffee: Un expresso pour nourrir ma vision\n:sandwich: Opérer un pivot déjeuner à fort impact'; } });
  assert.ok(r.ok);
  assert.match((r as { message: string }).message, /in French/);
  assert.deepEqual(freshItems(readSlackState(), 'fr').map((x) => x.text), ['Un expresso pour nourrir ma vision', 'Opérer un pivot déjeuner à fort impact']);
  assert.deepEqual(freshItems(readSlackState(), 'en'), [], 'English drawer untouched');
  assert.deepEqual(freshItems(readSlackState()), [], 'the default is English');
  const en = await generateFresh('food', { now: () => WED + 1, run: async () => ':coffee: Brewing espresso for the sprint ahead' });
  assert.ok(en.ok);
  assert.equal(freshItems(readSlackState(), 'fr').length, 2);
  assert.equal(freshItems(readSlackState(), 'en').length, 1);
});

test('in French the startup tab and the mix draw their startup lines from the pasted list, never from the generator', () => {
  const startup = new Set<string>();
  for (let roll = 0; roll < 600; roll++) for (const it of suggest('startup', WED, roll, [], 'fr')) startup.add(it.text);
  assert.ok(startup.size > 90, 'the tab walks the whole list: ' + startup.size);
  for (const day of [WED, MON_DEC]) for (let roll = 0; roll < 40; roll++) {
    const mix = suggest('mix', day, roll, [], 'fr');
    assert.equal(new Set(mix.slice(0, 3).map((i) => i.text)).size, 3, 'three different startup lines');
    for (const it of mix.slice(0, 3)) assert.ok(startup.has(it.text), 'startup slot not from the list: ' + it.text);
  }
});

test('the French startup pack is the pasted LinkedIn-parody list: a hundred lines, the three brackets turned into commas, the English pack keeps its own', () => {
  assert.ok(packSize('startup', 'fr') >= 148, 'the pasted list (100) and the Gemini batches added since');
  const fr = allLineTexts('fr');
  for (const line of ['Vision macro, exécution micro, mindset infini', 'Building the plane while flying it, et avec le sourire', 'En mode agile, lean et customer-centric, même quand je bois de l\'eau', 'No days off dans la quête de l\'excellence, sauf le week-end', 'Ready to crush it, mais toujours avec un esprit d\'équipe irréprochable']) assert.ok(fr.includes(line.toLowerCase()), line);
  assert.ok(!fr.includes('disrupter ma propre bande passante'), 'the old French startup lines are gone');
  const en = allLineTexts('en');
  assert.ok(packSize('startup') >= 160, 'the 100 English lines joined the original ones');
  for (const line of ['Macro vision, micro execution, infinite mindset', 'Building the plane while flying it, and smiling through the turbulence', 'Operating in agile, lean, and customer-centric mode, even while hydrating', 'No days off in the pursuit of excellence, except weekends', 'Disrupting my own bandwidth']) assert.ok(en.includes(line.toLowerCase()), line);
  // the French list holds long lines too (Slack keeps 100 characters), the English one stays within 90
  for (const t of fr) assert.ok(t.length <= 100 && !/[!?()]/.test(t), t);
  for (const t of en) assert.ok(t.length <= 90 && !/[!?()]/.test(t), t);
});

test('withFresh keeps FRESH_KEEP lines of each language, and an English line carries no lang field', () => {
  const many = (p: string) => Array.from({ length: FRESH_KEEP + 5 }, (_, i) => ({ code: 'gem', text: p + ' line number ' + i }));
  let s = withFresh({ roll: 0, rollDay: '' }, many('English'), WED);
  s = withFresh(s, many('Français'), WED + 1, 'fr');
  assert.equal(freshItems(s, 'en').length, FRESH_KEEP);
  assert.equal(freshItems(s, 'fr').length, FRESH_KEEP);
  assert.ok(s.fresh!.filter((f) => f.lang === undefined).length === FRESH_KEEP && s.fresh!.filter((f) => f.lang === 'fr').length === FRESH_KEEP);
});

const view = (over: Partial<SlackView> = {}): SlackView => ({ enabled: true, roll: 0, current: null, dnd: null, token: 'yes', ...over });
const ctxOf = (v: SlackView = view()): DashCtx => ({ ...toCtx([]), slack: v });
const inp = (ctx: DashCtx): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: WED, peek: [], hiddenArchived: 0, ctx });
const press = (ui: ReturnType<typeof initialUi>, ch: string, ctx: DashCtx) => reduceDash(ui, { t: 'char', ch }, ctx, WED);

test('the Y page: the lines follow the language, L writes the other one to the config, the page shows which is on', () => {
  const open = press(initialUi(), 'Y', ctxOf()).ui;
  assert.deepEqual(press(open, 'L', ctxOf()).action, { t: 'setting', id: 'slack.language', value: 'fr' });
  assert.deepEqual(press(open, 'L', ctxOf(view({ language: 'fr' }))).action, { t: 'setting', id: 'slack.language', value: 'en' });
  // a digit sets the line of the language on screen
  const frCtx = ctxOf(view({ language: 'fr' }));
  const french = suggest('mix', WED, 0, [], 'fr');
  assert.equal((press(open, '2', frCtx).action as { text: string }).text, french[1].text);
  assert.equal((press(open, '2', ctxOf()).action as { text: string }).text, suggest('mix', WED, 0)[1].text);
  const ui = { ...initialUi(), status: { at: 0, pack: 0, dur: 0, roll: 0 } };
  const body = layoutFrame(inp(frCtx), ui, { cols: 120, rows: 28 }, false).lines.join('\n');
  assert.ok(body.includes(french[0].text.slice(0, 30)), 'French lines on screen (the long pasted ones are clipped to the pane)');
  assert.match(body, /in\s+en\s+\[fr\]/);
  assert.match(body, /L language/);
  assert.match(layoutFrame(inp(ctxOf()), ui, { cols: 120, rows: 28 }, false).lines.join('\n'), /in\s+\[en\]\s+fr/);
  const pane = statusPane({ at: 0, pack: 0, dur: 0, roll: 0 }, view({ language: 'fr' }), 80, 20, (_c, s) => s, WED);
  assert.equal(pane.entries.length, french.length);
});

test('the menu bar follows slack.language too', () => {
  const fr = slackMenu(resolveConfig({ slack: { enabled: true, language: 'fr' } }), WED)!;
  assert.deepEqual(fr.items.map((i) => i.text), suggest('mix', WED, 0, [], 'fr').slice(0, 6).map((i) => i.text));
  const en = slackMenu(resolveConfig({ slack: { enabled: true } }), WED)!;
  assert.deepEqual(en.items.map((i) => i.text), suggest('mix', WED, 0).slice(0, 6).map((i) => i.text));
});
