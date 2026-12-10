/**
 * Keep the Mac awake while a session works (config caffeinate.whileWorking), run by the watcher. The run is a caffeinate with a
 * 15-minute timer that the watcher renews while sessions still work, so a watcher that dies leaves at most 15 minutes behind. A run
 * you started yourself (K, sb caffeinate) is never touched; stopping the automatic one pauses it for an hour (state.ts: muteAuto).
 */
import { caffeinateConfig, type Config } from '../config.ts';
import { pidAlive } from '../proc.ts';
import { listRecords } from '../state/store.ts';
import type { HookRecord } from '../state/model.ts';
import { autoMutedUntil, readCaffeinate, startCaffeinate, stopCaffeinate, type CaffeinateState } from './state.ts';

/** The automatic run's own timer, and how close to its end it is renewed while sessions still work. */
export const AUTO_RUN_S = 900;
export const AUTO_RENEW_MS = 480_000;
/** The last session stopped working this long ago: let go. */
export const AUTO_GRACE_MS = 120_000;

/** Pure: sessions that work right now (a record "working" whose claude is alive and not past the stuck limit). */
export function countWorking(records: HookRecord[], now: number, stuckMinutes: number, alive: (pid: number) => boolean = pidAlive): number {
  return records.filter((r) => r.state === 'working' && (r.pid === null || alive(r.pid)) && now - r.lastEventAt < stuckMinutes * 60_000).length;
}

export type AutoAction = 'start' | 'stop' | 'none';

/** Pure: what the watcher does now, and the idle clock to carry to the next look. */
export function autoDecide(i: { enabled: boolean; working: number; run: CaffeinateState | null; now: number; idleSince: number | null; mutedUntil: number }): { action: AutoAction; idleSince: number | null } {
  const auto = i.run?.by === 'auto';
  if (!i.enabled) return { action: auto ? 'stop' : 'none', idleSince: null };
  if (i.run && !auto) return { action: 'none', idleSince: null };
  if (i.working > 0) {
    if (i.now < i.mutedUntil) return { action: 'none', idleSince: null };
    if (!i.run) return { action: 'start', idleSince: null };
    return { action: i.run.until !== null && i.run.until - i.now < AUTO_RENEW_MS ? 'start' : 'none', idleSince: null };
  }
  if (!auto) return { action: 'none', idleSince: null };
  const since = i.idleSince ?? i.now;
  return { action: i.now - since >= AUTO_GRACE_MS ? 'stop' : 'none', idleSince: since };
}

export interface AutoDeps {
  records: () => HookRecord[];
  read: () => CaffeinateState | null;
  start: (display: boolean) => unknown;
  stop: () => unknown;
}

const defaultDeps = (): AutoDeps => ({
  records: listRecords,
  read: () => readCaffeinate(),
  start: (display) => startCaffeinate({ display, seconds: AUTO_RUN_S, by: 'auto' }),
  stop: () => stopCaffeinate({}, { quiet: true }),
});

/** The watcher's look: returns whether an automatic run is in progress (the watcher stays alive for it). The idle clock lives in the closure. */
export function makeAutoTick(deps: Partial<AutoDeps> = {}): (cfg: Config, now: number) => boolean {
  const d = { ...defaultDeps(), ...deps };
  let idleSince: number | null = null;
  return (cfg, now) => {
    const cc = caffeinateConfig(cfg);
    const run = d.read();
    const working = cc.whileWorking ? countWorking(d.records(), now, cfg.stuckMinutes) : 0;
    const r = autoDecide({ enabled: cc.whileWorking, working, run, now, idleSince, mutedUntil: autoMutedUntil() });
    idleSince = r.idleSince;
    if (r.action === 'start') d.start(cc.display);
    else if (r.action === 'stop') d.stop();
    const after = r.action === 'start' ? true : r.action === 'stop' ? false : run?.by === 'auto';
    return after;
  };
}
