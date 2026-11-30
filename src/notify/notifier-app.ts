import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { assetsDir } from '../paths.ts';
import { findTerminalNotifier } from './backend.ts';
import { FALLBACK_BRANDED } from './health.ts';
import { NOTIFIER_APP_NAME, NOTIFIER_BUNDLE_ID, NOTIFIER_DISPLAY_NAME, notifierAppPath, notifierBinOf } from './branded.ts';

/**
 * `sb notifier install`: build "Switchboard Notifier.app", a copy of terminal-notifier.app with its own bundle identifier, name and
 * icon, ad-hoc re-signed. macOS draws a banner's left icon and name from the bundle that posted it and offers no per-banner override
 * (terminal-notifier's README, "Custom icons"), so a copy is the only way. It asks for notification permission once, as its own app.
 */

export interface NotifierStep {
  label: string;
  argv: string[];
}

const ICON_FILE = 'Switchboard';

/** The iconset sizes iconutil wants: [pixels, file name]. */
const ICONSET: Array<[number, string]> = [
  [16, 'icon_16x16'], [32, 'icon_16x16@2x'], [32, 'icon_32x32'], [64, 'icon_32x32@2x'], [128, 'icon_128x128'],
  [256, 'icon_128x128@2x'], [256, 'icon_256x256'], [512, 'icon_256x256@2x'], [512, 'icon_512x512'], [1024, 'icon_512x512@2x'],
];

/** The command list that builds the bundle: pure, printed by --dry-run and run step by step otherwise. */
export function planNotifier(o: { src: string; dest: string; appIcon: string; work: string }): NotifierStep[] {
  const plist = join(o.dest, 'Contents', 'Info.plist');
  const iconset = join(o.work, ICON_FILE + '.iconset');
  const set = (key: string, value: string): NotifierStep => ({ label: 'set ' + key, argv: ['plutil', '-replace', key, '-string', value, plist] });
  return [
    { label: 'remove the previous copy', argv: ['rm', '-rf', o.dest] },
    { label: 'copy terminal-notifier.app', argv: ['cp', '-R', o.src, o.dest] },
    set('CFBundleIdentifier', NOTIFIER_BUNDLE_ID),
    set('CFBundleName', NOTIFIER_DISPLAY_NAME),
    set('CFBundleDisplayName', NOTIFIER_DISPLAY_NAME),
    set('CFBundleIconFile', ICON_FILE),
    { label: 'make the iconset folder', argv: ['mkdir', '-p', iconset] },
    ...ICONSET.map(([px, name]): NotifierStep => ({ label: 'icon ' + name, argv: ['sips', '-z', String(px), String(px), o.appIcon, '--out', join(iconset, name + '.png')] })),
    { label: 'build the .icns', argv: ['iconutil', '-c', 'icns', iconset, '-o', join(o.dest, 'Contents', 'Resources', ICON_FILE + '.icns')] },
    { label: 'drop the old icon', argv: ['rm', '-f', join(o.dest, 'Contents', 'Resources', 'Terminal.icns')] },
    { label: 're-sign ad hoc (a changed bundle breaks the original signature)', argv: ['codesign', '--force', '--deep', '-s', '-', o.dest] },
  ];
}

/** Where the terminal-notifier.app to copy lives: next to the binary the brew wrapper script execs, or in an Applications folder. */
export function findSourceApp(tnBin: string | null, deps: { exists?: (p: string) => boolean; real?: (p: string) => string; text?: (p: string) => string } = {}): string | null {
  const exists = deps.exists ?? existsSync;
  const real = deps.real ?? realpathSync;
  const text = deps.text ?? ((p: string) => (statSync(p).size < 4096 ? readFileSync(p, 'utf8') : ''));
  const cands: string[] = [];
  if (tnBin) {
    try {
      const r = real(tnBin);
      // brew's bin/terminal-notifier is a 2-line script: exec "<keg>/terminal-notifier.app/Contents/MacOS/terminal-notifier"
      const m = text(r).match(/"([^"\n]+\.app)\/Contents\/MacOS\/terminal-notifier"/);
      if (m) cands.push(m[1]);
      cands.push(join(dirname(dirname(r)), 'terminal-notifier.app'));
      if (r.endsWith('.app/Contents/MacOS/terminal-notifier')) cands.push(dirname(dirname(dirname(r))));
    } catch {
      /* unreadable: the Applications folders below */
    }
  }
  cands.push('/Applications/terminal-notifier.app', join(homedir(), 'Applications', 'terminal-notifier.app'));
  return cands.find((c) => exists(join(c, 'Contents', 'MacOS', 'terminal-notifier'))) ?? null;
}

/** Why dest may not be overwritten, or null. It must be absent or a previous copy of this very bundle. */
export function destRefusal(dest: string, plistText: (p: string) => string | null = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)): string | null {
  if (!dest.endsWith('.app') || resolve(dest).split('/').filter(Boolean).length < 3) return dest + ' is not a .app path switchboard may overwrite';
  if (!existsSync(dest)) return null;
  const plist = plistText(join(dest, 'Contents', 'Info.plist'));
  // a binary plist reads as garbage here: those are never ours (plutil -replace on our own copy keeps xml1)
  return plist && plist.includes(NOTIFIER_BUNDLE_ID) ? null : dest + ' exists and is not a Switchboard notifier: not touching it';
}

export const PERMISSION_STEP = [
  'One step left, once: macOS asks Switchboard for notification permission the first time it posts.',
  '  run: sb doctor --notify-test     (posts one banner; click Allow)',
  '  then: System Settings > Notifications > Switchboard (alert style Persistent keeps a needs-you on screen).',
  '  Until it is allowed, banners fall back to ' + FALLBACK_BRANDED + '. notifications.icons: false turns all of this off.',
].join('\n');

export interface NotifierInstallDeps {
  exec?: (argv: string[]) => void;
  tnBin?: string | null;
  work?: string;
  log?: (s: string) => void;
  err?: (s: string) => void;
}

function defaultExec(argv: string[]): void {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('refused under node --test: ' + argv[0] + ' (inject exec)');
  execFileSync(argv[0], argv.slice(1), { stdio: 'pipe', timeout: 60_000 });
}

/** sb notifier install [--dry-run] [--dest <path>.app]. Returns the exit code. */
export function runNotifierInstall(args: string[], deps: NotifierInstallDeps = {}): number {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const dryRun = args.includes('--dry-run');
  const di = args.indexOf('--dest');
  const dest = resolve(di >= 0 && args[di + 1] ? args[di + 1] : notifierAppPath());
  const exec = deps.exec ?? defaultExec;
  const src = findSourceApp(deps.tnBin !== undefined ? deps.tnBin : findTerminalNotifier());
  if (!src) {
    err('terminal-notifier.app not found: brew install terminal-notifier, then run this again');
    return 1;
  }
  const appIcon = join(assetsDir(), 'icons', 'app.png');
  if (!existsSync(appIcon)) {
    err('missing ' + appIcon + ' (assets/icons is part of the repo and of the installed copy: run sb self-update)');
    return 1;
  }
  const refusal = destRefusal(dest);
  if (refusal) {
    err(refusal);
    return 1;
  }
  const work = dryRun ? join(tmpdir(), 'sb-notifier-<random>') : (deps.work ?? mkdtempSync(join(tmpdir(), 'sb-notifier-')));
  const steps = planNotifier({ src, dest, appIcon, work });
  log((dryRun ? 'would build ' : 'building ') + dest + ' from ' + src);
  if (dryRun) {
    const line = (argv: string[]) => '  ' + argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : "'" + a + "'")).join(' ');
    let sips = 0;
    for (const s of steps) {
      if (s.argv[0] !== 'sips') log(line(s.argv));
      else if (sips++ === 0) log('  sips -z N N ' + appIcon + ' --out <iconset>/icon_*.png   (' + ICONSET.length + ' sizes, 16 to 1024 px)');
    }
    log('(dry run: nothing written)');
    return 0;
  }
  try {
    for (const s of steps) exec(s.argv);
    exec(['codesign', '--verify', '--deep', '--strict', dest]);
    exec([notifierBinOf(dest), '-version']);
  } catch (e) {
    err('failed: ' + ((e as { stderr?: Buffer }).stderr?.toString().trim() || (e as Error).message));
    // never leave half a bundle behind: only the path destRefusal cleared is removed
    try {
      rmSync(dest, { recursive: true, force: true });
    } catch {
      /* nothing more to do */
    }
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  log('built ' + basename(dest) + ' (' + NOTIFIER_BUNDLE_ID + ')');
  log(PERMISSION_STEP);
  return 0;
}

export function runNotifier(args: string[], deps: NotifierInstallDeps = {}): number {
  if (args[0] === 'install') return runNotifierInstall(args.slice(1), deps);
  (deps.err ?? ((s: string) => console.error(s)))('usage: sb notifier install [--dry-run] [--dest <path>.app]');
  return 2;
}
