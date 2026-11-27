import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * What a hook needs to know about the checkout, read from the files under .git: no process is spawned,
 * so the PostToolUse hook can ask on every tool call.
 */
export interface GitFs {
  /** Toplevel of the checkout (symlinks resolved, like `git rev-parse --show-toplevel`). */
  repoRoot: string;
  /** Toplevel of the main checkout, shared by every linked worktree. */
  mainRoot: string;
  /** Linked worktree name; null for the main checkout. */
  worktree: string | null;
  /** Branch name, "HEAD@<sha7>" when detached, null when HEAD is unreadable. */
  branch: string | null;
  originUrl: string | null;
}

function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The url of `[remote "origin"]` in a git config file's text. Pure. */
export function parseOriginUrl(config: string): string | null {
  let inOrigin = false;
  for (const raw of config.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inOrigin = /^\[remote\s+"origin"\]$/.test(line);
      continue;
    }
    const m = inOrigin ? /^url\s*=\s*(.+)$/.exec(line) : null;
    if (m) return m[1].trim();
  }
  return null;
}

/** The branch a .git/HEAD file names. Pure. */
export function parseHead(head: string): string | null {
  const t = head.trim();
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(t);
  if (m) return m[1];
  return /^[0-9a-f]{7,64}$/.test(t) ? 'HEAD@' + t.slice(0, 7) : null;
}

/** The commit HEAD points at, read from files (loose ref, then packed-refs); null when unreadable. Linked worktrees keep refs in the common dir. */
export function readHeadSha(cwd: string): string | null {
  const g = readGitFs(cwd);
  if (!g) return null;
  const dot = join(g.repoRoot, '.git');
  let gitDir = dot;
  try {
    if (!statSync(dot).isDirectory()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readText(dot) ?? '');
      if (!m) return null;
      gitDir = real(resolve(g.repoRoot, m[1].trim()));
    }
  } catch {
    return null;
  }
  const cd = readText(join(gitDir, 'commondir'));
  const common = cd ? real(resolve(gitDir, cd.trim())) : gitDir;
  const head = (readText(join(gitDir, 'HEAD')) ?? '').trim();
  if (/^[0-9a-f]{40,64}$/.test(head)) return head;
  const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
  if (!ref) return null;
  for (const dir of [gitDir, common]) {
    const loose = (readText(join(dir, ref)) ?? '').trim();
    if (/^[0-9a-f]{40,64}$/.test(loose)) return loose;
  }
  for (const line of (readText(join(common, 'packed-refs')) ?? '').split('\n')) {
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line.trim());
    if (m && m[2] === ref) return m[1];
  }
  return null;
}

/** Walk up from cwd to the checkout that holds it; null outside a git checkout. */
export function readGitFs(cwd: string): GitFs | null {
  let dir = cwd;
  for (let i = 0; i < 48 && dir; i++) {
    const dot = join(dir, '.git');
    let st: ReturnType<typeof statSync> | null = null;
    try {
      st = statSync(dot);
    } catch {
      st = null;
    }
    if (st) {
      let gitDir: string;
      let common: string;
      if (st.isDirectory()) {
        gitDir = common = real(dot);
      } else {
        const m = /^gitdir:\s*(.+)$/m.exec(readText(dot) ?? '');
        if (!m) return null;
        gitDir = real(resolve(dir, m[1].trim()));
        const cd = readText(join(gitDir, 'commondir'));
        common = cd ? real(resolve(gitDir, cd.trim())) : gitDir;
      }
      const repoRoot = real(dir);
      const head = readText(join(gitDir, 'HEAD'));
      const config = readText(join(common, 'config'));
      return {
        repoRoot,
        mainRoot: basename(common) === '.git' ? dirname(common) : common,
        worktree: gitDir !== common ? basename(repoRoot) : null,
        branch: head ? parseHead(head) : null,
        originUrl: config ? parseOriginUrl(config) : null,
      };
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
