import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { sbScriptPath } from '../paths.ts';
import { logError } from '../state/store.ts';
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
}

export interface NotifyBackend {
  readonly name: 'terminal-notifier' | 'osascript';
  /** Returns the pid of a process that must stay tracked (osascript alert), if any. */
  post(a: PostArgs): Promise<{ pid?: number }>;
  remove(group: string, pid?: number): Promise<void>;
}

export function findTerminalNotifier(): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).concat(['/opt/homebrew/bin', '/usr/local/bin']);
  for (const d of dirs) {
    const p = join(d, 'terminal-notifier');
    if (d && existsSync(p)) return p;
  }
  return null;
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
    const code = this.run(this.bin, ['-title', a.title, '-message', a.message || ' ', '-group', a.group, ...click]);
    if (typeof code === 'number' && code !== 0) {
      // exit 3: macOS blocks notifications for terminal-notifier. Other codes (no GUI session, timeout) say nothing about permission.
      if (code === 3) writeNotifyHealth({ ok: false, backend: this.name, reason: 'blocked by macOS (terminal-notifier exit 3)' });
      logError('terminal-notifier exit ' + code, 'falling back to osascript; run "sb doctor"');
      return this.fallback.post(a);
    }
    writeNotifyHealth({ ok: true, backend: this.name });
    return {};
  }

  async remove(group: string): Promise<void> {
    this.run(this.bin, ['-remove', group]);
  }
}

const NOTIFICATION_SCRIPT = 'on run argv\n display notification (item 1 of argv) with title (item 2 of argv)\nend run';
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
      const c = spawn('osascript', ['-', a.message || ' ', a.title], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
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

export function chooseBackend(pref: 'auto' | 'terminal-notifier' | 'osascript'): NotifyBackend {
  if (pref !== 'osascript') {
    const bin = findTerminalNotifier();
    if (bin) return new TerminalNotifierBackend(bin);
  }
  return new OsascriptBackend();
}
