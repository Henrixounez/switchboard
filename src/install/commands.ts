import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../config.ts';
import { chooseBackend } from '../notify/backend.ts';
import { configDir, defaultSettingsPath, sbScriptPath, stateDir, watcherPidFile } from '../paths.ts';
import { readShown } from '../state/runtime.ts';
import { TerminalApp } from '../terminal/terminal-app.ts';
import { stripOurGlyph } from '../title.ts';
import { artifacts as registeredArtifacts, type Artifact } from './artifacts.ts';
import { defaultConfirm, runSetupChecklist } from './setup.ts';
import { ensureLauncher, launcherPath, launcherTarget, type LauncherResult } from './app.ts';
import {
  HOOK_SPECS, TEE_MARKER, TITLE_ENV, installHooksInFile, installedEvents, isOurs, planInstall, readInstallState,
  statuslineCandidates, statuslineTeeInFile, timestamp, uninstallHooksInFile, writeInstallState, type InstallOptions,
} from './settings.ts';

export { statuslineCandidates };

export interface CmdIO { log(s: string): void; err(s: string): void }
const consoleIO: CmdIO = { log: (s) => console.log(s), err: (s) => console.error(s) };

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

function readJsonFile(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  return text.trim() ? JSON.parse(text) : {};
}

/* ---------- install ---------- */

/** Pure text of "sb install --dry-run": what would change, nothing is written. */
export function describeInstall(settingsPath: string, before: Record<string, any>, o: InstallOptions, statusline: { path: string; hasTee: boolean } | null, now = new Date()): string[] {
  const plan = planInstall(before, o, readInstallState().settings[resolve(settingsPath)]);
  const same = JSON.stringify(before) === JSON.stringify(plan.after);
  const lines: string[] = ['sb install --dry-run: nothing is written'];
  lines.push('settings    ' + settingsPath + (same ? ' (already up to date)' : ' (backup first: ' + settingsPath + '.switchboard-backup-' + timestamp(now) + ')'));
  lines.push('hooks       ' + HOOK_SPECS.length + ' events, node ' + o.nodePath + ', script ' + o.scriptPath);
  const w = Math.max(...HOOK_SPECS.map((s) => s.event.length));
  for (const spec of HOOK_SPECS) {
    const h = (plan.after.hooks?.[spec.event] ?? []).flatMap((g: any) => g.hooks ?? []).find((x: any) => isOurs(x));
    lines.push(('  ' + spec.event.padEnd(w) + '  ' + (h?.async ? 'async' : 'sync' + (spec.matcher ? ' ' : '')) + (spec.matcher ? '  matcher ' + spec.matcher : '')).trimEnd());
  }
  const otherHandlers = Object.values<any>(before.hooks ?? {}).flatMap((gs: any) => (Array.isArray(gs) ? gs : []).flatMap((g: any) => (g?.hooks ?? []).filter((x: any) => !isOurs(x)))).length;
  lines.push('kept        ' + Object.keys(before).filter((k) => k !== 'hooks').length + ' other settings keys and ' + otherHandlers + ' existing hook handlers, verbatim');
  if (plan.env === 'added') lines.push('env         ' + TITLE_ENV + '=1 would be added to "env" (switchboard owns the tab title; uninstall removes it; --keep-claude-title opts out)');
  else if (plan.env === 'removed') lines.push('env         ' + TITLE_ENV + ' would be removed (--keep-claude-title: Claude writes the title again)');
  else lines.push('env         ' + (o.ownTitle ? TITLE_ENV + '=1 is already set' : 'untouched (--keep-claude-title)'));
  lines.push('launcher    ' + launcherPath() + ' (created or re-pinned to node ' + o.nodePath + ' by a real install; not with --settings)');
  lines.push('statusline  ' + (statusline ? statusline.path + (statusline.hasTee ? ': tee already there' : ': tee line would be added after input=$(cat) (backup first)') : 'not requested (--statusline <path> adds the tee)'));
  return lines;
}

/** What follows a real install: the setup checklist. Skipped under node --test unless a test injects its own (it would run real probes). */
export interface InstallDeps { setup?: (args: string[], io: CmdIO, offer: boolean) => Promise<unknown> }
const defaultInstallDeps: InstallDeps = { setup: (args, io, offer) => runSetupChecklist(args, io, undefined, offer) };

export async function runInstall(args: string[], io: CmdIO = consoleIO, depsIn: InstallDeps = {}): Promise<number> {
  const setup = depsIn.setup ?? (process.env.NODE_TEST_CONTEXT ? undefined : defaultInstallDeps.setup);
  const settings = flag(args, '--settings') ?? defaultSettingsPath();
  const statusline = flag(args, '--statusline');
  const opts: InstallOptions = { nodePath: process.execPath, scriptPath: sbScriptPath(), syncAll: args.includes('--sync-all'), ownTitle: !args.includes('--keep-claude-title') };
  try {
    if (args.includes('--dry-run')) {
      const hasTee = statusline && existsSync(statusline) ? readFileSync(statusline, 'utf8').includes(TEE_MARKER) : false;
      if (statusline && !existsSync(statusline)) throw new Error(statusline + ' does not exist');
      for (const l of describeInstall(settings, readJsonFile(settings), opts, statusline ? { path: statusline, hasTee } : null)) io.log(l);
      return 0;
    }
    const r = installHooksInFile(settings, opts);
    io.log(r.changed ? settings + ' updated' + (r.backup ? ' (backup: ' + r.backup + ')' : '') : settings + ' already up to date');
    if (r.env === 'added') io.log('added env ' + TITLE_ENV + '=1: switchboard sets the tab title (sb uninstall removes it)');
    if (r.env === 'removed') io.log('removed env ' + TITLE_ENV + ' that we had added: Claude writes the tab title again');
    if (statusline) {
      const t = statuslineTeeInFile(statusline, false);
      io.log(t.changed ? statusline + ' updated' + (t.backup ? ' (backup: ' + t.backup + ')' : '') : statusline + ' already up to date');
      const st = readInstallState();
      const key = resolve(statusline);
      if (!st.statuslines.includes(key)) writeInstallState({ ...st, statuslines: [...st.statuslines, key] });
    }
    if (!args.includes('--settings') && !args.includes('--no-launcher')) {
      // a rehearsal on another settings file (--settings) never touches the real launcher
      const l: LauncherResult = ensureLauncher(opts.nodePath, launcherTarget());
      io.log(l.action === 'foreign' ? l.path + ' exists and is not our launcher: left alone' : l.action === 'unchanged' ? l.path + ' already up to date' : l.path + ' ' + l.action + ' (execs ' + opts.nodePath + ')');
    }
    io.log('Hooks load on the next session start or when Claude Code re-reads settings; run "sb doctor" to check.');
    // a rehearsal on another settings file (--settings) shows the checklist but never offers to change SwiftBar
    if (setup) {
      io.log('');
      await setup(args, io, !args.includes('--settings'));
    }
    return 0;
  } catch (e) {
    io.err('sb install failed, nothing was overwritten: ' + (e as Error).message);
    return 1;
  }
}

/* ---------- uninstall ---------- */

/** A directory we may delete: never "/", the home directory or one of its parents, never the one holding this repo. */
export function safeToRemove(dir: string, home = homedir(), repoFile = sbScriptPath()): boolean {
  const d = resolve(dir);
  if (d === sep || d.split(sep).filter(Boolean).length < 2) return false;
  const h = resolve(home);
  if (d === h || h.startsWith(d + sep)) return false;
  if (resolve(repoFile).startsWith(d + sep)) return false;
  return true;
}

/** Modules under src/ that call registerArtifact: importing them fills the registry, whatever lot wrote them. */
export function artifactModules(srcDir = dirname(dirname(fileURLToPath(import.meta.url)))): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && e.name !== 'artifacts.ts' && e.name !== 'commands.ts' && /\bregisterArtifact\(/.test(readFileSync(p, 'utf8'))) out.push(p);
    }
  };
  try {
    walk(srcDir);
  } catch {
    /* no src dir: nothing registered */
  }
  return out;
}

async function defaultLoadArtifacts(): Promise<{ list: Artifact[]; problems: string[] }> {
  const problems: string[] = [];
  for (const f of artifactModules()) {
    try {
      await import(pathToFileURL(f).href);
    } catch (e) {
      problems.push(f + ': ' + (e as Error).message);
    }
  }
  return { list: registeredArtifacts(), problems };
}

export async function stopWatcher(): Promise<string> {
  let pid = 0;
  try {
    pid = Number(readFileSync(watcherPidFile(), 'utf8').trim());
  } catch {
    return 'no watcher was running';
  }
  if (!(pid > 0)) return 'no watcher was running';
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  const cmd = (ps.stdout ?? '').trim();
  if (!cmd) return 'watcher pid ' + pid + ' was already gone';
  if (!/\/bin\/sb\.ts['"]?\s+watch\b/.test(cmd)) return 'pid ' + pid + ' is not an "sb watch" any more: left alone';
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (spawnSync('ps', ['-p', String(pid)], { stdio: 'ignore' }).status !== 0) return 'stopped "sb watch" (pid ' + pid + ')';
  }
  return 'sent SIGTERM to "sb watch" (pid ' + pid + ') but it is still running';
}

const TINT_HELPER = /export (?:async )?function ((?:clear|reset|remove)\w*Tints?)\b/;

async function defaultResetTabs(): Promise<string[]> {
  const done: string[] = [];
  const adapter = new TerminalApp();
  const tabs = await adapter.listTabs();
  for (const t of tabs) {
    const plain = stripOurGlyph(t.title);
    if (plain !== t.title && (await adapter.setTitle(t.tty, plain))) done.push('title of ' + t.tty + ' reset to "' + plain + '"');
  }
  // tab tints: only if some module of this repo offers a helper to clear them
  const srcDir = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const sub of ['terminal', 'dash']) {
    let files: string[] = [];
    try {
      files = readdirSync(join(srcDir, sub)).filter((f) => f.endsWith('.ts'));
    } catch {
      continue;
    }
    for (const f of files) {
      const p = join(srcDir, sub, f);
      const m = TINT_HELPER.exec(readFileSync(p, 'utf8'));
      if (!m) continue;
      try {
        const mod = await import(pathToFileURL(p).href);
        await mod[m[1]](adapter);
        done.push('tab tints cleared (' + sub + '/' + f + ')');
      } catch (e) {
        done.push('tab tints: ' + sub + '/' + f + ' failed: ' + (e as Error).message);
      }
    }
  }
  return done;
}

async function defaultClearNotifications(): Promise<number> {
  const shown = readShown();
  const backend = chooseBackend('auto', loadConfig().notifications.icons !== false);
  let n = 0;
  for (const [group, e] of Object.entries(shown)) {
    try {
      await backend.remove(group, e?.pid);
      n++;
    } catch {
      /* gone already */
    }
  }
  return n;
}

export interface UninstallDeps {
  loadArtifacts: () => Promise<{ list: Artifact[]; problems: string[] }>;
  stopWatcher: () => Promise<string>;
  resetTabs: () => Promise<string[]>;
  clearNotifications: () => Promise<number>;
  confirm: (q: string) => Promise<boolean>;
  removeDir: (path: string) => void;
}

const defaultUninstallDeps: UninstallDeps = {
  loadArtifacts: defaultLoadArtifacts,
  stopWatcher,
  resetTabs: defaultResetTabs,
  clearNotifications: defaultClearNotifications,
  confirm: defaultConfirm,
  removeDir: (p) => rmSync(p, { recursive: true, force: true }),
};

function countEntries(dir: string): string {
  try {
    return readdirSync(dir).length + ' entries';
  } catch {
    return 'not there';
  }
}

export async function runUninstall(args: string[], io: CmdIO = consoleIO, depsIn: Partial<UninstallDeps> = {}): Promise<number> {
  const deps = { ...defaultUninstallDeps, ...depsIn };
  const settings = flag(args, '--settings') ?? defaultSettingsPath();
  const purge = args.includes('--purge');
  const dry = args.includes('--dry-run');
  const removed: string[] = [];
  const left: string[] = [];
  try {
    const before = readJsonFile(settings); // malformed settings stop us here, before anything is changed
    const events = installedEvents(before);
    const state = readInstallState();
    const entry = state.settings[resolve(settings)];
    const envOurs = !!entry?.envAdded && before.env?.[TITLE_ENV] === '1';
    // A --settings rehearsal must never touch the statusline script its settings point at (the user's real one):
    // only an explicit --statusline counts then. A test once stripped the real tee this way.
    const rehearsal = resolve(settings) !== resolve(defaultSettingsPath());
    const tees = rehearsal && !flag(args, '--statusline') ? [] : statuslineCandidates(before, flag(args, '--statusline'), state.statuslines);
    const art = purge ? await deps.loadArtifacts() : { list: [] as Artifact[], problems: [] as string[] };

    const plan: string[] = [];
    plan.push(events.length ? 'remove switchboard hooks (' + events.length + ' events) from ' + settings + ' (backup first)' : 'no switchboard hooks in ' + settings);
    if (envOurs) plan.push('remove env ' + TITLE_ENV + ' (we added it) from ' + settings);
    else if (before.env?.[TITLE_ENV] !== undefined) left.push('env ' + TITLE_ENV + ' in ' + settings + ' (not added by switchboard)');
    for (const t of tees) plan.push('remove the statusline tee from ' + t + ' (backup first)');
    if (purge) {
      plan.push('stop a running "sb watch"');
      plan.push('clear switchboard notifications on screen');
      plan.push('reset Terminal tab titles (and tints, if a helper exists) that switchboard set');
      for (const a of art.list) plan.push(a.describe);
      for (const p of art.problems) plan.push('(could not load an artifact module, its files stay: ' + p + ')');
      plan.push('delete the state dir ' + stateDir() + ' (' + countEntries(stateDir()) + ')');
      plan.push('delete the config dir ' + configDir() + ' (' + countEntries(configDir()) + ')');
    }
    io.log((dry ? 'sb uninstall' + (purge ? ' --purge' : '') + ' --dry-run: nothing is changed. It would:' : purge ? 'sb uninstall --purge will:' : 'sb uninstall will:'));
    for (const p of plan) io.log('  - ' + p);
    if (dry) return 0;
    if (purge && !args.includes('--yes')) {
      io.log('left alone: the repo (' + dirname(dirname(sbScriptPath())) + '), settings backups, node, terminal-notifier.');
      if (!(await deps.confirm('Proceed?'))) {
        io.err(process.stdin.isTTY ? 'not confirmed: nothing was changed' : 'not a terminal and no --yes: nothing was changed');
        return 1;
      }
    }

    // 1. hooks, env var, statusline tee: first, so nothing we start from here on is re-triggered by a hook
    const r = uninstallHooksInFile(settings);
    if (r.changed) removed.push('hooks' + (r.env ? ' and env ' + TITLE_ENV : '') + ' in ' + settings + (r.backup ? ' (backup: ' + r.backup + ')' : ''));
    else left.push(settings + ' had nothing of ours');
    for (const t of tees) {
      const x = statuslineTeeInFile(t, true);
      if (x.changed) removed.push('statusline tee in ' + t + (x.backup ? ' (backup: ' + x.backup + ')' : ''));
    }
    const st = readInstallState();
    const remaining = st.statuslines.filter((p) => !tees.includes(p));
    if (remaining.length !== st.statuslines.length) writeInstallState({ ...st, statuslines: remaining });

    if (purge) {
      removed.push(await deps.stopWatcher());
      const n = await deps.clearNotifications();
      if (n) removed.push(n + ' notification(s) on screen');
      for (const x of await deps.resetTabs()) removed.push(x);
      for (const a of art.list) {
        try {
          const res = await a.remove();
          (res.removed ? removed : left).push(a.id + ': ' + res.detail);
        } catch (e) {
          left.push(a.id + ' failed to remove: ' + (e as Error).message);
        }
      }
      for (const dir of [stateDir(), configDir()]) {
        if (!existsSync(dir)) left.push(dir + ' did not exist');
        else if (!safeToRemove(dir)) left.push(dir + ' (refused: not a directory switchboard may delete)');
        else {
          deps.removeDir(dir);
          removed.push('deleted ' + dir);
        }
      }
    } else {
      left.push('state dir ' + stateDir() + ' and config dir ' + configDir() + ' (sb uninstall --purge deletes them)');
    }
    left.push('the repo ' + dirname(dirname(sbScriptPath())) + ', node, terminal-notifier');
    io.log('removed:');
    for (const x of removed) io.log('  - ' + x);
    io.log('left:');
    for (const x of left) io.log('  - ' + x);
    return 0;
  } catch (e) {
    io.err('sb uninstall failed, nothing more was changed: ' + (e as Error).message);
    return 1;
  }
}
