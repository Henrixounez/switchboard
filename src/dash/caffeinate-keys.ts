/** The keys of the keep-awake overlay (K): choose, start, stop, change the duration. Pure; the runner performs the action. */
import { CAFF_DURATIONS } from '../caffeinate/state.ts';
import { CAFF_ROWS } from './caffeinate-pane.ts';
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';

/** K anywhere: the overlay, the cursor on the mode that runs (else the first). */
export function openCaffeinate(ui: UiState, ctx: DashCtx): Reduced {
  const s = ctx.caffeinate?.state ?? null;
  return { ui: { ...ui, caffeinate: { at: s?.flags === '-dims' ? 1 : 0, dur: 0 }, toast: null, flash: null }, action: null };
}

export function caffeinateKey(ui: UiState, st: { at: number; dur: number }, key: Key, ctx: DashCtx): Reduced {
  const running = !!ctx.caffeinate?.state;
  const put = (p: Partial<{ at: number; dur: number }>): Reduced => ({ ui: { ...ui, flash: null, caffeinate: { ...st, ...p } }, action: null });
  const move = (n: number) => put({ at: Math.max(0, Math.min(CAFF_ROWS - 1, n)) });
  const longer = (n: number) => put({ dur: (st.dur + n + CAFF_DURATIONS.length) % CAFF_DURATIONS.length });
  const start = (display: boolean): Reduced => ({ ui: { ...ui, flash: null }, action: { t: 'caffeinate', op: 'start', display, seconds: CAFF_DURATIONS[st.dur] ?? null } });
  const stop: Reduced = { ui: { ...ui, flash: null }, action: { t: 'caffeinate', op: 'stop' } };
  const apply = (): Reduced => (st.at === 2 ? (running ? stop : { ui: { ...ui, flash: 'nothing is running' }, action: null }) : start(st.at === 1));
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'esc': case 'left': return { ui: { ...ui, flash: null, caffeinate: null }, action: null };
    case 'up': return move(st.at - 1);
    case 'down': return move(st.at + 1);
    case 'right': return longer(1);
    case 'enter': return apply();
    case 'char':
      if (key.ch === 'K') return running ? stop : start(st.at === 1);
      if (key.ch === ' ') return apply();
      if (key.ch === 'j') return move(st.at + 1);
      if (key.ch === 'k') return move(st.at - 1);
      if (key.ch === 'h') return { ui: { ...ui, flash: null, caffeinate: null }, action: null };
      if (key.ch === 't' || key.ch === '+' || key.ch === '=' || key.ch === 'l') return longer(1);
      if (key.ch === '-' || key.ch === '_') return longer(-1);
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    default: return { ui, action: null };
  }
}
