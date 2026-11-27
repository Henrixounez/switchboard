import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Config } from '../config.ts';
import { sbScriptPath, stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { git, parseStatusZ } from './git.ts';
import type { ProjectInfo } from './types.ts';

export type Review = NonNullable<ProjectInfo['review']>;
export type ForgeKind = 'gitlab' | 'github';

/** What one forge call produced. auth = the CLI refused our credentials: degrade, never retry soon. */
export type ForgeStatus = 'ok' | 'none' | 'auth' | 'error';

export interface ForgeCache {
  fetchedAt: number;
  status: ForgeStatus;
  review: Review | null;
  error?: string;
  /** Epoch ms a background refresh started, so concurrent callers do not stack them. */
  refreshing?: number;
  /** The branch's merge request is merged (review is null then: a merged MR is not a live review). */
  merged?: Merged;
  /** The local checkout at refresh time; its facts hold only while HEAD is still local.head. */
  local?: LocalGit;
}

export interface Merged {
  number: number;
  url: string;
  mergedAt: number | null;
  /** The MR's head commit (glab "sha", else diff_refs.head_sha); null when glab did not say, absent in a cache from before. */
  headSha?: string | null;
  /** The commit that landed on the target (merge_commit_sha, else squash_commit_sha). */
  commitSha?: string | null;
}

/** The checkout as the detached refresh saw it (it may spawn git; the hooks never do). */
export interface LocalGit {
  head: string | null;
  dirty: boolean | null;
  ahead: number | null;
  mergedAncestor: boolean | null;
}

export function forgeFromRemote(url: string | null): ForgeKind | null {
  if (!url) return null;
  if (/gitlab/i.test(url)) return 'gitlab';
  if (/github/i.test(url)) return 'github';
  return null;
}

type Pipeline = Review['pipeline'];

function pipelineOfGitlab(status: unknown): Pipeline {
  switch (status) {
    case 'success': return 'success';
    case 'failed': return 'failed';
    case 'running': return 'running';
    case 'pending': case 'created': case 'waiting_for_resource': case 'preparing': case 'scheduled': return 'pending';
    default: return 'none';
  }
}

/** `glab mr view <branch> -F json` -> Review. detailed_merge_status carries the approval state (the JSON has no approvals list). */
export function parseGlabMr(json: any): Review | null {
  if (!json || typeof json !== 'object' || typeof json.iid !== 'number' && typeof json.iid !== 'string') return null;
  if (json.state && json.state !== 'opened') return null;
  const p = json.head_pipeline ?? json.pipeline;
  const dms = json.detailed_merge_status;
  return {
    kind: 'mr',
    number: Number(json.iid),
    url: String(json.web_url ?? ''),
    pipeline: pipelineOfGitlab(p?.status),
    review: dms === 'requested_changes' ? 'changes' : dms === 'not_approved' ? 'pending' : dms === 'mergeable' ? 'approved' : 'none',
    conflicts: json.has_conflicts === true || dms === 'conflict',
  };
}

/** `glab mr view <branch> -F json` of a merged MR (state "merged", detailed_merge_status "not_open") -> Merged. */
export function parseGlabMerged(json: any): Merged | null {
  if (!json || typeof json !== 'object' || json.state !== 'merged') return null;
  if (typeof json.iid !== 'number' && typeof json.iid !== 'string') return null;
  const at = typeof json.merged_at === 'string' ? Date.parse(json.merged_at) : NaN;
  const sha = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{7,64}$/.test(v) ? v : null);
  return {
    number: Number(json.iid),
    url: String(json.web_url ?? ''),
    mergedAt: Number.isNaN(at) ? null : at,
    headSha: sha(json.sha) ?? sha(json.diff_refs?.head_sha),
    commitSha: sha(json.merge_commit_sha) ?? sha(json.squash_commit_sha),
  };
}

/** `gh pr view --json number,url,state,reviewDecision,mergeable,statusCheckRollup` -> Review. */
export function parseGhPr(json: any): Review | null {
  if (!json || typeof json !== 'object' || typeof json.number !== 'number') return null;
  if (json.state && json.state !== 'OPEN') return null;
  const checks: any[] = Array.isArray(json.statusCheckRollup) ? json.statusCheckRollup : [];
  let pipeline: Pipeline = checks.length ? 'success' : 'none';
  for (const c of checks) {
    const done = c.status ? c.status === 'COMPLETED' : c.state !== 'PENDING' && c.state !== 'EXPECTED';
    const verdict = String(c.conclusion ?? c.state ?? '');
    if (done && /^(FAILURE|ERROR|TIMED_OUT|CANCELLED|STARTUP_FAILURE|ACTION_REQUIRED)$/.test(verdict)) { pipeline = 'failed'; break; }
    if (!done) pipeline = c.status === 'IN_PROGRESS' ? 'running' : 'pending';
  }
  const rd = json.reviewDecision;
  return {
    kind: 'pr',
    number: json.number,
    url: String(json.url ?? ''),
    pipeline,
    review: rd === 'APPROVED' ? 'approved' : rd === 'CHANGES_REQUESTED' ? 'changes' : rd === 'REVIEW_REQUIRED' ? 'pending' : 'none',
    conflicts: json.mergeable === 'CONFLICTING',
  };
}

/** Classify a failed CLI run from its stderr. */
export function classifyFailure(stderr: string): 'none' | 'auth' | 'error' {
  if (/no (open )?merge requests? (available|found)|no pull requests? found/i.test(stderr)) return 'none';
  if (/\b401\b|unauthori[sz]ed|not logged in|gh auth login|glab auth login|authenticat|token (is )?(invalid|expired)|bad credentials/i.test(stderr)) return 'auth';
  return 'error';
}

export function cachePath(repoRoot: string, branch: string): string {
  return join(stateDir(), 'forge', createHash('sha1').update(repoRoot + '\0' + branch).digest('hex').slice(0, 16) + '.json');
}

export function readForgeCache(repoRoot: string, branch: string): ForgeCache | null {
  return readJson<ForgeCache>(cachePath(repoRoot, branch));
}

/** Should a background refresh start now? An auth failure backs off for minutes: no probing a credential we cannot fix. */
export function needsRefresh(entry: ForgeCache | null, now: number, cfg: Pick<NonNullable<Config['forge']>, 'cacheSeconds' | 'authBackoffMinutes'>, head?: string | null): boolean {
  if (!entry) return true;
  if (entry.refreshing && now - entry.refreshing < 30_000) return false;
  const age = now - entry.fetchedAt;
  // HEAD moved since the git read (a commit, a checkout): the cached dirty/ahead facts are unknown until read again
  if (head && entry.local && entry.local.head !== head && age > HEAD_MOVED_MS) return true;
  if (entry.merged) {
    if (entry.merged.headSha === undefined && age > HEAD_MOVED_MS) return true; // a cache from before head shas were kept: read once more
    return age > MERGED_RECHECK_MS; // merged is final: look again rarely, in case the branch name is reused
  }
  return age > (entry.status === 'auth' ? cfg.authBackoffMinutes * 60_000 : cfg.cacheSeconds * 1000);
}

const MERGED_RECHECK_MS = 30 * 60_000;
const HEAD_MOVED_MS = 10_000;

/** Read the checkout with git (spawns: only for the detached refresh). null outside a repo. */
export async function readLocalGit(root: string, target: string | null, mergedHead: string | null): Promise<LocalGit | null> {
  const head = (await git(root, ['rev-parse', 'HEAD']))?.trim() || null;
  if (!head) return null;
  const st = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=no'], 8000);
  let ahead: number | null = null;
  const originHead = (await git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']))?.trim() || null;
  for (const base of [target ? 'origin/' + target : null, originHead, 'origin/main', 'origin/master']) {
    if (!base || !(await git(root, ['rev-parse', '--verify', '-q', base + '^{commit}']))) continue;
    const n = Number((await git(root, ['rev-list', '--count', base + '..HEAD']))?.trim());
    ahead = Number.isFinite(n) ? n : null;
    break;
  }
  // git() resolves null on a non-zero exit: is-ancestor answers by exit code
  const mergedAncestor = mergedHead ? (await git(root, ['merge-base', '--is-ancestor', 'HEAD', mergedHead])) !== null : null;
  return { head, dirty: st === null ? null : parseStatusZ(st).length > 0, ahead, mergedAncestor };
}

export interface ForgeView {
  review: Review | null;
  /** Present only when the branch's MR is merged. */
  merged?: Merged;
  status: NonNullable<ProjectInfo['reviewStatus']>;
  fetchedAt: number | null;
  stale: boolean;
}

/** What to show right now from the cache alone (stale data is still shown: stale-while-revalidate). */
export function viewOf(entry: ForgeCache | null, now: number, cacheSeconds: number): ForgeView {
  if (!entry) return { review: null, status: 'pending', fetchedAt: null, stale: false };
  const stale = now - entry.fetchedAt > (entry.merged ? MERGED_RECHECK_MS : cacheSeconds * 1000);
  const m = entry.merged ? { merged: entry.merged } : {};
  if (entry.status === 'auth') return { review: null, ...m, status: 'auth-error', fetchedAt: entry.fetchedAt, stale };
  if (entry.status === 'error') return { review: entry.review, ...m, status: 'error', fetchedAt: entry.fetchedAt, stale };
  return { review: entry.review, ...m, status: entry.status === 'none' ? 'none' : stale ? 'stale' : 'fresh', fetchedAt: entry.fetchedAt, stale };
}

export function findBin(name: string, extra: string[] = ['/opt/homebrew/bin', '/usr/local/bin']): string | null {
  for (const d of (process.env.PATH ?? '').split(delimiter).concat(extra)) {
    if (!d) continue;
    const p = join(d, name);
    if (existsSync(p)) return p;
  }
  return null;
}

export interface CliResult { code: number; stdout: string; stderr: string }
export type RunCli = (bin: string, args: string[], cwd: string) => Promise<CliResult>;

export const runCli: RunCli = (bin, args, cwd) => new Promise((resolve) => {
  execFile(bin, args, {
    cwd,
    timeout: 25_000,
    maxBuffer: 8_000_000,
    env: { ...process.env, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
  }, (err, stdout, stderr) => resolve({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) + (err && !stderr ? String(err.message) : '') }));
});

/** One forge call for one branch, written to the cache. Called from the detached `sb forge-refresh`, never from a render path. */
export async function refreshForge(repoRoot: string, branch: string, kind: ForgeKind, run: RunCli = runCli, now: () => number = Date.now, bin: string | null = findBin(kind === 'gitlab' ? 'glab' : 'gh'), readLocal: typeof readLocalGit = readLocalGit): Promise<ForgeCache> {
  const prev = readForgeCache(repoRoot, branch);
  const path = cachePath(repoRoot, branch);
  mkdirSync(join(path, '..'), { recursive: true });
  writeJsonAtomic(path, { ...(prev ?? { fetchedAt: 0, status: 'error', review: null }), refreshing: now() } satisfies ForgeCache);
  let entry: ForgeCache;
  if (!bin) {
    entry = { fetchedAt: now(), status: 'error', review: null, error: (kind === 'gitlab' ? 'glab' : 'gh') + ' is not installed' };
  } else if (branch.startsWith('-') || branch.startsWith('HEAD@')) {
    entry = { fetchedAt: now(), status: 'none', review: null };
  } else {
    const args = kind === 'gitlab' ? ['mr', 'view', branch, '-F', 'json'] : ['pr', 'view', branch, '--json', 'number,url,state,reviewDecision,mergeable,statusCheckRollup'];
    const r = await run(bin, args, repoRoot);
    if (r.code === 0) {
      let review: Review | null = null;
      let merged: Merged | null = null;
      let target: string | null = null;
      try {
        const j = JSON.parse(r.stdout);
        review = kind === 'gitlab' ? parseGlabMr(j) : parseGhPr(j);
        merged = kind === 'gitlab' ? parseGlabMerged(j) : null;
        target = typeof j?.target_branch === 'string' ? j.target_branch : null;
      } catch {
        /* unparsable answer: treated as no review */
      }
      let local: LocalGit | null = null;
      try {
        local = await readLocal(repoRoot, target, merged?.headSha ?? null);
      } catch {
        /* no local facts */
      }
      entry = { fetchedAt: now(), status: review ? 'ok' : 'none', review, ...(merged ? { merged } : {}), ...(local ? { local } : {}) };
    } else {
      const c = classifyFailure(r.stderr);
      entry = { fetchedAt: now(), status: c, review: null, ...(c === 'none' ? {} : { error: r.stderr.replace(/\s+/g, ' ').trim().slice(0, 200) }) };
    }
  }
  writeJsonAtomic(path, entry);
  return entry;
}

/** Write the "refreshing" mark before spawning, so hooks firing in a burst do not each start a glab call. */
export function markRefreshing(repoRoot: string, branch: string, now: number = Date.now()): void {
  const prev = readForgeCache(repoRoot, branch);
  writeJsonAtomic(cachePath(repoRoot, branch), { ...(prev ?? { fetchedAt: 0, status: 'error', review: null }), refreshing: now } satisfies ForgeCache);
}

/** Start the refresh detached and return at once. A no-op under SWITCHBOARD_NO_SPAWN. */
export function spawnRefresh(repoRoot: string, branch: string, kind: ForgeKind): boolean {
  if (process.env.SWITCHBOARD_NO_SPAWN === '1') return false;
  try {
    spawn(process.execPath, [sbScriptPath(), 'forge-refresh', repoRoot, branch, kind], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch {
    return false;
  }
}

/** The caller-facing entry: cache now, refresh in the background when due. Never waits on glab/gh. */
export function reviewFor(repoRoot: string, branch: string, kind: ForgeKind, cfg: NonNullable<Config['forge']>, now: number = Date.now(), spawnFn: typeof spawnRefresh = spawnRefresh): ForgeView {
  const entry = readForgeCache(repoRoot, branch);
  if (needsRefresh(entry, now, cfg)) spawnFn(repoRoot, branch, kind);
  return viewOf(entry, now, cfg.cacheSeconds);
}

export function readFileSafe(p: string): string | null {
  try { return readFileSync(p, 'utf8'); } catch { return null; }
}
