import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const waitCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(waitCell, 0, 0, ms);
}

export interface LockOptions {
  /** A lock file older than this belongs to a crashed holder and is taken over. */
  staleMs?: number;
  /** Give up waiting after this long and run unlocked: a hook must never hang or fail on a lock. */
  timeoutMs?: number;
}

/**
 * Run fn while holding an O_EXCL lock file (synchronous, hook-safe). Critical sections must be tiny: read, change one key, write.
 * staleMs < timeoutMs, so a crashed holder is always taken over before a waiter gives up and runs unlocked.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, opts: LockOptions = {}): T {
  const staleMs = opts.staleMs ?? 3000;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const token = process.pid + '.' + Math.random().toString(36).slice(2, 10);
  const deadline = Date.now() + timeoutMs;
  let held = false;
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    /* the open below reports it */
  }
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      held = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break; // cannot lock here at all: run unlocked
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue; // released between our open and our stat
      }
      if (Date.now() >= deadline) break;
      sleepSync(3 + Math.floor(Math.random() * 5));
    }
  }
  try {
    return fn();
  } finally {
    if (held) {
      try {
        // our lock may have been taken over as stale: never remove someone else's
        if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    }
  }
}
