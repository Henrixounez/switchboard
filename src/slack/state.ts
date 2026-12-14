/** What switchboard remembers about Slack: <state>/slack.json. Plain data; the pure helpers take it as an argument. */
import { slackFile } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface SlackState {
  /** The "show me others" counter of the suggestions (reset by a new day). */
  roll: number;
  rollDay: string;
  /** The last status this tool set (ms epoch); until = when it expires (null = never). */
  status?: { text: string; code: string; at: number; until: number | null } | null;
  /** The do-not-disturb this tool started with quiet mode: until = when Slack ends it by itself. */
  dnd?: { at: number; until: number } | null;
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
