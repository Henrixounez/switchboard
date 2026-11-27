// Project integrations (lot 3): git facts, dev stack, MR/PR status, handoff, collisions, quick actions.
// Contract with the dashboard: getProjectInfo returns null outside a git repo, and every optional field degrades to null on its own.
import { loadConfig, projectConfigFor, type Config, type ProjectConfig } from '../config.ts';
import type { Session } from '../state/model.ts';
import { buildActions, resolveEditor, scratchpadPath } from './actions.ts';
import { computeCollision } from './collision.ts';
import { devStackInfo } from './devstack.ts';
import { forgeFromRemote, reviewFor, type ForgeKind } from './forge.ts';
import { dirtyFiles, gitInfo, originUrl, type GitInfo } from './git.ts';
import { handoffInfo } from './handoff.ts';
import type { ProjectInfo } from './types.ts';

export { projectConfigFor };

export interface ProjectDeps {
  cfg?: Config;
  now?: number;
}

export async function getProjectInfo(s: Session, all: Session[], deps: ProjectDeps = {}): Promise<ProjectInfo | null> {
  const cfg = deps.cfg ?? loadConfig();
  const now = deps.now ?? Date.now();
  const g = await gitInfo(s.cwd).catch(() => null);
  if (!g) return null;
  const pc = projectConfigFor(cfg, g);
  const info: ProjectInfo = { repoRoot: g.repoRoot, branch: g.branch, worktree: g.worktree };

  const live = all.filter((o) => o.id !== s.id && o.state !== 'ended');
  const forgeCfg = cfg.forge ?? { enabled: true, cacheSeconds: 60, authBackoffMinutes: 10 };

  const [devStack, collision, kind] = await Promise.all([
    devStackInfo(g.repoRoot, pc?.devStack?.ports, s.pid, live.flatMap((o) => (o.pid ? [o.pid] : []))).catch(() => null),
    collisionFor(s, g, live).catch(() => null),
    forgeKind(pc, g.repoRoot, forgeCfg.enabled),
  ]);
  info.devStack = devStack;
  info.collision = collision;

  if (kind && g.branch) {
    const v = reviewFor(g.repoRoot, g.branch, kind, forgeCfg, now);
    info.review = v.review;
    info.merged = v.merged ?? null;
    info.reviewStatus = v.status;
    info.reviewFetchedAt = v.fetchedAt;
  } else {
    info.review = null;
    info.reviewStatus = 'disabled';
  }

  const hc = { path: pc?.handoff?.path ?? cfg.handoff?.path ?? '.claude/HANDOFF.md', staleHours: pc?.handoff?.staleHours ?? cfg.handoff?.staleHours ?? 12 };
  info.handoff = handoffInfo([s.cwd, g.repoRoot], hc.path, hc.staleHours, now);

  info.actions = buildActions({
    sessionId: s.id,
    cwd: s.cwd,
    repoRoot: g.repoRoot,
    review: info.review,
    editor: resolveEditor(cfg, pc),
    scratchpad: scratchpadPath(s.cwd, s.id),
  });
  return info;
}

async function forgeKind(pc: ProjectConfig | null, root: string, enabled: boolean): Promise<ForgeKind | null> {
  if (!enabled || pc?.forge === 'none') return null;
  if (pc?.forge === 'gitlab' || pc?.forge === 'github') return pc.forge;
  return forgeFromRemote(await originUrl(root));
}

async function collisionFor(s: Session, g: GitInfo, live: Session[]): Promise<ProjectInfo['collision']> {
  if (live.length === 0) return null;
  const mine = { id: s.id, repoRoot: g.repoRoot, branch: g.branch, files: await dirtyFiles(g.repoRoot) };
  const others = (await Promise.all(live.map(async (o) => {
    const og = await gitInfo(o.cwd).catch(() => null);
    return og ? { id: o.id, repoRoot: og.repoRoot, branch: og.branch, files: await dirtyFiles(og.repoRoot) } : null;
  }))).filter((x): x is NonNullable<typeof x> => x !== null);
  return computeCollision(mine, others);
}
