/** What each configured service of a checkout is doing: off, starting, up, exited, or its port taken by something else. */
import type { PortSource, ProjectConfig, ServiceDef } from '../config.ts';
import { ancestry, listeners, resolvePorts } from '../project/devstack.ts';
import { psTable, type PsRow } from '../proc.ts';
import { commandText, liveRun, recordedRun, type ServiceRun, type SvcDeps } from './state.ts';

export type SvcState = 'off' | 'starting' | 'up' | 'exited' | 'busy';

export interface SvcRow {
  name: string;
  state: SvcState;
  command: string;
  /** The port name and number, when the service has one. */
  portName: string | null;
  port: number | null;
  pid: number | null;
  startedAt: number | null;
  /** busy: the other process holding the port. */
  busyPid: number | null;
}

export interface StatusDeps {
  listeners: () => Promise<Map<number, number[]>>;
  ps: () => PsRow[];
}

/** Pure given its inputs: the row of one service. */
export function rowOf(name: string, def: ServiceDef, port: number | null, run: ServiceRun | null, recorded: ServiceRun | null, held: Map<number, number[]>, ps: PsRow[]): SvcRow {
  const base = { name, command: commandText(def.command), portName: def.port ?? null, port, pid: run?.pid ?? null, startedAt: run?.startedAt ?? recorded?.startedAt ?? null, busyPid: null as number | null };
  const holders = port !== null ? held.get(port) ?? [] : [];
  if (run) {
    if (port === null) return { ...base, state: 'up' };
    if (!holders.length) return { ...base, state: 'starting' };
    // the listener is ours when our process is among its ancestors (sh -c → node), else something else took the port first
    const ours = holders.some((h) => ancestry(h, ps).includes(run.pid));
    return ours ? { ...base, state: 'up' } : { ...base, state: 'busy', busyPid: holders[0] };
  }
  if (holders.length) return { ...base, state: 'busy', busyPid: holders[0] };
  return { ...base, state: recorded ? 'exited' : 'off' };
}

export async function serviceRows(root: string, pc: ProjectConfig | null | undefined, deps: Partial<StatusDeps> & Partial<SvcDeps> = {}): Promise<SvcRow[]> {
  const services = pc?.services ?? {};
  const names = Object.keys(services);
  if (!names.length) return [];
  const sources: Record<string, PortSource> = pc?.devStack?.ports ?? {};
  const ports = resolvePorts(root, sources);
  const held = names.some((n) => services[n].port) ? await (deps.listeners ?? listeners)() : new Map<number, number[]>();
  const ps = held.size ? (deps.ps ?? psTable)() : [];
  return names.map((n) => {
    const def = services[n];
    const port = def.port ? ports[def.port] ?? null : null;
    return rowOf(n, def, port, liveRun(root, n, deps), recordedRun(root, n, deps.dir), held, ps);
  });
}
