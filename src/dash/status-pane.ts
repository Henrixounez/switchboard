/**
 * The Slack status page (Y): today's suggestions by pack, the duration, what is set now. Pure: the runner reads slack.json and hands the
 * result in as a SlackView; the suggestions come from src/slack/packs.ts, seeded by the day and the roll counter.
 */
import { STATUS_DURATIONS } from '../slack/actions.ts';
import { LANGUAGES, glyphFor, packIds, packLabel, suggest, type Language, type StatusItem } from '../slack/packs.ts';
import { clipW } from './text.ts';

export interface SlackView {
  enabled: boolean;
  /** The roll counter stored for today (what sb status <n> uses). */
  roll: number;
  /** The last status this tool set and has not expired. */
  current: { text: string; code: string; until: number | null } | null;
  /** The Slack snooze started with quiet mode, while it lasts. */
  dnd: number | null;
  /** The lines Haiku wrote on request (the "fresh" pack) in the language on screen, newest first. */
  fresh?: StatusItem[];
  /** slack.language: the language of the suggestions (en when absent). */
  language?: Language;
  /** Is a token stored? Read when the page opens (the Keychain is not asked at every refresh): unknown until then. */
  token?: 'yes' | 'no' | 'unknown';
}

/** The page's own state: the suggestion under the cursor, the pack (an index of packIds), the duration (an index of STATUS_DURATIONS), the roll. */
export interface StatusUi { at: number; pack: number; dur: number; roll: number }

type Paint = (code: string, s: string) => string;

/** Pure: the suggestions the page shows. */
export function statusItems(st: StatusUi, now: number, fresh: readonly StatusItem[] = [], lang: Language = 'en'): StatusItem[] {
  const ids = packIds(now);
  return suggest(ids[Math.max(0, Math.min(st.pack, ids.length - 1))], now, st.roll, fresh, lang);
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function statusPane(st: StatusUi, v: SlackView | undefined, w: number, h: number, c: Paint, now: number): { lines: string[]; entries: Array<{ y: number; value: string }> } {
  const tw = Math.max(10, w - 2);
  const lines: string[] = [' ' + c('1', 'slack status') + c('90', clipW('  suggestions for today; enter sets one, 1-9 sets that one at once', Math.max(4, tw - 14)))];
  const cur = v?.current ?? null;
  lines.push(' ' + (cur ? c('1;32', clipW(glyphFor(cur.code) + ' ' + cur.text + (cur.until ? '  (until ' + hhmm(cur.until) + ')' : ''), tw - 1)) : c('90', 'nothing set from here')) + (v?.dnd && v.dnd > now ? c('35', '  · notifications snoozed until ' + hhmm(v.dnd)) : ''));
  // setup: what is missing, and the key that fixes it
  if (v && (!v.enabled || v.token === 'no')) {
    const mark = (ok: boolean) => (ok ? c('32', '✓') : c('31', '✗'));
    lines.push(' ' + c('33', 'setup ') + mark(v.enabled) + ' Slack on (E)   ' + mark(v.token === 'yes') + ' token (p paste)   ' + c('90', 'v check'));
  } else lines.push('');
  const ids = packIds(now);
  const pi = Math.max(0, Math.min(st.pack, ids.length - 1));
  // the pack names, clipped to the pane (the cursor's pack always shows: the row scrolls to it)
  const chips = ids.map((id, i) => ({ id, i, text: i === pi ? '[' + packLabel(id) + ']' : ' ' + packLabel(id) + ' ' }));
  let from = 0;
  while (from < pi && chips.slice(from, pi + 1).reduce((n, x) => n + x.text.length, 0) > tw - 2) from++;
  lines.push(' ' + (from > 0 ? c('90', '‹') : '') + chips.slice(from).map((x) => (x.i === pi ? c('1;36', x.text) : c('90', x.text))).join(''));
  lines.push('');
  const lang = v?.language ?? 'en';
  const items = statusItems(st, now, v?.fresh, lang);
  const entries: Array<{ y: number; value: string }> = [];
  items.forEach((it, i) => {
    const sel = i === st.at;
    entries.push({ y: lines.length, value: String(i) });
    const hint = it.minutes ? (it.minutes >= 60 ? it.minutes / 60 + 'h' : it.minutes + 'm') : '';
    lines.push(' ' + (sel ? c('1;36', '▸ ') : '  ') + c('90', String(i + 1) + ' ') + it.glyph + ' ' + (sel ? c('1', clipW(it.text, tw - 12)) : clipW(it.text, tw - 12)) + (hint ? c('90', '  ' + hint) : ''));
  });
  if (!items.length) lines.push(' ' + c('90', clipW(ids[pi] === 'fresh' ? 'nothing here yet: press f to ask Haiku for a fresh batch (one model call)' : 'nothing in this pack', tw - 1)));
  lines.push('');
  lines.push(' ' + c('90', 'for ') + STATUS_DURATIONS.map((x, i) => (i === st.dur ? c('1;36', '[' + x.label + ']') : c('90', ' ' + x.label + ' '))).join('') + c('90', '   in ') + LANGUAGES.map((x) => (x === lang ? c('1;36', '[' + x + ']') : c('90', ' ' + x + ' '))).join(''));
  while (lines.length < h - 2) lines.push('');
  lines.push(' ' + c('90', clipW('↑↓ choose · ←→ pack · enter set · t duration · r others · f fresh (Haiku)', tw)));
  lines.push(' ' + c('90', clipW('c clear · e edit · w write · L language · E Slack on/off · p token · v check · esc back', tw)));
  return { lines: lines.slice(0, h), entries: entries.filter((e) => e.y < h) };
}
