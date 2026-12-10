/** sb services [list|start|stop|restart|logs] [name…|--all] [--dir PATH]: the project's long-running commands, without a tab each. */
import { loadConfig, projectConfigFor, type ProjectConfig } from '../config.ts';
import { gitInfo } from '../project/git.ts';
import { namesOf, restartNamed, startNamed, stopNamed, summarize } from './control.ts';
import { tailLog } from './state.ts';
import { serviceRows, type SvcRow } from './status.ts';

export const SERVICES_HELP = '  sb services [list|start|stop|restart|logs] [name…|--all] [--dir PATH] [-n 40]   the project\'s long-running commands (config projects.<checkout>.services: dev servers, watchers) run detached with their output in a log, for the checkout you are in (or --dir): list shows their state and ports, start / stop / restart take names or --all, logs prints the tail; S in sb dash is the same page';

export interface Checkout { root: string; label: string; pc: ProjectConfig | null }

export async function resolveCheckout(dir: string): Promise<Checkout | null> {
  const g = await gitInfo(dir).catch(() => null);
  if (!g) return null;
  return { root: g.repoRoot, label: g.worktree ?? g.repoRoot.split('/').pop() ?? g.repoRoot, pc: projectConfigFor(loadConfig(), g) };
}

const ago = (t: number | null, now: number): string => {
  if (t === null) return '';
  const m = Math.floor((now - t) / 60_000);
  return m < 1 ? '<1m' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
};

/** Pure: the list as printed. */
export function listLines(rows: SvcRow[], now: number): string[] {
  const g: Record<SvcRow['state'], string> = { up: '●', starting: '◐', off: '○', exited: '✗', busy: '⚠' };
  const nameW = Math.max(8, ...rows.map((r) => r.name.length));
  return rows.map((r) => g[r.state] + ' ' + r.name.padEnd(nameW) + ' ' + r.state.padEnd(9) + (r.port !== null ? (':' + r.port).padEnd(7) : ''.padEnd(7)) + (r.pid !== null ? 'pid ' + String(r.pid).padEnd(7) : ''.padEnd(11)) + ago(r.state === 'up' || r.state === 'starting' ? r.startedAt : null, now).padEnd(6) + (r.state === 'busy' ? 'held by pid ' + r.busyPid + ' ' : '') + r.command);
}

export async function runServices(args: string[], log: (s: string) => void = console.log, err: (s: string) => void = console.error): Promise<number> {
  const di = args.indexOf('--dir');
  const dir = di >= 0 && args[di + 1] ? args[di + 1] : process.cwd();
  const ni = args.indexOf('-n');
  const flagAt = (k: number, i: number) => k >= 0 && (i === k || i === k + 1);
  const rest = args.filter((a, i) => !flagAt(di, i) && !flagAt(ni, i) && a !== '--all');
  const sub = rest[0] && ['list', 'start', 'stop', 'restart', 'logs'].includes(rest[0]) ? rest[0] : 'list';
  const names = rest[0] === sub ? rest.slice(1) : rest;
  const co = await resolveCheckout(dir);
  if (!co) { err('not inside a git checkout (use --dir)'); return 2; }
  if (!co.pc?.services || !Object.keys(co.pc.services).length) {
    err('no services configured for ' + co.label + '. In ~/.config/switchboard/config.json: projects."<main checkout>".services = { "api": { "command": "yarn dev:api", "port": "api" } }  (port = a devStack.ports name)');
    return sub === 'list' ? 0 : 1;
  }
  if (sub === 'list') {
    log(co.label + ' (' + co.root + ')');
    for (const l of listLines(await serviceRows(co.root, co.pc), Date.now())) log(l);
    return 0;
  }
  const want: string[] | 'all' = args.includes('--all') || (names.length === 0 && sub !== 'logs') ? 'all' : names;
  const { names: ok, unknown } = namesOf(co.pc, want);
  if (unknown.length) { err('unknown service' + (unknown.length === 1 ? '' : 's') + ': ' + unknown.join(', ') + ' (have: ' + Object.keys(co.pc.services).join(', ') + ')'); return 2; }
  if (sub === 'logs') {
    if (ok.length !== 1) { err('usage: sb services logs <name> [-n 40]'); return 2; }
    const n = ni >= 0 ? Number(args[ni + 1]) || 40 : 40;
    const lines = tailLog(co.root, ok[0], n);
    if (!lines.length) { err(ok[0] + ': no log yet'); return 1; }
    for (const l of lines) log(l);
    return 0;
  }
  const res = sub === 'start' ? await startNamed(co.root, co.pc, ok) : sub === 'stop' ? await stopNamed(co.root, ok) : await restartNamed(co.root, co.pc, ok);
  log(summarize(res));
  return res.every((r) => r.ok) ? 0 : 1;
}
