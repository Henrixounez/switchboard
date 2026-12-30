/**
 * Tear down what a finished session leaves behind: its running services, the dev servers still listening from its checkout, its Terminal
 * tab, and (only when asked, and only when nothing would be lost) its worktree. A plan is built first and shown; nothing runs before the
 * caller has asked the user. A session that still runs is never touched: its tab and worktree stay, and it is said why.
 */
import { execFile } from 'node:child_process';
import { sep } from 'node:path';
import { projectConfigFor, type Config } from '../config.ts';
import { ancestry, listeners, resolvePorts } from '../project/devstack.ts';
import { git, gitInfo } from '../project/git.ts';
import { pidAlive, psTable, type PsRow } from '../proc.ts';
import { liveRun, type SvcDeps } from '../services/state.ts';
import { stopNamed } from '../services/control.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { closeIdleTabs, findIdleTabs, type TidyDeps } from '../tidy/tidy.ts';
import type { Session } from '../state/model.ts';

export interface StrayListener { port: number; pid: number; comm: string; /** `ps -o lstart=\` when the plan was made: the process is signalled only if it still has it. */ lstart: string }

export interface TeardownPlan {
  session: { id: string; title: string; tty: string | null };
  root: string | null;
  mainRoot: string | null;
  branch: string | null;
  /** The worktree's name, null for a main checkout or outside git. */
  worktree: string | null;
  /** The session's claude still runs: its tab and worktree are left alone. */
  alive: boolean;
  /** Running services of the checkout. */
  services: string[];
  /** Dev-stack listeners running from this checkout that no service of ours owns. */
  listeners: StrayListener[];
  /** The tab that can be closed (the session ended and only its shell is left), else null. */
  tab: string | null;
  /** The linked worktree, with what decides whether it may go. */
  tree: { path: string; clean: boolean; unpushed: number | null; merged: boolean; removable: boolean; why: string } | null;
  /** Said to the user: what is left alone and why. */
  notes: string[];
}

export interface TeardownDeps {
  gitRead: (cwd: string, args: string[]) => Promise<string | null>;
  listeners: () => Promise<Map<number, number[]>>;
  ps: () => PsRow[];
  /** The working directory of each pid (lsof), by pid. */
  cwdOf: (pids: number[]) => Promise<Map<number, string>>;
  comm: (pid: number) => Promise<string>;
  lstart: (pid: number) => Promise<string>;
  alive: (pid: number) => boolean;
  kill: (pid: number, sig: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
  /** git worktree remove (a write), argv run in cwd. */
  gitWrite: (cwd: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
  svc: Partial<SvcDeps>;
  tidy: Partial<TidyDeps>;
  /** The pids that must never be signalled: this process and its ancestors. */
  protect: () => number[];
}

export const defaultTeardownDeps = (): TeardownDeps => ({
  gitRead: (cwd, args) => git(cwd, args),
  listeners,
  ps: psTable,
  cwdOf: (pids) => new Promise((resolve) => {
    if (!pids.length) { resolve(new Map()); return; }
    execFile('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], { timeout: 5000 }, (_e, out) => {
      const m = new Map<number, string>();
      let pid = 0;
      for (const l of String(out ?? '').split('\n')) { if (l.startsWith('p')) pid = Number(l.slice(1)); else if (l.startsWith('n') && pid) m.set(pid, l.slice(1)); }
      resolve(m);
    });
  }),
  comm: (pid) => new Promise((resolve) => execFile('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 2000 }, (_e, out) => resolve(String(out ?? '').trim().split('/').pop() ?? ''))),
  lstart: (pid) => new Promise((resolve) => execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 2000 }, (_e, out) => resolve(String(out ?? '').trim()))),
  alive: pidAlive,
  kill: (pid, sig) => { process.kill(pid, sig); },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  gitWrite: (cwd, args) => new Promise((resolve) => execFile('git', ['-C', cwd, ...args], { timeout: 20_000 }, (e, out, err) => resolve({ ok: !e, out: String(err || out || (e as Error | null)?.message || '').trim() }))),
  svc: {},
  tidy: {},
  protect: () => ancestry(process.pid, psTable()),
});

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);

export const CLOUD_TEARDOWN = 'a cloud session has nothing to tear down on this Mac: archive it on claude.ai';

export async function planTeardown(s: Pick<Session, 'id' | 'title' | 'cwd' | 'pid' | 'tty' | 'state' | 'cloud'>, cfg: Config, adapter: TerminalAdapter, opts: { merged?: boolean; /** Every session the dashboard knows: another one working in this checkout keeps its servers and worktree. */ others?: Array<Pick<Session, 'id' | 'cwd' | 'pid' | 'state'>> } = {}, deps: Partial<TeardownDeps> = {}): Promise<TeardownPlan> {
  const d = { ...defaultTeardownDeps(), ...deps };
  const alive = s.state !== 'ended' && s.pid !== null && d.alive(s.pid);
  const plan: TeardownPlan = { session: { id: s.id, title: s.title, tty: s.tty }, root: null, mainRoot: null, branch: null, worktree: null, alive, services: [], listeners: [], tab: null, tree: null, notes: [] };
  if (s.cloud) return { ...plan, notes: [CLOUD_TEARDOWN] };
  const g = await gitInfo(s.cwd).catch(() => null);
  if (g) {
    plan.root = g.repoRoot; plan.mainRoot = g.mainRoot; plan.branch = g.branch; plan.worktree = g.worktree;
    const pc = projectConfigFor(cfg, g);
    const sharer = (opts.others ?? []).find((o) => o.id !== s.id && o.state !== 'ended' && o.pid !== null && d.alive(o.pid) && inside(o.cwd, g.repoRoot));
    if (sharer) plan.notes.push('another session still works in this checkout: its services, dev servers and worktree stay');
    if (alive) plan.notes.push('the session still runs: its services, dev servers, tab and worktree stay (sb services stops services by hand)');
    const hold = alive || !!sharer;
    const live = hold ? [] : Object.keys(pc?.services ?? {}).map((n) => ({ n, run: liveRun(g.repoRoot, n, d.svc) })).filter((x) => x.run);
    plan.services = live.map((x) => x.n);
    // dev servers listening on the project's ports that run from this checkout and that none of our services owns
    const ports = resolvePorts(g.repoRoot, pc?.devStack?.ports ?? {});
    // a main checkout holds linked worktrees below it (.claude/worktrees/...): their servers are theirs
    const nested = ((await d.gitRead(g.repoRoot, ['worktree', 'list', '--porcelain'])) ?? '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim()).filter((p) => p !== g.repoRoot && inside(p, g.repoRoot));
    if (!hold && Object.keys(ports).length) {
      const held = await d.listeners();
      const ps = d.ps();
      const protect = new Set([...d.protect(), ...(s.pid !== null ? [s.pid] : [])]);
      const ownedBy = live.map((x) => x.run!.pid);
      const cand: Array<{ port: number; pid: number }> = [];
      for (const port of Object.values(ports)) for (const pid of held.get(port) ?? []) if (!cand.some((c) => c.pid === pid)) cand.push({ port, pid });
      const cwds = await d.cwdOf(cand.map((c) => c.pid));
      for (const c of cand) {
        if (protect.has(c.pid)) continue;
        const chain = ancestry(c.pid, ps);
        if (ownedBy.some((o) => chain.includes(o))) continue;
        const cwd = cwds.get(c.pid);
        if (!cwd || !inside(cwd, g.repoRoot) || nested.some((n) => inside(cwd, n))) continue;
        plan.listeners.push({ port: c.port, pid: c.pid, comm: await d.comm(c.pid), lstart: await d.lstart(c.pid) });
      }
    }
    if (g.worktree) {
      const clean = ((await d.gitRead(g.repoRoot, ['status', '--porcelain'])) ?? 'x').trim() === '';
      const ahead = await d.gitRead(g.repoRoot, ['rev-list', '--count', '@{u}..HEAD']);
      const unpushed = ahead === null ? null : Number(ahead.trim());
      const merged = !!opts.merged;
      const why = !clean ? 'uncommitted changes' : unpushed === null && !merged ? 'no upstream and its MR is not merged' : unpushed !== null && unpushed > 0 && !merged ? unpushed + ' unpushed commit' + (unpushed === 1 ? '' : 's') : '';
      const reason = alive ? 'the session still runs' : sharer ? 'another session works here' : why;
      plan.tree = { path: g.repoRoot, clean, unpushed, merged, removable: why === '' && !alive && !sharer, why: reason };
    }
  }
  if (s.tty) {
    if (!alive) {
      const idle = (await findIdleTabs(adapter, d.tidy)).find((t) => t.tty === s.tty);
      if (idle) plan.tab = s.tty;
      else plan.notes.push('its tab ' + s.tty + ' runs something else or is gone: left as it is');
    }
  }
  return plan;
}

export const planIsEmpty = (p: TeardownPlan): boolean => !p.services.length && !p.listeners.length && !p.tab;

/** Pure: the plan as lines (the CLI prints them, the dashboard folds them into a y/N line). */
export function planLines(p: TeardownPlan): string[] {
  const out: string[] = ['teardown ' + p.session.title + (p.branch ? ' (' + p.branch + (p.worktree ? ', worktree ' + p.worktree : '') + ')' : '')];
  if (p.services.length) out.push('  stop ' + p.services.length + ' service' + (p.services.length === 1 ? '' : 's') + ': ' + p.services.join(', '));
  if (p.listeners.length) out.push('  stop ' + p.listeners.length + ' dev server' + (p.listeners.length === 1 ? '' : 's') + ' still running from this checkout: ' + p.listeners.map((l) => ':' + l.port + ' ' + (l.comm || 'pid') + ' (pid ' + l.pid + ')').join(', '));
  if (p.tab) out.push('  close its Terminal tab ' + p.tab + ' (the session ended, only its shell is left)');
  if (p.tree) out.push('  worktree ' + p.tree.path + ': ' + (p.tree.removable ? 'clean, nothing would be lost: git worktree remove (pass --worktree to do it)' : 'kept (' + p.tree.why + ')'));
  for (const n of p.notes) out.push('  note: ' + n);
  if (p.alive) out.push('  nothing is touched while the session runs');
  else if (planIsEmpty(p) && !p.tree?.removable) out.push('  nothing to tear down');
  return out;
}

export interface StepResult { step: string; ok: boolean; message: string }

/** Run the plan. SIGTERM, then SIGKILL after `graceMs` for a listener that ignores it. */
export async function runTeardown(p: TeardownPlan, opts: { worktree?: boolean }, deps: Partial<TeardownDeps> = {}, adapter?: TerminalAdapter, graceMs = 3000): Promise<StepResult[]> {
  const d = { ...defaultTeardownDeps(), ...deps };
  const out: StepResult[] = [];
  if (p.alive) return [{ step: 'refused', ok: false, message: 'the session still runs: nothing done' }];
  if (p.root && p.services.length) {
    for (const r of await stopNamed(p.root, p.services, d.svc)) out.push({ step: 'service', ok: r.ok, message: r.message });
  }
  const protect = new Set(d.protect());
  for (const l of p.listeners) {
    if (protect.has(l.pid) || !d.alive(l.pid)) { out.push({ step: 'listener', ok: true, message: ':' + l.port + ' already gone' }); continue; }
    // the plan may be minutes old (the y/N line): only the very process that was listed is signalled
    if ((await d.lstart(l.pid)) !== l.lstart) { out.push({ step: 'listener', ok: true, message: ':' + l.port + ' pid ' + l.pid + ' is not the process that was listed: left alone' }); continue; }
    try { d.kill(l.pid, 'SIGTERM'); } catch { /* gone */ }
    let waited = 0;
    while (d.alive(l.pid) && waited < graceMs) { await d.sleep(100); waited += 100; }
    let how = 'stopped';
    if (d.alive(l.pid) && (await d.lstart(l.pid)) === l.lstart) { try { d.kill(l.pid, 'SIGKILL'); how = 'killed'; } catch { /* gone */ } await d.sleep(100); }
    out.push({ step: 'listener', ok: !d.alive(l.pid), message: ':' + l.port + ' ' + (l.comm || 'pid ' + l.pid) + ' ' + (d.alive(l.pid) ? 'would not stop' : how) });
  }
  if (p.tab && adapter) {
    const r = await closeIdleTabs(adapter, [p.tab], d.tidy);
    out.push({ step: 'tab', ok: r.closed.length === 1, message: r.closed.length ? 'tab ' + p.tab + ' closed' : 'tab ' + p.tab + ' left (something runs on it, or it would not close)' });
  }
  if (opts.worktree) {
    if (!p.tree) out.push({ step: 'worktree', ok: false, message: 'not a linked worktree: nothing to remove' });
    else if (!p.tree.removable) out.push({ step: 'worktree', ok: false, message: 'worktree kept (' + p.tree.why + ')' });
    else {
      const r = await d.gitWrite(p.mainRoot ?? p.tree.path, ['worktree', 'remove', p.tree.path]);
      out.push({ step: 'worktree', ok: r.ok, message: r.ok ? 'worktree ' + p.tree.path + ' removed' : 'git refused: ' + r.out.split('\n')[0] });
    }
  }
  return out;
}

export const summarizeSteps = (rs: StepResult[]): string => rs.map((r) => r.message).join(' · ') || 'nothing to do';
