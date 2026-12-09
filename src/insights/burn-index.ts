/**
 * The Burn view's transcript index, kept up to date in the background. The dashboard starts `sb insights --index` in a child process
 * every minute (any tab), so the view only reads insights/burn.json and a first pass over a big history never freezes the screen.
 * One indexer at a time: insights/burn.index.pid is claimed with an exclusive create, a dead holder is swept.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { pidAlive } from '../proc.ts';
import { sbScriptPath } from '../paths.ts';
import { foldLinks } from '../gitlab/links.ts';
import { indexBurn } from './burn.ts';
import { INDEX_COST_BUDGET_MS, readCost } from './cost.ts';
import { insightsDir, insightsFile } from './store.ts';

/** The dashboard looks for new transcript bytes this often. */
export const INDEX_EVERY_MS = 60_000;

const pidFile = (): string => insightsFile('burn.index').replace(/\.json$/, '.pid');

export function indexerRunning(): boolean {
  try {
    const pid = Number(readFileSync(pidFile(), 'utf8').trim());
    return pid > 0 && pidAlive(pid);
  } catch {
    return false;
  }
}

/** Claim the pid file for `pid`; false when another live indexer holds it. */
export function claimIndexer(pid: number, isAlive: (p: number) => boolean = pidAlive): boolean {
  mkdirSync(insightsDir(), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(pidFile(), pid + '\n', { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    let holder = 0;
    try { holder = Number(readFileSync(pidFile(), 'utf8').trim()); } catch { continue; }
    if (holder === pid) return true;
    if (holder > 0 && isAlive(holder)) return false;
    try { unlinkSync(pidFile()); } catch { /* someone else swept it */ }
  }
  return false;
}

export function releaseIndexer(pid: number): void {
  try { if (Number(readFileSync(pidFile(), 'utf8').trim()) === pid) unlinkSync(pidFile()); } catch { /* nothing to release */ }
}

/** `sb insights --index`: one pass of up to INDEX_BUDGET_MS, saving as it goes; returns the files still unread (0 when done), or null when another indexer runs. */
export function runIndex(now: number = Date.now(), pid: number = process.pid): number | null {
  if (!claimIndexer(pid)) return null;
  try {
    const d = indexBurn(now);
    // the Cost view's pass too (its daily aggregates and file states), so the tab only reads what this child saved
    try { readCost({ now, days: 30, sessions: [], links: foldLinks([]), pinned: [] }, { budgetMs: INDEX_COST_BUDGET_MS }); } catch { /* the view builds it itself */ }
    return d.pending;
  } finally {
    releaseIndexer(pid);
  }
}

/** Start the indexer as a child process; `onExit` runs when it ends. false when one already runs (or under tests, where a real child would read the user's transcripts). */
export function spawnIndexer(onExit: () => void): boolean {
  if (process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1' || indexerRunning()) return false;
  try {
    const child = spawn(process.execPath, [sbScriptPath(), 'insights', '--index'], { stdio: 'ignore' });
    child.once('exit', onExit);
    child.once('error', onExit);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

