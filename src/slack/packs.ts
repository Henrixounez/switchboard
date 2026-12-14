/**
 * Slack status suggestions: hand-written packs plus a mad-libs generator for the startup-speak ones. Pure: a seed in, the same
 * list out, so "sb status 3" means the line the screen showed. Slack wants an emoji :shortcode: and at most 100 characters of text.
 */

export interface StatusItem {
  /** Slack emoji shortcode, without the colons ("rocket"). */
  code: string;
  /** The same emoji for a terminal. */
  glyph: string;
  text: string;
  /** Pack id. */
  pack: string;
  /** How long it usually lasts, in minutes; absent = until the end of the day. */
  minutes?: number;
}

export const STATUS_MAX = 100;

type Row = [code: string, glyph: string, text: string, minutes?: number];

function items(pack: string, rows: Row[]): StatusItem[] {
  return rows.map(([code, glyph, text, minutes]) => ({ code, glyph, text, pack, ...(minutes ? { minutes } : {}) }));
}

/** Slack's shortcode for every glyph used here, for `--emoji 🚀`. */
export const GLYPHS: Record<string, string> = {};

const STARTUP = items('startup', [
  ['rocket', '🚀', 'Disrupting my own bandwidth'],
  ['brain', '🧠', 'Ideating next-gen paradigms'],
  ['chart_with_upwards_trend', '📈', 'Optimizing cross-functional synergies'],
  ['bulb', '💡', 'Double-clicking on deep work'],
  ['fire', '🔥', 'Scaling mission-critical deliverables'],
  ['globe_with_meridians', '🌐', 'Aligning on north-star metrics'],
  ['zap', '⚡', 'Hacking growth vectors (eating lunch)', 60],
  ['dart', '🎯', 'Pivoting to high-leverage outcomes'],
  ['hammer_and_wrench', '🛠️', 'Building the plane while flying it'],
  ['battery', '🔋', 'Recharging human capital (AFK)', 30],
  ['handshake', '🤝', 'Circling back to low-hanging fruit'],
  ['unicorn_face', '🦄', '10x-ing my personal velocity'],
  ['ocean', '🌊', 'Boiling the ocean, BRB', 20],
  ['bar_chart', '📊', 'Unlocking actionable insights'],
]);

const FOOD = items('food', [
  ['fork_and_knife', '🍴', 'Lunch. Back in a bit', 60],
  ['coffee', '☕', 'Coffee refill, back in 5', 10],
  ['sandwich', '🥪', 'Refueling the human', 45],
  ['pizza', '🍕', 'Pizza-driven development', 60],
  ['salad', '🥗', 'Eating a salad (the healthy kind of procrastination)', 45],
  ['ramen', '🍜', 'Noodle break', 45],
  ['croissant', '🥐', 'Croissant stand-up', 20],
  ['tea', '🍵', 'Tea o\'clock', 15],
]);

const FOCUS = items('focus', [
  ['headphones', '🎧', 'Deep work, async only', 120],
  ['no_bell', '🔕', 'Heads down, back later', 90],
  ['brain', '🧠', 'In the zone, ping me if it is on fire', 120],
  ['lock', '🔒', 'Locked in', 90],
  ['hourglass_flowing_sand', '⏳', 'Focus block, answering after', 60],
  ['ear', '🙉', 'Not hearing notifications on purpose', 60],
  ['keyboard', '⌨️', 'Typing furiously', 90],
  ['seedling', '🌱', 'Growing a feature, do not water', 120],
]);

const MEETING = items('meeting', [
  ['spiral_calendar_pad', '🗓️', 'In a meeting', 60],
  ['speech_balloon', '💬', 'On a call, will reply after', 45],
  ['busts_in_silhouette', '👥', 'Syncing, aligning, synergizing', 45],
  ['eyes', '👀', 'In a meeting (camera on, soul elsewhere)', 60],
  ['telephone_receiver', '📞', 'On the phone', 30],
  ['whale', '🐳', 'Presenting a deck about a deck', 60],
]);

const SHIP = items('ship', [
  ['steam_locomotive', '🚂', 'Riding the merge train', 30],
  ['fire', '🔥', 'Fighting the pipeline', 60],
  ['white_check_mark', '✅', 'Merged. Touching grass', 30],
  ['rocket', '🚀', 'Shipping to prod', 30],
  ['crossed_fingers', '🤞', 'Waiting on CI', 20],
  ['test_tube', '🧪', 'Fixing a flaky test (again)', 60],
  ['mag', '🔍', 'Reviewing merge requests', 45],
  ['package', '📦', 'Cutting a release', 60],
]);

const AWAY = items('away', [
  ['walking', '🚶', 'Quick walk, back in 15', 15],
  ['bike', '🚲', 'Commuting', 30],
  ['runner', '🏃', 'Lunch run', 60],
  ['palm_tree', '🌴', 'Out of office'],
  ['house', '🏠', 'Working from home'],
  ['train2', '🚆', 'On a train, patchy signal', 60],
  ['dog', '🐕', 'Walking the dog', 20],
  ['sleeping', '😴', 'Offline. Async until tomorrow'],
]);

const FRIDAY = items('friday', [
  ['beers', '🍻', 'It is Friday: no deploys'],
  ['sunglasses', '😎', 'Friday mode'],
  ['tada', '🎉', 'Weekend loading…'],
  ['no_entry_sign', '🚫', 'Not touching prod on a Friday'],
  ['sparkles', '✨', 'Only tiny, safe changes today'],
]);

const XMAS = items('xmas', [
  ['christmas_tree', '🎄', 'Christmas mode: ho ho hold on'],
  ['santa', '🎅', 'Checking the list twice (the backlog)'],
  ['snowflake', '❄️', 'Frozen. Both the feature set and me'],
  ['gift', '🎁', 'Unwrapping a merge request'],
  ['star2', '🌟', 'Release freeze, holiday edition'],
]);

const VS16 = String.fromCharCode(0xfe0f);
/** Both spellings of a glyph (with and without the variation selector) find its shortcode. */
function addGlyph(glyph: string, code: string): void { GLYPHS[glyph] = code; GLYPHS[glyph.split(VS16).join('')] = code; }
for (const it of [...STARTUP, ...FOOD, ...FOCUS, ...MEETING, ...SHIP, ...AWAY, ...FRIDAY, ...XMAS]) addGlyph(it.glyph, it.code);

export interface Pack { id: string; label: string; items: StatusItem[] }

const PACKS: Pack[] = [
  { id: 'startup', label: 'startup', items: STARTUP },
  { id: 'food', label: 'food', items: FOOD },
  { id: 'focus', label: 'focus', items: FOCUS },
  { id: 'meeting', label: 'meeting', items: MEETING },
  { id: 'ship', label: 'ship', items: SHIP },
  { id: 'away', label: 'away', items: AWAY },
  { id: 'friday', label: 'friday', items: FRIDAY },
  { id: 'xmas', label: 'xmas', items: XMAS },
];

/** Pure: the pack ids on offer on this day ("mix" first); friday only on a Friday, xmas from 1 December to 6 January. */
export function packIds(now: number): string[] {
  const d = new Date(now);
  const xmas = d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6);
  return ['mix', ...PACKS.filter((p) => (p.id === 'friday' ? d.getDay() === 5 : p.id === 'xmas' ? xmas : true)).map((p) => p.id)];
}

export function packLabel(id: string): string {
  return id === 'mix' ? 'mix' : PACKS.find((p) => p.id === id)?.label ?? id;
}

/* ---------- the generator ---------- */

const VERBS = [
  'Disrupting', 'Ideating', 'Leveraging', 'Synergizing', 'Operationalizing', 'Productizing', 'Monetizing', 'Democratizing', 'Pivoting on',
  'Scaling', 'Unlocking', 'Double-clicking on', 'Aligning on', 'Hacking', 'Circling back to', 'Moving the needle on', 'Onboarding', 'Incubating',
  'Gamifying', 'Evangelizing', 'Future-proofing', 'De-risking', 'Bootstrapping', 'Stress-testing', 'Whiteboarding', 'Productionizing',
];
const ADJECTIVES = [
  'next-gen', 'cross-functional', 'mission-critical', 'AI-native', 'north-star', 'full-stack', 'hyper-personalized', 'scalable', 'frictionless',
  'end-to-end', 'best-in-class', 'customer-obsessed', 'data-driven', 'low-hanging', 'bleeding-edge', 'asynchronous', 'holistic', 'agile',
];
const NOUNS = [
  'paradigms', 'synergies', 'deliverables', 'growth vectors', 'value chains', 'learnings', 'bandwidth', 'stakeholder alignment', 'thought leadership',
  'pain points', 'unit economics', 'flywheels', 'moats', 'runway', 'onboarding funnels', 'touchpoints', 'roadmaps', 'quick wins', 'workflows',
];
/** The honest part, in brackets. */
const TRUTHS = [
  'eating lunch', 'in a call', 'fixing a typo', 'coffee', 'BRB', 'reading docs', 'actually coding', 'waiting for CI', 'it is a 5-minute thing',
  'thinking', 'reading Slack', 'procrastinating, productively', 'deep work, ping me if it is on fire', 'staring at a stack trace',
];
const EMOJI = [
  ['rocket', '🚀'], ['brain', '🧠'], ['bulb', '💡'], ['fire', '🔥'], ['dart', '🎯'], ['zap', '⚡'], ['hammer_and_wrench', '🛠️'], ['unicorn_face', '🦄'],
  ['chart_with_upwards_trend', '📈'], ['bar_chart', '📊'], ['crystal_ball', '🔮'], ['ocean', '🌊'], ['globe_with_meridians', '🌐'], ['handshake', '🤝'],
  ['money_with_wings', '💸'], ['sparkles', '✨'],
] as const;
for (const [code, glyph] of EMOJI) addGlyph(glyph, code);

/** Seeded random in [0, 1): the same seed, the same sequence. */
export function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = (h ^= h >>> 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rnd: () => number, list: readonly T[]): T => list[Math.floor(rnd() * list.length)];

/** One made-up startup status: "<verb> <adjective> <noun> (<the truth>)", the bracket on about two thirds of them. Always within STATUS_MAX. */
export function generateStartup(rnd: () => number): StatusItem {
  const [code, glyph] = pick(rnd, EMOJI);
  for (let tries = 0; ; tries++) {
    const core = pick(rnd, VERBS) + ' ' + pick(rnd, ADJECTIVES) + ' ' + pick(rnd, NOUNS);
    const text = rnd() < 0.66 ? core + ' (' + pick(rnd, TRUTHS) + ')' : core;
    if (text.length <= STATUS_MAX || tries > 8) return { code, glyph, text: text.slice(0, STATUS_MAX), pack: 'startup' };
  }
}

/** Pure: Fisher-Yates with a seeded generator; the input is not changed. */
export function shuffled<T>(list: readonly T[], rnd: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** "2026-12-14": the day a seed belongs to (local time). */
export function dayKey(now: number): string {
  const d = new Date(now);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * Pure: the suggestions of a pack for a day. "mix" is a blend: two made-up startup lines, one from the pasted startup list, then
 * one from each of the other packs in turn (the contextual ones, friday and christmas, first). `roll` is the "show me others" counter.
 */
export function suggest(pack: string, now: number, roll = 0): StatusItem[] {
  const rnd = rng(dayKey(now) + ':' + pack + ':' + roll);
  const ids = packIds(now);
  if (pack === 'mix') {
    const out: StatusItem[] = [generateStartup(rnd), generateStartup(rnd), shuffled(STARTUP, rnd)[0]];
    const others = PACKS.filter((p) => p.id !== 'startup' && ids.includes(p.id));
    const first = others.filter((p) => p.id === 'friday' || p.id === 'xmas');
    for (const p of [...first, ...shuffled(others.filter((q) => !first.includes(q)), rnd)]) out.push(shuffled(p.items, rnd)[0]);
    return out.slice(0, 9);
  }
  const p = PACKS.find((x) => x.id === pack);
  if (!p) return [];
  if (pack === 'startup') return [generateStartup(rnd), generateStartup(rnd), generateStartup(rnd), ...shuffled(p.items, rnd).slice(0, 5)];
  return shuffled(p.items, rnd).slice(0, 9);
}

/** Pure: a Slack shortcode from ":rocket:", "rocket" or the glyph itself; null when it is none of those. */
export function parseEmoji(s: string): string | null {
  const t = s.trim();
  const m = /^:?([a-z0-9_+\-']+):?$/i.exec(t);
  if (m) return m[1].toLowerCase();
  return GLYPHS[t] ?? null;
}

/** Pure: the glyph for a shortcode when we know one, else ":code:". */
export function glyphFor(code: string): string {
  for (const [g, c] of Object.entries(GLYPHS)) if (c === code) return g;
  return ':' + code + ':';
}
