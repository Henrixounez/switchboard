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
