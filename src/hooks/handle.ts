import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autoTitle, mergeHookOutput, phasedTitle, readNameSource, sessionStartTitleOutput, wantsAutoTitle, type PhasePrefix } from '../autoname.ts';
import { consumePending, displayName, spawnAutoName, wantsAutoHaiku, wantsHaikuName, wantsLateName, type AutoNameJob } from '../rename.ts';
import { loadConfig, phaseConfigFor, type Config } from '../config.ts';
import { applyPhase, type PhaseDeps } from '../phase-hook.ts';
import { branchType } from '../phase.ts';
import { claudeSessionsDir, sbScriptPath } from '../paths.ts';
import { gitInfoSync, type GitInfo } from '../project/git.ts';
import { readGitFs } from '../project/gitfs.ts';
import { findClaudeProcess, pidAlive } from '../proc.ts';
import { applyEvent, effectiveState } from '../state/machine.ts';
import type { HookRecord } from '../state/model.ts';
import { readShown } from '../state/runtime.ts';
import { appendEvent, logError, readRecord, updateRecord } from '../state/store.ts';
import { titleSequence } from '../title.ts';
import { writeKick } from '../gitlab/cache.ts';
import { findBin } from '../project/forge.ts';
import { ensureWatcher } from '../notify/spawn-watcher.ts';
import { appendLinks, hookLinks } from '../gitlab/links.ts';

export interface HookDeps {
  now?: () => number;
  findClaude?: () => { pid: number; tty: string | null } | null;
  /** Start the detached notification run. Replaced in tests. */
  spawnNotify?: (sessionId: string, since: number) => void;
  env?: Record<string, string | undefined>;
  /** Replaced in tests: the config (autoName) and the git lookup behind the SessionStart auto-name. */
  config?: Pick<Config, 'autoName'> & Partial<Pick<Config, 'phases' | 'projects' | 'forge' | 'autoNameHaiku'>>;
  gitInfo?: (cwd: string) => (Pick<GitInfo, 'worktree' | 'branch'> & Partial<Pick<GitInfo, 'repoRoot' | 'mainRoot'>>) | null;
  /** Replaced in tests: where the phase classifier reads git and the forge cache. */
  phase?: Omit<PhaseDeps, 'config'>;
  /** A ship command (git push, glab mr create) was seen: wake the GitLab watcher. Replaced in tests. */
  onShip?: (now: number) => void;
  /** Start the detached Haiku auto-name (autoName "haiku"). Replaced in tests: the default never runs under node --test. */
  spawnAutoName?: (sessionId: string, job: AutoNameJob) => void;
}

function defaultSpawnNotify(sessionId: string, since: number): void {
  try {
    spawn(process.execPath, [sbScriptPath(), 'notify', sessionId, String(since)], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* no alert is better than a failing hook */
  }
}

/** The watcher polls GitLab: tell it a push happened (it polls at once and often for a few minutes) and start it if it is not running. */
function defaultOnShip(now: number): void {
  try {
    // same rule as gitlabEnabled, without loading the poller into every hook
    const g = loadConfig().gitlab;
    if (!(g?.enabled === true || (g?.enabled === 'auto' && findBin('glab')))) return;
    writeKick(now);
    ensureWatcher();
  } catch {
    /* the next dashboard or notification starts it */
  }
}

function procName(rec: HookRecord): string | null {
  if (!rec.pid) return null;
  try {
    const j = JSON.parse(readFileSync(join(claudeSessionsDir(), rec.pid + '.json'), 'utf8'));
    return j.sessionId === rec.sessionId && typeof j.name === 'string' && j.name ? j.name : null;
  } catch {
    return null;
  }
}

/** Did the effective state (what the user would see) change? Decides whether a notification run is worth spawning. */
export function effectiveChanged(prev: HookRecord | null, next: HookRecord): boolean {
  if (!prev) return true;
  const a = effectiveState(prev);
  const b = effectiveState(next);
  return a.state !== b.state || a.reason?.kind !== b.reason?.kind || a.reason?.detail !== b.reason?.detail || prev.since !== next.since;
}

/**
 * Handle one hook invocation. Returns the JSON to print on stdout, or null for silence.
 * Never throws: a hook must not disturb Claude Code.
 */
/** These events can only clear the needs-you prompt of their own tool, so from any other state nothing visible changes. */
const CLEARING_EVENTS = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);

export function handleHook(eventName: string, stdin: string, opts: { title: boolean; own?: boolean }, deps: HookDeps = {}): string | null {
  const env = deps.env ?? process.env;
  if (env.SWITCHBOARD_DISABLE === '1') return null;
  try {
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(stdin);
    } catch {
      return null;
    }
    if (!payload || typeof payload.session_id !== 'string') return null;
    const id: string = payload.session_id;
    const now = (deps.now ?? Date.now)();

    // The process lookup (ps) is the slow part and needs no record: do it first, so the record's
    // read-apply-write below is tight and runs under the session's lock (two hooks of one session can overlap).
    const peek = readRecord(id);
    const needProc = !peek?.pid || !pidAlive(peek.pid) || eventName === 'SessionStart';
    const found = needProc ? (deps.findClaude ?? findClaudeProcess)() : null;
    const box: { prev: HookRecord | null; rename: string | null; haiku: AutoNameJob | null } = { prev: null, rename: null, haiku: null };
    const next = updateRecord(id, (prev) => {
      box.prev = prev;
      const n = applyEvent(prev, { name: eventName, payload, now });
      if (found) {
        n.pid = found.pid;
        n.tty = found.tty;
      }
      // the lifecycle phase: files and caches only, nothing spawned (a due forge refresh starts detached)
      const ph = applyPhase(n, { name: eventName, payload, now }, { canRename: opts.title }, { ...deps.phase, config: deps.config });
      box.rename = ph.rename;
      let rec = ph.rec;
      if (eventName === 'UserPromptSubmit' && opts.title) {
        const cfg = deps.config ?? loadConfig();
        // a name chosen in the dashboard (or by Haiku) waits for this prompt: it replaces whatever the phase update would have renamed
        const pending = consumePending(rec, phaseConfigFor(cfg, null).enabled);
        if (pending) {
          rec = pending.rec;
          box.rename = pending.title;
        } else {
          const prompt = typeof payload.prompt === 'string' ? payload.prompt : null;
          const title = typeof payload.session_title === 'string' ? payload.session_title : null;
          if (prompt?.trim() && !prompt.trim().startsWith('/')) rec = { ...rec, promptCount: (rec.promptCount ?? 0) + 1 };
          const nameSource = readNameSource(rec.pid);
          // the late auto-name: the cwd moved since the name was read from git (EnterWorktree), and the session still has no name of its own
          let late: { title: string; base: string } | null = null;
          if (wantsLateName(cfg, { rec, title, nameSource })) {
            late = lateName(rec, cfg, deps);
            rec = { ...rec, nameCwd: rec.cwd };
            if (late && late.base !== rec.branchTitle) {
              rec = { ...rec, name: late.title, branchTitle: late.base };
              const emoji = rec.phaseEmoji && phaseConfigFor(cfg, null).enabled ? rec.phaseEmoji : null;
              if (emoji) rec.phaseData = { ...(rec.phaseData ?? { edits: false, sticky: null }), applied: emoji, override: null };
              box.rename = late.title;
            } else late = null;
          }
          if (!late && prompt !== null && cfg.autoName === 'haiku' && !rec.haikuTriedAt) {
            if (wantsHaikuName(cfg, { rec, title, nameSource, prompt })) {
              rec = { ...rec, haikuTriedAt: now };
              box.haiku = { prompt, branch: null };
            }
          } else if (!late && prompt !== null && wantsAutoHaiku(cfg, { rec, title, nameSource, prompt })) {
            rec = { ...rec, haikuTriedAt: now };
            box.haiku = { prompt, branch: null, rich: true };
          }
        }
      }
      return rec;
    }) as HookRecord;
    // one background call, never awaited: the name reaches Claude Code at the next prompt
    if (box.haiku) {
      try {
        box.haiku.branch = (deps.phase?.gitFs ?? readGitFs)(next.cwd)?.branch ?? null;
      } catch {
        /* the branch only sharpens the name */
      }
      (deps.spawnAutoName ?? spawnAutoName)(id, box.haiku);
    }
    const prev = box.prev;
    const phaseChanged = prev?.phase !== next.phase || prev?.phaseEmoji !== next.phaseEmoji;

    // before the cheap early return below: a second push while already shipping changes no phase but still needs the poll
    if (next.phaseData?.pushedAt === now && prev?.phaseData?.pushedAt !== now) (deps.onShip ?? (env.SWITCHBOARD_NO_SPAWN === '1' ? () => {} : defaultOnShip))(now);

    // the link ledger: an MR this Bash call created or pushed (its output, read only for git push / glab mr create). Code Mode's
    // inner calls and sub-agents' calls arrive here too, as Bash under the parent's session_id.
    if (eventName === 'PostToolUse') {
      const links = hookLinks(id, payload, now);
      if (links.length) {
        try { appendLinks(links); } catch (e) { logError('links', e); }
      }
    }

    // PostToolUse runs on every tool call and is synchronous once we own the tab title, so it must be cheap:
    // no event log, no notification run. Only the heartbeat that stuck detection reads (written above) is kept.
    if (opts.title && CLEARING_EVENTS.has(eventName) && prev && prev.state !== 'needs-you' && !needProc && !readShown()[id] && !phaseChanged) return null;

    appendEvent({ t: now, session: next.sessionId, event: eventName, state: next.state, reason: next.reason?.kind ?? null, cwd: next.cwd });

    if (effectiveChanged(prev, next) || readShown()[next.sessionId]) {
      (deps.spawnNotify ?? (env.SWITCHBOARD_NO_SPAWN === '1' ? () => {} : defaultSpawnNotify))(next.sessionId, next.since);
    }

    if (opts.title) {
      const named = eventName === 'SessionStart' ? autoName(payload, next, deps) : null;
      // remember what the branch name was: it tells an automatic name from one the user typed, when the Haiku auto-name decides
      // and the cwd it was read from: the late auto-name looks at git again only when the cwd moves off it
      if (eventName === 'SessionStart') updateRecord(id, (r) => (r ? { ...r, nameCwd: r.cwd, ...(named ? { branchTitle: named.base } : {}) } : null));
      const renamed = box.rename ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', sessionTitle: box.rename } }) : null;
      const seq = titleSequence(next, displayName(next) ?? procName(next) ?? named?.title ?? (next.cwd.split('/').pop() || 'claude'), !!opts.own);
      return mergeHookOutput(seq ? JSON.stringify({ terminalSequence: seq }) : null, named?.output ?? renamed);
    }
    return null;
  } catch (err) {
    logError('hook ' + eventName, err);
    return null;
  }
}

/** UserPromptSubmit, once the cwd moved: the name the session's current worktree or branch gives (phase prefix as at SessionStart), and the bare name. null on a trunk. */
function lateName(rec: HookRecord, cfg: Pick<Config, 'autoName'> & Partial<Pick<Config, 'phases' | 'projects' | 'forge'>>, deps: HookDeps): { title: string; base: string } | null {
  const git = (deps.gitInfo ?? readGitFs)(rec.cwd);
  const base = autoTitle(git);
  if (!base) return null;
  const pc = phaseConfigFor(cfg, git?.repoRoot && git.mainRoot ? { repoRoot: git.repoRoot, mainRoot: git.mainRoot } : null);
  const phase: PhasePrefix | null = pc.enabled && rec.phaseEmoji ? { emoji: rec.phaseEmoji, label: branchType(pc, git?.branch ?? null)?.label ?? null } : null;
  return { title: phasedTitle(base, phase), base };
}

/** SessionStart only: the sessionTitle an unnamed session gets from its worktree or branch (and that title, for the tab). */
function autoName(payload: Record<string, any>, rec: HookRecord, deps: HookDeps): { title: string; output: string; base: string } | null {
  if (rec.nameBy === 'user') return null; // chosen in the dashboard: never overwritten
  const cfg = deps.config ?? loadConfig();
  const nameSource = readNameSource(rec.pid);
  if (!wantsAutoTitle(payload, cfg, nameSource)) return null;
  const git = (deps.gitInfo ?? gitInfoSync)(rec.cwd);
  const pc = phaseConfigFor(cfg, git?.repoRoot && git.mainRoot ? { repoRoot: git.repoRoot, mainRoot: git.mainRoot } : null);
  const phase: PhasePrefix | null = pc.enabled && rec.phaseEmoji ? { emoji: rec.phaseEmoji, label: branchType(pc, git?.branch ?? null)?.label ?? null } : null;
  const output = sessionStartTitleOutput(payload, git, cfg, nameSource, phase);
  const base = autoTitle(git);
  return output && base ? { title: phasedTitle(base, phase), output, base } : null;
}

/** Read all of stdin with a safety timeout (a hook without input must not hang). */
export function readStdin(timeoutMs = 2000): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    const done = () => resolve(buf);
    const t = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (buf += d));
    process.stdin.on('end', () => { clearTimeout(t); done(); });
    process.stdin.on('error', () => { clearTimeout(t); done(); });
  });
}
