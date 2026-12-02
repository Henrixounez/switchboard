/**
 * The update check and the safe apply, with every outside effect injected (git, the test gate, rsync, the clock): a test never
 * fetches, pulls, runs the suite or copies anything. The defaults refuse to do any of it under node --test.
 *
 * check: `git fetch` origin main (20 s, no prompt), count HEAD..origin/main and origin/main..HEAD, list the incoming subjects.
 * apply (only when safe): on main, clean tree, no local commits: git pull --ff-only (no separate fetch), the copy, and the test suite only when update.runTests is on.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSelfUpdateDeps, readVersionStamp, selfUpdate, appDir, type SelfUpdateDeps } from '../install/app.ts';
import { appendUpdateLog, plural, updateUpdateState, type ApplyRecord, type UpdateState } from './state.ts';

export interface GitResult { code: number | null; out: string }
export type GitRunner = (args: string[], o: { cwd: string; timeoutMs: number }) => Promise<GitResult>;

export const FETCH_TIMEOUT_MS = 20_000;
export const PULL_TIMEOUT_MS = 60_000;
export const SUBJECTS_KEPT = 30;

/** The environment git runs in: never a prompt (terminal or ssh), a hung remote is the timeout's problem. Pure. */
export function gitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const ssh = base.GIT_SSH_COMMAND && base.GIT_SSH_COMMAND.trim() ? base.GIT_SSH_COMMAND.trim() : 'ssh';
  return { ...base, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: /\bBatchMode=/.test(ssh) ? ssh : ssh + ' -o BatchMode=yes' };
}

export const spawnGit: GitRunner = (args, o) => new Promise((resolve) => {
  if (process.env.NODE_TEST_CONTEXT) { resolve({ code: 1, out: 'git is disabled under node --test: inject a GitRunner' }); return; }
  let out = '';
  let settled = false;
  const done = (r: GitResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
  const child = spawn('git', args, { cwd: o.cwd, env: gitEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => { child.kill('SIGKILL'); done({ code: null, out: out + ' (timed out after ' + Math.round(o.timeoutMs / 1000) + ' s)' }); }, o.timeoutMs);
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('error', (e) => done({ code: null, out: String(e.message) }));
  child.on('close', (code) => done({ code, out }));
});

export interface UpdateDeps {
  git: GitRunner;
  /** Run the test suite before the copy (update.runTests); default off. */
  testGate: boolean;
  /** The self-update test gate and rsync: the same functions `sb self-update` runs. */
  gate: Pick<SelfUpdateDeps, 'runTests' | 'rsync' | 'headSha'>;
  now: () => number;
  /** The installed copy (rsync destination) and where its version stamp is read. */
  dest: string;
  /** Read the installed copy's stamp sha; default: its .switchboard-version. */
  installedSha: (dest: string) => string | null;
}

const refuse = (what: string) => () => ({ code: 1, out: what + ' is disabled under node --test: inject it', tail: what + ' is disabled under node --test', });

export function defaultUpdateDeps(testGate = false): UpdateDeps {
  const test = !!process.env.NODE_TEST_CONTEXT;
  return {
    testGate,
    git: spawnGit,
    gate: test ? { runTests: refuse('the test gate'), rsync: refuse('rsync'), headSha: () => null } : defaultSelfUpdateDeps,
    now: Date.now,
    dest: appDir(),
    installedSha: (d) => readVersionStamp(d)?.sha ?? null,
  };
}

const clip = (s: string, n = 200): string => s.replace(/\s+/g, ' ').trim().slice(0, n);

/** Pure: why an update would be refused, or null when it is safe. Untracked files under .claude/ (agent worktrees, session scratch) do not count. */
export function whyNotSafe(s: { branch: string; dirty: string[]; ahead: number; behind: number }): string | null {
  if (s.branch !== 'main') return 'the checkout is on "' + s.branch + '", not main';
  if (s.dirty.length) return 'working tree dirty (' + plural(s.dirty.length, 'changed file') + ')';
  if (s.ahead > 0) return s.behind > 0 ? 'diverged: ' + plural(s.ahead, 'local commit') + ' not on origin/main' : plural(s.ahead, 'local commit') + ' not pushed';
  return null;
}

/** Pure: the `git status --porcelain` lines that count as a dirty tree. */
export function dirtyLines(porcelain: string): string[] {
  return porcelain.split('\n').filter((l) => l.trim() && !l.startsWith('?? .claude/'));
}

/**
 * One check: fetch, count, list, decide whether an apply would be safe. Writes the cache. A fetch that fails keeps the previous
 * counts and says why in `error`. Never throws.
 */
export async function checkUpdate(repo: string, deps: UpdateDeps, opts: { persist?: boolean } = {}): Promise<UpdateState> {
  const now = deps.now();
  const git = (args: string[], timeoutMs = 10_000) => deps.git(args, { cwd: repo, timeoutMs });
  const finish = (build: (prev: UpdateState | null) => UpdateState): UpdateState => {
    if (opts.persist === false) return build(null);
    return updateUpdateState(build) as UpdateState;
  };
  const installedSha = deps.installedSha(deps.dest);
  const fail = (error: string) => finish((prev) => ({ ...(prev ?? { behind: 0, ahead: 0, subjects: [] }), checkedAt: now, error, installedSha }));
  try {
    if (!existsSync(join(repo, '.git'))) return fail('no git checkout at ' + repo + ': run "sb install" from the checkout so the installed copy records it');
    const fetched = await git(['fetch', '--quiet', 'origin', 'main'], FETCH_TIMEOUT_MS);
    if (fetched.code !== 0) return fail('git fetch failed: ' + clip(fetched.out || 'exit ' + fetched.code));
    const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...origin/main']);
    const m = /^(\d+)\s+(\d+)/.exec(counts.out.trim());
    if (counts.code !== 0 || !m) return fail('cannot compare HEAD with origin/main: ' + clip(counts.out));
    const ahead = Number(m[1]);
    const behind = Number(m[2]);
    const [log, head, remote, branch, status] = await Promise.all([
      behind > 0 ? git(['log', '--format=%s', '-n', String(SUBJECTS_KEPT), 'HEAD..origin/main']) : Promise.resolve({ code: 0, out: '' }),
      git(['rev-parse', 'HEAD']),
      git(['rev-parse', 'origin/main']),
      git(['rev-parse', '--abbrev-ref', 'HEAD']),
      git(['status', '--porcelain']),
    ]);
    const subjects = log.out.split('\n').map((s) => s.trim()).filter(Boolean);
    const blocked = behind > 0 ? whyNotSafe({ branch: branch.out.trim(), dirty: status.code === 0 ? dirtyLines(status.out) : [], ahead, behind }) : null;
    return finish((prev) => ({
      checkedAt: now, behind, ahead, subjects, installedSha,
      branch: branch.out.trim(), headSha: head.out.trim(), remoteSha: remote.out.trim(),
      ...(blocked ? { blocked } : {}),
      ...(prev?.notifiedSha ? { notifiedSha: prev.notifiedSha } : {}),
      ...(prev?.lastApply ? { lastApply: prev.lastApply } : {}),
    }));
  } catch (e) {
    return fail('update check failed: ' + clip(String((e as Error).message ?? e)));
  }
}

export interface ApplyResult extends ApplyRecord {
  /** The self-update's own lines (what it copied), for the CLI. */
  lines: string[];
  subjects: string[];
}

const short = (sha: string | undefined): string | undefined => (sha ? sha.slice(0, 7) : undefined);

/**
 * Apply: no fetch of its own. The local checks (a checkout, on main, clean tree, nothing unpushed), then one `git pull --ff-only`
 * (which fetches), the copy, and the test suite only when asked for (update.runTests). A red gate after the pull leaves the
 * checkout pulled and the installed copy untouched (it keeps working), and says so. Every attempt is appended to the audit log
 * (updates.jsonl) and recorded as lastApply in the state. Never throws.
 */
export async function applyUpdate(repo: string, deps: UpdateDeps, by: 'auto' | 'manual'): Promise<ApplyResult> {
  const lines: string[] = [];
  const git = (args: string[], timeoutMs = 10_000) => deps.git(args, { cwd: repo, timeoutMs });
  let from: string | undefined;
  let to: string | undefined;
  let commits = 0;
  let subjects: string[] = [];
  const outcome = (ok: boolean, stage: string, message: string): ApplyResult => {
    const rec: ApplyRecord = { at: deps.now(), ok, stage, message, commits, by, ...(from ? { from } : {}), ...(to ? { to } : {}) };
    appendUpdateLog({ ...rec, subjects, repo });
    if (stage !== 'nothing') updateUpdateState((prev) => (prev ? { ...prev, lastApply: rec } : { checkedAt: rec.at, behind: 0, ahead: 0, subjects: [], lastApply: rec }));
    return { ...rec, lines, subjects };
  };
  /** The checkout is at `head`: whatever the last check counted is no longer behind. */
  const synced = (head: string) => updateUpdateState((prev) => (prev ? { ...prev, behind: 0, subjects: [], blocked: undefined, error: undefined, headSha: head, remoteSha: head, installedSha: deps.installedSha(deps.dest) } : prev));
  try {
    if (!existsSync(join(repo, '.git'))) return outcome(false, 'check', 'no git checkout at ' + repo + ': run "sb install" from the checkout so the installed copy records it');
    const [head, branch, status, counts] = await Promise.all([
      git(['rev-parse', 'HEAD']),
      git(['rev-parse', '--abbrev-ref', 'HEAD']),
      git(['status', '--porcelain']),
      git(['rev-list', '--left-right', '--count', 'HEAD...origin/main']),
    ]);
    const before = head.out.trim();
    from = short(before || undefined);
    // origin/main is as of the last fetch: enough to refuse local commits, the pull itself says the rest
    const m = /^(\d+)\s+(\d+)/.exec(counts.out.trim());
    const blocked = whyNotSafe({ branch: branch.out.trim(), dirty: status.code === 0 ? dirtyLines(status.out) : [], ahead: counts.code === 0 && m ? Number(m[1]) : 0, behind: counts.code === 0 && m ? Number(m[2]) : 0 });
    if (blocked) return outcome(false, 'refused', "can't update: " + blocked);
    const pulled = await git(['pull', '--quiet', '--ff-only', 'origin', 'main'], PULL_TIMEOUT_MS);
    if (pulled.code !== 0) return outcome(false, 'pull', 'git pull --ff-only failed: ' + clip(pulled.out || 'exit ' + pulled.code));
    const after = (await git(['rev-parse', 'HEAD'])).out.trim();
    to = short(after || undefined);
    if (after && after === before) {
      synced(after);
      return outcome(true, 'nothing', 'already up to date');
    }
    const [count, log] = await Promise.all([
      git(['rev-list', '--count', before + '..' + after]),
      git(['log', '--format=%s', '-n', String(SUBJECTS_KEPT), before + '..' + after]),
    ]);
    commits = Number(/^\d+/.exec(count.out.trim())?.[0] ?? 0);
    subjects = log.out.split('\n').map((x) => x.trim()).filter(Boolean);
    synced(after);
    // the suite only when asked for: the same gate `sb self-update` runs, a red one refuses the copy
    if (deps.testGate) {
      const t = deps.gate.runTests(repo);
      if (t.code !== 0) {
        lines.push(t.tail);
        return outcome(false, 'tests', 'pulled ' + plural(commits, 'commit') + ' but the tests fail (exit ' + t.code + '): the checkout is at ' + (to ?? 'the new commit') + ', the installed copy is untouched and keeps working');
      }
    }
    // the copy: self-update with the gate already settled (it would only run the suite a second time)
    const copyDeps: SelfUpdateDeps = { runTests: () => ({ code: 0, tail: '' }), rsync: deps.gate.rsync, ...(deps.gate.headSha ? { headSha: deps.gate.headSha } : {}) };
    const code = selfUpdate([], (x) => lines.push(x), (x) => lines.push(x), copyDeps, repo, deps.dest);
    if (code !== 0) return outcome(false, 'copy', 'pulled ' + plural(commits, 'commit') + ', but the copy failed: ' + clip(lines.slice(-2).join(' ')));
    synced(after);
    return outcome(true, 'done', 'updated ' + (from ?? '?') + ' → ' + (to ?? '?') + ': ' + plural(commits, 'commit'));
  } catch (e) {
    return outcome(false, 'pull', 'update failed: ' + clip(String((e as Error).message ?? e)));
  }
}
