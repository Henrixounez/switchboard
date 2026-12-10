/**
 * Keep the Mac awake (macOS `caffeinate`), from `sb caffeinate` and the dashboard's K overlay. The process is detached and its pid is
 * recorded in <state>/caffeinate.json, so it keeps running when the dashboard closes or restarts (that is the point: no tab holding a
 * `caffeinate -dims` open). A timed run is `caffeinate -t <seconds>`, which ends by itself. Plain files and one child process; the
 * pure parts (flags, durations, wording) are separate so tests never spawn anything.
 */
import { execFileSync, spawn } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { caffeinateFile, caffeinateMuteFile } from '../paths.ts';
import { registerArtifact } from '../install/artifacts.ts';
import { pidAlive } from '../proc.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface CaffeinateState {
  pid: number;
  /** The flags caffeinate was started with: "-ims" or "-dims". */
  flags: string;
  startedAt: number;
  /** When a timed run ends (ms); null = until stopped. */
  until: number | null;
  /** Who started it: you (K, sb caffeinate) or the watcher (caffeinate.whileWorking, src/caffeinate/auto.ts). */
  by: 'manual' | 'auto';
  /** `ps -o lstart=` of the pid when it started (absent in files written before it was recorded): the run is the same process only while it matches. */
  lstart?: string;
}

/** The durations the overlay cycles through, in seconds; null = until stopped. */
export const CAFF_DURATIONS: Array<number | null> = [null, 3600, 7200, 14400, 28800];

/** -i no idle sleep, -m no disk idle sleep, -s no system sleep (only counts on AC power), -d no display sleep. */
export function caffFlags(display: boolean): string { return display ? '-dims' : '-ims'; }

/** Pure: "1h", "90m", "2h30m", "forever" (null = until stopped); undefined when it is not a duration. A bare number is refused (hours or minutes?). */
export function parseDuration(s: string): number | null | undefined {
  const t = s.trim().toLowerCase();
  if (t === 'forever' || t === 'inf' || t === 'infinity' || t === '0') return null;
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/.exec(t);
  if (!m || (!m[1] && !m[2])) return undefined;
  const secs = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60;
  return secs >= 60 ? secs : undefined;
}

/** Pure: "1h12", "40m", "<1m". */
export function leftText(ms: number): string {
  const min = Math.ceil(Math.max(0, ms) / 60_000);
  if (min < 1) return '<1m';
  return min >= 60 ? Math.floor(min / 60) + 'h' + String(min % 60).padStart(2, '0') : min + 'm';
}

/** Pure: the duration as words ("until stopped", "1 hour"). */
export function durationWords(secs: number | null): string {
  if (secs === null) return 'until stopped';
  const h = secs / 3600;
  return Number.isInteger(h) ? h + (h === 1 ? ' hour' : ' hours') : Math.round(secs / 60) + ' minutes';
}

/** Pure: the header chip ("☕ 1h12", "☕ on"), or null while off. */
export function caffChip(s: CaffeinateState | null, now: number): string | null {
  if (!s) return null;
  if (s.by === 'auto') return '☕ auto';
  return '☕ ' + (s.until === null ? 'on' : leftText(s.until - now));
}

/** Pure: one line for `sb caffeinate status` and the overlay. */
export function describeCaffeinate(s: CaffeinateState | null, now: number): string {
  if (!s) return 'off';
  const hhmm = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (s.by === 'auto') return 'on · automatic: a session is working · caffeinate ' + s.flags + ' · since ' + hhmm(s.startedAt);
  return 'on · caffeinate ' + s.flags + ' · ' + (s.until === null ? 'until stopped' : leftText(s.until - now) + ' left (until ' + hhmm(s.until) + ')') + ' · since ' + hhmm(s.startedAt);
}

/** Pure: a parsed caffeinate.json, or null. */
export function parseCaffeinate(v: unknown): CaffeinateState | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 1 || typeof o.startedAt !== 'number') return null;
  const flags = o.flags === '-dims' ? '-dims' : o.flags === '-ims' ? '-ims' : null;
  if (!flags) return null;
  return { pid: o.pid, flags, startedAt: o.startedAt, until: typeof o.until === 'number' ? o.until : null, by: o.by === 'auto' ? 'auto' : 'manual', ...(typeof o.lstart === 'string' && o.lstart ? { lstart: o.lstart } : {}) };
}

export interface CaffDeps {
  now: () => number;
  alive: (pid: number) => boolean;
  /** The pid's command line, or null when there is no such process. */
  command: (pid: number) => string | null;
  /** `ps -o lstart= -p pid`, or null. */
  lstart: (pid: number) => string | null;
  spawnFn: typeof spawn;
  kill: (pid: number) => void;
  file: string;
  muteFile: string;
}

export function psCommand(pid: number): string | null {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim() || null;
  } catch {
    return null;
  }
}

export function psLstart(pid: number): string | null {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim() || null;
  } catch {
    return null;
  }
}

export const defaultCaffDeps = (): CaffDeps => ({
  now: () => Date.now(),
  alive: pidAlive,
  command: psCommand,
  lstart: psLstart,
  spawnFn: spawn,
  kill: (pid) => { process.kill(pid, 'SIGTERM'); },
  file: caffeinateFile(),
  muteFile: caffeinateMuteFile(),
});

/** An hour of no automatic keep-awake after you stopped one of its runs. */
export const AUTO_MUTE_MS = 3_600_000;

export function muteAuto(until: number, file: string = caffeinateMuteFile()): void {
  try { writeJsonAtomic(file, { until }); } catch { /* the next look starts it again: harmless */ }
}

/** Pure-ish: until when the automatic keep-awake is paused (0 = not). */
export function autoMutedUntil(file: string = caffeinateMuteFile()): number {
  const m = readJson<{ until?: unknown }>(file);
  return m && typeof m.until === 'number' ? m.until : 0;
}

const isCaffeinate = (cmd: string | null): boolean => !!cmd && /(^|\/)caffeinate(\s|$)/.test(cmd);

/** Runs already confirmed to be a caffeinate (pid:startedAt): the dashboard re-reads every second and asks ps once per run. */
const confirmed = new Set<string>();

/**
 * The run in progress, or null: the file exists, a timed run has not ended, the pid is alive and (checked once per run) its command is
 * caffeinate, not a process that reused the pid after a reboot. Never throws.
 */
export function readCaffeinate(deps: Partial<CaffDeps> = {}): CaffeinateState | null {
  const d = { ...defaultCaffDeps(), ...deps };
  try {
    const s = parseCaffeinate(readJson<unknown>(d.file));
    if (!s) return null;
    if (s.until !== null && d.now() >= s.until) return null;
    if (!d.alive(s.pid)) return null;
    const key = s.pid + ':' + s.startedAt;
    if (!confirmed.has(key)) {
      if (!isCaffeinate(d.command(s.pid)) || (s.lstart && d.lstart(s.pid) !== s.lstart)) return null;
      confirmed.add(key);
    }
    return s;
  } catch {
    return null;
  }
}

export interface CaffResult { ok: boolean; message: string; state: CaffeinateState | null }

function forget(file: string): void {
  try { unlinkSync(file); } catch { /* not there */ }
}

/** Stop the run recorded in the file (only a process that still is a caffeinate is signalled). */
export function stopCaffeinate(deps: Partial<CaffDeps> = {}, opts: { quiet?: boolean } = {}): CaffResult {
  const d = { ...defaultCaffDeps(), ...deps };
  let s: CaffeinateState | null = null;
  try { s = parseCaffeinate(readJson<unknown>(d.file)); } catch { /* unreadable: nothing to stop */ }
  // stopping the automatic run yourself pauses the automatic one, else the watcher would start it again at its next look
  if (s?.by === 'auto' && !opts.quiet) muteAuto(d.now() + AUTO_MUTE_MS, d.muteFile);
  if (!s || !d.alive(s.pid) || !isCaffeinate(d.command(s.pid)) || (s.lstart && d.lstart(s.pid) !== s.lstart)) { forget(d.file); return { ok: true, message: 'keep-awake was not running', state: null }; }
  try {
    d.kill(s.pid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') { forget(d.file); return { ok: true, message: 'keep-awake was not running', state: null }; }
    // the file stays: something can still stop it
    return { ok: false, message: "could not stop caffeinate (pid " + s.pid + '): ' + (e as Error).message, state: s };
  }
  forget(d.file);
  confirmed.delete(s.pid + ':' + s.startedAt);
  return { ok: true, message: 'keep-awake stopped', state: null };
}

/** Start (or replace) the run: a detached `caffeinate <flags> [-t seconds]`. Never in a test run unless a spawn function is given. */
export function startCaffeinate(opts: { display: boolean; seconds: number | null; by?: 'manual' | 'auto' }, deps: Partial<CaffDeps> = {}): CaffResult {
  const d = { ...defaultCaffDeps(), ...deps };
  if (d.spawnFn === spawn && (process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1')) return { ok: false, message: 'not started (test run)', state: null };
  const stopped = stopCaffeinate(d, { quiet: true });
  if (!stopped.ok) return stopped;
  const flags = caffFlags(opts.display);
  const argv = [flags, ...(opts.seconds !== null ? ['-t', String(opts.seconds)] : [])];
  try {
    const child = d.spawnFn('caffeinate', argv, { detached: true, stdio: 'ignore' });
    child.on?.('error', () => { /* a missing binary is seen through the missing pid below */ });
    child.unref();
    if (!child.pid) return { ok: false, message: 'could not start caffeinate (macOS only; it is not on this PATH)', state: null };
    const startedAt = d.now();
    const lstart = d.lstart(child.pid);
    const state: CaffeinateState = { pid: child.pid, flags, startedAt, until: opts.seconds !== null ? startedAt + opts.seconds * 1000 : null, by: opts.by ?? 'manual', ...(lstart ? { lstart } : {}) };
    writeJsonAtomic(d.file, state);
    confirmed.add(state.pid + ':' + state.startedAt);
    return { ok: true, message: 'keeping the Mac awake (caffeinate ' + flags + ', ' + durationWords(opts.seconds) + ')', state };
  } catch (e) {
    return { ok: false, message: 'could not start caffeinate: ' + (e as Error).message, state: null };
  }
}

/* ---------- "sb uninstall --purge": never leave a caffeinate running with nothing that can stop it ---------- */

registerArtifact({
  id: 'caffeinate',
  describe: 'stop the caffeinate that sb caffeinate / the dashboard started, if one still runs',
  async remove() {
    const s = readCaffeinate();
    if (!s) { forget(caffeinateFile()); return { removed: false, detail: 'no caffeinate was running' }; }
    const r = stopCaffeinate({}, { quiet: true });
    return { removed: r.ok, detail: r.message };
  },
});
