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
/** Longest fresh line, in characters: Slack keeps 100 (the pasted Gemini lines the library took go up to it). */
export const FRESH_LINE_MAX = 100;
/** Most words in a fresh line (the brief asks for 16 at most, for the long ones). */
export const FRESH_WORDS_MAX = 16;
/** A line of up to SHORT_MAX characters is short, of up to MEDIUM_MAX medium, longer is long: the three sizes a batch is balanced over. */
export const SHORT_MAX = 55;
export const MEDIUM_MAX = 80;

/** The palette the brief offers the model, to keep the vocabulary wide and turning (the same few terms in every line was the flaw of the first batches). */
const PALETTE = 'flywheel, North Star, playbook, deep dive, pain points, quick wins, bottleneck, momentum, unfair advantage, go-to-market, growth hacking, pitch deck, churn, traction, full ownership, moat, runway, burn rate, cap table, Series A, due diligence, thought leadership, personal branding, buy-in, stakeholders, alignment, bandwidth, ideation, design thinking, lean, MLOps, LLM, prompt engineering, copilot, AI agents, synergies, paradigm shift, scalability, omnichannel, empowerment, onboarding, backlog, retro, squad, tribe, unicorn, exit, roadmap, funnel, MRR, ARR, CAC, LTV, OKR, KPI, ROI, PMF, MVP, SaaS, B2B, B2C, UX, API';
/**
 * The headless call writes a batch with low effort: at the default effort Haiku "thinks" 10 to 15 thousand hidden tokens before writing the
 * ~500 visible ones (49 to 62 s a batch), at low about a third of that. The brief asks for little that has to be counted (the sizes, the quotas
 * of jargon and the choice of the best lines are done in code, see pickBest): with character counts, per-term caps and a ranking in the prompt
 * the model reasoned for 40 thousand tokens and two and a half minutes. A batch takes 30 to 60 s (the pool is 1.25 times what is kept: every extra line asked costs about 3 s of reasoning); the timeout leaves room for a slow day.
 */
export const FRESH_CLAUDE_ARGS = ['--effort', 'low'];
export const FRESH_TIMEOUT_MS = 90_000;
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
    role: "Act as an ultra-caricatured LinkedIn content creator, obsessed with startup culture, hustle, tech and corporate hot air.",
    task: (n: number) => "Generate " + n + " Slack statuses, a third short, a third medium and a third long, mixed in random order. Goal: total jargon saturation. If it still sounds normal, it failed.",
    theme: (t: string) => "Theme of this batch: " + t + ".",
    lengths: "THREE LENGTHS, mixed: SHORT (5 to 7 words, a single clause), MEDIUM (9 to 12 words) and LONG (13 to " + FRESH_WORDS_MAX + " words, never more than " + FRESH_LINE_MAX + " characters). The longer the line, the more jargon it piles up.",
    jargon: "MASSIVE JARGON: the content words are mostly startup, tech and consulting English; the other words only bind them. Turn English verbs into verbs of the sentence: leverage, ship, benchmark, onboard, timebox, pivot, challenge, kick off, scale, hack, track, sprint, monetize, disrupt, incubate, bootstrap, pitch, cascade, align, iterate.",
    palette: "WIDE, ROTATING VOCABULARY: draw from all of this palette and vary the terms from one line to the next: " + PALETTE + ".",
    compounds: "Every line has a hyphenated compound and an acronym (data-driven, cross-functional, customer-centric, mission-critical, best-in-class, hyper-scale, full-stack, ultra-profitable, user-first, tech-enabled, AI-native, cloud-native, results-driven; MRR, ARR, CAC, LTV, OKR, KPI, ROI, PMF, MVP, SaaS, B2B, B2C, UX, API...).",
    structure: "STRUCTURE: verb + pompous abstract concept + (medium and long lines) a grand final clause (to..., in order to..., while..., until...). The ambition is out of proportion with the content. Short lines are a single clause with no subordinate.",
    forms: "FORMS, in equal parts: (a) an opening gerund or verb phrase (Scaling..., Shipping..., Timeboxing...), (b) Currently... or In ... mode on ..., (c) I + a verb of power (I orchestrate, I catalyze, I ship, I inject, I incubate).",
    tone: "Play it deadpan and sincere, never winking: no self-mockery, no gratitude, no predictions, no maxims, no short punchlines. The line never admits it is a joke.",
    wholeDay: "The phrases are generic and fit a whole working day (not tied to a precise task like \"in a meeting\" or \"on a lunch break\").",
    onTheme: (t: string) => "Stay on the theme of this batch (" + t + "): that rule about a whole day does not apply, the voice stays just as saturated.",
    openings: "Vary the openings of the lines.",
    emoji: (codes: string) => "Start every status with a relevant, cliché emoji, written as a Slack shortcode between colons and chosen ONLY from this list: " + codes + ". Vary them. Format: :shortcode: phrase.",
    phrase: "The phrase has no emoji, no quotes, no parentheses, no exclamation or question marks and no final period.",
    overused: (w: string) => "These words are worn out from earlier batches: use each at most once in the whole batch (" + w + ").",
    only: (n: number) => "Give no explanation and no introduction: output ONLY the " + n + " statuses, one per line, with no bullets, numbers or labels.",
    avoid: "Do not repeat or closely paraphrase these existing lines:",
    examplesHead: "Examples of the density to match or beat (never to reuse):",
    examples: [
      ":rocket: Shipping an AI-native MVP on our SaaS API",
      ":fire: Leveraging our growth flywheel at hyper-scale",
      ":brain: Timeboxing a cross-functional OKR deep dive",
      ":zap: Currently benchmarking our OKRs to unlock a 10x go-to-market",
      ":dart: I ship a customer-centric MVP to hack our CAC and our PMF",
      ":gem: I catalyze a full-stack product-market fit roadmap to challenge every B2C bottleneck",
      ":globe_with_meridians: Currently leveraging our data-driven North Star to monetize LTV and crush churn",
    ],
  },
  fr: {
    role: "Agis comme un créateur de contenu LinkedIn français ultra-caricatural, obsédé par la culture startup, le hustle, la tech et le brassage d'air corporate.",
    task: (n: number) => "Génère " + n + " statuts Slack, un tiers courts, un tiers moyens et un tiers longs, mélangés dans le désordre. Objectif : saturation totale de jargon. Si ça paraît encore normal, c'est raté.",
    theme: (t: string) => "Thème de ce lot (en anglais) : " + t + ".",
    lengths: "TROIS LONGUEURS, mélangées : COURT (5 à 7 mots, une seule proposition), MOYEN (9 à 12 mots) et LONG (13 à " + FRESH_WORDS_MAX + " mots, jamais plus de " + FRESH_LINE_MAX + " caractères). Plus la phrase est longue, plus elle empile de jargon.",
    jargon: "FRANGLAIS MASSIF : au moins la moitié des mots de contenu sont du jargon startup, tech et conseil, surtout anglais ; les autres mots ne servent que de liant. Francise les verbes anglais : leverager, shipper, benchmarker, onboarder, timeboxer, pivoter, challenger, kicker off, scaler, hacker, tracker, sprinter, monétiser, disrupter, incuber, bootstrapper, pitcher, cascader, aligner, itérer.",
    palette: "VOCABULAIRE LARGE ET TOURNANT : pioche dans toute cette palette et varie les termes d'une phrase à l'autre : " + PALETTE + ".",
    compounds: "Chaque phrase a un composé à tiret et un acronyme (data-driven, cross-fonctionnel, customer-centric, mission-critical, best-in-class, hyper-scale, full-stack, ultra-rentable, user-first, tech-enabled, AI-native, cloud-native, results-driven ; MRR, ARR, CAC, LTV, OKR, KPI, ROI, PMF, MVP, SaaS, B2B, B2C, UX, API...).",
    structure: "STRUCTURE : verbe + concept abstrait pompeux + (moyens et longs) une subordonnée finale grandiose (pour..., afin de..., tout en..., jusqu'à...). L'ambition est hors de proportion avec le contenu. Les courts sont une seule proposition, sans subordonnée.",
    forms: "FORMES, à parts égales : (a) verbe à l'infinitif, (b) En train de... ou En mode ... sur ..., (c) Je + un verbe de puissance (j'orchestre, je catalyse, je shippe, j'injecte, j'incube).",
    tone: "Joue-le pince-sans-rire et sincère, sans clin d'œil : aucune autodérision, aucune gratitude, aucune prédiction, aucune maxime, aucune punchline courte. La phrase n'avoue jamais que c'est une blague.",
    wholeDay: "Les phrases sont génériques et valables pour une journée entière (pas liées à une tâche précise comme « en réunion » ou « en pause déj »).",
    onTheme: (t: string) => "Reste sur le thème de ce lot (" + t + ") : la règle de la journée entière ne s'applique pas, la voix reste tout aussi saturée.",
    openings: "Varie les débuts de phrase.",
    emoji: (codes: string) => "Commence chaque statut par un emoji pertinent et cliché, écrit comme un shortcode Slack entre deux-points et choisi UNIQUEMENT dans cette liste : " + codes + ". Varie-les. Format : :shortcode: phrase.",
    phrase: "La phrase est sans emoji, sans guillemets, sans parenthèses, sans point d'exclamation ni d'interrogation et sans point final.",
    overused: (w: string) => "Ces mots sont usés par les lots précédents : utilise chacun au plus une fois dans tout le lot (" + w + ").",
    only: (n: number) => "Ne donne aucune explication ni introduction : liste uniquement les " + n + " statuts, un par ligne, sans puces, numéros ni étiquettes.",
    avoid: "Ne répète pas et ne paraphrase pas ces lignes existantes :",
    examplesHead: "Exemples de la densité à égaler ou dépasser (jamais à reprendre) :",
    examples: [
      ":rocket: Shipper un MVP data-driven pour hacker le CAC",
      ":unicorn_face: Leverager notre flywheel growth en hyper-scale",
      ":brain: Timeboxer un deep dive OKR cross-fonctionnel",
      ":fire: En train de benchmarker nos OKR pour activer un go-to-market 10x",
      ":zap: Je shippe un MVP customer-centric pour hacker le CAC et le PMF",
      ":dart: Je catalyse une roadmap product-market fit full-stack afin de challenger chaque bottleneck B2C",
      ":gem: En train de leverager notre North Star data-driven afin de monétiser la LTV et pulvériser le churn",
    ],
  },
} as const;

/**
 * Pure: the prompt. The caricatured LinkedIn-creator brief as it was refined with the Gemini batches: a third of the lines short, a third
 * medium, a third long (each with its own quota of jargon terms), franglais verbs, acronyms and hyphenated compounds, a wide palette used in
 * rotation, a verb + pompous concept + grand final clause, three forms, deadpan with no wink. The emoji is asked as a shortcode from a closed
 * list so the answer can be checked. A batch with a theme of its own (lunch, meetings...) keeps the voice but stays on the topic.
 */
export function freshPrompt(theme: string, n: number, avoid: readonly string[] = [], lang: Language = 'en', o: FreshPromptOpts = {}): string {
  const b = BRIEF[lang];
  const generic = theme === GENERIC_THEME;
  const pool = Math.max(n, o.pool ?? n);
  const rules = [
    b.lengths,
    b.jargon,
    b.palette,
    b.compounds,
    b.structure,
    b.forms,
    b.tone,
    generic ? b.wholeDay : b.onTheme(theme),
    b.openings,
    b.emoji(knownCodes().join(' ')),
    b.phrase,
    o.overused?.length ? b.overused(o.overused.join(', ')) : '',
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

const fold = (s: string): string => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

// jargon the score counts: verbs by their stem (leverag-, shipp-...), the rest as whole terms (an s, es or e allowed at the end)
const JARGON_STEMS = ['leverag', 'scal', 'disrupt', 'pivot', 'ship', 'benchmark', 'onboard', 'timebox', 'challeng', 'kick off', 'hack', 'track', 'sprint', 'monetis', 'monetiz', 'incub', 'bootstrap', 'pitch', 'cascad', 'iter', 'align', 'synerg', 'mindset', 'holisti', 'empower', 'optimi', 'automati'];
const JARGON_TERMS = ['flywheel', 'north star', 'playbook', 'deep dive', 'deep work', 'pain point', 'quick win', 'bottleneck', 'momentum', 'unfair advantage', 'go-to-market', 'growth hacking', 'growth', 'pitch deck', 'churn', 'traction', 'ownership', 'moat', 'runway', 'burn rate', 'cap table', 'serie a', 'due diligence', 'thought leadership', 'personal branding', 'buy-in', 'stakeholder', 'alignment', 'bandwidth', 'bande passante', 'ideation', 'design thinking', 'lean', 'mlops', 'llm', 'prompt engineering', 'copilot', 'agent ia', 'ai agent', 'scalabilit', 'omnicanal', 'omnichannel', 'onboarding', 'backlog', 'retro', 'squad', 'tribu', 'tribe', 'licorne', 'unicorn', 'exit', 'roadmap', 'funnel', 'workflow', 'framework', 'hustle', 'core values', 'mrr', 'arr', 'cac', 'ltv', 'okr', 'kpi', 'roi', 'pmf', 'mvp', 'saas', 'b2b', 'b2c', 'ux', 'api', 'ia', 'ai', 'data-driven', 'cross-fonctionnel', 'cross-functional', 'customer-centric', 'mission-critical', 'best-in-class', 'product-market fit', 'time-to-market', 'hyper-scale', 'hyper-croissance', 'full-stack', 'low-hanging', 'ultra-rentable', 'user-first', 'tech-enabled', 'ai-native', 'cloud-native', 'results-driven', 'disruptif', 'disruptive', 'ecosysteme', 'ecosystem', '10x'];
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const JARGON_RE = new RegExp('(?<![a-z0-9])(?:(?:' + JARGON_STEMS.map(esc).join('|') + ')[a-z]*|(?:' + JARGON_TERMS.map(esc).join('|') + ')(?:s|es|e)?(?![a-z0-9]))', 'g');

/** Pure: how many jargon terms a line carries (verbs by their stem, every occurrence counted). The brief asks for 3 to 5; the model often falls short, this is what the choice of the best lines relies on. */
export function jargonScore(text: string): number {
  return (fold(text).match(JARGON_RE) ?? []).length;
}

/** The least jargon terms a line needs to fill the share of its size in a batch. */
const MIN_JARGON = 2;
export type Tier = 'short' | 'medium' | 'long';
export function tierOf(text: string): Tier {
  return text.length <= SHORT_MAX ? 'short' : text.length <= MEDIUM_MAX ? 'medium' : 'long';
}

/**
 * Pure: the best `n` of the usable lines: up to a third from each size, the most jargon-laden of each size first and only lines with at least two
 * jargon terms, then the densest of what is left; the result keeps the order the model gave (it was asked to rank them). The model does not keep its quotas, this does.
 */
export function pickBest(items: readonly StatusItem[], n: number): StatusItem[] {
  if (items.length <= n) return [...items];
  const ranked = items.map((it, i) => ({ it, i, s: jargonScore(it.text) }));
  const byScore = (a: { s: number; i: number }, b: { s: number; i: number }) => b.s - a.s || a.i - b.i;
  const tiers: Record<Tier, typeof ranked> = { short: [], medium: [], long: [] };
  for (const r of ranked) tiers[tierOf(r.it.text)].push(r);
  for (const t of Object.values(tiers)) t.sort(byScore);
  const chosen = new Set<number>();
  const share = Math.ceil(n / 3);
  // each size gets its share, but only with lines that are dense enough: a weak line never takes a place a dense line of another size could have
  for (const t of ['long', 'medium', 'short'] as const) for (const r of tiers[t].filter((x) => x.s >= MIN_JARGON).slice(0, share)) if (chosen.size < n) chosen.add(r.i);
  for (const r of [...ranked].sort(byScore)) if (chosen.size < n) chosen.add(r.i);
  return ranked.filter((r) => chosen.has(r.i)).map((r) => r.it);
}

/** What a batch adds to the brief: how many lines to ask for (the best n are kept), the examples shown, the worn-out words. */
export interface FreshPromptOpts { pool?: number; examples?: readonly string[]; overused?: readonly string[] }

/** Lines asked for per line kept: the model writes more than it is asked to deliver and ranks them, the best come first. */
export const POOL_FACTOR = 1.25;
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
 * The examples of a batch, drawn at random each time so two batches do not copy the same lines: the best-known voice (the startup list), a few
 * of each size (the library holds short, medium and long lines), preferring the ones with the most jargon; for a themed batch a few of the theme's
 * own lines show the topic. Written as ":code: text", the format the answer must have.
 */
export function pickExamples(pack: string, theme: string, lang: Language, rnd: () => number): string[] {
  const fmt = (i: StatusItem) => ':' + i.code + ': ' + i.text;
  const voice = shuffled(packItems('startup', lang), rnd);
  const own = theme === GENERIC_THEME ? [] : shuffled(packItems(pack, lang), rnd).slice(0, EXAMPLES_OWN);
  const want = EXAMPLES_COUNT - own.length;
  const quota: Record<Tier, number> = { short: Math.floor(want / 3), medium: Math.floor(want / 3), long: want - 2 * Math.floor(want / 3) };
  const stock = BRIEF[lang].examples.map((e) => { const m = /^:([^:]+):\s*(.*)$/.exec(e)!; return { code: m[1], glyph: '', text: m[2], pack: 'startup' } as StatusItem; });
  const out: StatusItem[] = [];
  for (const t of ['short', 'medium', 'long'] as const) {
    const dense = [...voice.filter((i) => tierOf(i.text) === t && jargonScore(i.text) >= 3), ...shuffled(stock.filter((i) => tierOf(i.text) === t), rnd)];
    out.push(...dense.filter((i) => !out.includes(i)).slice(0, quota[t]));
  }
  for (const i of [...voice, ...stock]) if (out.length < want && !out.includes(i)) out.push(i);
  return [...out, ...own].map(fmt);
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
    const usable = parseFresh(answer, [...have, ...allLineTexts(lang), ...shown], pool);
    const items = pickBest(usable, n);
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
