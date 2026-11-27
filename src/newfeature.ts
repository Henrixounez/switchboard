import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config, ProjectConfig } from './config.ts';
import { git, gitInfo } from './project/git.ts';
import { projectConfigFor } from './project/index.ts';
import { claudeBin, openTerminalTab } from './terminal/open-tab.ts';

/** kebab-case, ASCII, at most 51 characters (the lokki worktree script's bucket-name rule), no trailing dash. */
export function slugifyName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 51)
    .replace(/-+$/, '');
}

export function expandArgv(argv: string[], vars: Record<string, string>): string[] {
  return argv.map((a) => a.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m)));
}

export interface NewPlan {
  mainRoot: string;
  name: string;
  slug: string;
  /** argv run in mainRoot. */
  command: string[];
  /** Where the worktree will be, when known up front (config dir template or the plain fallback). */
  dir: string | null;
  plain: boolean;
  note: string | null;
}

/** Pure given the git facts: what "sb new" will run. */
export function planNew(feature: string, mainRoot: string, pc: ProjectConfig | null): NewPlan | { error: string } {
  const slug = slugifyName(feature);
  if (!slug) return { error: 'the feature name has no usable letters or digits' };
  const wt = pc?.worktree;
  const vars = { name: slug, base: wt?.base ?? 'HEAD', root: mainRoot };
  const dir = wt?.dir ? expandArgv([wt.dir], vars)[0] : join(mainRoot, '.claude', 'worktrees', slug);
  if (wt?.command && wt.command.length > 0) {
    return { mainRoot, name: feature, slug, command: expandArgv(wt.command, vars), dir: wt.dir ? dir : null, plain: false, note: null };
  }
  return {
    mainRoot,
    name: feature,
    slug,
    command: ['git', 'worktree', 'add', '-b', 'feat/' + slug, dir, vars.base],
    dir,
    plain: true,
    note: 'no worktree command configured for this project: plain "git worktree add" (no dev-stack ports, database or install). Set projects["' + mainRoot + '"].worktree.command in ~/.config/switchboard/config.json.',
  };
}

async function worktreePaths(root: string): Promise<string[]> {
  const out = (await git(root, ['worktree', 'list', '--porcelain'])) ?? '';
  return out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
}

function runInherit(argv: string[], cwd: string): Promise<number> {
  return new Promise((res) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: 'inherit' });
    child.on('error', (e) => { console.error('could not start ' + argv[0] + ': ' + e.message); res(127); });
    child.on('close', (code) => res(code ?? 1));
  });
}

export interface NewOptions {
  project?: string | null;
  dryRun?: boolean;
  noOpen?: boolean;
}

/** sb new <feature>: create the worktree with the project's command, then open a Terminal window running claude -n "<feature>" in it. */
export async function runNew(feature: string, cfg: Config, opts: NewOptions = {}): Promise<number> {
  const start = opts.project ? resolve(opts.project.startsWith('~/') ? join(homedir(), opts.project.slice(2)) : opts.project) : process.cwd();
  const g = await gitInfo(start);
  if (!g) { console.error(start + ' is not inside a git repository (use --project <path>)'); return 2; }
  const plan = planNew(feature, g.mainRoot, projectConfigFor(cfg, g));
  if ('error' in plan) { console.error(plan.error); return 2; }
  console.log('project   ' + plan.mainRoot);
  console.log('name      ' + plan.name + (plan.slug !== plan.name ? '  (directory/branch: ' + plan.slug + ')' : ''));
  console.log('command   ' + plan.command.join(' ') + '   (run in ' + plan.mainRoot + ')');
  if (plan.note) console.log('note      ' + plan.note);
  if (opts.dryRun) { console.log('dry run: nothing was created'); return 0; }

  const before = new Set(await worktreePaths(plan.mainRoot));
  const code = await runInherit(plan.command, plan.mainRoot);
  if (code !== 0) { console.error('the worktree command failed (exit ' + code + '); no session was opened'); return 1; }
  let dir = plan.dir && existsSync(plan.dir) ? plan.dir : null;
  if (!dir) {
    const added = (await worktreePaths(plan.mainRoot)).filter((p) => !before.has(p));
    dir = added.length === 1 ? added[0] : null;
  }
  if (!dir) { console.error('the command succeeded but the new worktree could not be located; open it by hand'); return 1; }
  console.log('worktree  ' + dir);
  if (opts.noOpen) return 0;
  const r = await openTerminalTab(dir, [claudeBin(), '-n', plan.name]);
  console.log(r.ok ? 'opened    ' + r.detail : 'could not open Terminal: ' + r.detail);
  return r.ok ? 0 : 1;
}
