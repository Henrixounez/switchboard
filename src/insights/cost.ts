/** STUB (the lead's scaffold): replaced by the cost view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, ViewOpts, ViewOut } from './types.ts';

export interface CostDataData { daysRecorded: number }
export function readCost(_d: ReadDeps): CostDataData { return { daysRecorded: 0 }; }
export function costView(d: CostDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'cost' }; }
