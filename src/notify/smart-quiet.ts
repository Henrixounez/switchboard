import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Config } from '../config.ts';
import { home } from '../paths.ts';
import { readRuntime } from '../state/runtime.ts';

/**
 * Smart quiet: alerts hold back by themselves while macOS Focus / Do Not Disturb is on, or while the screen is shared.
 * Best effort and permission-free: Focus is read from ~/Library/DoNotDisturb/DB/Assertions.json (a manual Focus writes an
 * assertion there; a scheduled one does not), sharing from the process list. What cannot be read counts as "not quiet".
 */

/** Processes that only run while the screen is being shared or watched. Matched on the executable's name. */
export const SHARING_PROCESSES = ['CptHost', 'screensharingd', 'ScreensharingAgent'];

/** Pure: is a Focus mode switched on in this Assertions.json text? */
export function focusOnFrom(text: string): boolean {
  try {
    const j = JSON.parse(text) as { data?: Array<{ storeAssertionRecords?: unknown[] }> };
    return (j.data ?? []).some((d) => Array.isArray(d.storeAssertionRecords) && d.storeAssertionRecords.length > 0);
  } catch {
    return false;
  }
}

/** Pure: the first sharing process in a `ps -axo comm=` listing, or null. */
export function sharingFrom(comms: readonly string[]): string | null {
  for (const c of comms) {
    const b = basename(c.trim());
    if (SHARING_PROCESSES.includes(b)) return b === 'CptHost' ? 'Zoom screen share' : 'screen sharing';
  }
  return null;
}

export interface SmartQuietProbe {
  /** null: Assertions.json could not be read (no Full Disk Access, or no such file). */
  focus: boolean | null;
  sharing: string | null;
  focusError?: string;
}

export interface ProbeDeps {
  readFile?: (p: string) => string;
  ps?: () => string[];
  home?: string;
}

export function assertionsFile(h: string = home()): string {
  return join(h, 'Library', 'DoNotDisturb', 'DB', 'Assertions.json');
}

/** Read both signals. Never throws. */
export function probeSmartQuiet(deps: ProbeDeps = {}): SmartQuietProbe {
  const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  let focus: boolean | null = null;
  let focusError: string | undefined;
  try {
    focus = focusOnFrom(read(assertionsFile(deps.home)));
  } catch (e) {
    focusError = (e as NodeJS.ErrnoException).code ?? 'unreadable';
  }
  let sharing: string | null = null;
  try {
    const ps = deps.ps ?? (() => execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8', timeout: 2000 }).split('\n'));
    sharing = sharingFrom(ps());
  } catch {
    /* no process list: not sharing */
  }
  return { focus, sharing, ...(focusError ? { focusError } : {}) };
}

/** Pure: the reason alerts are smart-quiet now, or null. */
export function smartQuietWhy(p: SmartQuietProbe): string | null {
  if (p.focus) return 'Focus is on';
  if (p.sharing) return p.sharing;
  return null;
}

let cache: { at: number; why: string | null } | null = null;
const CACHE_MS = 15_000;

/** Why smart quiet holds alerts now (null: it does not). Off in config, or under node --test without injected deps: null. */
export function smartQuiet(cfg: Pick<Config, 'notifications'>, now: number = Date.now(), deps?: ProbeDeps): string | null {
  if (cfg.notifications.smartQuiet === false) return null;
  if (!deps && process.env.NODE_TEST_CONTEXT) return null; // a test never reads the real machine's Focus or process list
  if (!deps && cache && now - cache.at < CACHE_MS && now >= cache.at) return cache.why;
  const why = smartQuietWhy(probeSmartQuiet(deps));
  if (!deps) cache = { at: now, why };
  return why;
}

/** Quiet mode (sb quiet) or smart quiet: what decide() and the GitLab alerts take as "quiet". */
export function isQuiet(cfg: Pick<Config, 'notifications'>, now: number = Date.now()): boolean {
  return readRuntime().quiet || smartQuiet(cfg, now) !== null;
}
