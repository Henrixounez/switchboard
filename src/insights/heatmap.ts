/** STUB (the lead's scaffold): replaced by the week heatmap view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

export interface HeatmapDataData { daysRecorded: number }
export function readHeatmap(_d: ReadDeps): HeatmapDataData { return { daysRecorded: 0 }; }
export function heatmapView(d: HeatmapDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'week heatmap' }; }
