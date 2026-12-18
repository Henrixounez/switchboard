/** The keys of the Slack status page (Y): choose, set, change the pack or the duration, write one, clear. Pure; the runner performs the action. */
import { STATUS_DURATIONS, endsAt } from '../slack/actions.ts';
import { packIds } from '../slack/packs.ts';
import { statusItems, type StatusUi } from './status-pane.ts';
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';

/** Y anywhere: the page, on the first pack, with the roll Slack's numbering (sb status <n>) uses. */
export function openStatus(ui: UiState, ctx: DashCtx): Reduced {
  // opening the page also looks for a stored token (the runner asks the Keychain once, here)
  return { ui: { ...ui, status: { at: 0, pack: 0, dur: 0, roll: ctx.slack?.roll ?? 0 }, toast: null, flash: null }, action: { t: 'slack', op: 'check' } };
}

const ENABLE_ASK = 'turn ON slack.enabled? switchboard may then change your Slack status and snooze your Slack notifications (needs the token from sb slack setup)';

export function statusKey(ui: UiState, st: StatusUi, key: Key, ctx: DashCtx, now: number): Reduced {
  const lang = ctx.slack?.language ?? 'en';
  const items = statusItems(st, now, ctx.slack?.fresh, lang);
  const put = (p: Partial<StatusUi>): Reduced => ({ ui: { ...ui, flash: null, status: { ...st, ...p } }, action: null });
  const move = (n: number) => put({ at: Math.max(0, Math.min(items.length - 1, n)) });
  const packs = packIds(now).length;
  const pack = (n: number) => put({ pack: (st.pack + n + packs) % packs, at: 0 });
  const longer = (n: number) => put({ dur: (st.dur + n + STATUS_DURATIONS.length) % STATUS_DURATIONS.length });
  const set = (i: number): Reduced => {
    const it = items[i];
    if (!it) return { ui, action: null };
    if (ctx.slack && !ctx.slack.enabled) return { ui: { ...ui, flash: 'Slack is off: press E to turn it on' }, action: null };
    if (ctx.slack?.token === 'no') return { ui: { ...ui, flash: 'no Slack token yet: press p to paste it' }, action: null };
    const until = endsAt(STATUS_DURATIONS[st.dur].minutes, it.minutes, now);
    return { ui: { ...ui, flash: 'setting ' + it.glyph + ' …', status: { ...st, at: i } }, action: { t: 'slack', op: 'set', code: it.code, text: it.text, until } };
  };
  const clear: Reduced = { ui: { ...ui, flash: 'clearing the status …' }, action: { t: 'slack', op: 'clear' } };
  const reroll = (): Reduced => ({ ui: { ...ui, flash: null, status: { ...st, roll: st.roll + 1, at: 0 } }, action: { t: 'slack', op: 'roll', roll: st.roll + 1 } });
  // E: Slack on (asks y/N, like the settings screen) or off; p: the token, typed at a masked prompt; v: check the connection
  const toggle: Reduced = ctx.slack?.enabled
    ? { ui: { ...ui, flash: null }, action: { t: 'setting', id: 'slack.enabled', value: false } }
    : { ui: { ...ui, flash: null, confirm: { text: ENABLE_ASK, action: { t: 'setting', id: 'slack.enabled', value: true } } }, action: null };
  const token: Reduced = { ui: { ...ui, flash: null, prompt: { kind: 'slacktoken', id: 'slacktoken', label: 'token', buf: '' } }, action: null };
  const verify: Reduced = { ui: { ...ui, flash: 'checking the connection …' }, action: { t: 'slack', op: 'verify' } };
  const prompt = (buf: string): Reduced => ({ ui: { ...ui, flash: null, prompt: { kind: 'status', id: 'status', label: 'status', buf, cur: buf.length } }, action: null });
  // e: the highlighted line in the prompt, emoji included, to change a word before it goes to Slack; w: your own words from nothing
  const edit = (): Reduced => { const it = items[st.at]; return prompt(it ? ':' + it.code + ': ' + it.text : ''); };
  // the library search: every key but the cursor, enter, tab (edit) and esc types into the query
  if (typeof st.q === 'string') {
    const find = (q: string): Reduced => put({ q, at: 0 });
    switch (key.t) {
      case 'cancel': return { ui, action: { t: 'quit' } };
      case 'esc': return put({ q: null, at: 0 });
      case 'up': return move(st.at - 1);
      case 'down': return move(st.at + 1);
      case 'pgup': return move(st.at - 8);
      case 'pgdn': return move(st.at + 8);
      // letters are typed, so the duration moves with the arrows here (they change the pack on the suggestions page, which the search has none of)
      case 'left': return longer(-1);
      case 'right': return longer(1);
      case 'enter': return set(st.at);
      case 'tab': return edit();
      case 'backspace': return find(st.q.slice(0, -1));
      case 'clear': return find('');
      case 'char': return find(st.q + key.ch);
      default: return { ui, action: null };
    }
  }
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'esc': return { ui: { ...ui, flash: null, status: null }, action: null };
    case 'up': return move(st.at - 1);
    case 'down': return move(st.at + 1);
    case 'left': return pack(-1);
    case 'right': return pack(1);
    case 'tab': return pack(1);
    case 'enter': return set(st.at);
    case 'char': {
      const ch = key.ch;
      if (/^[1-9]$/.test(ch)) return set(Number(ch) - 1);
      if (ch === 'Y') return { ui: { ...ui, flash: null, status: null }, action: null };
      if (ch === 'j') return move(st.at + 1);
      if (ch === 'k') return move(st.at - 1);
      if (ch === 'h') return pack(-1);
      if (ch === 'l') return pack(1);
      if (ch === 't' || ch === '+' || ch === '=') return longer(1);
      if (ch === '-' || ch === '_') return longer(-1);
      if (ch === '/') return put({ q: '', at: 0 });
      if (ch === 'r') return reroll();
      if (ch === 'c') return clear;
      if (ch === 'e') return edit();
      if (ch === 'w') return prompt('');
      if (ch === 'f') return { ui: { ...ui, flash: 'asking Haiku for a fresh batch …' }, action: { t: 'slack', op: 'fresh', pack: packIds(now)[Math.min(st.pack, packIds(now).length - 1)] } };
      // L: the suggestions in the other language (slack.language, written to config.json like any setting)
      if (ch === 'L') return { ui: { ...ui, flash: null, status: { ...st, at: 0 } }, action: { t: 'setting', id: 'slack.language', value: lang === 'fr' ? 'en' : 'fr' } };
      if (ch === 'E') return toggle;
      if (ch === 'p') return token;
      if (ch === 'v') return verify;
      if (ch === ' ') return set(st.at);
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    }
    default: return { ui, action: null };
  }
}
