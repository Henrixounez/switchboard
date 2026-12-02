import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { loadConfig } from '../config.ts';
import { sbScriptPath, home } from '../paths.ts';
import { registerArtifact } from './artifacts.ts';
import { isOurs } from './settings.ts';

/* ---------- where the installed copy and its launcher live ---------- */

function expandHome(p: string): string {
  return p.replace(/^~(?=\/|$)/, homedir());
}

/** The installed copy the hooks run (an rsync of the repo): env SWITCHBOARD_APP_DIR, else config install.appDir, else ~/.local/share/switchboard/app. */
export function appDir(): string {
  return resolve(expandHome(process.env.SWITCHBOARD_APP_DIR || loadConfig().install?.appDir || join(home(), '.local', 'share', 'switchboard', 'app')));
}

/** Directory of the `sb` launcher: env SWITCHBOARD_BIN_DIR, else config install.binDir, else ~/.local/bin. */
export function binDir(): string {
  return resolve(expandHome(process.env.SWITCHBOARD_BIN_DIR || loadConfig().install?.binDir || join(home(), '.local', 'bin')));
}

export function launcherPath(): string {
  return join(binDir(), 'sb');
}

/** The tree this script runs from: the installed copy (or the checkout itself). Its version stamp says whether it was replaced under a running process. */
export function codeRoot(): string {
  return dirname(dirname(sbScriptPath()));
}

/** The repo checkout this script runs from. */
export function repoDir(): string {
  const here = dirname(dirname(sbScriptPath()));
  // The installed copy records the checkout it was copied from, so "sb self-update" works from the launcher.
  try {
    const src = readFileSync(join(here, SOURCE_MARKER), 'utf8').trim();
    if (src && existsSync(join(src, 'bin', 'sb.ts'))) return src;
  } catch { /* running from the checkout itself */ }
  return here;
}

/** File in the installed copy naming its source checkout; written after every copy (rsync --delete removes it). */
export const SOURCE_MARKER = '.switchboard-source';

/**
 * File in the installed copy stamped by every self-update that changed something: "<commit sha of the checkout> <iso time>". Its mtime is
 * what a running `sb dash` / watcher compares to learn its code was replaced under it (src/update/state.ts). Kept across --delete.
 */
export const VERSION_STAMP = '.switchboard-version';

/** Is dir a switchboard tree (ours to overwrite or delete)? Never a git checkout: the repo itself is not an installed copy. */
export function looksLikeApp(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return pkg?.name === 'switchboard' && existsSync(join(dir, 'bin', 'sb.ts')) && !existsSync(join(dir, '.git'));
  } catch {
    return false;
  }
}

/* ---------- the launcher: a 3-line sh wrapper around the installed copy ---------- */

export const LAUNCHER_MARKER = 'switchboard launcher';

function shArg(p: string): string {
  return /^[A-Za-z0-9_./@:+=,~-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'";
}

export function launcherText(node: string, script: string): string {
  return ['#!/bin/sh', '# ' + LAUNCHER_MARKER + ' (installed build; sb uninstall --purge removes it)', 'exec ' + shArg(node) + ' ' + shArg(script) + ' "$@"', ''].join('\n');
}

export function isOurLauncher(text: string): boolean {
  return text.split('\n').slice(0, 3).some((l) => l.startsWith('#') && l.includes(LAUNCHER_MARKER));
}

/** The script the launcher should run: the installed copy when there is one, else the checkout we run from. */
export function launcherTarget(): string {
  const installed = join(appDir(), 'bin', 'sb.ts');
  return existsSync(installed) ? installed : sbScriptPath();
}

export type LauncherResult = { action: 'created' | 'updated' | 'unchanged' | 'foreign'; path: string };

/**
 * Create the launcher when absent; rewrite it when it is ours and differs (a new node: this is what re-pins it); never touch a file
 * at that path that is not ours. Idempotent.
 */
export function ensureLauncher(node: string = process.execPath, script: string = launcherTarget()): LauncherResult {
  const path = launcherPath();
  const text = launcherText(node, script);
  let existing: string | null = null;
  try {
    existing = readFileSync(path, 'utf8');
  } catch {
    /* absent */
  }
  if (existing !== null && !isOurLauncher(existing)) return { action: 'foreign', path };
  if (existing === text) return { action: 'unchanged', path };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return { action: existing === null ? 'created' : 'updated', path };
}

/** Node binary a launcher execs, or null when the file is not a launcher of ours. */
export function launcherNode(text: string): string | null {
  if (!isOurLauncher(text)) return null;
  const m = /^exec\s+('(?:[^']|'\\'')*'|\S+)/m.exec(text);
  return m ? m[1].replace(/^'|'$/g, '') : null;
}

/* ---------- self-update: repo -> installed copy ---------- */

export interface RsyncChanges { added: string[]; changed: string[]; deleted: string[] }

/** Parse `rsync --itemize-changes` output: files only (directory lines say nothing a person needs). */
export function parseRsyncChanges(out: string): RsyncChanges {
  const r: RsyncChanges = { added: [], changed: [], deleted: [] };
  for (const line of out.split('\n')) {
    const del = /^\*deleting\s+(.+)$/.exec(line);
    if (del) {
      if (!del[1].endsWith('/')) r.deleted.push(del[1]);
      continue;
    }
    // GNU rsync prints 11 flag characters, macOS's openrsync 9: the first two (update kind, file type) are what matter
    const m = /^([<>ch.*][fdLDS])([.+a-zA-Z?]{5,9})\s+(.+)$/.exec(line);
    if (!m || m[1][1] !== 'f') continue;
    if (m[2].includes('+')) r.added.push(m[3]);
    else if (/[csp]/.test(m[2])) r.changed.push(m[3]); // content, size or permissions: a bare mtime touch is not a change
  }
  return r;
}

// /.claude: session scratch (HANDOFF.md) and agent worktrees, whole checkouts that must never ride into the installed copy
export const RSYNC_EXCLUDES = ['/.git', '/.claude', '/node_modules', '/test', '.DS_Store', SOURCE_MARKER, VERSION_STAMP];

export interface SelfUpdateDeps {
  runTests: (repo: string) => { code: number | null; tail: string };
  rsync: (src: string, dest: string, dry: boolean) => { code: number | null; out: string };
  /** The checkout's HEAD sha for the version stamp (null: unknown). Optional: a caller without it stamps "unknown". */
  headSha?: (repo: string) => string | null;
}

export const defaultSelfUpdateDeps: SelfUpdateDeps = {
  runTests(repo) {
    const r = spawnSync(process.execPath, ['--test', 'test/**/*.test.ts'], { cwd: repo, encoding: 'utf8', timeout: 10 * 60_000 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    return { code: r.status, tail: out.split('\n').filter((l) => l.trim()).slice(-14).join('\n') };
  },
  headSha(repo) {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 5000 });
    return r.status === 0 ? (r.stdout ?? '').trim() || null : null;
  },
  rsync(src, dest, dry) {
    const args = ['-a', '--delete', '--checksum', '--itemize-changes', ...(dry ? ['-n'] : []), ...RSYNC_EXCLUDES.map((e) => '--exclude=' + e), src.replace(/\/?$/, '/'), dest.replace(/\/?$/, '/')];
    const r = spawnSync('rsync', args, { encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
  },
};

/** Why a destination may not be overwritten, or null. It must be absent, empty or a previous install: --delete runs there. */
export function destRefusal(repo: string, dest: string): string | null {
  const r = resolve(repo);
  const d = resolve(dest);
  if (d === r) return 'the installed copy is this checkout (' + d + '): run self-update from the repo, not from the installed copy';
  if (d.split(sep).filter(Boolean).length < 3 || d === resolve(homedir()) || resolve(homedir()).startsWith(d + sep)) return d + ' is not a directory switchboard may overwrite';
  if (r.startsWith(d + sep) || d.startsWith(r + sep)) return 'the installed copy and the repo must not contain each other';
  if (existsSync(d) && readdirSync(d).length > 0 && !looksLikeApp(d)) return d + ' exists but is not an installed switchboard copy: left alone';
  return null;
}

/**
 * Stamp the installed copy: only when something changed (or there is no stamp yet, or it names another commit), so a self-update that
 * copied nothing does not make every running dashboard offer a reload. Returns whether it wrote.
 */
export function writeVersionStamp(dest: string, sha: string | null, changed: boolean, err: (s: string) => void = () => {}): boolean {
  const path = join(dest, VERSION_STAMP);
  let prev: string | null = null;
  try { prev = readFileSync(path, 'utf8').trim().split(/\s+/)[0] || null; } catch { /* no stamp yet */ }
  const now = sha ?? 'unknown';
  if (!changed && prev !== null && prev === now) return false;
  try {
    writeFileSync(path, now + ' ' + new Date().toISOString() + '\n');
    return true;
  } catch (e) {
    err('could not write the version stamp: ' + String(e));
    return false;
  }
}

/** The installed copy's stamp: the commit it was copied from and the file's mtime; null when there is none. */
export function readVersionStamp(root: string): { sha: string | null; mtimeMs: number } | null {
  try {
    const path = join(root, VERSION_STAMP);
    const text = readFileSync(path, 'utf8').trim().split(/\s+/)[0] ?? '';
    return { sha: text && text !== 'unknown' ? text : null, mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

/** sb self-update [--tests] [--force] [--dry-run]: rsync repo -> installed copy, then say what changed. With --tests the suite runs first (a red one refuses unless --force). */
export function selfUpdate(args: string[], log: (s: string) => void, err: (s: string) => void, deps: SelfUpdateDeps = defaultSelfUpdateDeps, repo: string = repoDir(), dest: string = appDir()): number {
  const force = args.includes('--force');
  const tests = args.includes('--tests');
  const dry = args.includes('--dry-run');
  const refusal = destRefusal(repo, dest);
  if (refusal) {
    err('sb self-update refused: ' + refusal);
    return 1;
  }
  if (!existsSync(join(repo, 'bin', 'sb.ts'))) {
    err('sb self-update refused: ' + repo + ' is not a switchboard checkout');
    return 1;
  }
  if (!dry && tests) {
    log('running the tests in ' + repo + ' ...');
    const t = deps.runTests(repo);
    if (t.code !== 0) {
      err(t.tail);
      if (!force) {
        err('sb self-update refused: the tests fail (exit ' + t.code + '); nothing was copied. --force copies anyway.');
        return 1;
      }
      err('tests fail (exit ' + t.code + ') but --force was given: copying anyway');
    } else {
      log('tests green');
    }
  }
  if (dry && !existsSync(dest)) {
    log('sb self-update --dry-run: nothing was copied. ' + dest + ' does not exist yet: the first run would create it with a full copy of the repo');
    return 0;
  }
  // macOS rsync creates the last directory only: a first install into ~/.local/share/switchboard/app needs its parents
  if (!dry) try { mkdirSync(dirname(resolve(dest)), { recursive: true }); } catch { /* rsync reports it */ }
  const r = deps.rsync(repo, dest, dry);
  if (r.code !== 0) {
    err('rsync failed (exit ' + r.code + '): ' + r.out.trim().slice(0, 300));
    return 1;
  }
  const c = parseRsyncChanges(r.out);
  const total = c.added.length + c.changed.length + c.deleted.length;
  log((dry ? 'sb self-update --dry-run: nothing was copied. It would change ' : 'updated ' + dest + ': ') + (total === 0 ? 'nothing (already up to date)' : c.added.length + ' added, ' + c.changed.length + ' changed, ' + c.deleted.length + ' deleted'));
  for (const [label, files] of [['+', c.added], ['~', c.changed], ['-', c.deleted]] as const) for (const f of files.slice(0, 40)) log('  ' + label + ' ' + f);
  if (total > 120) log('  ...');
  if (!dry) try { writeFileSync(join(dest, SOURCE_MARKER), repo + '\n'); } catch (e) { err('could not record the source checkout: ' + String(e)); }
  if (!dry) writeVersionStamp(dest, deps.headSha?.(repo) ?? null, total > 0, err);
  if (!dry && !existsSync(launcherPath())) log('no launcher at ' + launcherPath() + ': "sb install" creates it');
  return 0;
}

/* ---------- baked-in node path (hooks) ---------- */

/** Absolute node paths our hook handlers run, from settings. Exec form keeps it in "command", shell form as the first word. */
export function bakedNodePaths(settings: any): string[] {
  const out = new Set<string>();
  for (const groups of Object.values<any>(settings?.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (!isOurs(h) || typeof h.command !== 'string') continue;
        const first = Array.isArray(h.args) ? h.command : (/^('[^']*'|"[^"]*"|\S+)/.exec(h.command.trim())?.[1] ?? '').replace(/^['"]|['"]$/g, '');
        if (first.startsWith('/')) out.add(first);
      }
    }
  }
  return [...out];
}

/* ---------- artifacts for "sb uninstall --purge" ---------- */

registerArtifact({
  id: 'app-copy',
  get describe() { return 'delete the installed copy ' + appDir() + ' (only if it is a switchboard copy, not a git checkout)'; },
  async remove() {
    const dir = appDir();
    if (!existsSync(dir)) return { removed: false, detail: dir + ' was not there' };
    if (resolve(dir).split(sep).filter(Boolean).length < 3 || !looksLikeApp(dir)) return { removed: false, detail: dir + ' left alone: not an installed switchboard copy' };
    rmSync(dir, { recursive: true, force: true });
    try {
      rmdirSync(dirname(dir)); // ~/.local/share/switchboard, only when it is now empty
    } catch {
      /* not empty */
    }
    return { removed: true, detail: 'deleted ' + dir };
  },
});

registerArtifact({
  id: 'launcher',
  get describe() { return 'delete the sb launcher ' + launcherPath() + ' (only if it carries the "' + LAUNCHER_MARKER + '" marker)'; },
  async remove() {
    const path = launcherPath();
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return { removed: false, detail: path + ' was not there' };
    }
    if (!isOurLauncher(text)) return { removed: false, detail: path + ' left alone: not our launcher' };
    unlinkSync(path);
    return { removed: true, detail: 'deleted ' + path };
  },
});
