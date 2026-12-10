/** The keys of the services page (S): choose, start / stop, restart, all. Pure; the runner performs the action. */
import type { DashCtx, Key, Reduced, UiState } from './keys.ts';

export function openServices(ui: UiState, ctx: DashCtx): Reduced {
  const sel = ctx.order.find((r) => r.s.id === ui.selectedId) ?? null;
  const root = sel?.info?.repoRoot ?? null;
  if (!root) return { ui: { ...ui, flash: 'S: select a session that works in a git checkout first' }, action: null };
  return { ui: { ...ui, services: { at: 0, root }, toast: null, flash: null }, action: null };
}

export function servicesKey(ui: UiState, st: { at: number; root: string }, key: Key, ctx: DashCtx): Reduced {
  const v = ctx.services && ctx.services.root === st.root ? ctx.services : null;
  const rows = v?.rows ?? [];
  const at = Math.max(0, Math.min(st.at, rows.length - 1));
  const sel = rows[at] ?? null;
  const close: Reduced = { ui: { ...ui, flash: null, services: null }, action: null };
  const move = (n: number): Reduced => ({ ui: { ...ui, flash: null, services: { ...st, at: Math.max(0, Math.min(n, Math.max(0, rows.length - 1))) } }, action: null });
  const act = (op: 'start' | 'stop' | 'restart' | 'start-all' | 'stop-all', name?: string): Reduced => ({ ui: { ...ui, flash: null }, action: { t: 'service', op, root: st.root, ...(name ? { name } : {}) } });
  const toggle = (): Reduced => (!sel ? { ui: { ...ui, flash: 'no service here (see the config hint)' }, action: null } : act(sel.state === 'up' || sel.state === 'starting' ? 'stop' : 'start', sel.name));
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'esc': case 'left': return close;
    case 'up': return move(at - 1);
    case 'down': return move(at + 1);
    case 'enter': return toggle();
    case 'char':
      if (key.ch === ' ') return toggle();
      if (key.ch === 'j') return move(at + 1);
      if (key.ch === 'k') return move(at - 1);
      if (key.ch === 'h' || key.ch === 'S') return close;
      if (key.ch === 'r') return sel ? act('restart', sel.name) : { ui, action: null };
      if (key.ch === 'A') return rows.length ? act('start-all') : { ui, action: null };
      if (key.ch === 'X') return rows.length ? act('stop-all') : { ui, action: null };
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    default: return { ui, action: null };
  }
}
