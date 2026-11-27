import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/** Play a macOS system sound without waiting for it. Names are restricted so config cannot inject a path. */
export function playSound(name: string | null): void {
  if (process.env.NODE_TEST_CONTEXT) return; // a test run never makes a sound
  if (!name || !/^[A-Za-z0-9 _-]+$/.test(name)) return;
  const file = '/System/Library/Sounds/' + name + '.aiff';
  if (!existsSync(file)) return;
  try {
    spawn('afplay', [file], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* no sound is not an error */
  }
}
