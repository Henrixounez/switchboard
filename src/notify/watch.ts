import { pidAlive } from '../proc.ts';
import { claimWatcher, releaseWatcher } from './spawn-watcher.ts';
export { claimWatcher, ensureWatcher, releaseWatcher, watcherRunning } from './spawn-watcher.ts';
import { afterLook } from '../focus.ts';
import { isUnseen } from '../state/machine.ts';
import { readShown, updateShown } from '../state/runtime.ts';
import { listRecords } from '../state/store.ts';
import type { TabInfo } from '../reconcile.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { frontmostOf } from '../terminal/terminal-app.ts';
import { hasDoneMarker } from '../title.ts';
import { claudeTitleFor } from './titlefor.ts';
import type { NotifyBackend } from './backend.ts';
import type { GitlabPoller } from '../gitlab/poller.ts';
import { logError } from '../state/store.ts';
import { CI_ALERT_TTL_MS, CI_PREFIX, processCiAlerts } from '../gitlab/alerts.ts';
import { processLot3Alerts } from '../gitlab/lot3-alerts.ts';
import { pruneGitlabCache } from '../gitlab/prune.ts';
import { processEscalations } from './escalate.ts';
import { stampChanged } from '../update/state.ts';
import type { Config } from '../config.ts';

/**
 * "Cleared when seen": if the frontmost tab belongs to a session, mark it seen,
 * remove its notification and drop our glyph from the title. Returns the session ids handled.
 * Every `sb` command runs this once; `sb watch` (or the watcher a notification starts) runs it on a timer.
 */
export async function sweepSeen(deps: { adapter: TerminalAdapter; backend: NotifyBackend | null; now?: number; tabs?: TabInfo[] }): Promise<string[]> {
  const tabs = deps.tabs ?? (await deps.adapter.listTabs());
  const front = frontmostOf(tabs);
  if (!front) return [];
  const shown = readShown();
  const done: string[] = [];
  for (const rec of listRecords()) {
    if (rec.tty !== front || rec.state === 'ended') continue;
    const ciKey = CI_PREFIX + rec.sessionId;
    if (shown[ciKey]) {
      // the owning tab is in front: its CI alert has been seen
      await deps.backend?.remove(ciKey, shown[ciKey].pid);
      updateShown((m) => { delete m[ciKey]; });
    }
    const needs = isUnseen(rec) || !!shown[rec.sessionId] || tabs.find((t) => t.tty === front && hasDoneMarker(t.title));
    if (!needs) continue;
    const tabTitle = tabs.find((t) => t.tty === front)?.title ?? null;
    await afterLook({ id: rec.sessionId, title: claudeTitleFor(rec), tty: front, tabTitle }, { adapter: deps.adapter, backend: deps.backend, now: deps.now ?? Date.now() });
    done.push(rec.sessionId);
  }
  return done;
}

/** Forget notifications.json entries whose osascript alert process has exited: the alert is gone, and an entry for it keeps the watcher alive forever. */
export function dropDeadAlerts(isAlive: (pid: number) => boolean = pidAlive, now: number = Date.now()): string[] {
  const gone = (id: string, e: { pid?: number; postedAt: number }) => (!!e.pid && !isAlive(e.pid)) || (id.startsWith(CI_PREFIX) && now - e.postedAt > CI_ALERT_TTL_MS);
  const dead = Object.entries(readShown()).filter(([id, e]) => gone(id, e)).map(([id]) => id);
  if (dead.length === 0) return [];
  updateShown((m) => {
    for (const id of dead) if (m[id] && gone(id, m[id])) delete m[id];
  });
  return dead;
}

/** The shipping state is derived at most this often by the loop (it reads the fleet cache and the link ledger). */
const SHIP_TICK_MS = 10_000;
/** The update check is looked at this often (a cycle starts only when update.everyHours has passed; see src/update/cycle.ts). */
const UPDATE_TICK_MS = 60_000;
/** The automatic keep-awake (caffeinate.whileWorking) looks at the sessions this often. */
const KEEP_AWAKE_TICK_MS = 10_000;
/** The GitLab cache directories are pruned (src/gitlab/prune.ts) once after the poller's first tick, then at most this often. */
const PRUNE_TICK_MS = 3_600_000;

/**
 * The GitLab poller rides the watcher: one process already claimed by watch.pid, so two pollers can never run.
 * Its glab calls run beside the sweep, never awaited by it, so a slow glab never delays clearing an alert.
 */
export async function watchLoop(deps: { adapter: TerminalAdapter; backend: NotifyBackend | null; gitlab?: GitlabPoller | null; /** Records the derived shipping state (src/dash/shipping-watch.ts); throttled here, and run once more before the watcher exits. */ shipping?: (() => void) | null; /** Starts an update cycle (a child process) when a check is due; throttled here. */ update?: ((startup?: boolean) => unknown) | null; /** The stamp of the tree this process runs from (src/update/state.ts): when it changes the code was replaced, so the watcher exits and the next sb command respawns it on the new code. */ codeStamp?: (() => { sha: string | null; mtimeMs: number } | null) | null; /** Prunes the old, unreferenced GitLab cache files; default: pruneGitlabCache when the poller runs, none otherwise. Throttled here. */ prune?: ((now: number) => unknown) | null; /** The automatic keep-awake (src/caffeinate/auto.ts): returns whether its run is in progress, which keeps the watcher alive so it can let go. Throttled here. */ keepAwake?: ((now: number) => boolean) | null }, opts: { idleExit: boolean; intervalMs?: number; idleExitAfterMs?: number; maxIterations?: number }): Promise<void> {
  if (!claimWatcher(process.pid, { parent: process.ppid })) return; // another watcher runs
  const interval = opts.intervalMs ?? 1500;
  const idleAfter = opts.idleExitAfterMs ?? 120_000;
  let lastBusy = Date.now();
  let inflight: Promise<unknown> | null = null;
  let lastShipAt = 0;
  let lastUpdateAt = 0;
  let lastAwakeAt = 0;
  let startedUpdate = false;
  // pruning reads the fleet cache the poller wrote: it waits for the first tick (none to wait for without a poller)
  const prune = deps.prune !== undefined ? deps.prune : deps.gitlab ? (now: number) => pruneGitlabCache(now) : null;
  let ticked = !deps.gitlab;
  let lastPruneAt = -Infinity;
  const stamp0 = deps.codeStamp ? deps.codeStamp() : null;
  const recordShips = () => {
    lastShipAt = Date.now();
    try { deps.shipping?.(); } catch (e) { logError('shipping', e); }
  };
  for (let i = 0; opts.maxIterations === undefined || i < opts.maxIterations; i++) {
    if (deps.gitlab && !inflight) {
      inflight = deps.gitlab.tick().catch((e) => logError('gitlab-tick', e)).finally(() => { inflight = null; ticked = true; });
    }
    try {
      if (deps.gitlab?.wantsAlive()) lastBusy = Date.now();
    } catch {
      /* keep watching */
    }
    try {
      await sweepSeen(deps);
    } catch {
      /* keep watching */
    }
    try {
      await processEscalations({ backend: deps.backend });
    } catch (e) {
      logError('escalate', e);
    }
    if (deps.gitlab) {
      try {
        await processCiAlerts({ backend: deps.backend, frontTty: () => deps.adapter.frontmostTty() });
      } catch (e) {
        logError('gitlab-alerts', e);
      }
      try {
        await processLot3Alerts({ backend: deps.backend, adapter: deps.adapter });
      } catch (e) {
        logError('gitlab-alerts3', e);
      }
    }
    try {
      dropDeadAlerts();
    } catch {
      /* keep watching */
    }
    if (prune && ticked && Date.now() - lastPruneAt >= PRUNE_TICK_MS) {
      lastPruneAt = Date.now();
      try { prune(lastPruneAt); } catch (e) { logError('gitlab-prune', e); }
    }
    if (Object.keys(readShown()).length > 0) lastBusy = Date.now();
    if (deps.shipping && Date.now() - lastShipAt >= SHIP_TICK_MS) recordShips();
    if (deps.keepAwake && Date.now() - lastAwakeAt >= KEEP_AWAKE_TICK_MS) {
      lastAwakeAt = Date.now();
      try { if (deps.keepAwake(lastAwakeAt)) lastBusy = lastAwakeAt; } catch (e) { logError('keep-awake', e); }
    }
    if (deps.update && Date.now() - lastUpdateAt >= UPDATE_TICK_MS) {
      lastUpdateAt = Date.now();
      // the first look after the watcher starts is a start-up check (skipped when the last check is under 10 minutes old)
      const startup = !startedUpdate;
      startedUpdate = true;
      try { deps.update(startup); } catch (e) { logError('update-tick', e); }
    }
    if (deps.codeStamp && stampChanged(stamp0, deps.codeStamp())) {
      // an update replaced this process's code: leave (watch.pid is released); the next hook, `sb notify` or dashboard starts a fresh watcher
      await inflight;
      recordShips();
      releaseWatcher(process.pid);
      return;
    }
    if (opts.idleExit && Date.now() - lastBusy > idleAfter) {
      await inflight;
      recordShips();
      releaseWatcher(process.pid);
      return;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  await inflight;
  recordShips();
  releaseWatcher(process.pid);
}
