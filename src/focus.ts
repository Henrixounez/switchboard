import { execFile } from 'node:child_process';
import { readShown, updateShown, pushRecent, readLastList } from './state/runtime.ts';
import { markSeen } from './state/machine.ts';
import { updateRecord } from './state/store.ts';
import type { Session } from './state/model.ts';
import type { NotifyBackend } from './notify/backend.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';
import { stripOurGlyph } from './title.ts';
import { titleOwned } from './install/settings.ts';

/** Resolve "3", a full session id, or a unique id prefix. Numbers use the last shown list while it is fresh (it is what the user saw). */
export function resolveRef(ref: string, sessions: Session[], now: number = Date.now(), freshMs = 15 * 60_000): Session | null {
  if (/^\d+$/.test(ref)) {
    const n = Number(ref);
    const last = readLastList();
    if (last && now - last.at < freshMs && last.ids[n - 1]) {
      const byLast = sessions.find((s) => s.id === last.ids[n - 1]);
      if (byLast) return byLast;
    }
    return sessions.find((s) => s.number === n) ?? null;
  }
  const exact = sessions.find((s) => s.id === ref);
  if (exact) return exact;
  const pref = sessions.filter((s) => s.id.startsWith(ref));
  return pref.length === 1 ? pref[0] : null;
}

/** Everything that follows "the user looked at this session": seen flag, notification, our glyph, recent history. */
export async function afterLook(s: { id: string; title: string; tty: string | null; tabTitle?: string | null }, deps: { adapter: TerminalAdapter; backend: NotifyBackend | null; now: number }): Promise<void> {
  updateRecord(s.id, (rec) => (rec ? markSeen(rec, deps.now) : null));
  const entry = readShown()[s.id];
  if (entry && deps.backend) {
    await deps.backend.remove(s.id, entry.pid);
    updateShown((m) => { delete m[s.id]; });
  }
  if (s.tty && s.tabTitle && stripOurGlyph(s.tabTitle) !== s.tabTitle) {
    // Claude's own idle mark only when Claude still writes the title; once we own it the plain name is the idle title
    await deps.adapter.setTitle(s.tty, (titleOwned() ? '' : '✳ ') + stripOurGlyph(s.tabTitle));
  }
  pushRecent({ id: s.id, title: s.title, at: deps.now });
}

export type OpenUrl = (url: string) => Promise<boolean>;

const openWithMac: OpenUrl = (url) => (process.env.NODE_TEST_CONTEXT
  ? Promise.resolve(false)
  : new Promise((resolve) => execFile('open', [url], { timeout: 5000 }, (e) => resolve(!e))));

/** The Claude app's own link to a cloud session (its dock menu opens them this way). */
const appLink = (url: string): string => 'claude://code/' + url.slice(url.lastIndexOf('/') + 1);

/** Its Terminal tab, or for a cloud session the Claude app, else (no app takes the link) its page on claude.ai. */
export async function focusSession(s: Session, deps: { adapter: TerminalAdapter; backend: NotifyBackend | null; now?: number; open?: OpenUrl }): Promise<boolean> {
  if (s.cloud) {
    const open = deps.open ?? openWithMac;
    const opened = (await open(appLink(s.cloud.url))) || (await open(s.cloud.url));
    if (opened) await afterLook({ id: s.id, title: s.title, tty: null }, { ...deps, now: deps.now ?? Date.now() });
    return opened;
  }
  if (!s.tty) return false;
  const ok = await deps.adapter.focusTab(s.tty);
  if (ok) await afterLook({ id: s.id, title: s.title, tty: s.tty, tabTitle: s.tab?.title ?? null }, { ...deps, now: deps.now ?? Date.now() });
  return ok;
}
