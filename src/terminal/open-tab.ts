import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { findBin } from '../project/forge.ts';
import { ACCESSIBILITY_HINT, isAccessibilityError } from './terminal-app.ts';

/** POSIX single-quote: safe for /bin/sh whatever the string holds. */
export function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * A /bin/sh launcher: removes itself, cd's, runs argv, then leaves the user in their login shell.
 * Terminal receives only the launcher's path, so the user's shell (fish here) never parses a quoted argument.
 */
export function launcherScript(cwd: string, argv: string[]): string {
  return ['#!/bin/sh', 'rm -f -- "$0"', 'cd ' + shq(cwd) + ' || exit 1', argv.map(shq).join(' '), 'exec "${SHELL:-/bin/zsh}" -l', ''].join('\n');
}

/** Paths that survive any shell's quoting; the launcher dir is under the state dir, so this only fails on exotic home dirs. */
export function safeForTerminal(p: string): boolean {
  return /^[A-Za-z0-9_./@:+=,~-]+$/.test(p);
}

const OPEN_SCRIPT = `on run argv
  tell application "Terminal"
    do script (item 1 of argv)
    activate
  end tell
end run`;

/**
 * A new TAB: Cmd-T through System Events (needs Accessibility), then run the command in the tab that appeared.
 * Terminal not running, or no window open: a window is the only thing there is, and `do script` makes one.
 * Prints "tab", "window" or "notab" (the keystroke did nothing).
 */
export const OPEN_TAB_SCRIPT = `on run argv
  set cmd to item 1 of argv
  if application "Terminal" is not running then
    tell application "Terminal"
      do script cmd
      activate
    end tell
    return "window"
  end if
  tell application "Terminal"
    activate
    if (count of windows) is 0 then
      do script cmd
      return "window"
    end if
    set n to count of tabs of front window
  end tell
  delay 0.2
  tell application "System Events"
    tell process "Terminal"
      set frontmost to true
      keystroke "t" using command down
    end tell
  end tell
  repeat 20 times
    delay 0.1
    tell application "Terminal"
      if (count of tabs of front window) > n then exit repeat
    end tell
  end repeat
  tell application "Terminal"
    if (count of tabs of front window) is n then return "notab"
    do script cmd in selected tab of front window
  end tell
  return "tab"
end run`;

function osascript(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // detached = its own session, so it is never the foreground process of the caller's terminal tab (see terminal-app.ts)
    const child = spawn('osascript', ['-', ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout, stderr: 'spawn failed' }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(script);
  });
}

/** What openTerminalTab says for each way the osascript runs can end. Pure. */
export function openOutcome(tab: { code: number | null; stdout: string; stderr: string } | null, win: { code: number | null; stderr: string } | null, cwd: string): { ok: boolean; detail: string } {
  if (tab && tab.code === 0 && ['tab', 'window'].includes(tab.stdout.trim())) {
    return { ok: true, detail: 'opened a new Terminal ' + tab.stdout.trim() + ' in ' + cwd };
  }
  const why = !tab ? '' : tab.code === 0 ? ' (the new-tab keystroke had no effect)' : isAccessibilityError(tab.stderr) ? ' (new tabs need Accessibility: ' + ACCESSIBILITY_HINT + '; "sb doctor" checks it)' : ' (new tab failed: ' + tab.stderr.trim().slice(0, 100) + ')';
  if (win && win.code === 0) return { ok: true, detail: 'opened a Terminal window in ' + cwd + why };
  return { ok: false, detail: (win?.stderr ?? '').trim().slice(0, 200) || (tab?.stderr ?? '').trim().slice(0, 200) || 'osascript failed' };
}

function pruneLaunchers(dir: string, now: number): void {
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (now - statSync(p).mtimeMs > 24 * 3600_000) unlinkSync(p);
    }
  } catch {
    /* nothing to prune */
  }
}

export function claudeBin(): string {
  return findBin('claude', [join(process.env.HOME ?? '', '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']) ?? 'claude';
}

/**
 * Open a new Terminal.app TAB running argv in cwd. A tab needs a Cmd-T keystroke (AppleScript's `do script ... in window` reuses the
 * existing tab), which needs Accessibility; without it this falls back to a new window. Each tab or window has its own tty, so `sb focus` finds it.
 */
export async function openTerminalTab(cwd: string, argv: string[]): Promise<{ ok: boolean; detail: string }> {
  const dir = join(stateDir(), 'launch');
  try {
    mkdirSync(dir, { recursive: true });
    pruneLaunchers(dir, Date.now());
    const path = join(dir, Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.sh');
    if (!safeForTerminal(path)) return { ok: false, detail: 'state dir path has characters a terminal command cannot carry safely: ' + path };
    writeFileSync(path, launcherScript(cwd, argv));
    chmodSync(path, 0o700);
    const command = '/bin/sh ' + path;
    const tab = await osascript(OPEN_TAB_SCRIPT, [command]);
    if (tab.code === 0 && ['tab', 'window'].includes(tab.stdout.trim())) return openOutcome(tab, null, cwd);
    return openOutcome(tab, await osascript(OPEN_SCRIPT, [command]), cwd);
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}
