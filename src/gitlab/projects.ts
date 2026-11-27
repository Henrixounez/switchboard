import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Config, ProjectGitlabConfig } from '../config.ts';
import { readGitFs, type GitFs } from '../project/gitfs.ts';
import { projectPathOf, type KnownFlake } from './session.ts';

/** A configured project with a gitlab block, resolved to its GitLab path through the checkout's origin remote. */
export interface GitlabProject { root: string; projectPath: string; cfg: ProjectGitlabConfig }

const expandHome = (p: string): string => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function gitlabProjects(cfg: Pick<Config, 'projects'>, read: (cwd: string) => GitFs | null = readGitFs): GitlabProject[] {
  const out: GitlabProject[] = [];
  for (const [key, pc] of Object.entries(cfg.projects ?? {})) {
    if (!pc?.gitlab) continue;
    const root = expandHome(key).replace(/\/+$/, '');
    const g = read(root);
    const projectPath = projectPathOf(g?.originUrl ?? null);
    if (projectPath) out.push({ root: g?.mainRoot ?? root, projectPath, cfg: pc.gitlab });
  }
  return out;
}

/**
 * Every GitLab project with a local checkout the dashboard knows: the config's projects (their key kept as written), then the
 * main checkouts of the given session cwds ("~/…" keys). One entry per GitLab path; the settings screen pins them.
 */
export function knownProjects(cfg: Pick<Config, 'projects'>, cwds: readonly string[], read: (cwd: string) => GitFs | null = readGitFs): Array<{ key: string; projectPath: string }> {
  const out: Array<{ key: string; projectPath: string; root: string }> = [];
  const has = (pp: string, root: string) => out.some((p) => p.projectPath.toLowerCase() === pp.toLowerCase() || p.root === root);
  const add = (key: string, root: string, g: GitFs | null, forced: boolean) => {
    const pp = projectPathOf(g?.originUrl ?? null);
    if (!pp || has(pp, root) || !(forced || /gitlab/i.test(g?.originUrl ?? ''))) return;
    out.push({ key, projectPath: pp, root });
  };
  for (const [key, pc] of Object.entries(cfg.projects ?? {})) {
    const root = expandHome(key).replace(/\/+$/, '');
    try { const g = read(root); add(key, g?.mainRoot ?? root, g, !!pc?.gitlab || pc?.forge === 'gitlab'); } catch { /* unreadable checkout */ }
  }
  for (const cwd of cwds) {
    try {
      const g = read(cwd);
      if (!g?.mainRoot) continue;
      const h = homedir();
      add(g.mainRoot.startsWith(h + '/') ? '~' + g.mainRoot.slice(h.length) : g.mainRoot, g.mainRoot, g, false);
    } catch { /* not a checkout */ }
  }
  return out.map(({ key, projectPath }) => ({ key, projectPath }));
}

export function projectFor(list: GitlabProject[], projectPath: string): GitlabProject | null {
  const pp = projectPath.toLowerCase();
  return list.find((p) => p.projectPath.toLowerCase() === pp) ?? null;
}

/** The project's known-flakes entries; [] when unset or unreadable. Accepts { flakes: [...] } or a bare array. */
export function readKnownFlakes(p: GitlabProject | null): KnownFlake[] {
  const rel = p?.cfg.knownFlakes;
  if (!p || !rel) return [];
  try {
    const j = JSON.parse(readFileSync(isAbsolute(rel) ? rel : join(p.root, rel), 'utf8'));
    const list = Array.isArray(j) ? j : Array.isArray(j?.flakes) ? j.flakes : [];
    return list.filter((f: any) => f && typeof f.spec === 'string' && typeof f.case === 'string');
  } catch {
    return [];
  }
}
