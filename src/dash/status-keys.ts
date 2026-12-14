/** The keys of the Slack status page (Y): choose, set, change the pack or the duration, write one, clear. Pure; the runner performs the action. */
import { STATUS_DURATIONS, endsAt } from '../slack/actions.ts';
import { packIds } from '../slack/packs.ts';
import { statusItems, type StatusUi } from './status-pane.ts';
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';

/** Y anywhere: the page, on the first pack, with the roll Slack's numbering (sb status <n>) uses. */
export function openStatus(ui: UiState, ctx: DashCtx): Reduced {
  return { ui: { ...ui, status: { at: 0, pack: 0, dur: 0, roll: ctx.slack?.roll ?? 0 }, toast: null, flash: null }, action: null };
}

export function statusKey(ui: UiState, st: StatusUi, key: Key, ctx: DashCtx, now: number): Reduced {
  const items = statusItems(st, now);
  const put = (p: Partial<StatusUi>): Reduced => ({ ui: { ...ui, flash: null, status: { ...st, ...p } }, action: null });
  const move = (n: number) => put({ at: Math.max(0, Math.min(items.length - 1, n)) });
  const packs = packIds(now).length;
  const pack = (n: number) => put({ pack: (st.pack + n + packs) % packs, at: 0 });
  const longer = (n: number) => put({ dur: (st.dur + n + STATUS_DURATIONS.length) % STATUS_DURATIONS.length });
  const set = (i: number): Reduced => {
    const it = items[i];
    if (!it) return { ui, action: null };
    if (ctx.slack && !ctx.slack.enabled) return { ui: { ...ui, flash: 'Slack is off: set "slack": { "enabled": true } in config.json' }, action: null };
    const until = endsAt(STATUS_DURATIONS[st.dur].minutes, it.minutes, now);
    return { ui: { ...ui, flash: 'setting ' + it.glyph + ' …', status: { ...st, at: i } }, action: { t: 'slack', op: 'set', code: it.code, text: it.text, until } };
  };
  const clear: Reduced = { ui: { ...ui, flash: 'clearing the status …' }, action: { t: 'slack', op: 'clear' } };
  const reroll = (): Reduced => ({ ui: { ...ui, flash: null, status: { ...st, roll: st.roll + 1, at: 0 } }, action: { t: 'slack', op: 'roll', roll: st.roll + 1 } });
  const write: Reduced = { ui: { ...ui, flash: null, prompt: { kind: 'status', id: 'status', label: 'status', buf: '' } }, action: null };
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
      if (ch === 'r') return reroll();
      if (ch === 'c') return clear;
      if (ch === 'e') return write;
      if (ch === ' ') return set(st.at);
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    }
    default: return { ui, action: null };
  }
}
