/** The keys of the update overlay (U): open it, apply, check again, reload. Pure; the runner performs the actions. */
import { applyRefusal } from './update-pane.ts';
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';

/** U anywhere: reload when the installed copy changed under this dashboard, else the overlay. */
export function openUpdate(ui: UiState, ctx: DashCtx): Reduced {
  if (ctx.update?.reload) return { ui: { ...ui, flash: null }, action: { t: 'update-reload' } };
  return { ui: { ...ui, update: { at: 0 }, toast: null, flash: null }, action: null };
}

/** The overlay's keys: U / y update now, c check now, ↑↓ / j k scroll, esc / ← / h close, q quits (and U reloads once the copy changed). */
export function updateKey(ui: UiState, st: { at: number }, key: Key, ctx: DashCtx): Reduced {
  const close: Reduced = { ui: { ...ui, flash: null, update: null }, action: null };
  const to = (n: number): Reduced => ({ ui: { ...ui, flash: null, update: { at: Math.max(0, Math.min(n, Math.max(0, (ctx.update?.state?.subjects.length ?? 1) - 1))) } }, action: null });
  const apply = (): Reduced => {
    if (ctx.update?.reload) return { ui: { ...ui, update: null, flash: null }, action: { t: 'update-reload' } };
    const why = applyRefusal(ctx.update);
    if (why) return { ui: { ...ui, flash: why }, action: null };
    return { ui: { ...ui, flash: 'updating: pull, tests, copy …' }, action: { t: 'update-apply' } };
  };
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'esc': case 'left': return close;
    case 'up': return to(st.at - 1);
    case 'down': return to(st.at + 1);
    case 'pgup': return to(st.at - 10);
    case 'pgdn': return to(st.at + 10);
    case 'char':
      if (key.ch === 'U' || key.ch === 'y') return apply();
      if (key.ch === 'c') return ctx.update?.busy ? { ui: { ...ui, flash: 'an update is already running' }, action: null } : { ui: { ...ui, flash: 'checking origin/main …' }, action: { t: 'update-check' } };
      if (key.ch === 'j') return to(st.at + 1);
      if (key.ch === 'k') return to(st.at - 1);
      if (key.ch === 'h') return close;
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    default: return { ui, action: null };
  }
}
