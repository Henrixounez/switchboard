import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { readCloud } from './cloud/feed.ts';
import { loadConfig, type Config, type PhaseConfig } from './config.ts';
import { titleOwned } from './install/settings.ts';
import { gatherFacts } from './phase-hook.ts';
import type { PhaseFacts } from './phase.ts';
import { claudeSessionsDir, transcriptPathGuess } from './paths.ts';
import { summarizerDir } from './summary.ts';
import { pidAlive, psTableAsync } from './proc.ts';
import { reconcile, type AgentRow, type ProcFile, type Snapshot } from './reconcile.ts';
import { listRecords, removeRecord } from './state/store.ts';
import type { Session } from './state/model.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';

export function readProcFiles(): ProcFile[] {
  let files: string[] = [];
  try {
    files = readdirSync(claudeSessionsDir());
  } catch {
    return [];
  }
  const out: ProcFile[] = [];
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const j = JSON.parse(readFileSync(join(claudeSessionsDir(), f), 'utf8'));
      // lot 3: the headless Haiku summariser registers a session file for its few seconds of life; it is not a session of yours
      if (typeof j.sessionId === 'string' && typeof j.pid === 'number' && j.cwd !== summarizerDir()) {
        out.push({
          pid: j.pid,
          sessionId: j.sessionId,
          cwd: String(j.cwd ?? ''),
          name: typeof j.name === 'string' ? j.name : null,
          status: typeof j.status === 'string' ? j.status : undefined,
          statusUpdatedAt: typeof j.statusUpdatedAt === 'number' ? j.statusUpdatedAt : undefined,
          updatedAt: typeof j.updatedAt === 'number' ? j.updatedAt : undefined,
          startedAt: typeof j.startedAt === 'number' ? j.startedAt : undefined,
        });
      }
    } catch {
      /* half-written or foreign file */
    }
  }
  return out;
}

function findClaudeBin(): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).concat([join(process.env.HOME ?? '', '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  for (const d of dirs) {
    const p = join(d, 'claude');
    if (d && existsSync(p)) return p;
  }
  return null;
}

/** `claude agents --json` (documented). Empty on any failure: it is a bonus input, never required. */
export function readAgents(timeoutMs = 4000): Promise<AgentRow[]> {
  const bin = findClaudeBin();
  if (!bin) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(bin, ['agents', '--json'], { timeout: timeoutMs, maxBuffer: 4_000_000 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const j = JSON.parse(stdout);
        resolve(Array.isArray(j) ? j.filter((r) => r && typeof r.sessionId === 'string' && r.cwd !== summarizerDir()) : []);
      } catch {
        resolve([]);
      }
    });
  });
}

export interface GatherOptions {
  agents?: boolean;
  /** Config for the phase facts; default: the user's. */
  cfg?: Config;
  /** Delete hook records that ended more than this long ago. */
  pruneEndedAfterMs?: number;
}

export async function takeSnapshot(adapter: TerminalAdapter, opts: GatherOptions = {}): Promise<Snapshot> {
  const now = Date.now();
  const [tabs, agents] = await Promise.all([adapter.listTabs(), opts.agents === false ? Promise.resolve([]) : readAgents()]);
  let hooks = listRecords();
  if (opts.pruneEndedAfterMs) {
    for (const h of hooks) if (h.state === 'ended' && now - h.since > opts.pruneEndedAfterMs) removeRecord(h.sessionId);
    hooks = hooks.filter((h) => !(h.state === 'ended' && now - h.since > (opts.pruneEndedAfterMs as number)));
  }
  const procs = readProcFiles();
  const pids = new Set<number>();
  for (const p of procs) pids.add(p.pid);
  for (const h of hooks) if (h.pid) pids.add(h.pid);
  for (const a of agents) if (a.pid) pids.add(a.pid);
  const alivePids = new Set<number>();
  const deadPids = new Set<number>();
  for (const pid of pids) (pidAlive(pid) ? alivePids : deadPids).add(pid);
  const ps = await psTableAsync();
  const ttyByPid = new Map<number, string | null>();
  for (const r of ps) if (alivePids.has(r.pid)) ttyByPid.set(r.pid, r.tty);

  const transcriptMtimes = new Map<string, number>();
  const cwdById = new Map<string, string>();
  for (const p of procs) cwdById.set(p.sessionId, p.cwd);
  const ids = new Set<string>([...hooks.map((h) => h.sessionId), ...procs.map((p) => p.sessionId)]);
  for (const id of ids) {
    const h = hooks.find((x) => x.sessionId === id);
    const cwd = h?.cwd || cwdById.get(id) || '';
    const candidates = [h?.transcriptPath, cwd ? transcriptPathGuess(cwd, id) : null].filter((x): x is string => !!x);
    for (const c of candidates) {
      try {
        transcriptMtimes.set(id, statSync(c).mtimeMs);
        break;
      } catch {
        /* try the next guess */
      }
    }
  }
  // phase facts come from files under .git and the forge cache: no process is spawned and no refresh is started
  const cfg = opts.cfg ?? loadConfig();
  const phases = new Map<string, { pc: PhaseConfig; facts: PhaseFacts }>();
  for (const h of hooks) {
    if (h.state === 'ended' || !h.cwd) continue;
    try {
      const { pc, facts } = gatherFacts(h.cwd, cfg, now);
      phases.set(h.sessionId, { pc, facts });
    } catch {
      /* a session whose checkout cannot be read shows its stored phase */
    }
  }
  // cloud sessions come from the cache the dashboard writes: nothing is asked of claude here
  const cloud = readCloud(cfg, now);
  return { now, hooks, procs, agents, alivePids, deadPids, ttyByPid, transcriptMtimes, tabs, phases, titleOwned: titleOwned(), cloud: cloud.sessions, cloudNotice: cloud.notice };
}

export async function liveSessions(adapter: TerminalAdapter, cfg: Config = loadConfig(), opts: GatherOptions = {}): Promise<Session[]> {
  return reconcile(await takeSnapshot(adapter, opts), cfg);
}
