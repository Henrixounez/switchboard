/**
 * One update cycle, the unit the watcher and the dashboard start (as a child process: tests, git and the copy never run inside the
 * watcher's loop or the dashboard's UI): when a check is due, check; then by mode
 *   notify  a once-per-version note in the inbox (no banner, no sound),
 *   auto    apply when safe and say so quietly; when it cannot (dirty tree, local commits, red tests) fall back to the notify note
 *           with the reason.
 * A claim file keeps two cycles (watcher + dashboard + a manual `sb update`) from overlapping.
 */
import { spawn } from 'node:child_process';
import { updateConfig, type Config } from '../config.ts';
import { sbScriptPath } from '../paths.ts';
import { chooseBackend } from '../notify/backend.ts';
import { deliver } from '../notify/deliver.ts';
import { appendInbox } from '../notify/inbox.ts';
import { smartQuiet } from '../notify/smart-quiet.ts';
import { readRuntime } from '../state/runtime.ts';
import { logError } from '../state/store.ts';
import { applyUpdate, checkUpdate, type ApplyResult, type UpdateDeps } from './check.ts';
import { claimUpdateRun, plural, readUpdateState, releaseUpdateRun, updateDue, updateRunActive, updateUpdateState, type UpdateState } from './state.ts';

export interface UpdateNote {
  /** available: new commits wait; updated: auto-update applied them; stopped: auto-update could not (the reason is the body). */
  kind: 'available' | 'updated' | 'stopped';
  title: string;
  body: string;
}

export interface CycleDeps {
  update: UpdateDeps;
  repo: string;
  /** Post the note. `banner`: a quiet banner as well as the inbox line (only an applied update has one). */
  notify: (n: UpdateNote, banner: boolean) => void | Promise<void>;
  claim?: (now: number) => boolean;
  release?: () => void;
}

export type CycleOutcome = 'off' | 'not-due' | 'busy' | 'error' | 'checked' | 'updated' | 'refused';
export interface CycleResult { outcome: CycleOutcome; state: UpdateState | null; apply?: ApplyResult }

const subjectsText = (subjects: string[], max: number): string => subjects.slice(0, max).join(' · ') + (subjects.length > max ? ' · +' + (subjects.length - max) + ' more' : '');

/** Pure: the notes. */
export function availableNote(s: UpdateState, reason?: string): UpdateNote {
  return {
    kind: 'available',
    title: 'switchboard update: ' + plural(s.behind, 'commit') + ' on origin/main',
    body: subjectsText(s.subjects, 3) + (reason ? " — can't auto-update: " + reason : '') + ' · U in sb dash, or sb update',
  };
}
export function updatedNote(r: Pick<ApplyResult, 'commits' | 'subjects'>): UpdateNote {
  return { kind: 'updated', title: 'switchboard updated: ' + plural(r.commits, 'commit'), body: subjectsText(r.subjects, 4) + ' · U in sb dash reloads it' };
}
export function stoppedNote(r: Pick<ApplyResult, 'message'>): UpdateNote {
  return { kind: 'stopped', title: 'switchboard could not auto-update', body: r.message };
}

/** The default notifier: the inbox always; a banner (no sound) only when asked, and never while quiet mode, Focus or a shared screen hold alerts back. */
export function postUpdateNote(cfg: Config, n: UpdateNote, banner: boolean, now: number = Date.now()): Promise<void> {
  const muted = !banner || !!process.env.NODE_TEST_CONTEXT || readRuntime().quiet || smartQuiet(cfg, now) !== null;
  if (muted) {
    appendInbox({ at: now, kind: 'update', title: n.title, body: n.body }, cfg.notifications.inboxKeep);
    return Promise.resolve();
  }
  return deliver({ group: 'switchboard-update', title: n.title, message: n.body, persistent: false, kind: 'update', sound: null }, { backend: chooseBackend(cfg.notifications.backend, cfg.notifications.icons !== false), cfg, now }).then(() => {});
}

export async function runCycle(cfg: Config, deps: CycleDeps, opts: { force?: boolean; startup?: boolean } = {}): Promise<CycleResult> {
  const uc = updateConfig(cfg);
  const now = deps.update.now();
  if (uc.mode === 'off' && !opts.force) return { outcome: 'off', state: readUpdateState() };
  const before = readUpdateState();
  if (!opts.force && !updateDue(uc, before, now, { startup: opts.startup })) return { outcome: 'not-due', state: before };
  if (!(deps.claim ?? ((t) => claimUpdateRun(t)))(now)) return { outcome: 'busy', state: before };
  try {
    // once per version per kind: the inbox is told once however many cycles see the same commits
    const tell = async (note: UpdateNote, key: string, banner: boolean): Promise<void> => {
      if (readUpdateState()?.notifiedSha === key) return;
      await deps.notify(note, banner);
      updateUpdateState((p) => (p ? { ...p, notifiedSha: key } : p));
    };
    const st = await checkUpdate(deps.repo, deps.update);
    if (st.error) return { outcome: 'error', state: st };
    if (st.behind === 0) return { outcome: 'checked', state: st };
    const version = st.remoteSha ?? String(st.behind);
    if (uc.mode !== 'auto') {
      await tell(availableNote(st), version + '|available', false);
      return { outcome: 'checked', state: st };
    }
    if (st.blocked) {
      await tell(availableNote(st, st.blocked), version + '|available', false);
      return { outcome: 'refused', state: st };
    }
    const r = await applyUpdate(deps.repo, deps.update, 'auto');
    if (r.ok && r.stage === 'done') {
      // not deduped: every applied update is news
      await deps.notify(updatedNote(r), true);
      return { outcome: 'updated', state: readUpdateState(), apply: r };
    }
    await tell(r.stage === 'tests' || r.stage === 'copy' ? stoppedNote(r) : availableNote(st, r.message), version + '|' + (r.stage === 'tests' || r.stage === 'copy' ? 'stopped' : 'available'), false);
    return { outcome: 'refused', state: readUpdateState(), apply: r };
  } catch (e) {
    logError('update-cycle', e);
    return { outcome: 'error', state: readUpdateState() };
  } finally {
    (deps.release ?? (() => releaseUpdateRun()))();
  }
}

/* ---------- starting a cycle from the watcher or the dashboard ---------- */

export type SpawnFn = typeof spawn;

/** The argv a child `sb update` runs with: the running script, so an installed copy updates through its own launcher path. */
export function updateArgv(args: string[], script: string = sbScriptPath()): string[] {
  return [script, 'update', ...args];
}

/** A detached `sb update --cycle`; never in a test run. Returns the child's pid. */
export function spawnUpdateCycle(spawnFn: SpawnFn = spawn, startup = false): number | undefined {
  if (spawnFn === spawn && (process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1')) return undefined;
  try {
    const child = spawnFn(process.execPath, updateArgv(startup ? ['--cycle', '--startup'] : ['--cycle']), { detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
  } catch (e) {
    logError('update-spawn', e);
    return undefined;
  }
}

/** The dashboard's own `sb update --check` / `--yes`: attached (its exit says it is done), output dropped (the result is in update.json). */
export function runUpdateChild(args: string[], spawnFn: SpawnFn = spawn): Promise<number | null> {
  return new Promise((resolve) => {
    if (spawnFn === spawn && process.env.NODE_TEST_CONTEXT) { resolve(null); return; }
    try {
      const child = spawnFn(process.execPath, updateArgv(args), { stdio: 'ignore' });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code));
    } catch {
      resolve(null);
    }
  });
}

/**
 * The watcher's / dashboard's throttled hook: start a cycle when a check is due and none runs. The cycle itself checks the clock again
 * under its claim, so two starters at once cost a process that exits at once.
 */
export function updateTick(cfg: Config, now: number, deps: { state?: UpdateState | null; running?: boolean; startup?: boolean; spawnCycle?: (startup: boolean) => number | undefined } = {}): 'off' | 'not-due' | 'running' | 'spawned' {
  const uc = updateConfig(cfg);
  if (uc.mode === 'off') return 'off';
  if (!updateDue(uc, deps.state === undefined ? readUpdateState() : deps.state, now, { startup: deps.startup })) return 'not-due';
  if (deps.running ?? updateRunActive(now)) return 'running';
  (deps.spawnCycle ?? ((s: boolean) => spawnUpdateCycle(spawn, s)))(!!deps.startup);
  return 'spawned';
}
