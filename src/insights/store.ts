/** The Insights tab's own small caches, under <state>/insights/: derived aggregates and the hourly GitLab reads. Never the user's real state under tests (paths.ts). */
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export function insightsDir(): string { return join(stateDir(), 'insights'); }
export const insightsFile = (name: string): string => join(insightsDir(), name + '.json');
export function readCache<T>(name: string): T | null { return readJson<T>(insightsFile(name)); }
export function writeCache(name: string, v: unknown): void { writeJsonAtomic(insightsFile(name), v); }
