import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { stateDir } from '../paths.ts';

export interface HookSpec {
  event: string;
  matcher?: string;
  /** Sync hooks may return terminalSequence (tab title); async ones never delay Claude. */
  sync: boolean;
  /** Changes the visible state (or must set the initial title): synchronous once switchboard owns the tab title. */
  title?: boolean;
}

/**
 * Which hooks we register. Always synchronous: the events that raise needs-you / done / failed.
 * `title` ones turn synchronous too when switchboard owns the tab title (the default: Claude's own title is switched off,
 * so every event that changes what the tab shows must set it itself).
 */
export const HOOK_SPECS: HookSpec[] = [
  { event: 'SessionStart', sync: false, title: true },
  { event: 'UserPromptSubmit', sync: false, title: true },
  { event: 'PreToolUse', matcher: 'AskUserQuestion|ExitPlanMode', sync: true },
  { event: 'PostToolUse', sync: false, title: true },
  { event: 'PostToolUseFailure', sync: false, title: true },
  { event: 'PermissionRequest', sync: true },
  { event: 'PermissionDenied', sync: false, title: true },
  { event: 'Notification', sync: true },
  { event: 'Stop', sync: true },
  { event: 'StopFailure', sync: true },
  { event: 'SubagentStart', sync: false },
  { event: 'SubagentStop', sync: false },
  { event: 'PreCompact', sync: false },
  { event: 'SessionEnd', sync: false },
];

type Json = Record<string, any>;

export interface InstallOptions {
  /** Absolute path of the node binary (nvm's PATH is not available to hooks). */
  nodePath: string;
  /** Absolute path of bin/sb.ts. */
  scriptPath: string;
  /** Make every hook synchronous so each can set the title (use with CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1). */
  syncAll?: boolean;
  /**
   * Switchboard owns the tab title: the hooks that change the visible state are synchronous and always set "<glyph> <name>",
   * and the settings file gets env CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 so Claude does not overwrite it. `sb install` turns this on
   * unless --keep-claude-title.
   */
  ownTitle?: boolean;
}

/** A handler is ours when it runs "<something>/bin/sb.ts hook <Event>", in exec form or as a shell string. */
export function isOurs(handler: Json): boolean {
  if (!handler || typeof handler !== 'object') return false;
  if (Array.isArray(handler.args)) return typeof handler.args[0] === 'string' && handler.args[0].endsWith('/bin/sb.ts') && handler.args[1] === 'hook';
  return typeof handler.command === 'string' && /\/bin\/sb\.ts['"]? hook \w+/.test(handler.command);
}

function handlerFor(spec: HookSpec, o: InstallOptions): Json {
  const sync = spec.sync || !!o.syncAll || (!!o.ownTitle && !!spec.title);
  const args = [o.scriptPath, 'hook', spec.event];
  if (sync) args.push('--title');
  if (sync && o.ownTitle) args.push('--own');
  const h: Json = { type: 'command', command: o.nodePath, args };
  if (sync) h.timeout = 5;
  else h.async = true;
  return h;
}

function stripOurs(settings: Json): Json {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return settings;
  const nextHooks: Json = {};
  for (const [event, groups] of Object.entries<any>(hooks)) {
    if (!Array.isArray(groups)) { nextHooks[event] = groups; continue; }
    const kept: any[] = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const rest = g.hooks.filter((h: Json) => !isOurs(h));
      if (rest.length === g.hooks.length) kept.push(g);
      else if (rest.length > 0) kept.push({ ...g, hooks: rest });
    }
    if (kept.length > 0) nextHooks[event] = kept;
  }
  const out: Json = { ...settings };
  if (Object.keys(nextHooks).length > 0) out.hooks = nextHooks;
  else delete out.hooks;
  return out;
}

/** Pure: returns new settings with our hooks added (replacing any earlier copy). Every other key and hook is untouched. */
export function addHooks(settings: Json, o: InstallOptions): Json {
  const base = stripOurs(settings);
  const hooks: Json = { ...(base.hooks ?? {}) };
  for (const spec of HOOK_SPECS) {
    const group: Json = {};
    if (spec.matcher) group.matcher = spec.matcher;
    group.hooks = [handlerFor(spec, o)];
    hooks[spec.event] = [...(Array.isArray(hooks[spec.event]) ? hooks[spec.event] : []), group];
  }
  return { ...base, hooks };
}

/** Pure: removes only our handlers (and groups left empty). */
export function removeHooks(settings: Json): Json {
  return stripOurs(settings);
}

export function installedEvents(settings: Json): string[] {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const out: string[] = [];
  for (const [event, groups] of Object.entries<any>(hooks)) {
    if (Array.isArray(groups) && groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h: Json) => isOurs(h)))) out.push(event);
  }
  return out;
}

export function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
}

export function backupFile(path: string, now = new Date()): string | null {
  if (!existsSync(path)) return null;
  const stem = path + '.switchboard-backup-' + timestamp(now);
  let dest = stem;
  for (let n = 1; existsSync(dest); n++) dest = stem + '-' + n; // never overwrite an earlier backup
  copyFileSync(path, dest);
  return dest;
}

export interface FileResult { changed: boolean; backup: string | null; env?: 'added' | 'removed' | null }

function readSettings(path: string): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  const j = JSON.parse(text); // a malformed settings.json must stop us, never be overwritten
  if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error(path + ' is not a JSON object');
  return j;
}

function writeSettings(path: string, s: Json): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(s, null, 2) + '\n');
}

/* ---------- tab title ownership: the env var and what we remember about it ---------- */

export const TITLE_ENV = 'CLAUDE_CODE_DISABLE_TERMINAL_TITLE';

/** What we added, per settings file, so uninstall removes only that. Lives in the state dir. */
/** What "sb menubar install" did to SwiftBar's own setup: "sb uninstall --purge" undoes only what is recorded here. */
export interface SwiftbarState {
  /** The plugin folder we wrote into SwiftBar's PluginDirectory preference (it was unset). */
  prefSet?: string;
  /** A plugin folder we created (it did not exist). */
  folderCreated?: string;
}

export interface InstallState {
  settings: Record<string, { ownTitle: boolean; envAdded: boolean; envPrevious?: string }>;
  statuslines: string[];
  swiftbar?: SwiftbarState;
}

export function installStateFile(): string {
  return join(stateDir(), 'install.json');
}

export function readInstallState(): InstallState {
  try {
    const j = JSON.parse(readFileSync(installStateFile(), 'utf8'));
    const sb = j?.swiftbar && typeof j.swiftbar === 'object' ? j.swiftbar : null;
    const swiftbar: SwiftbarState = {};
    if (typeof sb?.prefSet === 'string') swiftbar.prefSet = sb.prefSet;
    if (typeof sb?.folderCreated === 'string') swiftbar.folderCreated = sb.folderCreated;
    return {
      settings: j && typeof j.settings === 'object' && j.settings ? j.settings : {},
      statuslines: Array.isArray(j?.statuslines) ? j.statuslines.filter((x: unknown) => typeof x === 'string') : [],
      ...(swiftbar.prefSet || swiftbar.folderCreated ? { swiftbar } : {}),
    };
  } catch {
    return { settings: {}, statuslines: [] };
  }
}

export function writeInstallState(st: InstallState): void {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(installStateFile(), JSON.stringify(st, null, 2) + '\n');
}

/** True when any settings file we installed into hands the tab title to switchboard. */
export function titleOwned(): boolean {
  return Object.values(readInstallState().settings).some((e) => e?.ownTitle);
}

/** Pure: sets env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE="1", keeping every other env key. `previous` is a different value the user had there. */
export function withTitleEnv(settings: Json): { settings: Json; added: boolean; previous?: string } {
  const env: Json = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env) ? settings.env : {};
  if (env[TITLE_ENV] === '1') return { settings, added: false };
  const previous = TITLE_ENV in env ? String(env[TITLE_ENV]) : undefined;
  return { settings: { ...settings, env: { ...env, [TITLE_ENV]: '1' } }, added: true, previous };
}

/** Pure: removes env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE (restoring `previous` when given) and an env object left empty. */
export function withoutTitleEnv(settings: Json, previous?: string): Json {
  const env = settings.env;
  if (!env || typeof env !== 'object' || Array.isArray(env) || !(TITLE_ENV in env)) return settings;
  const nextEnv: Json = { ...env };
  if (previous !== undefined) nextEnv[TITLE_ENV] = previous;
  else delete nextEnv[TITLE_ENV];
  const out: Json = { ...settings };
  if (Object.keys(nextEnv).length > 0) out.env = nextEnv;
  else delete out.env;
  return out;
}

/** Pure plan shared by install and its dry run: the settings after install, and what happens to the env var. */
export function planInstall(before: Json, o: InstallOptions, entry: InstallState['settings'][string] | undefined): { after: Json; env: 'added' | 'removed' | null; next: { ownTitle: boolean; envAdded: boolean; envPrevious?: string } } {
  let after = addHooks(before, o);
  let envAdded = entry?.envAdded ?? false;
  let envPrevious = entry?.envPrevious;
  let env: 'added' | 'removed' | null = null;
  if (o.ownTitle) {
    const r = withTitleEnv(after);
    if (r.added) {
      after = r.settings;
      env = 'added';
      envAdded = true;
      envPrevious = r.previous;
    }
  } else if (envAdded) {
    after = withoutTitleEnv(after, envPrevious);
    env = 'removed';
    envAdded = false;
    envPrevious = undefined;
  }
  return { after, env, next: { ownTitle: !!o.ownTitle, envAdded, ...(envPrevious !== undefined ? { envPrevious } : {}) } };
}

export function installHooksInFile(path: string, o: InstallOptions, now = new Date()): FileResult {
  const before = readSettings(path);
  const state = readInstallState();
  const key = resolve(path);
  const plan = planInstall(before, o, state.settings[key]);
  const same = JSON.stringify(before) === JSON.stringify(plan.after);
  let backup: string | null = null;
  if (!same) {
    backup = backupFile(path, now);
    writeSettings(path, plan.after);
  }
  const prev = state.settings[key];
  if (!prev || JSON.stringify(prev) !== JSON.stringify(plan.next)) {
    state.settings[key] = plan.next;
    try {
      writeInstallState(state);
    } catch (e) {
      throw new Error('settings were updated but ' + installStateFile() + ' could not be written (' + (e as Error).message + '): "sb uninstall" would leave ' + TITLE_ENV + ' in place');
    }
  }
  return { changed: !same, backup, env: plan.env };
}

export function uninstallHooksInFile(path: string, now = new Date()): FileResult {
  if (!existsSync(path)) return { changed: false, backup: null };
  const before = readSettings(path);
  const state = readInstallState();
  const key = resolve(path);
  const entry = state.settings[key];
  let after = removeHooks(before);
  let env: 'removed' | null = null;
  // only what we added, and only while it still holds our value
  if (entry?.envAdded && (after.env as Json | undefined)?.[TITLE_ENV] === '1') {
    after = withoutTitleEnv(after, entry.envPrevious);
    env = 'removed';
  }
  const same = JSON.stringify(before) === JSON.stringify(after);
  let backup: string | null = null;
  if (!same) {
    backup = backupFile(path, now);
    writeSettings(path, after);
  }
  if (entry) {
    delete state.settings[key];
    try {
      writeInstallState(state);
    } catch {
      /* the settings file is already clean; a stale marker is harmless */
    }
  }
  return { changed: !same, backup, env };
}

/* ---------- statusline tee (opt-in) ---------- */

export const TEE_MARKER = '# switchboard-tee';
const TEE_LINE =
  'sb_sid=$(printf \'%s\' "$input" | jq -r \'.session_id // empty\' 2>/dev/null); ' +
  '[ -n "$sb_sid" ] && { sb_dir="${SWITCHBOARD_STATE_DIR:-$HOME/.local/state/switchboard}/statusline"; mkdir -p "$sb_dir" && ' +
  'printf \'%s\' "$input" > "$sb_dir/$sb_sid.json.tmp" && mv "$sb_dir/$sb_sid.json.tmp" "$sb_dir/$sb_sid.json"; } 2>/dev/null ' + TEE_MARKER;

/** Pure: insert the tee line right after the script's `input=$(cat)`. Throws when that line is not found. */
export function addStatuslineTee(script: string): string {
  if (script.includes(TEE_MARKER)) return script;
  const lines = script.split('\n');
  const i = lines.findIndex((l) => /^\s*input=\$\(cat\)\s*$/.test(l));
  if (i < 0) throw new Error('no "input=$(cat)" line found: add the tee by hand (see README)');
  lines.splice(i + 1, 0, TEE_LINE);
  return lines.join('\n');
}

export function removeStatuslineTee(script: string): string {
  return script.split('\n').filter((l) => !l.includes(TEE_MARKER)).join('\n');
}

/** Under node --test, any write outside the temp dirs is a test reaching the user's real files: refuse loudly. */
export function assertTestSafePath(path: string): void {
  if (!process.env.NODE_TEST_CONTEXT) return;
  const p = realOf(resolve(path));
  const roots = [tmpdir(), '/tmp', '/var/folders'].map((r) => realOf(resolve(r)));
  if (!roots.some((r) => p === r || p.startsWith(r + sep))) throw new Error('test tried to write a real file: ' + p);
}

/** The path with symlinks resolved (macOS: /var is /private/var), through the nearest ancestor that exists. */
function realOf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const up = dirname(p);
    return up === p ? p : join(realOf(up), basename(p));
  }
}

export function statuslineTeeInFile(path: string, remove: boolean, now = new Date()): FileResult {
  assertTestSafePath(path);
  const before = readFileSync(path, 'utf8');
  const after = remove ? removeStatuslineTee(before) : addStatuslineTee(before);
  if (before === after) return { changed: false, backup: null };
  const backup = backupFile(path, now);
  writeFileSync(path, after);
  return { changed: true, backup };
}

/** Script paths named by the settings' statusLine.command (absolute, ~/ and $HOME/ expanded), whether or not they hold our tee. */
export function statuslineScripts(settings: Record<string, any>): string[] {
  const cmd = settings?.statusLine?.command;
  if (typeof cmd !== 'string') return [];
  const out: string[] = [];
  for (const tok of cmd.split(/\s+/)) {
    const p = tok.replace(/^['"]|['"]$/g, '').replace(/^~(?=\/)/, homedir()).replace(/^\$HOME(?=\/)/, homedir());
    if (p.startsWith('/') && /\.(sh|bash|zsh)$/.test(p)) out.push(p);
  }
  return out;
}

/** Statusline scripts the tee may live in: the one asked for, else what install recorded and what settings point at. */
export function statuslineCandidates(settings: Record<string, any>, asked: string | null, recorded: string[]): string[] {
  if (asked) return [resolve(asked)];
  const out = new Set([...recorded, ...statuslineScripts(settings)]);
  return [...out].filter((p) => existsSync(p) && readFileSync(p, 'utf8').includes(TEE_MARKER));
}
