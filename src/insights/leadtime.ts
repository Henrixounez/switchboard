/** STUB (the lead's scaffold): replaced by the MR lead-time flow view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

export interface LeadtimeDataData { daysRecorded: number }
export function readLeadtime(_d: ReadDeps): LeadtimeDataData { return { daysRecorded: 0 }; }
export function leadtimeView(d: LeadtimeDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'MR lead-time flow' }; }
export async function refreshLeadtime(_c: RefreshCtx): Promise<number> { return 0; }
