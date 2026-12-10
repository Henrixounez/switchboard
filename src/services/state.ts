/**
 * Services: the long-running commands of a project (dev servers, watchers) that used to hold a Terminal tab each. A service belongs to a
 * checkout (worktree) root and a name; it runs detached in its own process group with its output in a log file, and its pid plus the
 * process start time are recorded under <state>/services/, so a later `sb services stop` (or the dashboard) only ever signals the very
 * process it started, never a pid something else reused.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync, fstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ServiceDef } from '../config.ts';
import { home, servicesDir } from '../paths.ts';
import { pidAlive } from '../proc.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface ServiceRun { name: string; root: string; pid: number; startedAt: number; /** `ps -o lstart=` of the pid when it started: the identity check. */ lstart: string; command: string }

export interface SvcDeps {
  spawnFn: typeof spawn;
  alive: (pid: number) => boolean;
  /** `ps -o lstart= -p pid`, or null when there is no such process. */
  lstart: (pid: number) => string | null;
  /** Signal a whole process group. */
  killGroup: (pid: number, sig: NodeJS.Signals) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  dir: string;
  env: NodeJS.ProcessEnv;
  /** The directory holding nvm's installed versions (v24.20.0/bin ...). */
  nvmVersions: string;
}

export const defaultSvcDeps = (): SvcDeps => ({
  spawnFn: spawn,
  alive: pidAlive,
  lstart: (pid) => { try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim() || null; } catch { return null; } },
  killGroup: (pid, sig) => { process.kill(-pid, sig); },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  dir: servicesDir(),
  env: process.env,
  nvmVersions: join(process.env.NVM_DIR || join(home(), '.nvm'), 'versions', 'node'),
});

const vparts = (v: string): number[] => v.replace(/^v/, '').split('.').map((n) => Number(n) || 0);
const vcmp = (a: string, b: string): number => { const x = vparts(a); const y = vparts(b); for (let i = 0; i < 3; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };

/**
 * Pure-ish: the bin directory of the Node the checkout's .nvmrc asks for: that exact version when installed, else the newest installed one
 * with the same major ("24.22.1" runs on a machine that has 24.20.0), else null (the PATH is left as it is).
 */
export function nodeBinFor(root: string, nvmVersions: string): string | null {
  let want: string;
  try { want = readFileSync(join(root, '.nvmrc'), 'utf8').trim().replace(/^v/, ''); } catch { return null; }
  if (!/^\d+(\.\d+){0,2}$/.test(want)) return null;
  let have: string[];
  try { have = readdirSync(nvmVersions).filter((n) => /^v\d+\.\d+\.\d+$/.test(n)); } catch { return null; }
  const major = want.split('.')[0];
  const same = have.filter((n) => n.slice(1).split('.')[0] === major).sort(vcmp);
  const exact = have.find((n) => n === 'v' + want);
  const pick = exact ?? (want.split('.').length < 3 ? same.filter((n) => n.slice(1).startsWith(want + '.')).pop() : undefined) ?? same.pop();
  return pick ? join(nvmVersions, pick, 'bin') : null;
}

/** Names are used in file names: letters, digits, dot, dash, underscore. */
export const validName = (n: string): boolean => /^[A-Za-z0-9._-]{1,40}$/.test(n);

export function slug(root: string, name: string): string {
  return createHash('sha1').update(root).digest('hex').slice(0, 8) + '-' + name;
}
export const stateFile = (root: string, name: string, dir: string = servicesDir()): string => join(dir, slug(root, name) + '.json');
export const logFile = (root: string, name: string, dir: string = servicesDir()): string => join(dir, slug(root, name) + '.log');

/** Pure: the command as shown (an argv is joined). */
export function commandText(c: string | string[]): string { return Array.isArray(c) ? c.join(' ') : c; }

function parseRun(v: unknown): ServiceRun | null {
  if (v === null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.name !== 'string' || typeof o.root !== 'string' || typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 1 || typeof o.startedAt !== 'number' || typeof o.lstart !== 'string') return null;
  return { name: o.name, root: o.root, pid: o.pid, startedAt: o.startedAt, lstart: o.lstart, command: typeof o.command === 'string' ? o.command : '' };
}

/** The recorded run, whether or not it is still alive. */
export function recordedRun(root: string, name: string, dir: string = servicesDir()): ServiceRun | null {
  return parseRun(readJson<unknown>(stateFile(root, name, dir)));
}

/** The run when its process is alive and is the one we started (same start time); null otherwise. Never throws. */
export function liveRun(root: string, name: string, deps: Partial<SvcDeps> = {}): ServiceRun | null {
  const d = { ...defaultSvcDeps(), ...deps };
  try {
    const r = recordedRun(root, name, d.dir);
    if (!r || !d.alive(r.pid)) return null;
    return d.lstart(r.pid) === r.lstart ? r : null;
  } catch {
    return null;
  }
}

export interface SvcResult { ok: boolean; message: string; run?: ServiceRun }

const LOG_CAP = 2_000_000;

/** Start a service in `root`. Does nothing when it already runs. */
export function startService(root: string, name: string, def: ServiceDef, deps: Partial<SvcDeps> = {}): SvcResult {
  const d = { ...defaultSvcDeps(), ...deps };
  if (d.spawnFn === spawn && (process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1')) return { ok: false, message: 'not started (test run)' };
  if (!validName(name)) return { ok: false, message: 'a service name is letters, digits, . - _ (got "' + name + '")' };
  const argv = Array.isArray(def.command) ? def.command : null;
  const text = commandText(def.command).trim();
  if (!text || (argv && argv.length === 0)) return { ok: false, message: name + ': no command configured' };
  const cwd = resolve(root, def.cwd ?? '.');
  if (cwd !== resolve(root) && !cwd.startsWith(resolve(root) + sep)) return { ok: false, message: name + ': cwd must stay inside the checkout' };
  if (!existsSync(cwd)) return { ok: false, message: name + ': ' + cwd + ' does not exist' };
  const already = liveRun(root, name, d);
  if (already) return { ok: true, message: name + ' already runs (pid ' + already.pid + ')', run: already };
  mkdirSync(d.dir, { recursive: true });
  const log = logFile(root, name, d.dir);
  try { if (statSync(log).size > LOG_CAP) renameSync(log, log + '.1'); } catch { /* no log yet */ }
  let fd = -1;
  try {
    fd = openSync(log, 'a');
    writeSync(fd, '\n--- ' + new Date(d.now()).toISOString() + ' start: ' + text + ' (in ' + cwd + ')\n');
    const nodeBin = def.nvm === false ? null : nodeBinFor(resolve(root), d.nvmVersions);
    const env = { ...d.env, ...(nodeBin ? { PATH: nodeBin + ':' + (d.env.PATH ?? '') } : {}), ...(def.env ?? {}) };
    if (nodeBin) writeSync(fd, 'node: ' + nodeBin + ' (.nvmrc)\n');
    const child = argv ? d.spawnFn(argv[0], argv.slice(1), { cwd, detached: true, stdio: ['ignore', fd, fd], env }) : d.spawnFn('sh', ['-c', text], { cwd, detached: true, stdio: ['ignore', fd, fd], env });
    child.on?.('error', () => { /* a missing binary shows as the missing pid below */ });
    child.unref();
    if (!child.pid) return { ok: false, message: name + ': could not start "' + text + '" (not found?)' };
    const run: ServiceRun = { name, root, pid: child.pid, startedAt: d.now(), lstart: d.lstart(child.pid) ?? '', command: text };
    writeJsonAtomic(stateFile(root, name, d.dir), run);
    return { ok: true, message: name + ' started (pid ' + run.pid + ')', run };
  } catch (e) {
    return { ok: false, message: name + ': ' + (e as Error).message };
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* closed */ }
  }
}

/** Stop a service: SIGTERM to its process group, SIGKILL after `graceMs`. Only a process that still is the one we started. */
export async function stopService(root: string, name: string, deps: Partial<SvcDeps> = {}, graceMs = 5000): Promise<SvcResult> {
  const d = { ...defaultSvcDeps(), ...deps };
  const run = liveRun(root, name, d);
  const file = stateFile(root, name, d.dir);
  if (!run) { try { unlinkSync(file); } catch { /* none */ } return { ok: true, message: name + ' was not running' }; }
  try { d.killGroup(run.pid, 'SIGTERM'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return { ok: false, message: name + ': could not stop pid ' + run.pid + ': ' + (e as Error).message };
  }
  const t0 = d.now();
  while (d.alive(run.pid) && d.now() - t0 < graceMs) await d.sleep(100);
  let killed = false;
  if (d.alive(run.pid)) {
    // still the process we started (the pid cannot have been reused while its group lives, but say so)
    if (liveRun(root, name, d)) { try { d.killGroup(run.pid, 'SIGKILL'); killed = true; } catch { /* gone */ } }
    await d.sleep(100);
  }
  try { unlinkSync(file); } catch { /* none */ }
  return { ok: !d.alive(run.pid), message: name + (d.alive(run.pid) ? ' would not stop (pid ' + run.pid + ')' : killed ? ' killed (it ignored SIGTERM for ' + graceMs / 1000 + ' s)' : ' stopped') };
}

/** The last `n` lines of the service's log (reads at most the last 64 KB). */
export function tailLog(root: string, name: string, n: number, dir: string = servicesDir()): string[] {
  try {
    const fd = openSync(logFile(root, name, dir), 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, 65_536);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map((l) => l.replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, ''));
      while (lines.length && lines[lines.length - 1] === '') lines.pop();
      return lines.slice(-n);
    } finally { closeSync(fd); }
  } catch {
    return [];
  }
}
