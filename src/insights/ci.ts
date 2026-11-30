/** STUB (the lead's scaffold): replaced by the CI health view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

export interface CiDataData { daysRecorded: number }
export function readCi(_d: ReadDeps): CiDataData { return { daysRecorded: 0 }; }
export function ciView(d: CiDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'CI health' }; }
export async function refreshCi(_c: RefreshCtx): Promise<number> { return 0; }
