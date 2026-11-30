/**
 * Keys of the Insights tab, pure. ←→ (h l) and [ ] walk the sub-views (swimlanes keep ←→ for nothing: ↑↓ pick a session there),
 * + / − the period (7 / 14 / 30 days), m flips the heatmap between "working" and "waited on you" (the burn: tokens / cost), ↑↓ (j k, pgup pgdn) scroll the
 * page, I or esc go back to the tab I was pressed on, T the Day tab, tab the next tab, space the next attention entry, q quits.
 * ? , and the digits run as anywhere else (null: reduceDash carries on); anything else only says the keys.
 */
import type { Key, DashCtx, Reduced, UiState } from './keys.ts';
import type { Tab } from './cockpit.ts';
import { goTab, nextTab, prevTab } from './board-keys.ts';
import { INSIGHTS_DEFAULT, PERIODS, VIEW_IDS, VIEWS, type InsightsUi, type Period } from '../insights/types.ts';

type Reduce = (ui: UiState, key: Key, ctx: DashCtx, now: number) => Reduced;

/** Arriving on the Insights tab: from `from` (I and esc go back there), at the top, the sub-view and period kept from the last visit. */
export function toInsights(ui: UiState, from: Tab): UiState {
  return { ...ui, tab: 'insights', insightsFrom: from === 'insights' ? ui.insightsFrom ?? 'agents' : from, focus: 'list', listOff: 0, insights: ui.insights ?? INSIGHTS_DEFAULT };
}

const back = (ui: UiState): UiState => ({ ...ui, tab: ui.insightsFrom && ui.insightsFrom !== 'insights' ? ui.insightsFrom : 'agents', focus: 'list' });

export const INSIGHTS_HELP = 'Insights: ←→ or [ ] view · + / − period · m heatmap / burn mode · ↑↓ scroll (swimlanes: pick a session, burn: a window) · I or esc back';

export function insightsKey(ui: UiState, key: Key, ctx: DashCtx, now: number, reduce: Reduce): Reduced | null {
  const iu: InsightsUi = ui.insights ?? INSIGHTS_DEFAULT;
  const set = (p: Partial<InsightsUi>, extra: Partial<UiState> = {}): Reduced => ({ ui: { ...ui, insights: { ...iu, ...p }, ...extra }, action: null });
  const swim = iu.view === 'swimlane';
  /** ↑↓ pick an entry (a swimlane session, a burn window) instead of scrolling. */
  const pick = swim || iu.view === 'burn';
  const view = (d: -1 | 1): Reduced => {
    const i = VIEW_IDS.indexOf(iu.view);
    const next = VIEW_IDS[Math.max(0, Math.min(VIEW_IDS.length - 1, i + d))];
    return next === iu.view ? { ui, action: null } : set({ view: next, sel: 0 }, { listOff: 0 });
  };
  const arrow = (d: -1 | 1): Reduced => (swim ? { ui: { ...ui, flash: 'swimlanes: ↑↓ pick a session · [ ] change view' }, action: null } : view(d));
  const period = (d: -1 | 1): Reduced => {
    const i = Math.max(0, PERIODS.indexOf(iu.days));
    const days = PERIODS[Math.max(0, Math.min(PERIODS.length - 1, i + d))] as Period;
    return set({ days });
  };
  const move = (d: number): Reduced => (pick ? set({ sel: Math.max(0, iu.sel + d) }) : { ui: { ...ui, listOff: Math.max(0, (ui.listOff ?? 0) + d) }, action: null });
  switch (key.t) {
    case 'esc': return { ui: back(ui), action: null };
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'left': return arrow(-1);
    case 'right': return arrow(1);
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return pick ? move(-5) : move(-10);
    case 'pgdn': return pick ? move(5) : move(10);
    case 'tab': return { ui: goTab(ui, nextTab('insights'), 'insights'), action: null };
    case 'btab': return { ui: goTab(ui, prevTab('insights'), 'insights'), action: null };
    case 'char': {
      const ch = key.ch;
      if (ch === 'I') return { ui: back(ui), action: null };
      if (ch === 'T') return { ui: goTab(ui, 'day', 'insights'), action: null };
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      if (ch === '[') return view(-1);
      if (ch === ']') return view(1);
      if (ch === 'h') return arrow(-1);
      if (ch === 'l') return arrow(1);
      if (ch === 'j') return move(1);
      if (ch === 'k') return move(-1);
      if (ch === '+' || ch === '=') return period(1);
      if (ch === '-' || ch === '_' || ch === '−') return period(-1);
      if (ch === 'm') return iu.view === 'heatmap' || iu.view === 'burn' ? set({ mode: iu.mode === 'working' ? 'waiting' : 'working' }) : { ui: { ...ui, flash: 'm flips the heatmap (working / waiting) and the burn (tokens / cost)' }, action: null };
      if (ch === ' ') {
        // the next thing that needs you is on another tab: go there as space would from it
        const r = reduce({ ...ui, tab: ui.insightsFrom && ui.insightsFrom !== 'insights' ? ui.insightsFrom : 'agents' }, key, ctx, now);
        return r.ui.tab === 'insights' ? { ui: { ...r.ui, tab: 'insights' }, action: r.action } : r;
      }
      if (ch === '?' || ch === ',' || /^[0-9]$/.test(ch)) return null;
      return { ui: { ...ui, flash: INSIGHTS_HELP }, action: null };
    }
    default: return { ui, action: null };
  }
}
