import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { claudeSessionsDir } from './paths.ts';

export interface PsRow { pid: number; ppid: number; tty: string | null }

/** Parse `ps -axo pid=,ppid=,tty=` output. tty "??" means none. */
export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3] === '??' || m[3] === '?' ? null : m[3] });
  }
  return rows;
}

/**
 * Walk the parent chain from `start` until a pid for which isClaude() holds.
 * Hooks run as children of the claude process, so this finds the session's own process.
 */
export function findAncestor(rows: PsRow[], start: number, isClaude: (pid: number) => boolean): PsRow | null {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  let cur = byPid.get(start);
  for (let i = 0; cur && i < 12; i++) {
    if (isClaude(cur.pid)) return cur;
    cur = byPid.get(cur.ppid);
  }
  return null;
}

export function psTable(): PsRow[] {
  try {
    return parsePs(execFileSync('ps', ['-axo', 'pid=,ppid=,tty='], { encoding: 'utf8', timeout: 3000 }));
  } catch {
    return [];
  }
}

/** psTable() without blocking the event loop (the dashboard's refresh). Same arguments, timeout and empty answer on failure. */
export function psTableAsync(): Promise<PsRow[]> {
  return new Promise((resolve) => {
    try {
      execFile('ps', ['-axo', 'pid=,ppid=,tty='], { encoding: 'utf8', timeout: 3000 }, (err, stdout) => resolve(err ? [] : parsePs(stdout)));
    } catch {
      resolve([]);
    }
  });
}

export function ttyOf(pid: number): string | null {
  try {
    const t = execFileSync('ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim();
    return t && t !== '??' && t !== '?' ? t : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A pid is a Claude session process when Claude Code wrote ~/.claude/sessions/<pid>.json for it. */
export function hasClaudeSessionFile(pid: number): boolean {
  return existsSync(join(claudeSessionsDir(), pid + '.json'));
}

/** Locate the claude process that owns this hook invocation. */
export function findClaudeProcess(fromPid: number = process.ppid): { pid: number; tty: string | null } | null {
  const hit = findAncestor(psTable(), fromPid, hasClaudeSessionFile);
  return hit ? { pid: hit.pid, tty: hit.tty } : null;
}
