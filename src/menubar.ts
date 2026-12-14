import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { registerArtifact } from './install/artifacts.ts';
import { configDir, sbScriptPath, stateDir } from './paths.ts';
import { readInstallState, writeInstallState, type SwiftbarState } from './install/settings.ts';
import { detailWithCi, displayTitle, formatAge, stateGlyph } from './render.ts';
import type { Session, SessionState } from './state/model.ts';
import { fmtTokens, fmtUsd, quotaText } from './dash/layout.ts';
import { Collector } from './dash/run.ts';
import type { SectionLine } from './gitlab/lot3.ts';
import { layoutItems, type DashRow } from './dash/view.ts';
import { slackConfig } from './config.ts';
import { dayKey, glyphFor, suggest } from './slack/packs.ts';
import { currentStatus, freshItems, readSlackState, rollFor } from './slack/state.ts';
import { celebrationFor } from './dash/celebrate.ts';
import { readStatusline } from './cost/statusline.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';

/**
 * SwiftBar plugin output ("sb menubar"). SwiftBar runs the plugin file on a schedule taken from its name (switchboard.5s.sh);
 * a line is "text | key=value ..." and "---" starts the dropdown. Rows run `node sb.ts focus <id>` with absolute paths, because
 * SwiftBar has no nvm PATH.
 */
export const PLUGIN_NAME = 'switchboard.5s.sh';

const URGENCY: SessionState[] = ['needs-you', 'failed', 'stuck', 'working', 'done', 'idle'];
/** [light, dark] hex, SwiftBar accepts "color=light,dark". */
const COLORS: Record<string, string> = {
  'needs-you': '#d70015,#ff453a',
  failed: '#d70015,#ff453a',
  stuck: '#c93400,#ff9f0a',
  working: '#0a60ff,#64a8ff',
  done: '#248a3d,#32d74b',
  idle: '#6e6e73,#98989d',
};

/** Text of a SwiftBar line must not hold the parameter separator or a newline. */
export function clean(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/\|/g, '¦').trim();
}

export interface MenubarOptions {
  node: string;
  sb: string;
  now?: number;
  warning?: string | null;
  quota?: string | null;
  /** GitLab module lines (gitlabSection); empty or absent = no GitLab item. */
  gitlab?: SectionLine[];
  /** The Slack status submenu (sb status): what is set now and today's first suggestions, numbered as `sb status <n>` numbers them. Absent = Slack is off. */
  slack?: { current: string | null; items: Array<{ n: number; glyph: string; text: string }> } | null;
  /** A merge request merged a moment ago: a party popper in front of the title. */
  celebrate?: boolean;
}

/** The "Slack status" item and its submenu: a click runs `sb status <n>` (the line's own duration), the last ones clear it or show others. */
function slackItem(o: MenubarOptions): string[] {
  const s = o.slack;
  if (!s) return [];
  const out = ['Slack status' + (s.current ? ' · ' + clean(s.current).slice(0, 40) : '') + ' | color=' + (s.current ? COLORS.done : COLORS.idle)];
  for (const it of s.items) out.push('--' + it.glyph + ' ' + clean(it.text).slice(0, 80) + ' | ' + params(o, ['status', String(it.n)]) + ' refresh=true');
  out.push('-----');
  out.push('--Show others | ' + params(o, ['status', 'more']) + ' refresh=true');
  if (s.current) out.push('--Clear status | ' + params(o, ['status', 'clear']) + ' refresh=true');
  return out;
}

const SECTION_COLORS: Record<string, string> = { ok: COLORS.done, bad: COLORS.failed, wait: COLORS.stuck };

/** The "GitLab" item and its submenu: SwiftBar nests a line that starts with "--" under the item above it. */
function gitlabItem(lines: SectionLine[]): string[] {
  const reviews = lines.filter((l) => l.text.startsWith('review:')).length;
  const red = lines.filter((l) => l.tone === 'bad').length;
  const label = 'GitLab' + (reviews ? ' · ' + reviews + (reviews === 1 ? ' review' : ' reviews') : '') + (red ? ' · ' + red + ' red' : '');
  const out = [label + ' | color=' + (red ? COLORS.failed : reviews ? COLORS.stuck : COLORS.idle)];
  for (const l of lines) {
    // a url with a space or pipe would split the parameters: no link rather than a broken line
    const href = l.url && /^https?:\/\/[^\s|]+$/.test(l.url) ? ' href=' + l.url : '';
    out.push('--' + clean(l.text).slice(0, 160) + ' | color=' + (l.dim ? COLORS.idle : SECTION_COLORS[l.tone ?? ''] ?? COLORS.idle) + href);
  }
  return out;
}

function params(o: MenubarOptions, args: string[], terminal = false): string {
  const p = ['bash=' + o.node, 'param1=' + o.sb, ...args.map((a, i) => 'param' + (i + 2) + '=' + a), 'terminal=' + terminal];
  return p.join(' ');
}

/** The title: counts of what needs attention, coloured by the most urgent state. */
export function menubarTitle(sessions: Session[]): { text: string; color: string } {
  const n = (st: SessionState) => sessions.filter((s) => s.state === st).length;
  const bits: string[] = [];
  if (n('needs-you')) bits.push('✋' + n('needs-you'));
  if (n('failed')) bits.push('❌' + n('failed'));
  if (n('stuck')) bits.push('⚠' + n('stuck'));
  if (n('working')) bits.push('●' + n('working'));
  if (n('done')) bits.push('✅' + n('done'));
  const top = URGENCY.find((st) => n(st) > 0) ?? 'idle';
  return { text: bits.length ? bits.join(' ') : '○', color: COLORS[top] };
}

/** Pure: the full plugin output for these rows. */
export function renderMenubar(rows: DashRow[], o: MenubarOptions): string {
  const sessions = rows.map((r) => r.s);
  const t = menubarTitle(sessions);
  const out: string[] = [(o.celebrate ? '🎉 ' : '') + t.text + ' | color=' + t.color];
  out.push('---');
  if (o.warning) out.push(clean(o.warning) + ' | color=#c93400,#ff9f0a');
  if (o.quota) out.push(clean(o.quota) + ' | color=#6e6e73,#98989d');
  if (o.warning || o.quota) out.push('---');
  if (rows.length === 0) out.push('no Claude Code sessions | color=#6e6e73,#98989d');
  let lastGroup = '';
  for (const r of rows) {
    const s = r.s;
    const group = s.state === 'needs-you' ? 'Needs you' : s.state === 'failed' ? 'Failed' : s.state === 'stuck' ? 'Stuck' : s.state === 'working' ? 'Working' : s.state === 'done' ? 'Done' : 'Idle';
    if (group !== lastGroup) {
      out.push(group + ' | disabled=true size=11');
      lastGroup = group;
    }
    const extra = [r.ctxLevel !== 'ok' && r.ctxTokens !== null ? fmtTokens(r.ctxTokens) + ' ctx' : null, r.costUsd !== null ? fmtUsd(r.costUsd) : null, r.ci ? null : r.pr?.label ?? null].filter(Boolean).join(' · ');
    const detail = detailWithCi(s, r.ci?.view.line);
    const line = s.number + ' ' + stateGlyph(s) + ' ' + displayTitle(s) + (detail ? ' — ' + detail : '') + '  ' + formatAge(s.ageMs) + (extra ? '  ' + extra : '');
    out.push(clean(line).slice(0, 120) + ' | ' + params(o, ['focus', s.id]) + ' refresh=true color=' + (COLORS[s.state] ?? COLORS.idle));
  }
  if (o.gitlab?.length) out.push('---', ...gitlabItem(o.gitlab));
  if (o.slack) out.push('---', ...slackItem(o));
  out.push('---');
  out.push('Open dashboard | ' + params(o, ['dash'], true));
  out.push('Next waiting session | ' + params(o, ['next']) + ' refresh=true');
  out.push('Refresh | refresh=true');
  return out.join('\n') + '\n';
}

/* ---------- install ---------- */

const SWIFTBAR_DOMAIN = 'com.ameba.SwiftBar';

/** Everything "sb menubar install" asks of the machine about SwiftBar, injectable so tests never reach a real defaults, pgrep or open. */
export interface SwiftBarEnv {
  /** SwiftBar's PluginDirectory preference, null when unset. */
  readPref(): Promise<string | null>;
  writePref(path: string): Promise<void>;
  deletePref(): Promise<void>;
  appInstalled(): boolean;
  isRunning(): Promise<boolean>;
  /** `open <args>` */
  open(args: string[]): Promise<void>;
}

function exec(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 4000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? '').trim() }));
  });
}

/** node --test sets NODE_TEST_CONTEXT: a test that reaches the real SwiftBar must fail, never write the user's preferences or open apps. */
function refuseUnderTest(what: string): void {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('refused under node --test: ' + what + ' (inject a SwiftBarEnv)');
}

export const defaultSwiftBarEnv: SwiftBarEnv = {
  async readPref() {
    const r = await exec('defaults', ['read', SWIFTBAR_DOMAIN, 'PluginDirectory']);
    return r.ok && r.stdout ? r.stdout : null;
  },
  async writePref(path) {
    refuseUnderTest('defaults write');
    const r = await exec('defaults', ['write', SWIFTBAR_DOMAIN, 'PluginDirectory', path]);
    if (!r.ok) throw new Error('defaults write ' + SWIFTBAR_DOMAIN + ' PluginDirectory failed');
  },
  async deletePref() {
    refuseUnderTest('defaults delete');
    const r = await exec('defaults', ['delete', SWIFTBAR_DOMAIN, 'PluginDirectory']);
    if (!r.ok) throw new Error('defaults delete ' + SWIFTBAR_DOMAIN + ' PluginDirectory failed');
  },
  appInstalled: () => ['/Applications/SwiftBar.app', join(homedir(), 'Applications', 'SwiftBar.app')].some((p) => existsSync(p)),
  async isRunning() {
    return (await exec('pgrep', ['-x', 'SwiftBar'])).ok;
  },
  async open(args) {
    refuseUnderTest('open');
    const r = await exec('open', args);
    if (!r.ok) throw new Error('open ' + args.join(' ') + ' failed');
  },
};

export function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/** The plugin script SwiftBar runs: absolute node and sb.ts baked in. Generated into the state dir, then symlinked. */
export function pluginScript(node: string, sb: string): string {
  const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  return '#!/bin/bash\n# switchboard menu bar plugin (generated by "sb menubar install"; safe to delete)\nexec ' + q(node) + ' --disable-warning=ExperimentalWarning ' + q(sb) + ' menubar\n';
}

export function pluginSourcePath(): string { return join(stateDir(), 'swiftbar', PLUGIN_NAME); }

export interface InstallResult { code: number; lines: string[] }

function recordSwiftbar(patch: SwiftbarState): void {
  const st = readInstallState();
  writeInstallState({ ...st, swiftbar: { ...st.swiftbar, ...patch } });
}

export const BREW_SWIFTBAR = 'brew install --cask swiftbar';

/**
 * "sb menubar install": link the plugin into SwiftBar's plugin folder, read from its own preference
 * (defaults read com.ameba.SwiftBar PluginDirectory). Only when that preference is UNSET do we create
 * <config dir>/swiftbar and write it, and we record both in install.json so "sb uninstall --purge" undoes exactly that.
 * An existing folder is never replaced. `dir` overrides the preference (tests, --dir) and touches no preference.
 */
export async function installMenubar(opts: { dir?: string | null; dryRun?: boolean; node?: string; sb?: string; env?: Partial<SwiftBarEnv> } = {}): Promise<InstallResult> {
  const node = opts.node ?? process.execPath;
  const sb = opts.sb ?? sbScriptPath();
  const env: SwiftBarEnv = { ...defaultSwiftBarEnv, ...opts.env };
  const lines: string[] = [];
  if (!opts.dir && !env.appInstalled()) return { code: 1, lines: ['SwiftBar is not installed, so nothing was changed. Install it with:', '  ' + BREW_SWIFTBAR, 'then run "sb menubar install" again.'] };
  let pref = opts.dir ?? (await env.readPref());
  const settingPref = !pref;
  if (settingPref) {
    const folder = join(configDir(), 'swiftbar');
    if (opts.dryRun) {
      return {
        code: 0,
        lines: [
          'dry run: SwiftBar has no plugin folder set; would create ' + folder + ' (if missing) and set it with: defaults write ' + SWIFTBAR_DOMAIN + ' PluginDirectory ' + folder,
          'dry run: would write ' + pluginSourcePath(),
          'dry run: would link ' + join(folder, PLUGIN_NAME) + ' -> ' + pluginSourcePath() + ', then ask SwiftBar to reload its plugins',
        ],
      };
    }
    const existed = existsSync(folder);
    mkdirSync(folder, { recursive: true });
    if (!existed) recordSwiftbar({ folderCreated: folder });
    try {
      await env.writePref(folder);
    } catch (e) {
      return { code: 1, lines: ['could not set SwiftBar\'s plugin folder: ' + (e as Error).message, 'Choose a Plugin Folder in SwiftBar yourself (menu bar icon > Preferences; in the file dialog press Cmd+Shift+G to type a hidden path such as ' + folder + '), then run "sb menubar install" again.'] };
    }
    recordSwiftbar({ prefSet: folder });
    pref = folder;
    lines.push('SwiftBar had no plugin folder: ' + (existed ? 'using ' : 'created and set ') + folder);
  }
  const dir = expandHome(pref!);
  const target = join(dir, PLUGIN_NAME);
  const src = pluginSourcePath();
  if (!existsSync(dir)) return { code: 1, lines: [...lines, 'plugin folder ' + dir + ' does not exist: create it or choose another in SwiftBar'] };
  let existing: 'none' | 'ours' | 'foreign' = 'none';
  try {
    const st = lstatSync(target);
    existing = st.isSymbolicLink() && readlinkSync(target) === src ? 'ours' : 'foreign';
  } catch {
    /* not there */
  }
  if (existing === 'foreign') return { code: 1, lines: [...lines, target + ' exists and is not ours: not touching it'] };
  if (opts.dryRun) return { code: 0, lines: ['dry run: would write ' + src, 'dry run: would link ' + target + ' -> ' + src] };
  mkdirSync(join(stateDir(), 'swiftbar'), { recursive: true });
  writeFileSync(src, pluginScript(node, sb));
  chmodSync(src, 0o755);
  if (existing === 'none') symlinkSync(src, target);
  lines.push((existing === 'ours' ? 'plugin already linked: ' : 'linked ') + target + ' -> ' + src);
  if (existing === 'none' || settingPref) {
    try {
      if (await env.isRunning()) {
        await env.open(['-g', 'swiftbar://refreshallplugins']);
        lines.push('asked SwiftBar to reload its plugins (if the menu bar item does not show up, quit and reopen SwiftBar).');
      } else {
        await env.open(['-g', '-a', 'SwiftBar']);
        lines.push('started SwiftBar; the plugin shows up within a few seconds (it refreshes every 5s: the number in the file name).');
      }
    } catch (e) {
      lines.push('could not ask SwiftBar to reload (' + (e as Error).message + '): open SwiftBar, or quit and reopen it.');
    }
  } else {
    lines.push('SwiftBar picks it up within a few seconds (refresh every 5s: the number in the file name).');
  }
  return { code: 0, lines };
}

/** For "sb setup": where SwiftBar's plugin folder points and whether our link is in it. */
export async function menubarLinkState(env: Partial<SwiftBarEnv> = {}): Promise<{ pref: string | null; linked: boolean; detail: string }> {
  const pref = await { ...defaultSwiftBarEnv, ...env }.readPref();
  if (!pref) return { pref: null, linked: false, detail: 'SwiftBar has no plugin folder set' };
  const target = join(expandHome(pref), PLUGIN_NAME);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() && readlinkSync(target) === pluginSourcePath()) return { pref, linked: true, detail: target };
    return { pref, linked: false, detail: target + ' exists and is not ours' };
  } catch {
    return { pref, linked: false, detail: 'not linked in ' + expandHome(pref) };
  }
}

/** Remove the plugin link, only when it points at our generated script. */
export async function uninstallMenubar(opts: { dir?: string | null; env?: Partial<SwiftBarEnv> } = {}): Promise<{ removed: boolean; detail: string }> {
  const pref = opts.dir ?? (await { ...defaultSwiftBarEnv, ...opts.env }.readPref());
  if (!pref) return { removed: false, detail: 'SwiftBar has no plugin folder set' };
  const target = join(expandHome(pref), PLUGIN_NAME);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() && readlinkSync(target) === pluginSourcePath()) {
      unlinkSync(target);
      return { removed: true, detail: 'removed ' + target };
    }
    return { removed: false, detail: target + ' is not ours: left alone' };
  } catch {
    return { removed: false, detail: 'no plugin at ' + target };
  }
}

/**
 * Undo what "sb menubar install" recorded in install.json, and only that: SwiftBar's PluginDirectory preference when it still holds the
 * folder we wrote, and the folder when we created it and it is empty (rmdir never takes a file with it).
 */
export async function removeSwiftbarSetup(opts: { env?: Partial<SwiftBarEnv> } = {}): Promise<{ removed: boolean; detail: string }> {
  const env: SwiftBarEnv = { ...defaultSwiftBarEnv, ...opts.env };
  const st = readInstallState();
  const rec = st.swiftbar;
  if (!rec?.prefSet && !rec?.folderCreated) return { removed: false, detail: 'switchboard did not set SwiftBar\'s plugin folder: left alone' };
  const done: string[] = [];
  const kept: string[] = [];
  if (rec.prefSet) {
    const cur = await env.readPref();
    if (cur && expandHome(cur) === rec.prefSet) {
      await env.deletePref();
      done.push('deleted SwiftBar\'s PluginDirectory preference (' + rec.prefSet + '; quit and reopen SwiftBar to drop it from memory)');
    } else if (cur) kept.push('SwiftBar\'s plugin folder is now ' + cur + ', not the one we set: left alone');
    else done.push('SwiftBar\'s PluginDirectory was already unset');
  }
  if (rec.folderCreated) {
    try {
      if (readdirSync(rec.folderCreated).length === 0) {
        rmdirSync(rec.folderCreated);
        done.push('removed the folder we created, ' + rec.folderCreated);
      } else kept.push(rec.folderCreated + ' is not empty: left alone');
    } catch {
      /* already gone */
    }
  }
  const { swiftbar: _gone, ...rest } = readInstallState();
  writeInstallState(rest);
  return { removed: done.length > 0, detail: [...done, ...kept].join('; ') || 'nothing left to undo' };
}

// "sb uninstall --purge" removes the link too, then the preference and folder we set. The generated script lives in the state dir, which purge handles.
// Order matters: the link is found through the preference, so the preference goes second.
registerArtifact({
  id: 'swiftbar-plugin',
  describe: 'SwiftBar plugin symlink (<SwiftBar plugin folder>/' + PLUGIN_NAME + ')',
  remove: () => uninstallMenubar(),
});
registerArtifact({
  id: 'swiftbar-pref',
  describe: 'SwiftBar plugin-folder preference and folder, only if "sb menubar install" set or created them (recorded in install.json)',
  remove: () => removeSwiftbarSetup(),
});

/** A merge or a production release in the last two minutes: the title gets a party popper. */
export function justMerged(inbox: ReadonlyArray<{ kind: string; at: number }>, now: number): boolean {
  return inbox.some((e) => celebrationFor(e.kind) === 'confetti' && now - e.at >= 0 && now - e.at < 120_000);
}

/** The Slack submenu's data, or null while slack.enabled is off. Reads one small file; no network. */
export function slackMenu(cfg: Parameters<typeof slackConfig>[0], now: number): MenubarOptions['slack'] {
  if (!slackConfig(cfg).enabled) return null;
  const st = readSlackState();
  const cur = currentStatus(st, now);
  return {
    current: cur ? glyphFor(cur.code) + ' ' + cur.text : null,
    items: suggest('mix', now, rollFor(st, dayKey(now)), freshItems(st, slackConfig(cfg).language), slackConfig(cfg).language).slice(0, 6).map((it, i) => ({ n: i + 1, glyph: it.glyph, text: it.text })),
  };
}

/* ---------- command ---------- */

/** `sb menubar`: print the plugin output. Reads the same sources as the dashboard, without transcripts (it runs every 5 seconds). */
export async function runMenubar(adapter: TerminalAdapter): Promise<number> {
  const col = new Collector();
  await col.refresh(adapter, { tint: false, writeList: false });
  const rows = layoutItems(col.rows, 'state', false)
    .flatMap((i) => (i.kind === 'row' ? [i.row] : []))
    .map((r) => (r.costUsd === null ? { ...r, costUsd: readStatusline(r.s.id)?.data.cost?.total_cost_usd ?? null } : r));
  const plain = (_code: string, s: string) => s;
  const q = quotaText(col.quota, plain);
  const now = Date.now();
  process.stdout.write(renderMenubar(rows, { node: process.execPath, sb: sbScriptPath(), warning: col.warning, quota: q ? 'Quota ' + q : null, gitlab: col.gitlab, slack: slackMenu(col.cfg, now), celebrate: justMerged(col.inbox, now) }));
  return 0;
}
