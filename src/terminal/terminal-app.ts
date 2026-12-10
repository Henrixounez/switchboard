import { spawn, spawnSync } from 'node:child_process';
import type { TabInfo } from '../reconcile.ts';
import type { TerminalAdapter } from './adapter.ts';

/**
 * `tell application "Terminal"` LAUNCHES Terminal when it is not running, and the watcher polls every 1.5 s: every script that only
 * looks at or edits tabs starts with this check, which does not launch anything. Only OPEN_SCRIPT (open-tab.ts) may start Terminal.
 */
export const NOT_RUNNING = (result: string): string => `  if application "Terminal" is not running then return ${result}\n`;

/**
 * Terminal.app returns a phantom "missing value" window (seen live), so every window is read inside a try.
 * Fields are tab-separated; titles can hold anything but a tab or newline.
 */
export const LIST_SCRIPT = `on run
${NOT_RUNNING('""')}  set TB to character id 9
  tell application "Terminal"
    set appFront to frontmost
    set out to ""
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set wid to id of w
        set wf to frontmost of w
        set tc to count of tabs of w
        repeat with j from 1 to tc
          try
            set t to tab j of w
            set out to out & wid & TB & j & TB & (tty of t) & TB & (selected of t) & TB & wf & TB & appFront & TB & (custom title of t) & linefeed
          end try
        end repeat
      end try
    end repeat
    return out
  end tell
end run`;

export const FOCUS_SCRIPT = `on run argv
${NOT_RUNNING('"missing"')}  set target to "/dev/" & (item 1 of argv)
  tell application "Terminal"
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set tc to count of tabs of w
        repeat with j from 1 to tc
          if (tty of tab j of w) is target then
            set miniaturized of w to false
            set selected of tab j of w to true
            set index of w to 1
            activate
            return "ok"
          end if
        end repeat
      end try
    end repeat
  end tell
  return "missing"
end run`;

export const SET_TITLE_SCRIPT = `on run argv
${NOT_RUNNING('"missing"')}  set target to "/dev/" & (item 1 of argv)
  set newTitle to item 2 of argv
  tell application "Terminal"
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set tc to count of tabs of w
        repeat with j from 1 to tc
          if (tty of tab j of w) is target then
            set custom title of tab j of w to newTitle
            return "ok"
          end if
        end repeat
      end try
    end repeat
  end tell
  return "missing"
end run`;

/**
 * Closes the tab on a tty. Terminal.app's tabs do not understand `close`: a window with that one tab is closed as a window; a tab that
 * shares its window is selected, and only when Terminal is the frontmost application, that window is in front and that tab is its selected
 * one, Cmd-W is sent (System Events) after one last look at which process is frontmost. Anything else answers "unsafe" or "missing" and
 * nothing is closed. Terminal asks first only when something besides the shell runs, which sb tidy already ruled out.
 */
export const CLOSE_SCRIPT = `on run argv
${NOT_RUNNING('"missing"')}  set target to "/dev/" & (item 1 of argv)
  set wid to 0
  set tabNo to 0
  tell application "Terminal"
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set tc to count of tabs of w
        repeat with j from 1 to tc
          if (tty of tab j of w) is target then
            if tc is 1 then
              close w
              return "ok"
            end if
            set wid to id of w
            set tabNo to j
            exit repeat
          end if
        end repeat
      end try
      if wid is not 0 then exit repeat
    end repeat
    if wid is 0 then return "missing"
    set selected of tab tabNo of window id wid to true
    set index of window id wid to 1
    activate
  end tell
  delay 0.3
  tell application "Terminal"
    if not frontmost then return "unsafe"
    if (id of window 1) is not wid then return "unsafe"
    if (tty of selected tab of window 1) is not target then return "unsafe"
  end tell
  tell application "System Events"
    if (name of first application process whose frontmost is true) is not "Terminal" then return "unsafe"
    keystroke "w" using command down
  end tell
  return "ok"
end run`;

export const GET_BG_SCRIPT = `on run argv
${NOT_RUNNING('"missing"')}  set target to "/dev/" & (item 1 of argv)
  tell application "Terminal"
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set tc to count of tabs of w
        repeat with j from 1 to tc
          if (tty of tab j of w) is target then
            set c to background color of tab j of w
            return ((item 1 of c) as text) & "," & ((item 2 of c) as text) & "," & ((item 3 of c) as text)
          end if
        end repeat
      end try
    end repeat
  end tell
  return "missing"
end run`;

export const SET_BG_SCRIPT = `on run argv
${NOT_RUNNING('"missing"')}  set target to "/dev/" & (item 1 of argv)
  set r to (item 2 of argv) as integer
  set g to (item 3 of argv) as integer
  set b to (item 4 of argv) as integer
  tell application "Terminal"
    set wc to count of windows
    repeat with i from 1 to wc
      try
        set w to window i
        set tc to count of tabs of w
        repeat with j from 1 to tc
          if (tty of tab j of w) is target then
            set background color of tab j of w to {r, g, b}
            return "ok"
          end if
        end repeat
      end try
    end repeat
  end tell
  return "missing"
end run`;

/** Parse GET_BG_SCRIPT output ("r,g,b", 0..65535) or null. */
export function parseRgb(out: string): [number, number, number] | null {
  const m = /^\s*(\d+),\s*(\d+),\s*(\d+)\s*$/.exec(out);
  if (!m) return null;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  return v.every((c) => c >= 0 && c <= 65535) ? v : null;
}

/** Parse LIST_SCRIPT output. Pure and unit-tested. */
export function parseTabs(out: string): TabInfo[] {
  const tabs: TabInfo[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const f = line.split('\t');
    if (f.length < 7) continue;
    const tty = f[2].replace(/^\/dev\//, '');
    if (!tty) continue;
    tabs.push({
      windowId: Number(f[0]),
      tabIndex: Number(f[1]),
      tty,
      selected: f[3] === 'true',
      windowFrontmost: f[4] === 'true',
      appFrontmost: f[5] === 'true',
      title: f.slice(6).join('\t'),
    });
  }
  return tabs;
}

/** Only a bare tty device name may reach AppleScript. */
export function validTty(tty: string): boolean {
  return /^ttys?\d+$/.test(tty);
}

function osascript(script: string, args: string[] = [], timeoutMs = 8000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // detached = its own session: osascript is then never the foreground process of the caller's terminal, whose tab would
    // otherwise flicker to "osascript" at every poll (Terminal.app shows the foreground process name)
    const child = spawn('osascript', ['-', ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr || 'spawn failed' }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.on('error', () => {}); // an EPIPE from an osascript that died before reading must not become an uncaught exception
    child.stdin.end(script);
  });
}

export class TerminalApp implements TerminalAdapter {
  readonly name = 'Terminal.app';

  async listTabs(): Promise<TabInfo[]> {
    const r = await osascript(LIST_SCRIPT);
    return r.code === 0 ? parseTabs(r.stdout) : [];
  }

  async focusTab(tty: string): Promise<boolean> {
    if (!validTty(tty)) return false;
    const r = await osascript(FOCUS_SCRIPT, [tty]);
    return r.code === 0 && r.stdout.trim() === 'ok';
  }

  async setTitle(tty: string, title: string): Promise<boolean> {
    if (!validTty(tty)) return false;
    const r = await osascript(SET_TITLE_SCRIPT, [tty, title]);
    return r.code === 0 && r.stdout.trim() === 'ok';
  }

  /** Blocking twin of setTitle for a process 'exit' handler, where nothing async can finish. */
  setTitleSync(tty: string, title: string): boolean {
    if (!validTty(tty)) return false;
    const r = spawnSync('osascript', ['-', tty, title], { input: SET_TITLE_SCRIPT, encoding: 'utf8', timeout: 4000 });
    return r.status === 0 && String(r.stdout).trim() === 'ok';
  }

  async closeTab(tty: string): Promise<boolean> {
    if (!validTty(tty)) return false;
    const r = await osascript(CLOSE_SCRIPT, [tty]);
    return r.code === 0 && r.stdout.trim() === 'ok';
  }

  async getBackground(tty: string): Promise<[number, number, number] | null> {
    if (!validTty(tty)) return null;
    const r = await osascript(GET_BG_SCRIPT, [tty]);
    return r.code === 0 ? parseRgb(r.stdout) : null;
  }

  async setBackground(tty: string, rgb: [number, number, number]): Promise<boolean> {
    if (!validTty(tty) || !rgb.every((c) => Number.isInteger(c) && c >= 0 && c <= 65535)) return false;
    const r = await osascript(SET_BG_SCRIPT, [tty, String(rgb[0]), String(rgb[1]), String(rgb[2])]);
    return r.code === 0 && r.stdout.trim() === 'ok';
  }

  async frontmostTty(): Promise<string | null> {
    const tabs = await this.listTabs();
    return frontmostOf(tabs);
  }
}

export function frontmostOf(tabs: TabInfo[]): string | null {
  return tabs.find((t) => t.selected && t.windowFrontmost && t.appFrontmost)?.tty ?? null;
}

/** osascript's message when Accessibility (keystrokes / UI scripting) is not granted to the app running it, or System Events may not be driven. */
export function isAccessibilityError(stderr: string): boolean {
  return /not allowed to send keystrokes|not allowed assistive access|assistive access|\(1002\)|-25211|-1719/i.test(stderr);
}

export const ACCESSIBILITY_HINT = 'System Settings › Privacy & Security › Accessibility › add Terminal (or the app running sb)';

/** Reads a UI property of another app through System Events: it needs the same Accessibility grant as a keystroke, and sends nothing. */
const ACCESSIBILITY_PROBE = 'tell application "System Events" to tell process "Finder" to count of windows';

/** For `sb doctor`: may this process drive System Events (the keystroke that opens a new tab)? Never tries to grant it. */
export async function probeAccessibility(): Promise<{ ok: boolean; denied: boolean; detail: string }> {
  const r = await osascript(ACCESSIBILITY_PROBE);
  if (r.code === 0) return { ok: true, denied: false, detail: 'granted' };
  const denied = isAccessibilityError(r.stderr);
  return { ok: false, denied, detail: denied ? 'not granted — ' + ACCESSIBILITY_HINT : 'could not tell: ' + r.stderr.trim().slice(0, 160) };
}

/** For the permission check in `sb doctor`: -1743 means Automation access was refused. */
export async function probeAutomation(): Promise<{ ok: boolean; detail: string }> {
  const r = await osascript('if application "Terminal" is not running then return "Terminal is not running (no window to probe)"\ntell application "Terminal" to count of windows');
  if (r.code === 0) return { ok: true, detail: r.stdout.trim() + ' window(s)' };
  const denied = /-1743|not allowed|not authorized/i.test(r.stderr);
  return { ok: false, detail: denied ? 'Automation permission denied: System Settings > Privacy & Security > Automation' : r.stderr.trim().slice(0, 160) };
}
