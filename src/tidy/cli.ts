/** sb tidy [--yes] [--dry-run]: close the Terminal tabs that run nothing but their shell. */
import { createInterface } from 'node:readline/promises';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { closeIdleTabs, findIdleTabs, tabLine, type TidyDeps } from './tidy.ts';

export const TIDY_HELP = '  sb tidy [--yes] [--dry-run]   close the Terminal tabs that run nothing but their shell (a session that ended, a server you stopped, a tab you left open); lists them and asks y/N first, never a tab that runs anything and never the one you are in';

export async function runTidy(args: string[], adapter: TerminalAdapter, io: { log: (s: string) => void; err: (s: string) => void; ask: (q: string) => Promise<boolean>; interactive: boolean } = defaultIo(), deps: Partial<TidyDeps> = {}): Promise<number> {
  if (!adapter.closeTab) { io.err('this terminal cannot close tabs from here (Terminal.app only)'); return 1; }
  const tabs = await findIdleTabs(adapter, deps);
  if (!tabs.length) { io.log('no idle tab: every tab runs something'); return 0; }
  io.log(tabs.length + ' idle tab' + (tabs.length === 1 ? '' : 's') + ':');
  for (const t of tabs) io.log('  ' + tabLine(t));
  if (args.includes('--dry-run')) return 0;
  if (!args.includes('--yes')) {
    if (!io.interactive) { io.err('not a terminal: pass --yes to close them'); return 1; }
    if (!(await io.ask('close ' + (tabs.length === 1 ? 'it' : 'them') + '?'))) { io.log('left as they are'); return 0; }
  }
  const r = await closeIdleTabs(adapter, tabs.map((t) => t.tty), deps);
  io.log('closed ' + r.closed.length + (r.skipped.length ? ', left ' + r.skipped.length + ' (something started on it, or it would not close)' : ''));
  return r.skipped.length ? 1 : 0;
}

function defaultIo() {
  return {
    log: (s: string) => console.log(s),
    err: (s: string) => console.error(s),
    interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: async (q: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^y(es)?$/i.test((await rl.question(q + ' [y/N] ')).trim()); } finally { rl.close(); }
    },
  };
}
