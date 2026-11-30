/** STUB (the lead's scaffold): replaced by the releases view. */
import { notEnough } from './charts.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

export interface ReleasesDataData { daysRecorded: number }
export function readReleases(_d: ReadDeps): ReleasesDataData { return { daysRecorded: 0 }; }
export function releasesView(d: ReleasesDataData, _o: ViewOpts): ViewOut { return { lines: [' ' + notEnough(d.daysRecorded)], legend: 'releases' }; }
export async function refreshReleases(_c: RefreshCtx): Promise<number> { return 0; }
