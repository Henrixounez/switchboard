import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pidAlive } from '../proc.ts';
import { sbScriptPath, stateDir, watcherPidFile } from '../paths.ts';
import { withFileLock } from '../state/lock.ts';
import { writeJsonAtomic } from '../state/store.ts';

// Kept apart from watch.ts so a hook can start the watcher without loading the watcher's own code.

export function watcherRunning(): boolean {
  try {
    const pid = Number(readFileSync(watcherPidFile(), 'utf8').trim());
    return pid > 0 && pidAlive(pid);
  } catch {
    return false;
  }
}

/**
 * Claim watch.pid with an exclusive create, under a lock so a stale file is replaced by exactly one claimant.
 * false when another live process holds it. `parent` may also hold it: ensureWatcher parks its own pid there until it knows the child's.
 */
export function claimWatcher(pid: number, opts: { parent?: number; isAlive?: (pid: number) => boolean } = {}): boolean {
  const file = watcherPidFile();
  const isAlive = opts.isAlive ?? pidAlive;
  mkdirSync(dirname(file), { recursive: true });
  return withFileLock(join(stateDir(), 'watch.lock'), () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(file, pid + '\n', { flag: 'wx' });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
      let holder = 0;
      try {
        holder = Number(readFileSync(file, 'utf8').trim());
      } catch {
        continue; // vanished between the create and the read
      }
      if (holder === pid) return true;
      if (holder > 0 && holder === opts.parent) {
        writeJsonAtomic(file, pid);
        return true;
      }
      if (holder > 0 && isAlive(holder)) return false;
      try {
        unlinkSync(file); // its holder is gone
      } catch {
        /* someone else removed it */
      }
    }
    return false;
  });
}

export function releaseWatcher(pid: number): void {
  try {
    if (Number(readFileSync(watcherPidFile(), 'utf8').trim()) === pid) unlinkSync(watcherPidFile());
  } catch {
    /* nothing to release */
  }
}

function defaultSpawnWatcher(): number | undefined {
  const child = spawn(process.execPath, [sbScriptPath(), 'watch', '--idle-exit'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

/**
 * Start a detached watcher unless one runs. It exits by itself once nothing is on screen for a while.
 * Concurrent callers (two sessions finishing together) cannot start several: only the one that claims watch.pid spawns.
 */
export function ensureWatcher(opts: { spawnWatcher?: () => number | undefined } = {}): void {
  // under node --test a real detached watcher would outlive the test and poll the user's GitLab
  if ((!opts.spawnWatcher && (process.env.SWITCHBOARD_NO_SPAWN === '1' || process.env.NODE_TEST_CONTEXT)) || watcherRunning()) return;
  try {
    if (!claimWatcher(process.pid)) return;
    const child = (opts.spawnWatcher ?? defaultSpawnWatcher)();
    if (child) writeJsonAtomic(watcherPidFile(), child);
    else releaseWatcher(process.pid);
  } catch {
    releaseWatcher(process.pid); // the next sb command sweeps anyway
  }
}

