import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Config, ProjectConfig } from '../config.ts';
import { transcriptPathGuess } from '../paths.ts';
import { findBin } from './forge.ts';
import type { ProjectInfo, QuickAction } from './types.ts';

/**
 * argv of the editor: config (project, then global), else agy, else code.
 * agy is a fish function around the `agy-ide` binary, so either name counts.
 */
export function resolveEditor(cfg: Pick<Config, 'editor'>, project: ProjectConfig | null, which: (n: string) => string | null = (n) => findBin(n, ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.antigravity-ide', 'antigravity-ide', 'bin')])): string[] | null {
  const configured = project?.editor ?? cfg.editor;
  if (configured && configured.length > 0) return configured;
  for (const name of ['agy', 'agy-ide', 'code']) {
    const p = which(name);
    if (p) return [p];
  }
  return null;
}

/** Claude Code's per-session scratchpad, when it exists on disk. */
export function scratchpadPath(cwd: string, sessionId: string, uid: number | undefined = process.getuid?.(), exists: (p: string) => boolean = existsSync): string | null {
  if (uid === undefined) return null;
  const slug = transcriptPathGuess(cwd, sessionId).split('/').slice(-2)[0];
  for (const base of ['/private/tmp', '/tmp']) {
    const p = join(base, 'claude-' + uid, slug, sessionId, 'scratchpad');
    if (exists(p)) return p;
  }
  return null;
}

export interface ActionInput {
  sessionId: string;
  cwd: string;
  repoRoot: string | null;
  review: ProjectInfo['review'];
  editor: string[] | null;
  scratchpad: string | null;
}

/** Pure: every quick action that applies, as argv (no shell). */
export function buildActions(i: ActionInput): QuickAction[] {
  const dir = i.repoRoot ?? i.cwd;
  const out: QuickAction[] = [];
  if (i.editor) out.push({ key: 'editor', label: 'open in editor', command: [...i.editor, dir] });
  if (i.review?.url) out.push({ key: 'mr', label: 'open ' + (i.review.kind === 'mr' ? '!' : '#') + i.review.number, command: ['open', i.review.url] });
  out.push({ key: 'copy', label: 'copy path', command: ['pbcopy'], stdin: i.cwd });
  if (i.scratchpad) out.push({ key: 'scratchpad', label: 'copy scratchpad path', command: ['pbcopy'], stdin: i.scratchpad });
  out.push({ key: 'reveal', label: 'reveal in Finder', command: ['open', '-R', dir] });
  return out;
}

/** Match "mr", "scratch"... by exact key then unique prefix. */
export function pickAction(actions: QuickAction[], ref: string): QuickAction | null {
  const exact = actions.find((a) => a.key === ref);
  if (exact) return exact;
  const pref = actions.filter((a) => a.key.startsWith(ref));
  return pref.length === 1 ? pref[0] : null;
}

export function runAction(a: QuickAction): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    try {
      // detached = its own session: pbcopy / open never become the tab's foreground process (Terminal.app titles the tab after it)
      const child = spawn(a.command[0], a.command.slice(1), { stdio: [a.stdin !== undefined ? 'pipe' : 'ignore', 'ignore', 'pipe'], detached: true });
      let err = '';
      child.stderr?.on('data', (d) => (err += d));
      child.on('error', (e) => resolve({ ok: false, detail: e.message }));
      child.on('close', (code) => resolve({ ok: code === 0, detail: code === 0 ? a.label : err.trim().slice(0, 160) || 'exit ' + code }));
      if (a.stdin !== undefined) child.stdin?.end(a.stdin);
    } catch (e) {
      resolve({ ok: false, detail: (e as Error).message });
    }
  });
}
