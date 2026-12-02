/**
 * Keys of the Insights tab, pure. ←→ (h l) and [ ] walk the sub-views (on swimlanes ↑↓ pick a session),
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

export const INSIGHTS_HELP = 'Insights: ←→ or [ ] view · + / − period · m heatmap / burn / lead-time mode · ↑↓ scroll (swimlanes: pick a session, burn: a window, lead time: a row · enter / o its MR · r its release · y / Y copy the link) · I or esc back';

export function insightsKey(ui: UiState, key: Key, ctx: DashCtx, now: number, reduce: Reduce): Reduced | null {
  const iu: InsightsUi = ui.insights ?? INSIGHTS_DEFAULT;
  const set = (p: Partial<InsightsUi>, extra: Partial<UiState> = {}): Reduced => ({ ui: { ...ui, insights: { ...iu, ...p }, ...extra }, action: null });
  const swim = iu.view === 'swimlane';
  /** ↑↓ pick an entry (a swimlane session, a burn window) instead of scrolling. */
  const pick = swim || iu.view === 'burn' || iu.view === 'leadtime';
  /** Lead time: open (or copy) the picked row's merge request or release. */
  const openLink = (what: 'mr' | 'release', kind: 'open' | 'copy-url'): Reduced => {
    const links = ctx.insightsLinks ?? [];
    const l = links[Math.max(0, Math.min(iu.sel, links.length - 1))]?.[what];
    return l ? { ui, action: { t: 'gl-link', kind, url: l.url, label: l.label } } : { ui: { ...ui, flash: 'no ' + (what === 'mr' ? 'merge request' : 'release') + ' link known for that row' }, action: null };
  };
  const view = (d: -1 | 1): Reduced => {
    const i = VIEW_IDS.indexOf(iu.view);
    const next = VIEW_IDS[Math.max(0, Math.min(VIEW_IDS.length - 1, i + d))];
    return next === iu.view ? { ui, action: null } : set({ view: next, sel: 0 }, { listOff: 0 });
  };
  const period = (d: -1 | 1): Reduced => {
    const i = Math.max(0, PERIODS.indexOf(iu.days));
    const days = PERIODS[Math.max(0, Math.min(PERIODS.length - 1, i + d))] as Period;
    return set({ days });
  };
  const move = (d: number): Reduced => (pick ? set({ sel: Math.max(0, iu.sel + d) }) : { ui: { ...ui, listOff: Math.max(0, (ui.listOff ?? 0) + d) }, action: null });
  switch (key.t) {
    case 'enter': return iu.view === 'leadtime' ? openLink('mr', 'open') : { ui, action: null };
    case 'esc': return { ui: back(ui), action: null };
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'left': return view(-1);
    case 'right': return view(1);
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return pick ? move(-5) : move(-10);
    case 'pgdn': return pick ? move(5) : move(10);
    case 'tab': return { ui: goTab(ui, nextTab('insights'), 'insights'), action: null };
    case 'btab': return { ui: goTab(ui, prevTab('insights'), 'insights'), action: null };
    case 'char': {
      const ch = key.ch;
      if (iu.view === 'leadtime' && (ch === 'o' || ch === 'r' || ch === 'y' || ch === 'Y')) return openLink(ch === 'r' || ch === 'Y' ? 'release' : 'mr', ch === 'y' || ch === 'Y' ? 'copy-url' : 'open');
      if (ch === 'I') return { ui: back(ui), action: null };
      if (ch === 'T') return { ui: goTab(ui, 'day', 'insights'), action: null };
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      if (ch === '[') return view(-1);
      if (ch === ']') return view(1);
      if (ch === 'h') return view(-1);
      if (ch === 'l') return view(1);
      if (ch === 'j') return move(1);
      if (ch === 'k') return move(-1);
      if (ch === '+' || ch === '=') return period(1);
      if (ch === '-' || ch === '_' || ch === '−') return period(-1);
      if (ch === 'm') return iu.view === 'heatmap' || iu.view === 'burn' || iu.view === 'leadtime' ? set({ mode: iu.mode === 'working' ? 'waiting' : 'working' }) : { ui: { ...ui, flash: 'm flips the heatmap (working / waiting), the burn (tokens / cost) and the lead time (calendar / proportional)' }, action: null };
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
