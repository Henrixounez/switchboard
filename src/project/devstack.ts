import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PortSource } from '../config.ts';
import { psTable, type PsRow } from '../proc.ts';
import { memoized } from './git.ts';
import type { ProjectInfo } from './types.ts';

/** KEY=value lines of a dotenv file (quotes stripped, comments and malformed lines ignored). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** Expand a path relative to root where a segment may contain "*" (one directory level per star segment). */
export function expandGlob(root: string, pattern: string): string[] {
  let current = [root];
  for (const seg of pattern.split('/').filter(Boolean)) {
    const next: string[] = [];
    for (const dir of current) {
      if (!seg.includes('*')) {
        const p = join(dir, seg);
        if (existsSync(p)) next.push(p);
        continue;
      }
      const re = new RegExp('^' + seg.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
      let names: string[] = [];
      try {
        names = readdirSync(dir).sort();
      } catch {
        /* unreadable directory: no match */
      }
      for (const n of names) if (re.test(n)) next.push(join(dir, n));
    }
    current = next;
  }
  return current;
}

/** Resolve each port from its env files (later files win) or its default. A port with neither is left out. */
export function resolvePorts(root: string, sources: Record<string, PortSource>, read: (p: string) => string | null = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } }): Record<string, number> {
  const ports: Record<string, number> = {};
  for (const [name, src] of Object.entries(sources)) {
    let value: string | undefined;
    for (const pattern of src.files) {
      for (const path of expandGlob(root, pattern)) {
        const text = read(path);
        const v = text === null ? undefined : parseEnvFile(text)[src.key];
        if (v !== undefined && v !== '') value = v;
      }
    }
    const n = value !== undefined ? Number(value) : src.default;
    if (n !== undefined && Number.isInteger(n) && n > 0 && n < 65536) ports[name] = n;
  }
  return ports;
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: listening port -> pids. */
export function parseLsof(out: string): Map<number, number[]> {
  const byPort = new Map<number, number[]>();
  let pid: number | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1)) || null;
    else if (line.startsWith('n') && pid !== null) {
      const m = line.match(/:(\d+)$/);
      if (!m) continue;
      const port = Number(m[1]);
      const list = byPort.get(port) ?? [];
      if (!list.includes(pid)) list.push(pid);
      byPort.set(port, list);
    }
  }
  return byPort;
}

/** Every TCP listener on the machine, read-only. Empty when lsof fails. */
export function listeners(): Promise<Map<number, number[]>> {
  return memoized('lsof', 3000, () => new Promise<Map<number, number[]>>((resolve) => {
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { timeout: 5000, maxBuffer: 8_000_000 }, (err, stdout) => {
      // lsof exits 1 when it lists nothing, and may exit 1 after a partial listing: use whatever it printed
      resolve(stdout ? parseLsof(stdout) : new Map());
      void err;
    });
  }));
}

/** Pids from `pid` up to the root (pid first), cycle-safe. */
export function ancestry(pid: number, ps: PsRow[]): number[] {
  const parent = new Map(ps.map((r) => [r.pid, r.ppid]));
  const chain: number[] = [];
  let cur: number | undefined = pid;
  while (cur !== undefined && cur > 1 && chain.length < 40 && !chain.includes(cur)) {
    chain.push(cur);
    cur = parent.get(cur);
  }
  return chain;
}

/**
 * Who started the process holding a port. this-session: the session's claude pid is among the listener's ancestors.
 * other-session: another live claude pid is. unknown: neither (started from a shell of yours, or reparented to launchd).
 */
export function startedBy(listenerPids: number[], ps: PsRow[], sessionPid: number | null, otherClaudePids: number[]): 'this-session' | 'other-session' | 'unknown' {
  let other = false;
  for (const pid of listenerPids) {
    const chain = ancestry(pid, ps);
    if (sessionPid !== null && chain.includes(sessionPid)) return 'this-session';
    if (otherClaudePids.some((p) => chain.includes(p))) other = true;
  }
  return other ? 'other-session' : 'unknown';
}

export interface DevStackDeps {
  listeners?: () => Promise<Map<number, number[]>>;
  ps?: () => PsRow[];
}

export async function devStackInfo(root: string, sources: Record<string, PortSource> | undefined, sessionPid: number | null, otherClaudePids: number[], deps: DevStackDeps = {}): Promise<ProjectInfo['devStack']> {
  if (!sources || Object.keys(sources).length === 0) return null;
  const ports = resolvePorts(root, sources);
  if (Object.keys(ports).length === 0) return null;
  const held = await (deps.listeners ?? listeners)();
  const pids: number[] = [];
  for (const port of Object.values(ports)) for (const p of held.get(port) ?? []) if (!pids.includes(p)) pids.push(p);
  if (pids.length === 0) return { ports, running: false, startedBy: 'unknown' };
  return { ports, running: true, startedBy: startedBy(pids, (deps.ps ?? psTable)(), sessionPid, otherClaudePids) };
}
