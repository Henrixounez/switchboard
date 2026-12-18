/**
 * "A fresh batch": ask Haiku for new status lines in the voice of the LinkedIn-parody startup pack. One model call per request, only when asked
 * (the Y page's f, `sb status fresh`), never by itself. The model answers with Slack shortcodes taken from the list the packs already
 * use, and every line is checked before it is kept: nothing it makes up (an unknown emoji, a long line, an exclamation mark) reaches Slack.
 */
import { STATUS_MAX, GLYPHS, allLineTexts, glyphOf, dayKey, knownCodes, packItems, packLabel, packTexts, shuffled, type Language, type StatusItem, FRESH_PACK } from './packs.ts';
import { makeHaikuRunner, haikuFailure, type RunClaude } from '../summary.ts';
import { freshItems, readSlackState, updateSlackState, withFresh } from './state.ts';

export const FRESH_COUNT = 12;
export const FRESH_MAX_COUNT = 30;
/** Longest fresh line, in characters: the length of the pasted LinkedIn-parody lines, well under Slack's 100. */
export const FRESH_LINE_MAX = 90;
/** Most words in a fresh line (the brief asks for 12 at most). */
export const FRESH_WORDS_MAX = 12;
/**
 * The headless call writes a batch with low effort: at the default effort Haiku "thinks" 10 to 15 thousand hidden tokens before writing the
 * ~500 visible ones (49 to 62 s a batch), at low about a third of that (about 22 s), with lines just as good. The timeout leaves room for a slow day.
 */
export const FRESH_CLAUDE_ARGS = ['--effort', 'low'];
export const FRESH_TIMEOUT_MS = 60_000;
/** Most lines the "do not repeat" list of the prompt holds (the model takes about a second per line it reads and writes: a longer prompt is a slower batch). */
export const AVOID_MAX = 60;
/** How many of the newest fresh lines lead that list (the rest of it is the theme's own pack). */
const AVOID_FRESH = 20;

/** The batch with no particular topic: the five LinkedIn postures, every line good for a whole day. */
const GENERIC_THEME = 'whole-day LinkedIn-parody statuses: the visionary, the 10x growth obsessive, the humble-bragging well-wisher, the buzzword consultant and the AI and productivity zealot';

const THEMES: Record<string, string> = {
  mix: GENERIC_THEME,
  startup: GENERIC_THEME,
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

/** The lines of the brief that change with the language; the structure is the same in both. */
const BRIEF = {
  en: {
    role: 'Act as an ultra-caricatured LinkedIn content creator, obsessed with startup culture, hustle, AI and corporate hot air.',
    task: (n: number) => 'Generate ' + n + ' ideas for short Slack statuses (12 words maximum each) that are completely empty of meaning but sound ultra-visionary and serious at first glance.',
    theme: (t: string) => 'Theme of this batch: ' + t + '.',
    jargon: 'Use as much startup, tech and consulting jargon as you can (e.g. disrupt, mindset, scale, pain points, quick wins, iterate, alignment, holistic, leverage, core values, deep dive, data-driven, etc.); at least two lines in three carry one such word.',
    wholeDay: 'The phrases are generic and fit a whole working day (not tied to a precise task like "in a meeting" or "on a lunch break").',
    onTheme: (t: string) => 'Stay on the theme of this batch (' + t + '): that rule about a whole day does not apply, the voice stays just as caricatured.',
    postures: 'Vary the postures: the visionary who sees the future, the 10x growth obsessive, the humble-bragging well-wisher, and the AI and productivity zealot.',
    emoji: (codes: string) => 'Start every status with a relevant, cliché emoji (🚀, 💡, 🔥, 🧠, ⚡, 🌱, 🦄, 🎯...), written as a Slack shortcode between colons and chosen ONLY from this list: ' + codes + '. Format: :shortcode: phrase.',
    phrase: 'The phrase is at most ' + FRESH_WORDS_MAX + ' words and ' + FRESH_LINE_MAX + ' characters, with no emoji, no quotes, no parentheses and no exclamation or question marks.',
    only: (n: number) => 'Give no explanation and no introduction: output ONLY the ' + n + ' statuses, one per line, with no bullets or numbers.',
    avoid: 'Do not repeat or closely paraphrase these existing lines:',
    mechanism: 'Play it deadpan and sincere, never winking: pompous startup-speak and fake-profound aphorisms that sound like hard-won wisdom and say nothing. Pure LinkedIn jargon, buzzwords and hustle are the whole menu: the line never admits it is a joke and never pokes fun at the speaker. Every line needs a real verb and a concrete object, never a bare pile of buzzwords.',
    lengths: 'Mix the lengths: about a third are short, punchy maxims of 3 to 6 words, the others run up to ' + FRESH_WORDS_MAX + ' words.',
    openings: 'Vary the openings: no more than two lines start with the same word, and no more than two with "I".',
    rank: 'Rank them: the ones that sound most convincingly profound and impactful first, the weakest last.',
    overused: (w: string) => 'These words are worn out from earlier batches: use each at most once in the whole batch (' + w + ').',
    examplesHead: 'Examples of the voice (to match, never to reuse):',
    examples: [
      ':bulb: I don\'t solve problems, I iterate on opportunities',
      ':eye: Macro vision, micro execution, infinite mindset',
      ':zap: Hacking my own productivity to deliver a 10x impact',
      ':trophy: My only KPI today: to inspire and be inspired',
      ':robot_face: Co-piloting my brain with generative AI',
    ],
  },
  fr: {
    role: 'Agis comme un créateur de contenu LinkedIn français ultra-caricatural, obsédé par la culture startup, le "hustle", l\'IA et le brassage d\'air corporate.',
    task: (n: number) => 'Génère ' + n + ' idées de statuts Slack courts (maximum 12 mots par statut) qui sont totalement vides de sens mais qui sonnent ultra-visionnaires et sérieux au premier abord.',
    theme: (t: string) => 'Thème de ce lot (en anglais) : ' + t + '.',
    jargon: 'Utilise un maximum de franglais et de jargon startup, tech et conseil (ex : disrupter, mindset, scaler, pain points, quick wins, itérer, alignement, holistique, leverage, core values, deep dive, data-driven, etc.); at least two lines in three carry one such word.',
    wholeDay: 'Les phrases sont génériques et valables pour une journée entière (pas liées à une tâche précise comme "en réunion" ou "en pause déj").',
    onTheme: (t: string) => 'Reste sur le thème de ce lot (' + t + ') : la règle de la journée entière ne s\'applique pas, la voix reste tout aussi caricaturale.',
    postures: 'Varie les postures : le visionnaire qui voit le futur, l\'obsédé de la croissance 10x, le faux humble bienveillant, et le fanatique de l\'IA et de la productivité.',
    emoji: (codes: string) => 'Commence chaque statut par un emoji pertinent et cliché (🚀, 💡, 🔥, 🧠, ⚡, 🌱, 🦄, 🎯...), écrit comme un shortcode Slack entre deux-points et choisi UNIQUEMENT dans cette liste : ' + codes + '. Format : :shortcode: phrase.',
    phrase: 'La phrase fait au plus ' + FRESH_WORDS_MAX + ' mots et ' + FRESH_LINE_MAX + ' caractères, sans emoji, sans guillemets, sans parenthèses et sans point d\'exclamation ni d\'interrogation.',
    only: (n: number) => 'Ne donne aucune explication ni introduction : liste uniquement les ' + n + ' statuts, un par ligne, sans puces ni numéros.',
    avoid: 'Ne répète pas et ne paraphrase pas ces lignes existantes :',
    mechanism: 'Joue-le pince-sans-rire et sincère, sans jamais faire de clin d\'œil : du discours startup pompeux et des aphorismes faussement profonds qui sonnent comme de la sagesse durement acquise et ne disent rien. Le pur jargon LinkedIn, le franglais, les buzzwords et le hustle sont tout le menu : la phrase n\'avoue jamais que c\'est une blague et ne se moque jamais de celui qui parle. Chaque phrase a un vrai verbe et un objet concret, jamais un simple tas de buzzwords.',
    lengths: 'Varie les longueurs : environ un tiers de maximes courtes et percutantes de 3 à 6 mots, les autres jusqu\'à ' + FRESH_WORDS_MAX + ' mots.',
    openings: 'Varie les débuts de phrase : pas plus de deux phrases qui commencent par le même mot, et pas plus de deux par "Je".',
    rank: 'Classe-les : ceux qui sonnent le plus profond et le plus percutant d\'abord, les plus faibles à la fin.',
    overused: (w: string) => 'Ces mots sont usés par les lots précédents : utilise chacun au plus une fois dans tout le lot (' + w + ').',
    examplesHead: 'Exemples de la voix (à imiter, jamais à reprendre) :',
    examples: [
      ':bulb: Je ne résous pas des problèmes, j\'itère sur des opportunités',
      ':eye: Vision macro, exécution micro, mindset infini',
      ':zap: Je hacke ma propre productivité pour délivrer un impact 10x',
      ':trophy: Mon seul KPI aujourd\'hui : inspirer et être inspiré',
      ':robot_face: En train de co-piloter mon cerveau avec l\'IA générative',
    ],
  },
} as const;

/**
 * Pure: the prompt. A caricatured LinkedIn-creator brief (visionary, growth, humblebrag and AI-hustle postures, franglais in French),
 * the emoji asked as a shortcode from a closed list so the answer can be checked. In French the whole brief is French. A batch with a
 * theme of its own (lunch, meetings...) keeps the voice but stays on the topic; the mix and the startup pack are whole-day lines.
 */
export function freshPrompt(theme: string, n: number, avoid: readonly string[] = [], lang: Language = 'en', o: FreshPromptOpts = {}): string {
  const b = BRIEF[lang];
  const generic = theme === GENERIC_THEME;
  const pool = Math.max(n, o.pool ?? n);
  const rules = [
    b.jargon,
    b.mechanism,
    generic ? b.wholeDay : b.onTheme(theme),
    b.postures,
    b.lengths,
    b.openings,
    b.emoji(knownCodes().join(' ')),
    b.phrase,
    o.overused?.length ? b.overused(o.overused.join(', ')) : '',
    b.rank,
    b.only(pool),
  ].filter(Boolean);
  const nextNo = rules.length + 1;
  return [
    b.role,
    '',
    b.task(pool),
    generic ? '' : b.theme(theme),
    '',
    lang === 'fr' ? 'Règles strictes :' : 'Strict rules:',
    ...rules.map((r, i) => (i + 1) + '. ' + r),
    avoid.length ? nextNo + '. ' + b.avoid + '\n' + avoid.slice(0, AVOID_MAX).join('\n') : '',
    '',
    b.examplesHead,
    ...(o.examples?.length ? o.examples : b.examples),
    '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
}

/** What a batch adds to the brief: how many lines to ask for (the best n are kept), the examples shown, the worn-out words. */
export interface FreshPromptOpts { pool?: number; examples?: readonly string[]; overused?: readonly string[] }

/** Lines asked for per line kept: the model writes more than it is asked to deliver and ranks them, the best come first. */
export const POOL_FACTOR = 2;
export const POOL_MAX = 36;
const EXAMPLES_COUNT = 13;
const EXAMPLES_OWN = 3;

const STOPWORDS = new Set(['chaque', 'toujours', 'jamais', 'notre', 'votre', 'avec', 'pour', 'dans', 'plus', 'sans', 'mais', 'cette', 'leurs', 'aussi', 'tout', 'tous', 'toute', 'toutes', 'entre', 'comme', 'every', 'always', 'never', 'about', 'with', 'that', 'this', 'your', 'their', 'from', 'into', 'than']);

/** Pure: the words that most of the lines in a drawer lean on (five letters or more, three times or more), most used first: what the next batch is told to ease off. */
export function overusedWords(texts: readonly string[], max = 8): string[] {
  const count = new Map<string, number>();
  for (const t of texts) for (const w of new Set(t.toLowerCase().normalize('NFC').split(/[^\p{L}0-9]+/u).filter((x) => x.length >= 5 && !STOPWORDS.has(x)))) count.set(w, (count.get(w) ?? 0) + 1);
  return [...count].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([w]) => w);
}

/**
 * The examples of a batch, drawn at random each time so two batches do not copy the same lines: the best-known voice (the startup list), and for
 * a themed batch a few of the theme's own lines to show the topic. Written as ":code: text", the format the answer must have.
 */
export function pickExamples(pack: string, theme: string, lang: Language, rnd: () => number): string[] {
  const fmt = (i: StatusItem) => ':' + i.code + ': ' + i.text;
  const voice = shuffled(packItems('startup', lang), rnd);
  if (theme === GENERIC_THEME) return voice.slice(0, EXAMPLES_COUNT).map(fmt);
  const own = shuffled(packItems(pack, lang), rnd).slice(0, EXAMPLES_OWN);
  return [...voice.slice(0, EXAMPLES_COUNT - own.length), ...own].map(fmt);
}

/** The words of a line that count when comparing two lines: four letters or more, accents and case aside. */
export function wordSet(s: string): Set<string> {
  return new Set(s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^a-z0-9]+/).filter((w) => w.length >= 4));
}

/** Pure: do two lines say nearly the same thing? Two or more shared words and at least half of all their words shared. */
export function nearDuplicate(a: Set<string>, b: Set<string>): boolean {
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common >= 2 && common / (a.size + b.size - common) >= 0.5;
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
 * Pure: the usable lines of a model answer, at most `max`. A line is kept when its emoji is one we know and its phrase is 2 to FRESH_WORDS_MAX words,
 * 8 to FRESH_LINE_MAX characters, with no emoji of its own, no parenthesis, no exclamation or question mark and no repeat or near-repeat (of this batch or of `avoid`).
 */
export function parseFresh(out: string, avoid: readonly string[] = [], max = FRESH_COUNT): StatusItem[] {
  const seen = new Set(avoid.map((a) => a.toLowerCase()));
  const known = avoid.map(wordSet);
  const items: StatusItem[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.replace(/^[\s\-*•\d.)]+/, '').trim();
    const lead = leadingCode(line);
    if (!lead) continue;
    const glyph = glyphOf(lead.code);
    const text = lead.rest.replace(/^["'“”]+|["'“”]+$/g, '').replace(/[.\s]+$/, '').replace(/\s+/g, ' ').trim();
    const words = text.split(' ').length;
    if (!glyph || text.length < 8 || text.length > FRESH_LINE_MAX || text.length > STATUS_MAX || words < 2 || words > FRESH_WORDS_MAX) continue;
    if (EMOJI_IN_TEXT.test(text) || /[!?()]/.test(text) || /^:|:$/.test(text)) continue;
    if (seen.has(text.toLowerCase())) continue;
    // a paraphrase of a line we hold (or of one kept earlier in this batch) is not fresh either
    const ws = wordSet(text);
    if (known.some((k) => nearDuplicate(ws, k))) continue;
    seen.add(text.toLowerCase());
    known.push(ws);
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
export async function generateFresh(pack: string, opts: { n?: number; run?: RunClaude; now?: () => number; lang?: Language; rnd?: () => number } = {}): Promise<FreshResult> {
  const lang = opts.lang ?? 'en';
  const run = opts.run ?? (process.env.NODE_TEST_CONTEXT ? null : makeHaikuRunner(FRESH_TIMEOUT_MS, FRESH_CLAUDE_ARGS));
  if (!run) return { ok: false, message: 'no model call under test' };
  if (busy) return { ok: false, message: 'a fresh batch is already being written' };
  const n = Math.max(1, Math.min(FRESH_MAX_COUNT, Math.round(opts.n ?? FRESH_COUNT)));
  busy = true;
  try {
    const have = freshItems(readSlackState(), lang).map((i) => i.text);
    // the prompt lists what to stay away from: the newest fresh lines, then the lines of the theme's own pack (the startup list for a mix)
    const theme = themeOf(pack);
    const own = packTexts(theme === GENERIC_THEME ? 'startup' : pack, lang);
    // a random part of the pack each time (the prompt stays short, the model is slow); every line is still checked locally afterwards
    const rnd = opts.rnd ?? Math.random;
    const avoidInPrompt = [...have.slice(0, AVOID_FRESH), ...shuffled(own, rnd)].slice(0, AVOID_MAX);
    // the model writes a bigger pool ranked best first; the first n usable lines are kept
    const pool = Math.min(POOL_MAX, Math.max(n, Math.ceil(n * POOL_FACTOR)));
    const overused = overusedWords(freshItems(readSlackState(), lang).map((i) => i.text));
    const examples = pickExamples(pack, theme, lang, rnd);
    const answer = await run(freshPrompt(theme, n, avoidInPrompt, lang, { pool, examples, overused }));
    if (answer === null) return { ok: false, message: 'Haiku gave no answer' + (haikuFailure() ? ' (' + haikuFailure() + ')' : '') };
    // a line the packs already hold, word for word, is not fresh
    const shown = examples.map((e) => e.replace(/^:[^:]+:\s*/, ''));
    const items = parseFresh(answer, [...have, ...allLineTexts(lang), ...shown], n);
    if (!items.length) return { ok: false, message: 'Haiku gave no usable line (every one was too long, repeated, close to an existing line or used an unknown emoji)' };
    // the new batch is what the fresh page shows next: its "r others" counter starts again
    const at = (opts.now ?? Date.now)();
    updateSlackState((s) => ({ ...withFresh(s, items, at, lang), roll: 0, rollDay: dayKey(at) }));
    return { ok: true, items, message: items.length + ' fresh line' + (items.length === 1 ? '' : 's') + ' from Haiku (' + (pack === 'mix' || pack === FRESH_PACK ? 'mixed themes' : packLabel(pack)) + (lang === 'fr' ? ', in French' : '') + ')' };
  } catch (e) {
    return { ok: false, message: 'could not ask Haiku: ' + String((e as Error)?.message ?? e).slice(0, 80) };
  } finally {
    busy = false;
  }
}
