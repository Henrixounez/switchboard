import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { sbScriptPath } from '../paths.ts';
import { logError } from '../state/store.ts';
import { findBrandedNotifier, isBrandedBin } from './branded.ts';
import { writeNotifyHealth } from './health.ts';

export interface PostArgs {
  group: string;
  title: string;
  message: string;
  persistent: boolean;
  /** Session a click focuses when the group is not a session id (CI alerts use "ci:<session>"). */
  focus?: string;
  /** No session to focus: a click opens this URL instead (terminal-notifier only). */
  open?: string;
  /** Second line under the title (terminal-notifier -subtitle, alerter, osascript). */
  subtitle?: string;
  /** A page beside the focus: alerter shows it as an action button ("Open MR", "Open job"). */
  link?: { url: string; label: string };
  /** Absolute path of a PNG shown inside the banner (-contentImage of terminal-notifier and alerter); osascript has no such thing. */
  image?: string;
}

export interface NotifyBackend {
  readonly name: 'alerter' | 'terminal-notifier' | 'osascript';
  /** Returns the pid of a process that must stay tracked (osascript alert), if any. */
  post(a: PostArgs): Promise<{ pid?: number }>;
  remove(group: string, pid?: number): Promise<void>;
}

function findBin(name: string): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).concat(['/opt/homebrew/bin', '/usr/local/bin']);
  for (const d of dirs) {
    const p = join(d, name);
    if (d && existsSync(p)) return p;
  }
  return null;
}

export function findTerminalNotifier(): string | null {
  return findBin('terminal-notifier');
}

/** alerter (github.com/vjeantet/alerter): banners with action buttons. Never installed by switchboard. */
export function findAlerter(): string | null {
  return findBin('alerter');
}

/** POSIX single-quote a value for a shell command line (terminal-notifier -execute runs through sh). */
export function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** The command a notification click runs. */
export function focusCommand(sessionId: string): string {
  return [process.execPath, sbScriptPath(), 'focus', sessionId].map(shq).join(' ');
}

/** Exit code of terminal-notifier (3 = notifications are switched off for it in System Settings). */
function defaultRun(bin: string, args: string[]): number | void {
  try {
    execFileSync(bin, args, { stdio: 'ignore', timeout: 8000 });
    return 0;
  } catch (e) {
    return typeof (e as { status?: number }).status === 'number' ? (e as { status: number }).status : 1;
  }
}

export class TerminalNotifierBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  private readonly bin: string;
  private readonly run: (bin: string, args: string[]) => number | void;
  private readonly fallback: NotifyBackend;
  constructor(bin: string, run: (bin: string, args: string[]) => number | void = defaultRun, fallback: NotifyBackend = new OsascriptBackend()) {
    this.bin = bin;
    this.run = run;
    this.fallback = fallback;
  }

  async post(a: PostArgs): Promise<{ pid?: number }> {
    // -group replaces an earlier notification of the same session; persistence is the user's Alerts style for terminal-notifier.
    if (process.env.NODE_TEST_CONTEXT && this.run === defaultRun) return {};
    const click = a.open && !a.focus ? ['-open', a.open] : ['-execute', focusCommand(a.focus ?? a.group)];
    const code = this.run(this.bin, ['-title', a.title, '-message', a.message || ' ', '-group', a.group, ...click, ...(a.subtitle ? ['-subtitle', a.subtitle] : []), ...(a.image ? ['-contentImage', a.image] : [])]);
    if (typeof code === 'number' && code !== 0) {
      // exit 3: macOS blocks notifications for this bundle. Other codes (no GUI session, timeout) say nothing about permission.
      const who = isBrandedBin(this.bin) ? 'Switchboard notifier' : 'terminal-notifier';
      if (code === 3) writeNotifyHealth({ ok: false, backend: this.name, reason: 'blocked by macOS (' + who + ' exit 3)' });
      logError(who + ' exit ' + code, 'falling back; run "sb doctor"');
      return this.fallback.post(a);
    }
    writeNotifyHealth({ ok: true, backend: this.name });
    return {};
  }

  async remove(group: string): Promise<void> {
    this.run(this.bin, ['-remove', group]);
    // a banner the fallback posted (the branded copy was blocked) is that backend's to take down
    await this.fallback.remove(group).catch(() => {});
  }
}

const NOTIFICATION_SCRIPT = 'on run argv\n display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run';
const ALERT_SCRIPT = 'on run argv\n set r to display alert (item 2 of argv) message (item 1 of argv) buttons {"Dismiss", "Focus"} default button "Focus"\n return button returned of r\nend run';

/**
 * No terminal-notifier: osascript cannot replace, remove or take a click on a banner.
 * A persistent needs-you alert is a modal `display alert` kept alive by this process; its "Focus" button runs sb focus.
 */
export class OsascriptBackend implements NotifyBackend {
  readonly name = 'osascript' as const;

  async post(a: PostArgs): Promise<{ pid?: number }> {
    // node --test sets NODE_TEST_CONTEXT: a test that reaches the real backend must never put a banner on the user's screen.
    if (process.env.NODE_TEST_CONTEXT) return {};
    if (!a.persistent) {
      // detached = its own session: never the foreground process of a terminal tab (Terminal.app titles the tab after it)
      const c = spawn('osascript', ['-', a.message || ' ', a.title, a.subtitle ?? ''], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
      c.on('error', () => {});
      c.stdin.on('error', () => {});
      c.stdin.end(NOTIFICATION_SCRIPT);
      c.unref();
      return {};
    }
    const c = spawn('osascript', ['-', a.message || ' ', a.title], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    c.on('error', () => {});
    c.stdin.on('error', () => {});
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stdin.end(ALERT_SCRIPT);
    c.on('close', () => {
      if (out.trim() === 'Focus') {
        spawn(process.execPath, [sbScriptPath(), 'focus', a.group], { detached: true, stdio: 'ignore' }).unref();
      }
    });
    return { pid: c.pid };
  }

  async remove(_group: string, pid?: number): Promise<void> {
    if (!pid) return;
    try {
      // only ever signal an osascript this tool started: re-check the pid still is one
      const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
      if (/osascript/.test(cmd)) process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

/** What an alerter banner runs, handed to `sb alert-act` (which blocks on alerter and acts on the button pressed). */
export interface AlertAct {
  bin: string;
  group: string;
  title: string;
  message: string;
  subtitle?: string;
  /** The session "Focus" (and a click on the banner) goes to. */
  focus?: string;
  /** The page the link button (or, without a session, a click) opens. */
  link?: { url: string; label: string };
  /** PNG shown inside the banner. */
  image?: string;
  persistent: boolean;
}

/** alerter's argv for one banner. Pure. A banner that is not persistent closes itself after 10 minutes, so its waiting process ends too. */
export function alerterArgs(a: AlertAct): string[] {
  const actions = [a.focus ? 'Focus' : null, a.link ? a.link.label : null].filter((x): x is string => !!x);
  return [
    '-title', a.title, '-message', a.message || ' ', '-group', a.group,
    ...(a.subtitle ? ['-subtitle', a.subtitle] : []),
    ...(a.image ? ['-contentImage', a.image] : []),
    ...(actions.length ? ['-actions', actions.join(',')] : []),
    '-closeLabel', 'Dismiss',
    ...(a.persistent ? [] : ['-timeout', '600']),
  ];
}

/** What alerter printed, as an action: the banner body or Focus focuses (or opens the link when there is no session); the link button opens it. Pure. */
export function alerterOutcome(stdout: string, a: Pick<AlertAct, 'focus' | 'link'>): { t: 'focus'; id: string } | { t: 'open'; url: string } | null {
  const out = stdout.trim();
  if (out === '@CONTENTCLICKED' || out === 'Focus') {
    if (a.focus) return { t: 'focus', id: a.focus };
    return a.link ? { t: 'open', url: a.link.url } : null;
  }
  if (a.link && (out === a.link.label || out === '@ACTIONCLICKED')) return { t: 'open', url: a.link.url };
  return null;
}

/** Only http(s) links are ever handed to `open`. */
export const safeUrl = (u: string | undefined): string | null => (u && /^https?:\/\/[^\s]+$/.test(u) ? u : null);

/**
 * alerter blocks until the banner is answered: each post starts a detached `sb alert-act` that runs it and acts on its stdout,
 * so neither a hook nor the watcher waits on a banner.
 */
export class AlerterBackend implements NotifyBackend {
  readonly name = 'alerter' as const;
  private readonly bin: string;
  private readonly launch: (payload: AlertAct) => void;
  constructor(bin: string, launch?: (payload: AlertAct) => void) {
    this.bin = bin;
    this.launch = launch ?? defaultLaunch;
  }

  async post(a: PostArgs): Promise<{ pid?: number }> {
    if (process.env.NODE_TEST_CONTEXT && this.launch === defaultLaunch) return {};
    // a group is a session id unless it is prefixed (ci:, gl:): only a session is ever focused
    const focus = a.focus ?? (a.open || a.group.includes(':') ? undefined : a.group);
    const url = safeUrl(a.link?.url ?? a.open);
    const link = url ? { url, label: a.link?.label ?? 'Open' } : undefined;
    this.launch({ bin: this.bin, group: a.group, title: a.title, message: a.message, persistent: a.persistent, ...(a.subtitle ? { subtitle: a.subtitle } : {}), ...(a.image ? { image: a.image } : {}), ...(focus ? { focus } : {}), ...(link ? { link } : {}) });
    writeNotifyHealth({ ok: true, backend: this.name });
    return {};
  }

  async remove(group: string): Promise<void> {
    if (process.env.NODE_TEST_CONTEXT && this.launch === defaultLaunch) return;
    try {
      execFileSync(this.bin, ['-remove', group], { stdio: 'ignore', timeout: 4000 });
    } catch {
      /* nothing on screen */
    }
  }
}

function defaultLaunch(payload: AlertAct): void {
  try {
    const arg = Buffer.from(JSON.stringify(payload)).toString('base64');
    spawn(process.execPath, [sbScriptPath(), 'alert-act', arg], { detached: true, stdio: 'ignore' }).unref();
  } catch (e) {
    logError('alerter', e);
  }
}

/** `sb alert-act <base64>`: run alerter (blocking) and do what its answer asks. */
export function runAlertAct(arg: string, deps: { run?: (bin: string, args: string[]) => string; act?: (o: NonNullable<ReturnType<typeof alerterOutcome>>) => void } = {}): number {
  let a: AlertAct;
  try {
    a = JSON.parse(Buffer.from(arg, 'base64').toString('utf8')) as AlertAct;
  } catch {
    return 2;
  }
  // only ever the alerter binary this module found, never a path from the payload
  const bin = findAlerter();
  if (!bin || bin !== a.bin) return 2;
  const run = deps.run ?? ((b: string, args: string[]) => execFileSync(b, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  let out = '';
  try {
    out = run(bin, alerterArgs(a));
  } catch {
    return 1;
  }
  const o = alerterOutcome(out, a);
  if (!o) return 0;
  const act = deps.act ?? ((x) => {
    if (x.t === 'focus') spawn(process.execPath, [sbScriptPath(), 'focus', x.id], { detached: true, stdio: 'ignore' }).unref();
    else if (safeUrl(x.url)) spawn('open', [x.url], { detached: true, stdio: 'ignore' }).unref();
  });
  act(o);
  return 0;
}

/**
 * The terminal-notifier binary banners go through: the branded copy (`sb notifier install`: Switchboard's icon and name) when it is
 * installed and notifications.icons is not off, else the plain one. Groups are per bundle, so post and remove must agree on it.
 */
export function notifierBin(icons: boolean = true): string | null {
  return (icons ? findBrandedNotifier() : null) ?? findTerminalNotifier();
}

export function chooseBackend(pref: 'auto' | 'alerter' | 'terminal-notifier' | 'osascript', icons: boolean = true): NotifyBackend {
  if (pref === 'auto' || pref === 'alerter') {
    const al = findAlerter();
    if (al) return new AlerterBackend(al);
  }
  if (pref !== 'osascript') {
    const bin = notifierBin(icons);
    if (bin) {
      // the branded copy asks for its own notification permission: while it is blocked, the plain terminal-notifier still posts
      const plain = isBrandedBin(bin) ? findTerminalNotifier() : null;
      return new TerminalNotifierBackend(bin, defaultRun, plain ? new TerminalNotifierBackend(plain) : new OsascriptBackend());
    }
  }
  return new OsascriptBackend();
}
