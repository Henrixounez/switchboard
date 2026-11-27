import { loadConfig, phaseConfigFor, projectConfigFor, type Config, type PhaseConfig } from './config.ts';
import { TRUNKS } from './autoname.ts';
import { advance, compileRules, forgeFactsOf, knownEmoji, nameUpdate, type ForgeFacts, type GitFacts, type PhaseFacts } from './phase.ts';
import { forgeFromRemote, markRefreshing, needsRefresh, readForgeCache, spawnRefresh, type ForgeCache, type ForgeKind } from './project/forge.ts';
import { readFleetCache } from './gitlab/cache.ts';
import { readMerged, type MergedEntry } from './gitlab/lot3-cache.ts';
import { mrFor, projectPathOf } from './gitlab/session.ts';
import type { CiStatus, Fleet } from './gitlab/types.ts';
import { readGitFs, readHeadSha, type GitFs } from './project/gitfs.ts';
import type { HookEvent, HookRecord } from './state/model.ts';

/**
 * The I/O half of the phase classifier: git facts from files under .git and the forge answer from the cache,
 * so the hook path spawns nothing (a stale cache starts one detached refresh and does not wait for it).
 */

export interface PhaseDeps {
  config?: Partial<Pick<Config, 'phases' | 'projects' | 'forge'>>;
  gitFs?: (cwd: string) => GitFs | null;
  readForge?: (root: string, branch: string) => ForgeCache | null;
  /** HEAD's commit, read from files. Replaced in tests. */
  headSha?: (cwd: string) => string | null;
  /** The GitLab watcher's fleet cache (lot 2): fresher than the per-branch forge cache. Replaced in tests. */
  readFleet?: () => { fetchedAt: number; fleet: Fleet | null } | null;
  /** The watcher's confirmed merges (lot 3): merged on GitLab and on top of the target branch. Replaced in tests. */
  readMerged?: () => Record<string, MergedEntry>;
  /** Start a background refresh of the forge cache. Replaced in tests. */
  refresh?: (root: string, branch: string, kind: ForgeKind, now: number) => void;
}

/** Events that can change the phase: tool calls, a prompt, the start and the end of a turn. */
export const PHASE_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop']);

export function isFeatureCheckout(g: GitFs | null): boolean {
  if (!g) return false;
  if (g.worktree) return true;
  return !!g.branch && !g.branch.startsWith('HEAD@') && !TRUNKS.has(g.branch);
}

function defaultRefresh(root: string, branch: string, kind: ForgeKind, now: number): void {
  if (process.env.SWITCHBOARD_NO_SPAWN === '1') return;
  try {
    markRefreshing(root, branch, now);
    spawnRefresh(root, branch, kind);
  } catch {
    /* no refresh is better than a failing hook */
  }
}

function pipelineOf(s: CiStatus | undefined): 'success' | 'failed' | 'running' | 'pending' | 'none' {
  if (s === 'success' || s === 'failed' || s === 'running') return s;
  if (s === 'pending' || s === 'created' || s === 'waiting_for_resource' || s === 'preparing' || s === 'scheduled') return 'pending';
  return 'none';
}

/**
 * The watcher's fleet answer for this branch, when it is newer than the forge cache: a failed pipeline turns the phase red
 * and a conflict turns it to conflicts within one poll, and the next pipeline starting turns it back to shipping.
 * The decision itself stays in resolveAuto.
 */
/** A confirmed merge stops counting after a week: a branch name can be reused for a new MR. */
const MERGED_FACT_MS = 7 * 86_400_000;

function withFleet(forge: ForgeFacts | null, forgeAt: number | null, originUrl: string | null, branch: string, deps: PhaseDeps, now: number): ForgeFacts | null {
  let c: { fetchedAt: number; fleet: Fleet | null } | null = null;
  try {
    c = (deps.readFleet ?? readFleetCache)();
  } catch {
    return forge;
  }
  const project = projectPathOf(originUrl);
  const fresh = !!c?.fleet && !(forgeAt !== null && c.fetchedAt < forgeAt);
  const mr = fresh ? mrFor(c!.fleet, project, branch) : null;
  if (!mr) {
    let merged: Record<string, MergedEntry> = {};
    try {
      merged = (deps.readMerged ?? readMerged)();
    } catch {
      /* no merge facts */
    }
    // an open MR of the branch (the fleet may not list it: a limit, another author) wins over an older merge of the same branch name
    const hit = Object.values(merged).filter((m) => m.confirmed && now - m.seenAt < MERGED_FACT_MS && m.sourceBranch === branch && !!project && m.projectPath.toLowerCase() === project.toLowerCase() && (!forge?.open || forge.open.number === m.iid))
      .sort((a, b) => b.seenAt - a.seenAt)[0];
    // the watcher's entry has no head sha: the forge cache's answer for the same MR has it
    const headSha = hit && forge?.merged?.number === hit.iid ? forge.merged.headSha : undefined;
    if (hit) return { open: null, merged: { number: hit.iid, url: hit.url, mergedAt: hit.mergedAt, ...(headSha !== undefined ? { headSha } : {}) } };
    return forge;
  }
  const open = { number: mr.iid, pipeline: pipelineOf(mr.pipeline?.status), conflicts: mr.conflicts || mr.mergeStatus === 'conflict' };
  return { open, merged: forge?.merged ?? null };
}

/** The cached git read, valid only while HEAD has not moved since; else everything but head is unknown. Pure. */
export function gitFactsOf(entry: ForgeCache | null, head: string | null): GitFacts | null {
  const l = entry?.local;
  if (!l && !head) return null;
  if (l && (!head || l.head === head)) return { head: l.head, dirty: l.dirty, ahead: l.ahead, mergedAncestor: l.mergedAncestor };
  return { head, dirty: null, ahead: null, mergedAncestor: null };
}

export interface Gathered { git: GitFs | null; pc: PhaseConfig; facts: PhaseFacts }

/** Read what the classifier needs about a cwd. `refresh`: allowed to start a background forge refresh when the cache is due. */
export function gatherFacts(cwd: string, cfg: Partial<Pick<Config, 'phases' | 'projects' | 'forge'>>, now: number, deps: PhaseDeps = {}, refresh = false): Gathered {
  const git = (deps.gitFs ?? readGitFs)(cwd);
  const pc = phaseConfigFor(cfg, git);
  const facts: PhaseFacts = { branch: git?.branch ?? null, feature: isFeatureCheckout(git), forge: null };
  const forgeCfg = cfg.forge ?? { enabled: true, cacheSeconds: 60, authBackoffMinutes: 10 };
  if (git && git.branch && facts.feature && forgeCfg.enabled) {
    const project = projectConfigFor(cfg, git);
    const kind: ForgeKind | null = project?.forge === 'none' ? null : project?.forge ?? forgeFromRemote(git.originUrl);
    if (kind) {
      const entry = (deps.readForge ?? readForgeCache)(git.repoRoot, git.branch);
      const head = (deps.headSha ?? readHeadSha)(cwd);
      facts.forge = forgeFactsOf(entry);
      facts.git = gitFactsOf(entry, head);
      if (kind === 'gitlab') facts.forge = withFleet(facts.forge, entry?.fetchedAt ?? null, git.originUrl, git.branch, deps, now);
      if (refresh && needsRefresh(entry, now, forgeCfg, head)) (deps.refresh ?? defaultRefresh)(git.repoRoot, git.branch, kind, now);
    }
  }
  return { git, pc, facts };
}

/**
 * Fold a hook event into the record's phase fields. On UserPromptSubmit with `canRename` (the hook can print JSON),
 * also decide whether the session name's leading emoji must change: `rename` is the new name to return as sessionTitle.
 */
export function applyPhase(n: HookRecord, ev: HookEvent, o: { canRename: boolean }, deps: PhaseDeps = {}): { rec: HookRecord; rename: string | null } {
  if (!PHASE_EVENTS.has(ev.name)) return { rec: n, rename: null };
  const cfg = deps.config ?? loadConfig();
  const { pc, facts } = gatherFacts(n.cwd, cfg, ev.now, deps, true);
  if (!pc.enabled) return { rec: n, rename: null };
  let rec: HookRecord = { ...n, ...advance(compileRules(pc), n, ev, facts, ev.now) };
  let rename: string | null = null;
  const title = ev.payload.session_title;
  if (ev.name === 'UserPromptSubmit' && o.canRename && typeof title === 'string' && title) {
    const u = nameUpdate(title, rec, knownEmoji(pc));
    rec = { ...rec, phaseData: u.data };
    if (u.name !== null && u.name !== title) {
      rec.name = u.name;
      rename = u.name;
    }
  }
  return { rec, rename };
}
