/**
 * "A fresh batch": ask Haiku for new status lines in the voice of the hand-written packs. One model call per request, only when asked
 * (the Y page's f, `sb status fresh`), never by itself. The model answers with Slack shortcodes taken from the list the packs already
 * use, and every line is checked before it is kept: nothing it makes up (an unknown emoji, a long line, an exclamation mark) reaches Slack.
 */
import { STATUS_MAX, GLYPHS, allLineTexts, glyphOf, knownCodes, packLabel, type Language, type StatusItem, FRESH_PACK } from './packs.ts';
import { makeHaikuRunner, haikuFailure, type RunClaude } from '../summary.ts';
import { freshItems, readSlackState, updateSlackState, withFresh } from './state.ts';

export const FRESH_COUNT = 12;
export const FRESH_MAX_COUNT = 30;
/** Longest fresh line: as short as the hand-written ones. */
export const FRESH_LINE_MAX = 48;

const THEMES: Record<string, string> = {
  mix: 'a mix of: fake productivity and deep work, meetings and emails, stepping away for lunch, coffee or AFK, startup buzzword overload',
  startup: 'buzzword overload: growth, strategy, startup talk and a little AI hype, in plain office language',
  focus: 'fake productivity and deep work',
  meeting: 'meetings, emails and alignment',
  food: 'lunch, coffee and snacks',
  away: 'stepping away: AFK, commuting, errands, logging off',
  ship: 'merging, CI pipelines, releases and deploys',
  monday: 'Monday mornings',
  friday: 'Friday afternoons and the start of the weekend',
  xmas: 'the end-of-year holidays',
};

export function themeOf(pack: string): string {
  return THEMES[pack] ?? THEMES.mix;
}

/** Pure: the prompt, your satirical-buzzword brief with the emoji asked as a shortcode from a closed list. In French the brief is the same, the phrases come back in French. */
export function freshPrompt(theme: string, n: number, avoid: readonly string[] = [], lang: Language = 'en'): string {
  const fr = lang === 'fr';
  return [
    'You are a satirical corporate buzzword generator. Your job is to generate absurd, hyper-corporate, LinkedIn-style startup jargon meant to be used as humorous Slack statuses.',
    '',
    'Theme of this batch: ' + theme + '.',
    fr ? 'Language: write every phrase in French (France): deadpan corporate French with the franglais of French startups (scaler, onboarder, timeboxer, quick wins, deep dive). Only the phrase is French: the shortcodes stay as given.' : '',
    '',
    'Rules:',
    '1. Format every single status strictly as: :shortcode: [' + (fr ? '3 to 7' : '3 to 6') + ' word buzzword phrase]. The emoji is written as a Slack shortcode between colons, chosen ONLY from this list: ' + knownCodes().join(' ') + '.',
    '2. The phrase is at most ' + FRESH_LINE_MAX + ' characters, has no emoji, no quotes, no parentheses and no exclamation marks.',
    fr
      ? '3. Combine corporate verbs in the infinitive (optimiser, aligner, scaler, pivoter, onboarder, synergiser, opérationnaliser, double-cliquer sur) with startup nouns and adjectives (bande passante, paradigmes, north star, quick wins, synergies transverses, livrables, vélocité, capital humain, parties prenantes).'
      : '3. Combine corporate verbs (leveraging, disrupting, aligning, scaling, pivoting, optimizing, double-clicking, synergizing, operationalizing) with startup nouns and adjectives (bandwidth, paradigms, north-star metrics, low-hanging fruit, synergies, deliverables, velocity, flywheels, human capital).',
    '4. Keep the tone deadpan, overly serious, and completely devoid of actual meaning. It must be able to pass in a real corporate workplace. No programming, AI-model or technical jargon: office corporate-speak only.',
    '5. Occasionally apply corporate jargon to mundane human activities (eating lunch, going to the bathroom, taking a nap, logging off) for comedic contrast.',
    '6. Output ONLY ' + n + ' statuses, one per line. No bullet points, numbers, intro text or outro text.',
    avoid.length ? '7. Do not repeat or closely paraphrase these existing lines:\n' + avoid.slice(0, 12).join('\n') : '',
    '',
    'Examples:',
    ...(fr
      ? [':rocket: Disrupter ma propre bande passante', ':battery: Recharger le capital humain, AFK', ':handshake: Faire un point sur les quick wins', ':sandwich: Opérer un pivot nutritionnel du midi', ':ocean: Faire bouillir l\'océan, BRB']
      : [':rocket: Disrupting my own bandwidth', ':battery: Recharging human capital (AFK)', ':handshake: Circling back to low-hanging fruit', ':sandwich: Executing a midday nutrition pivot', ':ocean: Boiling the ocean, BRB']),
    '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
}

const EMOJI_IN_TEXT = /\p{Extended_Pictographic}/u;

/** The leading emoji of a line as a shortcode: ":code:" or one of the glyphs we know; null otherwise. Pure. */
function leadingCode(line: string): { code: string; rest: string } | null {
  const m = /^:([a-z0-9_+-]+):\s*(.*)$/i.exec(line);
  if (m) return { code: m[1].toLowerCase(), rest: m[2] };
  const chars = [...line];
  for (let n = Math.min(3, chars.length); n >= 1; n--) {
    const code = GLYPHS[chars.slice(0, n).join('')];
    if (code) return { code, rest: chars.slice(n).join('').trim() };
  }
  return null;
}

/**
 * Pure: the usable lines of a model answer, at most `max`. A line is kept when its emoji is one we know and its phrase is 2 to 8 words,
 * 8 to 48 characters, with no emoji of its own, no parenthesis, no exclamation or question mark and no repeat (of this batch or of `avoid`).
 */
export function parseFresh(out: string, avoid: readonly string[] = [], max = FRESH_COUNT, lang: Language = 'en'): StatusItem[] {
  const seen = new Set(avoid.map((a) => a.toLowerCase()));
  const items: StatusItem[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.replace(/^[\s\-*•\d.)]+/, '').trim();
    const lead = leadingCode(line);
    if (!lead) continue;
    const glyph = glyphOf(lead.code);
    const text = lead.rest.replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').trim();
    const words = text.split(' ').length;
    if (!glyph || text.length < 8 || text.length > FRESH_LINE_MAX || text.length > STATUS_MAX || words < 2 || words > (lang === 'fr' ? 9 : 8)) continue;
    if (EMOJI_IN_TEXT.test(text) || /[!?()]/.test(text) || /^:|:$/.test(text)) continue;
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    items.push({ code: lead.code, glyph, text, pack: FRESH_PACK });
    if (items.length >= max) break;
  }
  return items;
}

export type FreshResult = { ok: true; items: StatusItem[]; message: string } | { ok: false; message: string };

let busy = false;

/**
 * One Haiku call for a theme (a pack id); the usable lines go to the front of the fresh drawer (slack.json). `run` is injectable: under
 * node --test the real model is never called. Never throws; two calls at once are refused.
 */
export async function generateFresh(pack: string, opts: { n?: number; run?: RunClaude; now?: () => number; lang?: Language } = {}): Promise<FreshResult> {
  const lang = opts.lang ?? 'en';
  const run = opts.run ?? (process.env.NODE_TEST_CONTEXT ? null : makeHaikuRunner(45_000));
  if (!run) return { ok: false, message: 'no model call under test' };
  if (busy) return { ok: false, message: 'a fresh batch is already being written' };
  const n = Math.max(1, Math.min(FRESH_MAX_COUNT, Math.round(opts.n ?? FRESH_COUNT)));
  busy = true;
  try {
    const have = freshItems(readSlackState(), lang).map((i) => i.text);
    const answer = await run(freshPrompt(themeOf(pack), n, have, lang));
    if (answer === null) return { ok: false, message: 'Haiku gave no answer' + (haikuFailure() ? ' (' + haikuFailure() + ')' : '') };
    // a line the packs already hold, word for word, is not fresh
    const items = parseFresh(answer, [...have, ...allLineTexts(lang)], n, lang);
    if (!items.length) return { ok: false, message: 'Haiku gave no usable line (every one was too long, repeated or used an unknown emoji)' };
    updateSlackState((s) => withFresh(s, items, (opts.now ?? Date.now)(), lang));
    return { ok: true, items, message: items.length + ' fresh line' + (items.length === 1 ? '' : 's') + ' from Haiku (' + (pack === 'mix' || pack === FRESH_PACK ? 'mixed themes' : packLabel(pack)) + (lang === 'fr' ? ', in French' : '') + ')' };
  } catch (e) {
    return { ok: false, message: 'could not ask Haiku: ' + String((e as Error)?.message ?? e).slice(0, 80) };
  } finally {
    busy = false;
  }
}
