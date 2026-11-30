/**
 * View 1, the week heatmap: one row per day, one column per hour, a cell's shade = sessions working at once in that hour (average
 * concurrency: session-hours of working in the hour), or with m the time sessions waited on you (needs-you). The right column totals
 * the day's working and waiting hours. From events.jsonl only: every stretch is capped like the day report (WORKING_CAP_MS).
 */
import { padW } from '../dash/text.ts';
import { HOUR_MS, dayLabel, fmtHours, hbar, lastDays, notEnough, shade } from './charts.ts';
import { readEventsCached, recordedDays, spansOf, type Span } from './events.ts';
import type { ReadDeps, ViewOpts, ViewOut } from './types.ts';

export interface HeatmapData {
  /** Local midnights, oldest first (today last); the window is the last `days` days, 14 at most. */
  days: number[];
  /** Hours (fractions of a session-hour) of working / waiting, by day index then hour 0-23. */
  working: number[][];
  waiting: number[][];
  /** Local days with any event in the whole file: what "n days recorded" counts. */
  recorded: number;
}

const empty = (n: number): number[][] => Array.from({ length: n }, () => new Array<number>(24).fill(0));

/** Pure: the heatmap's numbers from every session's spans. */
export function heatmapData(spans: Map<string, Span[]>, now: number, ndays: number, recorded: number): HeatmapData {
  const days = lastDays(now, ndays);
  const working = empty(ndays);
  const waiting = empty(ndays);
  const t0 = days[0];
  for (const list of spans.values()) {
    for (const s of list) {
      if (s.state === 'other' || s.to <= t0) continue;
      const grid = s.state === 'working' ? working : waiting;
      // walk the hour buckets the span touches (a span is at most hours long; local hours, so a DST day has its own odd one)
      let t = Math.max(s.from, t0);
      while (t < s.to) {
        const d = new Date(t);
        const hourEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
        const end = Math.min(s.to, hourEnd);
        const di = days.findIndex((x, i) => t >= x && (i === days.length - 1 || t < days[i + 1]));
        if (di >= 0) grid[di][d.getHours()] += (end - t) / HOUR_MS;
        t = end;
      }
    }
  }
  return { days, working, waiting, recorded };
}

export function readHeatmap(d: ReadDeps): HeatmapData {
  const events = readEventsCached();
  return heatmapData(spansOf(events, d.now), d.now, Math.min(14, Math.max(1, d.days)), recordedDays(events));
}

/** The hour columns to draw: 07-21 by default, widened to the hours with activity (a late evening is not cut off). */
export function hourRange(d: HeatmapData): [number, number] {
  let lo = 7;
  let hi = 21;
  for (const row of [...d.working, ...d.waiting]) row.forEach((v, h) => { if (v > 0.02) { lo = Math.min(lo, h); hi = Math.max(hi, h); } });
  return [lo, hi];
}

export function heatmapView(d: HeatmapData, o: ViewOpts): ViewOut {
  const waitingMode = o.mode === 'waiting';
  const grid = waitingMode ? d.waiting : d.working;
  const legend = waitingMode
    ? 'rows = days, columns = hours · shade = time sessions waited on you (needs-you), ░ a little … █ most · m: back to sessions working'
    : 'rows = days, columns = hours · shade = sessions working at once, ░ under a quarter … █ one or more · m: time they waited on you';
  const sumWork = d.working.flat().reduce((a, b) => a + b, 0);
  const sumWait = d.waiting.flat().reduce((a, b) => a + b, 0);
  const active = d.days.filter((_, i) => d.working[i].some((v) => v > 0) || d.waiting[i].some((v) => v > 0)).length;
  if (d.recorded < 2 || (sumWork === 0 && sumWait === 0)) return { lines: [' ' + o.c('90', notEnough(d.recorded, 'a heatmap'))], legend };
  const [h0, h1] = hourRange(d);
  const n = h1 - h0 + 1;
  const labelW = 7;
  const rightW = 24;
  const cellW = Math.max(2, Math.min(5, Math.floor((o.w - labelW - rightW - 2) / n)));
  const code = waitingMode ? '38;5;214' : '32';
  const maxCell = Math.max(waitingMode ? 0.25 : 1, ...grid.flat());
  const maxDay = Math.max(1, ...d.days.map((_, i) => d.working[i].reduce((a, b) => a + b, 0)));
  const lines: string[] = [];
  // the hour ruler: a label every cell when it fits (cellW >= 3), else every other hour
  let ruler = ' '.repeat(labelW + 1);
  for (let h = h0; h <= h1; h++) ruler += (cellW >= 3 || (h - h0) % 2 === 0 ? padW(String(h).padStart(2, '0'), cellW) : ' '.repeat(cellW));
  lines.push(o.c('90', ruler + '  ' + ' '.repeat(7) + 'work'.padStart(5) + '  ' + 'wait'.padStart(5)));
  const wd = (ms: number) => new Date(ms).getDay();
  d.days.forEach((day, i) => {
    const cells = grid[i].slice(h0, h1 + 1).map((v) => {
      const g = shade(v, maxCell);
      return g === ' ' ? o.c('90', '·'.padEnd(1)) + ' '.repeat(cellW - 1) : o.c(code, g.repeat(cellW - 1)) + ' ';
    }).join('');
    const w = d.working[i].reduce((a, b) => a + b, 0) * HOUR_MS;
    const q = d.waiting[i].reduce((a, b) => a + b, 0) * HOUR_MS;
    const today = i === d.days.length - 1;
    const label = (wd(day) === 0 || wd(day) === 6 ? o.c('90', dayLabel(day)) : dayLabel(day)) + (today ? o.c('36', '▸') : ' ');
    const bar = o.c('32', hbar(w / HOUR_MS / maxDay, 6));
    const work = padW(w > 0 ? fmtHours(w) : o.c('90', '–'), 5, true);
    lines.push(' ' + padW(label, labelW) + cells + '  ' + padW(bar, 7) + work + '  ' + padW(q > 0 ? o.c('38;5;214', fmtHours(q)) : o.c('90', '–'), 5, true));
  });
  // the busiest hour: where the shade peaks
  let best = { v: 0, i: 0, h: 0 };
  grid.forEach((row, i) => row.forEach((v, h) => { if (v > best.v) best = { v, i, h }; }));
  lines.push('');
  const peak = best.v <= 0
    ? (waitingMode ? 'no needs-you stretch in this period: nothing waited on you' : 'no working time in this period')
    : 'peak ' + dayLabel(d.days[best.i]) + ' ' + String(best.h).padStart(2, '0') + 'h-' + String((best.h + 1) % 24).padStart(2, '0') + 'h: ' + (waitingMode ? fmtHours(best.v * HOUR_MS) + ' waiting' : (Math.round(best.v * 10) / 10) + ' sessions at once');
  lines.push(' ' + peak + o.c('90', '  ·  ') + 'total ' + o.c('32', fmtHours(sumWork * HOUR_MS) + ' working') + '  ' + o.c('38;5;214', fmtHours(sumWait * HOUR_MS) + ' waited on you') + o.c('90', '  (' + active + ' active day' + (active === 1 ? '' : 's') + ')'));
  return { lines, legend };
}
