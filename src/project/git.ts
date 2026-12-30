import { execFile, execFileSync } from 'node:child_process';
import { basename, dirname } from 'node:path';

/** Run git read-only. GIT_OPTIONAL_LOCKS=0 keeps a status poll from taking the index lock another session may need. */
export function git(cwd: string, args: string[], timeoutMs = 4000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], {
      timeout: timeoutMs,
      maxBuffer: 16_000_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (err, stdout) => resolve(err ? null : stdout));
  });
}

const memo = new Map<string, { at: number; v: Promise<unknown> }>();
/** Tiny TTL cache so a dashboard refreshing every second does not respawn git per session. */
export function memoized<T>(key: string, ttlMs: number, fn: () => Promise<T>, now: number = Date.now()): Promise<T> {
  const hit = memo.get(key);
  if (hit && now - hit.at < ttlMs) return hit.v as Promise<T>;
  const v = fn();
  memo.set(key, { at: now, v });
  return v;
}
export function clearProjectCaches(): void {
  memo.clear();
}

export interface GitInfo {
  /** Toplevel of the checkout the cwd is in (the worktree root for a linked worktree). */
  repoRoot: string;
  /** Toplevel of the main checkout, shared by every linked worktree. */
  mainRoot: string;
  branch: string | null;
  /** Linked worktree name; null for the main checkout. */
  worktree: string | null;
}

/** Parse `git rev-parse --path-format=absolute --show-toplevel --git-dir --git-common-dir`. Pure. */
export function parseRevParse(out: string): { repoRoot: string; mainRoot: string; worktree: string | null } | null {
  const [top, gitDir, common] = out.split('\n').map((l) => l.trim());
  if (!top || !gitDir || !common) return null;
  const mainRoot = basename(common) === '.git' ? dirname(common) : common;
  return { repoRoot: top, mainRoot, worktree: gitDir !== common ? basename(top) : null };
}

/** Same answer as gitInfo, synchronously and with short timeouts, for the one hook (SessionStart) that must name the session before it returns. null on any failure. */
export function gitInfoSync(cwd: string, timeoutMs = 1500): GitInfo | null {
  const run = (args: string[]): string | null => {
    try {
      return execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      });
    } catch {
      return null;
    }
  };
  const rp = run(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
  const parsed = rp ? parseRevParse(rp) : null;
  if (!parsed) return null;
  let branch = (run(['symbolic-ref', '--short', '-q', 'HEAD']) ?? '').trim() || null;
  if (!branch) {
    const sha = (run(['rev-parse', '--short', 'HEAD']) ?? '').trim();
    branch = sha ? 'HEAD@' + sha : null;
  }
  return { ...parsed, branch };
}

export function gitInfo(cwd: string): Promise<GitInfo | null> {
  // `git -C ''` answers for the current directory: a session without one (a cloud session) is in no checkout
  if (!cwd) return Promise.resolve(null);
  return memoized('gitinfo:' + cwd, 5000, async () => {
    const rp = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const parsed = rp ? parseRevParse(rp) : null;
    if (!parsed) return null;
    let branch = ((await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])) ?? '').trim() || null;
    if (!branch) {
      const sha = ((await git(cwd, ['rev-parse', '--short', 'HEAD'])) ?? '').trim();
      branch = sha ? 'HEAD@' + sha : null;
    }
    return { ...parsed, branch };
  });
}

/** Paths from `git status --porcelain=v1 -z --no-renames`. Pure. */
export function parseStatusZ(out: string): string[] {
  const files: string[] = [];
  for (const entry of out.split('\0')) {
    if (entry.length < 4 || entry[2] !== ' ') continue;
    files.push(entry.slice(3));
  }
  return files;
}

/** Tracked files modified or staged in a checkout (untracked entries are left out: `.claude/` and build output would collide everywhere). Empty on any failure. */
export function dirtyFiles(root: string): Promise<string[]> {
  return memoized('status:' + root, 5000, async () => {
    const out = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=no'], 8000);
    return out ? parseStatusZ(out) : [];
  });
}

export async function originUrl(root: string): Promise<string | null> {
  const out = await git(root, ['remote', 'get-url', 'origin']);
  return out ? out.trim() || null : null;
}
