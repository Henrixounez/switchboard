import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { loadConfig, updateConfig } from '../config.ts';
import { describeUpdate, readUpdateState } from '../update/state.ts';
import { findAlerter, findTerminalNotifier, notifierBin } from '../notify/backend.ts';
import { findBrandedNotifier, isBrandedBin, NOTIFIER_BUNDLE_ID, NOTIFIER_DISPLAY_NAME } from '../notify/branded.ts';
import { probeSmartQuiet, smartQuietWhy, type SmartQuietProbe } from '../notify/smart-quiet.ts';
import { alertsAdvice, notifyFix, parseDiagnose, writeNotifyHealth, type Diagnose } from '../notify/health.ts';
import { dirname } from 'node:path';
import { defaultSettingsPath, sbScriptPath, stateDir } from '../paths.ts';
import { probeAccessibility, probeAutomation } from '../terminal/terminal-app.ts';
import { bakedNodePaths, isOurLauncher, launcherNode, launcherPath } from './app.ts';
import { HOOK_SPECS, installedEvents, isOurs, TITLE_ENV } from './settings.ts';

export interface Check { name: string; level: 'ok' | 'warn' | 'fail'; detail: string }

function run(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Node must strip types by default (22.18+ / 24+) because there is no build step. */
export function nodeSupportsStripping(version: string): boolean {
  const m = version.replace(/^v/, '').split('.').map(Number);
  return m[0] > 24 || m[0] === 24 || (m[0] === 22 && (m[1] ?? 0) >= 18);
}

export function hooksCheck(settings: any): Check {
  const have = installedEvents(settings);
  const want = HOOK_SPECS.map((s) => s.event);
  const missing = want.filter((e) => !have.includes(e));
  if (have.length === 0) return { name: 'hooks installed', level: 'fail', detail: 'none: run "sb install"' };
  if (missing.length) return { name: 'hooks installed', level: 'warn', detail: 'missing ' + missing.join(', ') + ': run "sb install"' };
  return { name: 'hooks installed', level: 'ok', detail: have.length + ' events' };
}

export interface NotifyTestDeps {
  bin?: string | null;
  /** Start the branded app the way Finder does (`open -n -a`). */
  launch?: (app: string, args: string[]) => void;
  diagnose?: (bin: string) => Diagnose | null;
  sleep?: (ms: number) => void;
  /** How long to wait for the user to answer macOS's permission prompt. */
  waitMs?: number;
}

const sleepSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** "not requested yet" / "not determined": macOS has not been asked, or the prompt is still on screen. */
const undecided = (d: Diagnose | null): boolean => !d || d.authorization === null || /not\s*(requested|determined)/i.test(d.authorization);

/**
 * The branded copy must be started through LaunchServices: run as a child of a shell or a hook, macOS refuses its permission request
 * ("Notifications are not allowed for this application", no prompt, the app never shows in System Settings > Notifications).
 * `open` returns before the app posts, so the answer is read back from `-diagnose`, giving the prompt time to be clicked.
 */
export function brandedNotifyTest(bin: string, deps: NotifyTestDeps = {}): Check {
  const name = 'notification test';
  const fix = notifyFix(NOTIFIER_DISPLAY_NAME, NOTIFIER_BUNDLE_ID, true);
  const app = dirname(dirname(dirname(bin)));
  const launch = deps.launch ?? ((a, args) => void execFileSync('open', ['-n', '-a', a, '--args', ...args], { stdio: 'ignore', timeout: 8000 }));
  const diagnose = deps.diagnose ?? runDiagnose;
  const sleep = deps.sleep ?? sleepSync;
  try {
    launch(app, ['-title', 'switchboard', '-message', 'notification test', '-group', 'switchboard-doctor']);
  } catch (e) {
    return { name, level: 'fail', detail: 'could not start ' + app + ' through macOS (open): ' + (e as Error).message };
  }
  const deadline = (deps.waitMs ?? 30_000);
  let waited = 0;
  let d = diagnose(bin);
  // a decided answer is read after a short settle; an undecided one waits for the prompt to be answered
  while (!d?.authorized && waited < (undecided(d) ? deadline : 3000)) {
    sleep(1000);
    waited += 1000;
    d = diagnose(bin);
  }
  if (d?.authorized) {
    writeNotifyHealth({ ok: true, backend: 'terminal-notifier' });
    return { name, level: 'ok', detail: NOTIFIER_DISPLAY_NAME + ' accepted it (' + (d.alertStyle ?? 'style unknown') + ')' };
  }
  if (undecided(d)) return { name, level: 'fail', detail: 'macOS has not been answered yet for ' + NOTIFIER_DISPLAY_NAME + ': click Allow on its prompt, then run this again' };
  writeNotifyHealth({ ok: false, backend: 'terminal-notifier', reason: 'blocked by macOS (' + NOTIFIER_DISPLAY_NAME + ' ' + (d?.authorization ?? 'not authorized') + ')' });
  return { name, level: 'fail', detail: 'notifications are off for ' + NOTIFIER_DISPLAY_NAME + ': ' + fix };
}

/** Post one real (visible) notification through terminal-notifier, report whether the OS accepted it, and record the health. */
export function notifyTest(deps: NotifyTestDeps = {}): Check {
  const bin = deps.bin !== undefined ? deps.bin : notifierBin(loadConfig().notifications.icons !== false);
  if (!bin) return { name: 'notification test', level: 'warn', detail: 'no terminal-notifier: osascript banners cannot be verified from here' };
  if (isBrandedBin(bin)) return brandedNotifyTest(bin, deps);
  const who = 'terminal-notifier';
  const fix = notifyFix();
  try {
    execFileSync(bin, ['-title', 'switchboard', '-message', 'notification test', '-group', 'switchboard-doctor'], { stdio: 'ignore', timeout: 8000 });
    execFileSync(bin, ['-remove', 'switchboard-doctor'], { stdio: 'ignore', timeout: 8000 });
    writeNotifyHealth({ ok: true, backend: 'terminal-notifier' });
    return { name: 'notification test', level: 'ok', detail: who + ' accepted it' };
  } catch (e) {
    const code = (e as { status?: number }).status;
    if (code === 3) writeNotifyHealth({ ok: false, backend: 'terminal-notifier', reason: 'blocked by macOS (' + who + ' exit 3)' });
    return { name: 'notification test', level: 'fail', detail: code === 3 ? 'notifications are off for ' + who + ': ' + fix : who + ' exited ' + code };
  }
}

/** `terminal-notifier -diagnose` posts nothing visible; its output is read even when it exits non-zero (not authorized). */
export function runDiagnose(bin: string): Diagnose | null {
  const r = spawnSync(bin, ['-diagnose'], { encoding: 'utf8', timeout: 8000 });
  if (r.error) return null;
  const d = parseDiagnose((r.stdout ?? '') + '\n' + (r.stderr ?? ''));
  return d.authorized === null && r.status === 0 ? null : d;
}

/** Pure: what the silent diagnose says, as a doctor line. `persistent` is the config's persistentNeedsYou. */
export function notificationsCheck(diag: Diagnose | null, persistent: boolean, sender: { app: string; bundleId: string } | null = null): Check {
  const name = sender ? 'notifications (' + sender.app + ')' : 'notifications';
  const fix = sender ? notifyFix(sender.app, sender.bundleId, true) : notifyFix();
  if (!diag || diag.authorized === null) return { name, level: 'warn', detail: 'cannot tell (' + (sender ? sender.app + ' notifier' : 'terminal-notifier') + ' -diagnose gave no answer): "sb doctor --notify-test" posts a real one' };
  if (!diag.authorized) return { name, level: 'fail', detail: 'blocked (' + (diag.authorization ?? 'not authorized') + '): ' + fix + (sender ? ' (sb doctor --notify-test posts one and macOS asks)' : '') };
  if (diag.alertStyle && diag.alertStyle !== 'alerts' && persistent) return { name, level: 'warn', detail: 'allowed, but ' + alertsAdvice(sender?.app) };
  return { name, level: 'ok', detail: 'allowed' + (diag.alertStyle ? ', style ' + (diag.alertStyle === 'alerts' ? 'Persistent' : diag.alertStyle === 'banners' ? 'Temporary (Persistent keeps a needs-you alert on screen)' : diag.alertStyle) : '') };
}

/** The hooks exec an absolute node path that nvm may have removed (a hook with a missing binary fails on every event, silently). */
export function nodePathCheck(settings: any, exists: (p: string) => boolean = existsSync, current: string = process.execPath): Check | null {
  const paths = bakedNodePaths(settings);
  if (paths.length === 0) return null;
  const missing = paths.filter((p) => !exists(p));
  if (missing.length === 0) return { name: 'hook node path', level: 'ok', detail: paths.join(', ') };
  return { name: 'hook node path', level: 'warn', detail: missing.join(', ') + ' no longer exists (node version switched?): the hooks cannot run; "sb install" re-pins them to ' + current };
}

/** The `sb` launcher: present, ours, and its node still there. */
export function launcherCheck(path: string = launcherPath(), exists: (p: string) => boolean = existsSync): Check {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { name: 'sb launcher', level: 'warn', detail: path + ' is missing: "sb install" creates it' };
  }
  if (!isOurLauncher(text)) return { name: 'sb launcher', level: 'ok', detail: path + ' exists and is not switchboard\'s (left alone)' };
  const node = launcherNode(text);
  if (node && !exists(node)) return { name: 'sb launcher', level: 'warn', detail: node + ' no longer exists: "sb install" re-pins ' + path };
  return { name: 'sb launcher', level: 'ok', detail: path };
}

/** Who writes the tab title, from the installed settings. null when nothing is installed. */
export function titleCheck(settings: any): Check | null {
  if (installedEvents(settings).length === 0) return null;
  const own = settings?.env?.[TITLE_ENV] === '1';
  const asyncTitle = HOOK_SPECS.filter((s) => s.title).map((s) => s.event).filter((e) =>
    (settings.hooks?.[e] ?? []).some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => isOurs(h) && h.async === true)));
  if (own && asyncTitle.length > 0) return { name: 'tab title', level: 'warn', detail: "Claude's own title is off but " + asyncTitle.join(', ') + ' are async, so the tab keeps a stale title: run "sb install"' };
  if (own) return { name: 'tab title', level: 'ok', detail: "switchboard sets it ('<glyph> <name>'); Claude's own title is off (" + TITLE_ENV + '=1)' };
  return { name: 'tab title', level: 'ok', detail: "Claude Code also writes its own title (installed with --keep-claude-title)" };
}

/** Pure: the doctor line for alerter (action buttons on banners). */
/** Pure: the doctor line for the branded sender (Switchboard's icon and name on banners). */
export function brandedNotifierCheck(bin: string | null, icons: boolean, hasTerminalNotifier: boolean): Check {
  const name = 'Switchboard notifier';
  if (!icons) return { name, level: 'ok', detail: 'off (notifications.icons): banners look like terminal-notifier' };
  if (bin) return { name, level: 'ok', detail: bin + ' (banners carry the Switchboard icon and name)' };
  if (!hasTerminalNotifier) return { name, level: 'ok', detail: 'needs terminal-notifier first (brew install terminal-notifier), then: sb notifier install' };
  return { name, level: 'warn', detail: 'not installed: banners show terminal-notifier\'s icon. Run: sb notifier install (then allow it once in System Settings > Notifications)' };
}

export function alerterCheck(bin: string | null): Check {
  return bin
    ? { name: 'alerter', level: 'ok', detail: bin + ' (banners get Focus / Open MR / Open job buttons)' }
    : { name: 'alerter', level: 'warn', detail: 'not installed: install alerter for action buttons: brew install vjeantet/tap/alerter' };
}

/** Pure: the doctor line for smart quiet (Focus / screen sharing). */
export function smartQuietCheck(enabled: boolean, p: SmartQuietProbe): Check {
  if (!enabled) return { name: 'smart quiet', level: 'ok', detail: 'off (notifications.smartQuiet)' };
  const now = smartQuietWhy(p);
  const state = now ? 'quiet now: ' + now : 'not quiet now';
  if (p.focus === null) return { name: 'smart quiet', level: 'warn', detail: 'cannot read Focus state (' + (p.focusError ?? 'unreadable') + ': ~/Library/DoNotDisturb needs Full Disk Access for this terminal); screen sharing is still detected · ' + state };
  return { name: 'smart quiet', level: 'ok', detail: 'Focus readable (a scheduled Focus is not seen, only one switched on), screen sharing from the process list · ' + state };
}

/** Pure: the doctor line for an Accessibility probe result. */
export function accessibilityCheck(ax: { ok: boolean; denied: boolean; detail: string }): Check {
  if (ax.ok) return { name: 'Accessibility for new tabs', level: 'ok', detail: ax.detail };
  return { name: 'Accessibility for new tabs', level: 'warn', detail: ax.detail + (ax.denied ? ' (sb new, search, restore and the dashboard\'s R open a window instead of a tab until then)' : '') };
}

/** The update line: what the last check (the cache; no network here) found, and whether auto-update could apply it. */
export function updateCheck(state = readUpdateState(), mode = updateConfig(loadConfig()).mode, now: number = Date.now()): Check {
  const d = describeUpdate(state, mode, now);
  return { name: 'update', level: d.level, detail: d.text };
}

export async function runDoctor(settingsPath: string = defaultSettingsPath()): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push({
    name: 'node',
    level: nodeSupportsStripping(process.version) ? 'ok' : 'fail',
    detail: process.execPath + ' ' + process.version + (nodeSupportsStripping(process.version) ? '' : ' (needs type stripping: 22.18+)'),
  });
  const jq = run('jq', ['--version']);
  checks.push({ name: 'jq', level: jq ? 'ok' : 'warn', detail: jq ?? 'missing: only the optional statusline tee needs it' });
  const tn = findTerminalNotifier();
  checks.push({ name: 'terminal-notifier', level: tn ? 'ok' : 'warn', detail: tn ?? 'missing: osascript fallback has no click-to-focus and no replace/remove (brew install terminal-notifier)' });
  const notif = loadConfig().notifications;
  const icons = notif.icons !== false;
  const branded = findBrandedNotifier();
  // the sender that posts banners is the branded copy when it is installed: its permission is the one that counts for the health file
  const record = (diag: Diagnose | null) => {
    if (diag && diag.authorized !== null) writeNotifyHealth({ ok: diag.authorized, backend: 'terminal-notifier', reason: diag.authorized ? null : 'blocked by macOS (' + (diag.authorization ?? 'not authorized') + ')' });
  };
  if (tn) {
    const diag = runDiagnose(tn);
    if (!(icons && branded)) record(diag);
    checks.push(notificationsCheck(diag, notif.persistentNeedsYou));
  }
  checks.push(brandedNotifierCheck(branded, icons, !!tn));
  if (branded) {
    const diag = runDiagnose(branded);
    if (icons) record(diag);
    checks.push(notificationsCheck(diag, notif.persistentNeedsYou, { app: NOTIFIER_DISPLAY_NAME, bundleId: NOTIFIER_BUNDLE_ID }));
  }
  checks.push(alerterCheck(findAlerter()));
  checks.push(smartQuietCheck(loadConfig().notifications.smartQuiet !== false, probeSmartQuiet()));
  const auto = await probeAutomation();
  checks.push({ name: 'Terminal.app scripting', level: auto.ok ? 'ok' : 'fail', detail: auto.detail });
  const ax = await probeAccessibility();
  checks.push(accessibilityCheck(ax));

  if (!existsSync(settingsPath)) {
    checks.push({ name: 'hooks installed', level: 'fail', detail: settingsPath + ' does not exist' });
  } else {
    try {
      const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
      checks.push(hooksCheck(s));
      const np = nodePathCheck(s);
      if (np) checks.push(np);
      const tc = titleCheck(s);
      if (tc) checks.push(tc);
      if (s.disableAllHooks === true) checks.push({ name: 'disableAllHooks', level: 'fail', detail: 'settings disable every hook' });
    } catch (e) {
      checks.push({ name: 'hooks installed', level: 'fail', detail: 'cannot parse ' + settingsPath + ': ' + (e as Error).message });
    }
  }
  try {
    mkdirSync(stateDir(), { recursive: true });
    accessSync(stateDir(), constants.W_OK);
    checks.push({ name: 'state dir', level: 'ok', detail: stateDir() });
  } catch (e) {
    checks.push({ name: 'state dir', level: 'fail', detail: stateDir() + ' not writable: ' + (e as Error).message });
  }
  checks.push({ name: 'script', level: existsSync(sbScriptPath()) ? 'ok' : 'fail', detail: sbScriptPath() });
  checks.push(launcherCheck());
  checks.push(updateCheck());
  return checks;
}
