/** What switchboard remembers about Slack: <state>/slack.json. Plain data; the pure helpers take it as an argument. */
import { slackFile } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { FRESH_PACK, glyphOf, type Language, type StatusItem } from './packs.ts';

export interface SlackState {
  /** The "show me others" counter of the suggestions (reset by a new day). */
  roll: number;
  rollDay: string;
  /** The last status this tool set (ms epoch); until = when it expires (null = never). */
  status?: { text: string; code: string; at: number; until: number | null } | null;
  /** The do-not-disturb this tool started with quiet mode: until = when Slack ends it by itself. */
  dnd?: { at: number; until: number } | null;
  /** Lines Haiku wrote on request (the "fresh" pack), newest first. lang absent = English. */
  fresh?: Array<{ code: string; text: string; at: number; lang?: Language }>;
}

/** How many fresh lines are kept, per language. */
export const FRESH_KEEP = 60;

/** Pure: the fresh lines of a language as suggestions; one whose shortcode is no longer known is left out. */
export function freshItems(s: SlackState, lang: Language = 'en'): StatusItem[] {
  const out: StatusItem[] = [];
  for (const f of s.fresh ?? []) {
    if (f && (f.lang ?? 'en') !== lang) continue;
    const glyph = f && typeof f.code === 'string' ? glyphOf(f.code) : null;
    if (glyph && typeof f.text === 'string' && f.text) out.push({ code: f.code, glyph, text: f.text, pack: FRESH_PACK });
  }
  return out;
}

/** Pure: new lines (of one language) in front, no text twice (case aside), at most FRESH_KEEP of each language. */
export function withFresh(s: SlackState, items: ReadonlyArray<{ code: string; text: string }>, now: number, lang: Language = 'en'): SlackState {
  const seen = new Set<string>();
  const merged = [...items.map((i) => ({ code: i.code, text: i.text, at: now, ...(lang === 'en' ? {} : { lang }) })), ...(s.fresh ?? [])].filter((f) => {
    const k = f.text.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const count: Record<string, number> = {};
  return { ...s, fresh: merged.filter((f) => { const l = f.lang ?? 'en'; count[l] = (count[l] ?? 0) + 1; return count[l] <= FRESH_KEEP; }) };
}

export const EMPTY_SLACK: SlackState = { roll: 0, rollDay: '' };

export function readSlackState(): SlackState {
  const s = readJson<Partial<SlackState>>(slackFile());
  return { ...EMPTY_SLACK, ...(s && typeof s === 'object' ? s : {}) } as SlackState;
}

export function writeSlackState(s: SlackState): void {
  writeJsonAtomic(slackFile(), s);
}

export function updateSlackState(f: (s: SlackState) => SlackState): SlackState {
  const next = f(readSlackState());
  writeSlackState(next);
  return next;
}

/** Pure: the roll counter for this day (a new day starts again at 0). */
export function rollFor(s: SlackState, day: string): number {
  return s.rollDay === day ? s.roll : 0;
}

/** Pure: the last status, unless it has expired. */
export function currentStatus(s: SlackState, now: number): { text: string; code: string; until: number | null } | null {
  const st = s.status;
  if (!st || !st.text) return null;
  if (st.until !== null && st.until <= now) return null;
  return { text: st.text, code: st.code, until: st.until };
}
