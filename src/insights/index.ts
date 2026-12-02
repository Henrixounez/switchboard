/**
 * The Insights tab as text: the sub-view strip, the period, the legend and the chosen view's lines. One entry for the dashboard
 * (layout.ts), `sb insights` and the tests: readInsights gathers a view's data from disk, insightsFrame draws it.
 */
import { strWidth, visibleWidth } from '../dash/text.ts';
import type { Paint } from '../dash/timeline.ts';
import { readBurn, burnView } from './burn.ts';
import { readCi, ciView } from './ci.ts';
import { readCost, costView } from './cost.ts';
import { readHeatmap, heatmapView } from './heatmap.ts';
import { readLeadtime, leadtimeView } from './leadtime.ts';
import { readReleases, releasesView } from './releases.ts';
import { readSwimlane, swimlaneView } from './swimlane.ts';
import { PERIODS, VIEWS, type InsightsUi, type InsightsView, type ReadDeps, type ViewLink, type ViewOpts, type ViewOut } from './types.ts';

/** Reads one view's data from the caches already on disk (no GitLab call). Never throws: a missing file is an empty view. */
export function readInsights(view: InsightsView, d: ReadDeps): unknown {
  try {
    switch (view) {
      case 'heatmap': return readHeatmap(d);
      case 'leadtime': return readLeadtime(d);
      case 'ci': return readCi(d);
      case 'cost': return readCost(d);
      case 'swimlane': return readSwimlane(d);
      case 'releases': return readReleases(d);
      case 'burn': return readBurn(d);
    }
  } catch { return null; }
}

/** Pure: one view's lines for a width. A reader that failed (null) draws the degrade message. */
export function insightsView(view: InsightsView, data: unknown, o: ViewOpts): ViewOut {
  if (data == null) return { lines: [' ' + o.c('90', 'not enough data yet (0 days recorded)')], legend: VIEWS.find((v) => v.id === view)?.label ?? view };
  switch (view) {
    case 'heatmap': return heatmapView(data as never, o);
    case 'leadtime': return leadtimeView(data as never, o);
    case 'ci': return ciView(data as never, o);
    case 'cost': return costView(data as never, o);
    case 'swimlane': return swimlaneView(data as never, o);
    case 'releases': return releasesView(data as never, o);
    case 'burn': return burnView(data as never, o);
  }
}

export interface InsightsFrame {
  /** The page: strip, legend, blank, then the view (the tab scrolls it as one page). */
  lines: string[];
  /** The sub-tab names and the period choices on line 0, as column spans, for the mouse. */
  strip: Array<{ view: InsightsView; x0: number; x1: number }>;
  periods: Array<{ days: number; x0: number; x1: number }>;
  count?: number;
  /** Lead time: the page line of the picked row, and what each pickable row opens. */
  selLine?: number;
  links?: ViewLink[];
}

/** Rows above the view: strip, legend, blank. */
export const HEAD_ROWS = 3;

/** The period each view really shows (the heatmap draws a row per day: 14 at most). */
export const periodOf = (view: InsightsView, days: number): number => (view === 'heatmap' ? Math.min(days, 14) : days);

export function insightsFrame(data: unknown, ui: InsightsUi, o: { w: number; h: number; now: number; c: Paint }): InsightsFrame {
  const { c } = o;
  const strip: InsightsFrame['strip'] = [];
  let line = '';
  let x = 1;
  for (const v of VIEWS) {
    const on = v.id === ui.view;
    const wv = strWidth(v.short) + (on ? 2 : 0);
    strip.push({ view: v.id, x0: x, x1: x + wv });
    line += (line ? '  ' : '') + (on ? c('1;7', ' ' + v.short + ' ') : c('90', v.short));
    x += wv + 2;
  }
  // the period, right-aligned: "7d 14d 30d (+/−)"
  const per = PERIODS.map((p) => ({ p, text: p + 'd' }));
  const perW = per.reduce((a, p) => a + strWidth(p.text) + (p.p === ui.days ? 2 : 0), 0) + (per.length - 1) * 2 + strWidth('  +/−');
  const periods: InsightsFrame['periods'] = [];
  let right = '';
  if (o.w - x - perW >= 3) {
    let px = o.w - perW - 1;
    for (const p of per) {
      const on = p.p === ui.days;
      const wp = strWidth(p.text) + (on ? 2 : 0);
      periods.push({ days: p.p, x0: px, x1: px + wp });
      right += (right ? '  ' : '') + (on ? c('1;7', ' ' + p.text + ' ') : c('90', p.text));
      px += wp + 2;
    }
    right += c('90', '  +/−');
  }
  const out = viewOut(data, ui, o);
  const gap = right ? Math.max(1, o.w - 1 - visibleWidth(' ' + line) - visibleWidth(right)) : 0;
  const lines = [' ' + line + (right ? ' '.repeat(gap) + right : ''), ' ' + c('90', out.legend), '', ...out.lines];
  return { lines, strip, periods, count: out.count, selLine: out.selLine === undefined ? undefined : out.selLine + HEAD_ROWS, links: out.links };
}

function viewOut(data: unknown, ui: InsightsUi, o: { w: number; h: number; now: number; c: Paint }): ViewOut {
  return insightsView(ui.view, data, { w: o.w, h: Math.max(1, o.h - HEAD_ROWS), now: o.now, days: periodOf(ui.view, ui.days), c: o.c, mode: ui.mode, sel: ui.sel });
}
