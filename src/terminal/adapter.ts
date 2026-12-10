import type { TabInfo } from '../reconcile.ts';

/** A terminal emulator we can read tabs from and bring to the front. Terminal.app today; iTerm2/Ghostty can implement the same four calls. */
export interface TerminalAdapter {
  readonly name: string;
  /** Every tab with its device, title and whether it is the one in front. */
  listTabs(): Promise<TabInfo[]>;
  /** Select the tab on this tty (e.g. "ttys002"), raise its window, activate the app. */
  focusTab(tty: string): Promise<boolean>;
  /** Replace the tab's title (Terminal.app: custom title). Used to drop our glyph once a session has been seen. */
  setTitle(tty: string, title: string): Promise<boolean>;
  /** Optional: setTitle that blocks, for a process 'exit' handler (the dashboard restoring its own tab title). */
  setTitleSync?(tty: string, title: string): boolean;
  /** Optional (sb tidy): close the tab on this tty; false when it is not found or would not close. Callers check it is idle first. */
  closeTab?(tty: string): Promise<boolean>;
  /** The tty of the tab the user is looking at right now, or null when the terminal is not frontmost. */
  frontmostTty(): Promise<string | null>;
  /** Optional (tab tint): the tab's background colour, 16-bit channels, or null when it cannot be read. */
  getBackground?(tty: string): Promise<[number, number, number] | null>;
  /** Optional (tab tint): set the tab's background colour, 16-bit channels. */
  setBackground?(tty: string, rgb: [number, number, number]): Promise<boolean>;
}
