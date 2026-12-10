/**
 * Tidy the Terminal tabs: a tab is idle when nothing but its login shell runs on its tty (a session that ended, a server you stopped, a
 * tab you opened and left) or when its shell is gone. Never a tab that runs anything (claude, node, a dev server, ssh, vim), never the tab
 * sb runs in. Closing is the adapter's closeTab; the callers (sb tidy, the dashboard's menu) always ask first.
 */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { pidAlive, ttyOf } from '../proc.ts';
import { listRecords } from '../state/store.ts';
import type { HookRecord } from '../state/model.ts';
import type { TabInfo } from '../reconcile.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';

/** The processes a login tab always has: nothing else may run on it. */
export const SHELLS = new Set(['login', 'zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh']);

export interface TtyProc { pid: number; comm: string }

/** Pure: `ps -axo pid=,tty=,comm=` into the processes of each tty (no controlling tty "??" is dropped). */
export function parseTtyProcs(out: string): Map<string, TtyProc[]> {
  const by = new Map<string, TtyProc[]>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m || m[2] === '??' || m[2] === '?') continue;
    const list = by.get(m[2]) ?? [];
    list.push({ pid: Number(m[1]), comm: m[3] });
    by.set(m[2], list);
  }
  return by;
}

/** Pure: the command's name without its path and without the login-shell dash ("-zsh", "/opt/homebrew/bin/fish"). */
export function commName(comm: string): string {
  return basename(comm.trim().split(' ')[0]).replace(/^-/, '');
}

/** Pure: nothing runs on the tab but shells (or nothing at all: the shell exited). */
export function shellOnly(procs: TtyProc[] | undefined): boolean {
  return (procs ?? []).every((p) => SHELLS.has(commName(p.comm)));
}

export interface IdleTab { tty: string; windowId: number; tabIndex: number; title: string; reason: 'ended session' | 'idle shell' | 'shell exited' }

export interface TidyDeps {
  /** The output of `ps -axo pid=,tty=,comm=`. */
  ps: () => string;
  records: () => HookRecord[];
  /** The tty sb itself runs in (never closed), or null. */
  ownTty: () => string | null;
  alive: (pid: number) => boolean;
}

export const defaultTidyDeps = (): TidyDeps => ({
  ps: () => { try { return execFileSync('ps', ['-axo', 'pid=,tty=,comm='], { encoding: 'utf8', timeout: 4000, maxBuffer: 8_000_000 }); } catch { return ''; } },
  records: listRecords,
  ownTty: () => ttyOf(process.pid),
  alive: pidAlive,
});

/** Pure: the tabs that can be closed, in window / tab order. */
export function pickIdleTabs(tabs: TabInfo[], byTty: Map<string, TtyProc[]>, records: HookRecord[], own: string | null, alive: (pid: number) => boolean): IdleTab[] {
  const out: IdleTab[] = [];
  for (const t of tabs) {
    if (t.tty === own) continue;
    const procs = byTty.get(t.tty);
    if (!shellOnly(procs)) continue;
    const rec = records.find((r) => r.tty === t.tty);
    if (rec && rec.pid !== null && alive(rec.pid)) continue; // a live claude on it, whatever ps said
    const reason: IdleTab['reason'] = !procs || procs.length === 0 ? 'shell exited' : rec ? 'ended session' : 'idle shell';
    out.push({ tty: t.tty, windowId: t.windowId, tabIndex: t.tabIndex, title: t.title, reason });
  }
  return out.sort((a, b) => a.windowId - b.windowId || a.tabIndex - b.tabIndex);
}

export async function findIdleTabs(adapter: TerminalAdapter, deps: Partial<TidyDeps> = {}): Promise<IdleTab[]> {
  const d = { ...defaultTidyDeps(), ...deps };
  const tabs = await adapter.listTabs();
  if (!tabs.length) return [];
  return pickIdleTabs(tabs, parseTtyProcs(d.ps()), d.records(), d.ownTty(), d.alive);
}

/** Close the given tabs, re-checking each is still idle right before (a command may have started since the list was shown). */
export async function closeIdleTabs(adapter: TerminalAdapter, ttys: string[], deps: Partial<TidyDeps> = {}): Promise<{ closed: string[]; skipped: string[] }> {
  const d = { ...defaultTidyDeps(), ...deps };
  const closed: string[] = [];
  const skipped: string[] = [];
  if (!adapter.closeTab) return { closed, skipped: [...ttys] };
  const byTty = parseTtyProcs(d.ps());
  const own = d.ownTty();
  for (const tty of ttys) {
    if (tty === own || !shellOnly(byTty.get(tty)) || !(await adapter.closeTab(tty))) skipped.push(tty);
    else closed.push(tty);
  }
  return { closed, skipped };
}

/** Pure: one line per tab for the list and the confirm text. */
export function tabLine(t: IdleTab): string {
  return t.tty + '  window ' + t.windowId + ' tab ' + t.tabIndex + '  ' + (t.title.replace(/\s+/g, ' ').trim() || '(untitled)') + '  [' + t.reason + ']';
}
