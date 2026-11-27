import { existsSync, readFileSync } from 'node:fs';
import { menubarLinkState, installMenubar, BREW_SWIFTBAR, defaultSwiftBarEnv, type InstallResult, type SwiftBarEnv } from '../menubar.ts';
import { findTerminalNotifier } from '../notify/backend.ts';
import { NOTIFY_FIX, type Diagnose } from '../notify/health.ts';
import { defaultSettingsPath } from '../paths.ts';
import { probeAccessibility } from '../terminal/terminal-app.ts';
import { accessibilityCheck, runDiagnose } from './doctor.ts';
import { readInstallState, statuslineCandidates, statuslineScripts } from './settings.ts';

/** One line of the first-run checklist: a manual or optional step, done or not, and the exact action when it is not. */
export interface SetupItem { id: string; label: string; ok: boolean; detail: string; action?: string }

/** The machine facts the checklist reads. The defaults are doctor's own probes; tests inject fakes. */
export interface SetupProbes {
  terminalNotifier(): string | null;
  diagnose(bin: string): Diagnose | null;
  accessibility(): Promise<{ ok: boolean; denied: boolean; detail: string }>;
  swiftbarInstalled(): boolean;
  menubarLink(): Promise<{ pref: string | null; linked: boolean; detail: string }>;
  /** The statusline script carrying our tee, or null; `candidate` is the script settings point at (the tee goes there), if any. */
  statuslineTee(): { tee: string | null; candidate: string | null };
}

export function defaultProbes(opts: { settings?: string; statusline?: string | null; swiftbar?: Partial<SwiftBarEnv> } = {}): SetupProbes {
  const sw = { ...defaultSwiftBarEnv, ...opts.swiftbar };
  return {
    terminalNotifier: findTerminalNotifier,
    diagnose: runDiagnose,
    accessibility: probeAccessibility,
    swiftbarInstalled: () => sw.appInstalled(),
    menubarLink: () => menubarLinkState(opts.swiftbar),
    statuslineTee: () => {
      const path = opts.settings ?? defaultSettingsPath();
      let settings: Record<string, any> = {};
      try {
        settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8') || '{}') : {};
      } catch {
        /* an unreadable settings file is reported by sb doctor */
      }
      const tee = statuslineCandidates(settings, opts.statusline ?? null, readInstallState().statuslines)[0] ?? null;
      return { tee, candidate: opts.statusline ?? statuslineScripts(settings).find((p) => existsSync(p)) ?? null };
    },
  };
}

/** Gathers the checklist. Order is the order a first-time user does things in. */
export async function gatherSetup(p: SetupProbes): Promise<SetupItem[]> {
  const items: SetupItem[] = [];
  const bin = p.terminalNotifier();
  items.push(bin
    ? { id: 'terminal-notifier', label: 'terminal-notifier installed', ok: true, detail: bin }
    : { id: 'terminal-notifier', label: 'terminal-notifier installed', ok: false, detail: 'without it alerts are osascript banners: no click-to-focus, no replace', action: 'brew install terminal-notifier' });

  const diag = bin ? p.diagnose(bin) : null;
  const authorized = diag?.authorized ?? null;
  if (authorized === true) items.push({ id: 'notifications', label: 'notifications allowed', ok: true, detail: 'terminal-notifier may post' });
  else if (authorized === false) items.push({ id: 'notifications', label: 'notifications allowed', ok: false, detail: 'blocked (' + (diag?.authorization ?? 'not authorized') + ')', action: NOTIFY_FIX });
  else items.push({ id: 'notifications', label: 'notifications allowed', ok: false, detail: bin ? 'cannot tell from terminal-notifier -diagnose' : 'needs terminal-notifier first', action: bin ? 'sb doctor --notify-test (posts one real notification)' : 'install terminal-notifier (step above), then run sb setup again' });

  // macOS 26 names the styles Temporary / Persistent; terminal-notifier -diagnose still prints banners / alerts.
  const styleName = (s: string | null | undefined) => (s === 'alerts' ? 'Persistent' : s === 'banners' ? 'Temporary' : s ?? 'cannot tell');
  const alertLabel = 'alert style Persistent (recommended: a needs-you alert stays until dismissed)';
  if (diag?.alertStyle === 'alerts') items.push({ id: 'alert-style', label: alertLabel, ok: true, detail: 'Persistent' });
  else items.push({ id: 'alert-style', label: alertLabel, ok: false, detail: 'currently ' + styleName(diag?.alertStyle), action: 'System Settings > Notifications > terminal-notifier > Alert Style > Persistent' });

  const ax = accessibilityCheck(await p.accessibility());
  items.push({ id: 'accessibility', label: 'Accessibility for new tabs', ok: ax.level === 'ok', detail: ax.detail, action: ax.level === 'ok' ? undefined : 'System Settings > Privacy & Security > Accessibility > add Terminal (or the app running sb)' });

  const sbInstalled = p.swiftbarInstalled();
  items.push(sbInstalled
    ? { id: 'swiftbar', label: 'SwiftBar installed', ok: true, detail: 'SwiftBar.app found' }
    : { id: 'swiftbar', label: 'SwiftBar installed (menu bar, optional)', ok: false, detail: 'SwiftBar.app not found', action: BREW_SWIFTBAR });

  const link = await p.menubarLink();
  items.push(link.linked
    ? { id: 'menubar', label: 'menubar plugin linked', ok: true, detail: link.detail }
    : { id: 'menubar', label: 'menubar plugin linked (optional)', ok: false, detail: link.detail, action: sbInstalled ? 'sb menubar install (creates and sets SwiftBar\'s plugin folder only if it is unset)' : 'install SwiftBar first, then: sb menubar install' });

  const sl = p.statuslineTee();
  items.push(sl.tee
    ? { id: 'statusline', label: 'statusline tee present', ok: true, detail: sl.tee }
    : { id: 'statusline', label: 'statusline tee present (optional: cost, context and quota)', ok: false, detail: sl.candidate ? sl.candidate + ' has no tee' : 'no statusline script found in settings', action: 'sb install --statusline ' + (sl.candidate ?? '~/.claude/statusline-command.sh') });
  return items;
}

export function formatSetup(items: SetupItem[]): string[] {
  const out = ['Setup checklist'];
  for (const it of items) {
    // a recommendation (alert style, statusline tee) is a warning, not a failure
    out.push('  ' + (it.ok ? '✅' : it.id === 'alert-style' || it.id === 'statusline' ? '⚠️ ' : '❌') + ' ' + it.label + (it.ok ? '  ' + it.detail : ''));
    if (!it.ok) {
      out.push('      ' + it.detail);
      if (it.action) out.push('      do: ' + it.action);
    }
  }
  return out;
}

export async function defaultConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question + ' [y/N] ')).trim());
  } finally {
    rl.close();
  }
}

export interface SetupIO { log(s: string): void }
export interface SetupDeps {
  probes: SetupProbes;
  confirm: (q: string) => Promise<boolean>;
  installPlugin: () => Promise<InstallResult>;
  isTTY: boolean;
}

export function defaultSetupDeps(args: string[]): SetupDeps {
  const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
  return {
    probes: defaultProbes({ settings: flag('--settings') ?? undefined, statusline: flag('--statusline') }),
    confirm: defaultConfirm,
    installPlugin: () => installMenubar(),
    isTTY: !!process.stdin.isTTY,
  };
}

/**
 * Prints the checklist; when the menubar plugin is the missing piece and SwiftBar is installed, offers to run "sb menubar install" now:
 * y/N on a terminal, --yes accepts, no terminal and no --yes skips. `offer: false` (a rehearsal on another settings file) never installs.
 */
export async function runSetupChecklist(args: string[], io: SetupIO, deps: SetupDeps = defaultSetupDeps(args), offer = true): Promise<SetupItem[]> {
  const items = await gatherSetup(deps.probes);
  for (const l of formatSetup(items)) io.log(l);
  const menubar = items.find((i) => i.id === 'menubar');
  const sbInstalled = items.find((i) => i.id === 'swiftbar')?.ok;
  if (offer && menubar && !menubar.ok && sbInstalled && !menubar.detail.includes('exists and is not ours')) {
    const q = 'Link the menu bar plugin now (sb menubar install)?';
    const yes = args.includes('--yes') ? true : deps.isTTY ? await deps.confirm(q) : false;
    if (yes) {
      const r = await deps.installPlugin();
      for (const l of r.lines) io.log('  ' + l);
    } else if (!deps.isTTY && !args.includes('--yes')) {
      io.log('  (not a terminal: skipped the menu bar offer; run "sb menubar install" or "sb setup --yes")');
    }
  }
  return items;
}

/** `sb setup`: the checklist any time. Informational: exit 0. */
export async function runSetup(args: string[], io: SetupIO = { log: (s) => console.log(s) }): Promise<number> {
  await runSetupChecklist(args, io);
  return 0;
}
