/** STUB (the lead's scaffold): replaced by the session swimlanes view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

export interface SwimlaneDataData { daysRecorded: number }
export function readSwimlane(_d: ReadDeps): SwimlaneDataData { return { daysRecorded: 0 }; }
export function swimlaneView(d: SwimlaneDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'session swimlanes' }; }
