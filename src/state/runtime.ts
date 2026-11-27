import { join } from 'node:path';
import { lastListFile, notificationsFile, recentFile, runtimeFile, stateDir } from '../paths.ts';
import type { ShownEntry } from '../notify/decide.ts';
import { withFileLock } from './lock.ts';
import { readJson, writeJsonAtomic } from './store.ts';

/** Mutable switches that belong to the state dir, not to the hand-edited config. */
export interface Runtime { quiet: boolean }

export function readRuntime(): Runtime {
  return { quiet: false, ...(readJson<Partial<Runtime>>(runtimeFile()) ?? {}) };
}
export function writeRuntime(r: Runtime): void {
  writeJsonAtomic(runtimeFile(), r);
}

export type ShownMap = Record<string, ShownEntry>;
export function readShown(): ShownMap {
  return readJson<ShownMap>(notificationsFile()) ?? {};
}
export function writeShown(m: ShownMap): void {
  writeJsonAtomic(notificationsFile(), m);
}
/**
 * The only safe way to change notifications.json: sessions share it, so re-read right before writing and let fn touch
 * just its own key. (Read once at the start of a run, awaiting a backend, then writing the whole map loses other sessions' entries.)
 */
export function updateShown(fn: (m: ShownMap) => void): void {
  withFileLock(join(stateDir(), 'notifications.lock'), () => {
    const m = readShown();
    fn(m);
    writeShown(m);
  });
}

export interface RecentEntry { id: string; title: string; at: number }
export function readRecent(): RecentEntry[] {
  return readJson<RecentEntry[]>(recentFile()) ?? [];
}
/** Most recent first, one entry per session, capped. */
export function pushRecent(e: RecentEntry, max = 30): void {
  const next = [e, ...readRecent().filter((x) => x.id !== e.id)].slice(0, max);
  writeJsonAtomic(recentFile(), next);
}

export interface LastList { at: number; ids: string[] }
export function readLastList(): LastList | null {
  return readJson<LastList>(lastListFile());
}
export function writeLastList(ids: string[], at: number): void {
  writeJsonAtomic(lastListFile(), { at, ids } satisfies LastList);
}
