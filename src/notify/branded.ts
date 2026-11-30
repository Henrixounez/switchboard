import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { home } from '../paths.ts';

/**
 * The branded sender: a copy of terminal-notifier.app with its own bundle identity and icon (`sb notifier install`).
 * macOS takes a banner's left icon and name from the sending bundle, and terminal-notifier 3.x cannot override it per banner.
 */
export const NOTIFIER_BUNDLE_ID = 'dev.switchboard.notifier';
export const NOTIFIER_DISPLAY_NAME = 'Switchboard';
export const NOTIFIER_APP_NAME = 'Switchboard Notifier.app';

/** SWITCHBOARD_NOTIFIER_APP overrides the location (tests, experiments). */
export function notifierAppPath(): string {
  return process.env.SWITCHBOARD_NOTIFIER_APP || join(home(), '.local', 'share', 'switchboard', NOTIFIER_APP_NAME);
}

/** The executable inside a terminal-notifier bundle (the bundle's own binary is what carries its identity). */
export function notifierBinOf(app: string): string {
  return join(app, 'Contents', 'MacOS', 'terminal-notifier');
}

export function findBrandedNotifier(app: string = notifierAppPath()): string | null {
  const bin = notifierBinOf(app);
  return existsSync(bin) ? bin : null;
}

export function isBrandedBin(bin: string): boolean {
  return bin === notifierBinOf(notifierAppPath()) || (bin.endsWith('.app/Contents/MacOS/terminal-notifier') && bin.includes(NOTIFIER_APP_NAME));
}
