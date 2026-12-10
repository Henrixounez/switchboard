/** Start, stop and restart the services of one checkout by name, with the checks that belong together (a busy port is never started onto). */
import type { ProjectConfig } from '../config.ts';
import { startService, stopService, type SvcDeps, type SvcResult } from './state.ts';
import { serviceRows, type StatusDeps } from './status.ts';

type Deps = Partial<SvcDeps> & Partial<StatusDeps>;

export function namesOf(pc: ProjectConfig | null | undefined, want: string[] | 'all'): { names: string[]; unknown: string[] } {
  const all = Object.keys(pc?.services ?? {});
  if (want === 'all') return { names: all, unknown: [] };
  return { names: want.filter((n) => all.includes(n)), unknown: want.filter((n) => !all.includes(n)) };
}

export async function startNamed(root: string, pc: ProjectConfig | null | undefined, names: string[], deps: Deps = {}): Promise<SvcResult[]> {
  const rows = await serviceRows(root, pc, deps);
  const out: SvcResult[] = [];
  for (const n of names) {
    const row = rows.find((r) => r.name === n);
    if (row?.state === 'busy') { out.push({ ok: false, message: n + ': port ' + row.port + ' is held by pid ' + row.busyPid + ' (not started here); not started' }); continue; }
    out.push(startService(root, n, pc!.services![n], deps));
  }
  return out;
}

export async function stopNamed(root: string, names: string[], deps: Deps = {}): Promise<SvcResult[]> {
  return Promise.all(names.map((n) => stopService(root, n, deps)));
}

export async function restartNamed(root: string, pc: ProjectConfig | null | undefined, names: string[], deps: Deps = {}): Promise<SvcResult[]> {
  await stopNamed(root, names, deps);
  return startNamed(root, pc, names, deps);
}

/** One line for a flash: "api started · console already runs". */
export function summarize(rs: SvcResult[]): string {
  return rs.map((r) => r.message).join(' · ') || 'nothing to do';
}
