/** sb update [--check] [--yes]: the manual side of the update check (src/update/check.ts). `--cycle` is the watcher's and the dashboard's. */
import { createInterface } from 'node:readline/promises';
import { loadConfig, updateConfig, type Config } from '../config.ts';
import { repoDir } from '../install/app.ts';
import { applyUpdate, checkUpdate, defaultUpdateDeps, type UpdateDeps } from './check.ts';
import { postUpdateNote, runCycle, type CycleDeps } from './cycle.ts';
import { claimUpdateRun, describeUpdate, plural, releaseUpdateRun, type UpdateState } from './state.ts';

export const UPDATE_HELP = '  sb update [--check] [--yes]   look for new commits on the checkout\'s origin/main (a git fetch); plain: list them and ask y/N, then pull --ff-only and copy to the installed copy (the tests run first only with update.runTests); --check only reports; --yes does not ask and does not check first';

export interface UpdateIo {
  log: (s: string) => void;
  err: (s: string) => void;
  /** y/N on the terminal; false when there is none. */
  ask: (question: string) => Promise<boolean>;
  interactive: boolean;
}

export const defaultIo = (): UpdateIo => ({
  log: (s) => console.log(s),
  err: (s) => console.error(s),
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  ask: async (q) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await rl.question(q + ' [y/N] ')).trim()); } finally { rl.close(); }
  },
});

export interface UpdateCliDeps { update: UpdateDeps; repo: string; cfg: Config; cycle?: CycleDeps }

export function defaultCliDeps(): UpdateCliDeps {
  const cfg = loadConfig();
  const update = defaultUpdateDeps(updateConfig(cfg).runTests);
  return { update, repo: repoDir(), cfg, cycle: { update, repo: repoDir(), notify: (n, banner) => postUpdateNote(cfg, n, banner) } };
}

/** Pure: the report `sb update` prints for a state. */
export function reportLines(s: UpdateState, cfg: Config, now: number, subjectsMax = 15): string[] {
  const d = describeUpdate(s, updateConfig(cfg).mode, now);
  const out = ['update: ' + d.text];
  for (const sub of s.subjects.slice(0, subjectsMax)) out.push('  ' + sub);
  if (s.subjects.length > subjectsMax) out.push('  … and ' + (s.subjects.length - subjectsMax) + ' more');
  return out;
}

export async function runUpdate(args: string[], io: UpdateIo = defaultIo(), deps: UpdateCliDeps = defaultCliDeps()): Promise<number> {
  const unknown = args.filter((a) => !['--check', '--yes', '--cycle', '--startup', '-y'].includes(a));
  if (unknown.length) {
    io.err('sb update: unknown argument ' + unknown[0] + '\n' + UPDATE_HELP);
    return 2;
  }
  // the watcher's and the dashboard's: silent, due-gated, claim-guarded
  if (args.includes('--cycle')) {
    const r = await runCycle(deps.cfg, deps.cycle ?? { update: deps.update, repo: deps.repo, notify: (n, b) => postUpdateNote(deps.cfg, n, b) }, { startup: args.includes('--startup') });
    return r.outcome === 'error' ? 1 : 0;
  }
  // a manual run takes the same claim: no apply under a running cycle
  const now = deps.update.now();
  if (!claimUpdateRun(now)) {
    io.err('another update is running (update.run): try again in a minute');
    return 1;
  }
  try {
    const yes = args.includes('--yes') || args.includes('-y');
    // --yes goes straight to the apply: its one git pull fetches, a check first would be a second fetch for nothing
    if (args.includes('--check') || !yes) {
      const st = await checkUpdate(deps.repo, deps.update);
      for (const l of reportLines(st, deps.cfg, deps.update.now())) io.log(l);
      if (st.error) return 1;
      if (args.includes('--check')) return 0;
      if (st.behind === 0) return 0;
      if (st.blocked) {
        io.err("sb update refused: can't update: " + st.blocked);
        return 1;
      }
      if (!io.interactive) {
        io.err('sb update: not a terminal: --yes applies without asking');
        return 1;
      }
      if (!(await io.ask('update to origin/main (' + plural(st.behind, 'commit') + ')?'))) {
        io.log('nothing changed');
        return 0;
      }
    }
    io.log(deps.update.testGate ? 'pulling, running the tests, copying ...' : 'pulling, copying ...');
    // the claim is ours already: applyUpdate does not take it
    const r = await applyUpdate(deps.repo, deps.update, 'manual');
    for (const l of r.lines) io.log(l);
    (r.ok ? io.log : io.err)((r.ok ? '' : 'sb update: ') + r.message);
    return r.ok ? 0 : 1;
  } finally {
    releaseUpdateRun();
  }
}
