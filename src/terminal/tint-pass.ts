import type { Config } from '../config.ts';
import { dashSettings } from '../dash/settings.ts';
import { takeSnapshot } from '../gather.ts';
import { reconcile } from '../reconcile.ts';
import type { TerminalAdapter } from './adapter.ts';
import { applyTints, type TintOp } from './tint.ts';

/** One tint pass over every live session (what the dashboard does each tick, for use without it). */
export async function tintPass(adapter: TerminalAdapter, cfg: Config, opts: { force?: boolean } = {}): Promise<TintOp[]> {
  const s = dashSettings(cfg);
  const snap = await takeSnapshot(adapter, { agents: false });
  const sessions = reconcile(snap, cfg).filter((x) => x.state !== 'ended');
  return applyTints(adapter, sessions, snap.tabs.map((t) => t.tty), { enabled: s.tabTint || !!opts.force, strength: s.tintStrength });
}
