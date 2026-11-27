import { glabRest, type GlabDeps } from './glab.ts';
import { parseDeployments, type Deployment } from './parse.ts';
import type { Fetched } from './api.ts';
import { readYamlKey } from './release-yaml.ts';

/** Read-only GETs for the release lane (glabRest refuses everything else), and the pure helpers that read their answers. */

const enc = encodeURIComponent;
const proj = (path: string) => enc(path);

export interface CommitLite { sha: string; title: string; message: string; parents: string[]; at: number | null }
export interface TagLite { name: string; sha: string; at: number | null }

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const time = (v: unknown): number | null => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

export function parseCommit(v: unknown): CommitLite | null {
  const c = obj(v);
  const sha = str(c?.id);
  if (!c || !/^[0-9a-f]{40}$/.test(sha)) return null;
  const parents = Array.isArray(c.parent_ids) ? c.parent_ids.filter((p): p is string => typeof p === 'string') : [];
  return { sha, title: str(c.title), message: str(c.message), parents, at: time(c.created_at) };
}

/** REST commits list (newest first). */
export function parseCommits(body: unknown): CommitLite[] {
  return (Array.isArray(body) ? body : []).map(parseCommit).filter((c): c is CommitLite => c !== null);
}

/** REST tags list: name, the tagged commit and its date. */
export function parseTags(body: unknown): TagLite[] {
  const out: TagLite[] = [];
  for (const v of Array.isArray(body) ? body : []) {
    const t = obj(v);
    const name = str(t?.name);
    const commit = obj(t?.commit);
    const sha = str(commit?.id) || str(t?.target);
    if (!t || !name || !/^[0-9a-f]{40}$/.test(sha)) continue;
    out.push({ name, sha, at: time(commit?.created_at) });
  }
  return out;
}

/**
 * REST compare. GitLab answers oldest first with a head commit; the diffs (hundreds of KB) are ignored. Returned newest first,
 * and only the first-parent line (see firstParentLine) so the commits of a merged branch do not repeat their merge commit.
 * null when GitLab says the comparison timed out.
 */
export function parseCompare(body: unknown): CommitLite[] | null {
  const b = obj(body);
  if (!b || b.compare_timeout === true) return null;
  const commits = parseCommits(b.commits).reverse();
  const head = parseCommit(b.commit)?.sha ?? commits[0]?.sha;
  if (!head) return [];
  return firstParentLine(commits, head).commits;
}

/**
 * The commits from `head` back along the first parent while they are in the list. A merge commit's second parent (the
 * branch's own commits) is left out: "what ships" is one line per merge. `stop` is a sha to stop at, exclusive; found says it was
 * reached. Without stop, found is false and the line ends where the list does.
 */
export function firstParentLine(newestFirst: CommitLite[], head: string, stop?: string): { commits: CommitLite[]; found: boolean } {
  const by = new Map(newestFirst.map((c) => [c.sha, c]));
  const out: CommitLite[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = head;
  while (cur && !seen.has(cur)) {
    if (cur === stop) return { commits: out, found: true };
    const c = by.get(cur);
    if (!c) break;
    seen.add(cur);
    out.push(c);
    cur = c.parents[0];
  }
  return { commits: out, found: false };
}

/** "See merge request group/project!123" from a merge commit's message: no call needed. */
export function mrFromMessage(message: string): { path: string; iid: number } | null {
  const m = /^See merge request ([A-Za-z0-9._/-]+)!(\d+)\s*$/m.exec(message);
  return m ? { path: m[1], iid: Number(m[2]) } : null;
}

const MERGE_SUBJECT = /^Merge branch '([^']+)' into '[^']+'\s*$/;

/**
 * The title a lane or rail shows for a commit: a GitLab merge commit ("Merge branch 'x' into 'master'") carries the MR title as
 * the first body line of its message, so that line; any other commit its own subject.
 */
export function commitTitle(c: Pick<CommitLite, 'message' | 'title'>): string {
  if (!MERGE_SUBJECT.test(c.title)) return c.title;
  const body = c.message.split('\n').slice(1).map((l) => l.trim()).find((l) => l && !/^See merge request /.test(l) && !MERGE_SUBJECT.test(l));
  return body || c.title;
}

/**
 * A title stored before commitTitle existed (or a merge commit with no body): "Merge branch 'fix/bug-rp-x-3d6686f6' into 'master'"
 * reads as its branch in words, "fix: bug rp x" (the 8-hex suffix GitLab issue branches carry dropped). Any other title as is.
 */
export function readableTitle(title: string): string {
  const m = MERGE_SUBJECT.exec(title);
  if (!m) return title;
  const branch = m[1].replace(/-[0-9a-f]{8}$/, '');
  const at = branch.indexOf('/');
  const words = (s: string) => s.replace(/[-_]+/g, ' ').trim();
  // "fix/bug-bel-20-x" → "fix: bug bel 20 x", the branch type as a conventional-commit type
  return at > 0 && /^[a-z]+$/i.test(branch.slice(0, at)) ? branch.slice(0, at) + ': ' + words(branch.slice(at + 1)) : words(branch);
}

/** "title (!123)": the GitLab squash default of some projects. Second choice, still no call. */
export function mrFromTitle(title: string): number | null {
  const m = /\(!(\d+)\)\s*$/.exec(title);
  return m ? Number(m[1]) : null;
}

/** The MR a commit came from without a call: the merge-request trailer, else a "(!N)" suffix. */
export function mrIidOf(c: Pick<CommitLite, 'message' | 'title'>): number | null {
  return mrFromMessage(c.message)?.iid ?? mrFromTitle(c.title);
}

/** REST /commits/:sha/merge_requests -> the MR iid that landed it (merged on the default branch first, else the first). */
export function parseCommitMr(body: unknown, defaultBranch = 'master'): number | null {
  const mrs = (Array.isArray(body) ? body : []).map(obj).filter((m): m is Record<string, unknown> => m !== null && Number.isInteger(m.iid));
  const pick = mrs.find((m) => m.state === 'merged' && m.target_branch === defaultBranch) ?? mrs.find((m) => m.state === 'merged') ?? mrs[0];
  return pick ? (pick.iid as number) : null;
}

const body = async <T>(path: string, deps: GlabDeps, parse: (b: unknown) => T | null): Promise<Fetched<T>> => {
  const result = await glabRest(path, deps);
  return { result, value: result.status === 'ok' ? parse(result.body) : null };
};

/** The values file as text. glab parses a JSON-looking body: anything that is not text is refused. */
export const fetchGitopsFile = (project: string, file: string, ref: string, deps: GlabDeps) =>
  body('projects/' + proj(project) + '/repository/files/' + enc(file) + '/raw?ref=' + enc(ref), deps, (b) => (typeof b === 'string' ? b : null));

/** The image tag a gitops values file holds (null: the file or the key is not readable). */
export async function fetchGitopsTag(project: string, file: string, ref: string, key: string, deps: GlabDeps): Promise<Fetched<string>> {
  const f = await fetchGitopsFile(project, file, ref, deps);
  const tag = f.value === null ? null : readYamlKey(f.value, key);
  return { result: f.value !== null && tag === null ? { ...f.result, status: 'error', error: 'no readable ' + key + ' in ' + file } : f.result, value: tag };
}

/** The latest successful deployment of an environment (what is there, not what is on its way). */
export const fetchLatestDeployment = (projectPath: string, environment: string, deps: GlabDeps) =>
  body('projects/' + proj(projectPath) + '/deployments?environment=' + enc(environment) + '&status=success&order_by=created_at&sort=desc&per_page=1', deps,
    (b): Deployment | null => parseDeployments(b).find((d) => d.status === 'success' && /^[0-9a-f]{40}$/.test(d.sha)) ?? null);

export const fetchTags = (projectPath: string, deps: GlabDeps) =>
  body('projects/' + proj(projectPath) + '/repository/tags?per_page=10', deps, parseTags);

export const fetchTag = (projectPath: string, name: string, deps: GlabDeps) =>
  body('projects/' + proj(projectPath) + '/repository/tags/' + enc(name), deps, (b) => parseTags([b])[0] ?? null);

/** The default branch's commits, newest first, merge commits only (first_parent): a merge's branch commits would double every line. */
export const fetchCommits = (projectPath: string, branch: string, deps: GlabDeps, perPage = 30) =>
  body('projects/' + proj(projectPath) + '/repository/commits?ref_name=' + enc(branch) + '&per_page=' + perPage + '&first_parent=true', deps, parseCommits);

/** One commit by full or short sha (GitLab resolves a prefix). */
export const fetchCommit = (projectPath: string, sha: string, deps: GlabDeps) =>
  body('projects/' + proj(projectPath) + '/repository/commits/' + enc(sha), deps, parseCommit);

/** Commits in `to` and not in `from`, newest first. Heavy (the answer carries every diff): the last resort after the commit list. */
export const fetchCompare = (projectPath: string, from: string, to: string, deps: GlabDeps) =>
  body('projects/' + proj(projectPath) + '/repository/compare?from=' + enc(from) + '&to=' + enc(to), deps, parseCompare);

export const fetchCommitMr = (projectPath: string, sha: string, deps: GlabDeps, defaultBranch = 'master') =>
  body('projects/' + proj(projectPath) + '/repository/commits/' + enc(sha) + '/merge_requests', deps, (b) => (Array.isArray(b) ? { iid: parseCommitMr(b, defaultBranch) } : null));

const FULL_SHA = /^[0-9a-f]{40}$/;
const SHORT_SHA = /^[0-9a-f]{7,39}$/;
const TAG = /^v\d/;

export interface ResolveCtx {
  projectPath: string;
  deps: GlabDeps;
  /** Already read, so a lookup costs no call. */
  tags?: TagLite[];
  commits?: CommitLite[];
  /** Asked before each call (one label per call): counts it and says whether it may go ahead (the per-tick budget). Omitted: always. */
  read?: (label: string) => boolean;
}
export interface Resolved { sha: string | null; tag: string | null }

/**
 * A ref -> full sha. A full sha is itself; a v-tag is looked up in the tags already read (else one GET); a short sha is
 * matched against the commits already read (else one GET). A deployment's sha is already full. null: not resolvable.
 */
export async function resolvePosition(ref: string, ctx: ResolveCtx): Promise<Resolved> {
  const r = ref.trim();
  if (FULL_SHA.test(r)) return { sha: r, tag: ctx.tags?.find((t) => t.sha === r)?.name ?? null };
  if (TAG.test(r)) {
    const known = ctx.tags?.find((t) => t.name === r);
    if (known) return { sha: known.sha, tag: known.name };
    if (ctx.read && !ctx.read('tag:' + r)) return { sha: null, tag: null };
    const f = await fetchTag(ctx.projectPath, r, ctx.deps);
    return { sha: f.value?.sha ?? null, tag: f.value?.name ?? null };
  }
  if (SHORT_SHA.test(r)) {
    const hits = (ctx.commits ?? []).filter((c) => c.sha.startsWith(r));
    if (hits.length === 1) return { sha: hits[0].sha, tag: ctx.tags?.find((t) => t.sha === hits[0].sha)?.name ?? null };
    if (hits.length > 1) return { sha: null, tag: null }; // ambiguous prefix
    if (ctx.read && !ctx.read('commit:' + r)) return { sha: null, tag: null };
    const f = await fetchCommit(ctx.projectPath, r, ctx.deps);
    return { sha: f.value?.sha ?? null, tag: f.value ? ctx.tags?.find((t) => t.sha === f.value!.sha)?.name ?? null : null };
  }
  return { sha: null, tag: null };
}

/** v1.2.3 -> [1,2,3]; null for anything else (a preview tag, a branch). */
export function semver(name: string): [number, number, number] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(name);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export function semverCmp(a: string, b: string): number {
  const x = semver(a);
  const y = semver(b);
  if (!x || !y) return 0;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
