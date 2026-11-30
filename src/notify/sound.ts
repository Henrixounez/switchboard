import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { home } from '../paths.ts';

/** A sound name from config: letters, digits, space, _ and - only, so config can never name a path. */
export const SOUND_NAME = /^[A-Za-z0-9 _-]+$/;

/** Where a sound name resolves: a macOS system sound first, then the user's own ~/Library/Sounds. Null when unknown. Pure but for `exists`. */
export function soundFile(name: string | null, opts: { exists?: (p: string) => boolean; home?: string } = {}): string | null {
  if (!name || !SOUND_NAME.test(name)) return null;
  const exists = opts.exists ?? existsSync;
  const userDir = join(opts.home ?? home(), 'Library', 'Sounds');
  const cands = ['/System/Library/Sounds/' + name + '.aiff', ...['aiff', 'wav', 'm4a', 'caf'].map((ext) => join(userDir, name + '.' + ext))];
  return cands.find((p) => exists(p)) ?? null;
}

/** afplay's argv: full volume plays as before; a lower volume adds -v (0..1). */
export function afplayArgs(file: string, volume: number | undefined): string[] {
  const v = typeof volume === 'number' && Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1;
  return v >= 1 ? [file] : ['-v', v.toFixed(2), file];
}

/** Play a sound without waiting for it. Names are restricted so config cannot inject a path. */
export function playSound(name: string | null, opts: { volume?: number } = {}): void {
  if (process.env.NODE_TEST_CONTEXT) return; // a test run never makes a sound
  const file = soundFile(name);
  if (!file) return;
  if (opts.volume === 0) return;
  try {
    spawn('afplay', afplayArgs(file, opts.volume), { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* no sound is not an error */
  }
}

/** The phrase `say` speaks: words only (a session name's - and _ read as spaces), never an option, at most 80 characters. */
export function speakText(s: string): string {
  return s.replace(/[_\-./:]+/g, ' ').replace(/[^\p{L}\p{N} ']/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** macOS `say`, detached. Never in a test run. */
export function speak(text: string): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  const t = speakText(text);
  if (!t) return;
  try {
    spawn('say', [t], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* no voice is not an error */
  }
}
