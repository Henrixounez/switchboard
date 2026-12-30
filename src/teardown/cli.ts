/** sb teardown <n|id> [--yes] [--dry-run] [--worktree]: stop what a finished session leaves running, close its tab, optionally remove its worktree. */
import { createInterface } from 'node:readline/promises';
import type { Config } from '../config.ts';
import { resolveRef } from '../focus.ts';
import { liveSessions } from '../gather.ts';
import { getProjectInfo } from '../project/index.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { CLOUD_TEARDOWN, planIsEmpty, planLines, planTeardown, runTeardown, type TeardownDeps, type TeardownPlan } from './teardown.ts';

export const TEARDOWN_HELP = '  sb teardown <n|id> [--yes] [--dry-run] [--worktree]   what a finished session leaves behind: its running services, the dev servers still listening from its checkout, its Terminal tab (only once the session ended) and, with --worktree, its worktree (only when clean and nothing would be lost; git itself refuses otherwise); shows the plan and asks y/N first, never touches a session that still runs';

export interface TeardownIo { log: (s: string) => void; err: (s: string) => void; ask: (q: string) => Promise<boolean>; interactive: boolean }

export async function runTeardownCli(args: string[], adapter: TerminalAdapter, cfg: Config, io: TeardownIo = defaultIo(), deps: Partial<TeardownDeps> = {}, planOverride?: TeardownPlan): Promise<number> {
  const ref = args.find((a) => !a.startsWith('--'));
  if (!ref && !planOverride) { io.err('usage: sb teardown <n|id> [--yes] [--dry-run] [--worktree]'); return 2; }
  let plan = planOverride;
  if (!plan) {
    const sessions = await liveSessions(adapter, cfg);
    const s = resolveRef(ref!, sessions);
    if (!s) { io.err('no session matches "' + ref + '": run sb list'); return 1; }
    if (s.cloud) { io.err(CLOUD_TEARDOWN); return 1; }
    const info = await getProjectInfo(s, sessions, { cfg }).catch(() => null);
    plan = await planTeardown(s, cfg, adapter, { merged: !!info?.merged, others: sessions }, deps);
  }
  for (const l of planLines(plan)) io.log(l);
  const worktree = args.includes('--worktree');
  if (args.includes('--dry-run') || (planIsEmpty(plan) && !(worktree && plan.tree?.removable))) return 0;
  if (!args.includes('--yes')) {
    if (!io.interactive) { io.err('not a terminal: pass --yes to go ahead'); return 1; }
    if (!(await io.ask('go ahead?'))) { io.log('nothing done'); return 0; }
  }
  const res = await runTeardown(plan, { worktree }, deps, adapter);
  for (const r of res) io.log((r.ok ? '  ✓ ' : '  ✗ ') + r.message);
  return res.every((r) => r.ok) ? 0 : 1;
}

function defaultIo(): TeardownIo {
  return {
    log: (s) => console.log(s),
    err: (s) => console.error(s),
    interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^y(es)?$/i.test((await rl.question(q + ' [y/N] ')).trim()); } finally { rl.close(); }
    },
  };
}
