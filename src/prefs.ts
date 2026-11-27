import { join } from 'node:path';
import { stateDir } from './paths.ts';
import { readJson, writeJsonAtomic } from './state/store.ts';

/**
 * Pin and archive marks, shared by the dashboard (keys p / a) and the "sb pin" / "sb archive" commands (lot 3).
 * One small file, <stateDir>/prefs.json: { pinned: string[], archived: string[], dismissed: string[] } of session ids (dismissed:
 * left out of the dashboard's TO RESUME group, x on its row; "show dismissed" in the ? menu shows them again).
 */
export interface Prefs { pinned: string[]; archived: string[]; dismissed: string[] }

const CAP = 500;

export function prefsFile(): string { return join(stateDir(), 'prefs.json'); }

function ids(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function readPrefs(): Prefs {
  const j = readJson<Partial<Prefs>>(prefsFile());
  return { pinned: ids(j?.pinned), archived: ids(j?.archived), dismissed: ids(j?.dismissed) };
}

export function writePrefs(p: Prefs): void {
  writeJsonAtomic(prefsFile(), { pinned: p.pinned.slice(-CAP), archived: p.archived.slice(-CAP), dismissed: (p.dismissed ?? []).slice(-CAP) } satisfies Prefs);
}

export function pinnedIds(): string[] { return readPrefs().pinned; }
export function archivedIds(): string[] { return readPrefs().archived; }
export function isPinned(id: string): boolean { return readPrefs().pinned.includes(id); }
export function isArchived(id: string): boolean { return readPrefs().archived.includes(id); }

function toggle(list: string[], id: string, on: boolean): string[] {
  const rest = list.filter((x) => x !== id);
  return on ? [...rest, id] : rest;
}

/** Pin (on = true) or unpin a session. Returns the stored list. */
export function setPinned(id: string, on = true): string[] {
  const p = readPrefs();
  p.pinned = toggle(p.pinned, id, on);
  writePrefs(p);
  return p.pinned;
}

/** Archive (on = true) or unarchive a session. Returns the stored list. */
export function setArchived(id: string, on = true): string[] {
  const p = readPrefs();
  p.archived = toggle(p.archived, id, on);
  writePrefs(p);
  return p.archived;
}

/** Dismiss (on = true) a session from the TO RESUME group, or bring it back. Returns the stored list. */
export function setDismissed(id: string, on = true): string[] {
  const p = readPrefs();
  p.dismissed = toggle(p.dismissed, id, on);
  writePrefs(p);
  return p.dismissed;
}
