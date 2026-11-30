// Contract: every notification posted (session, GitLab, nudge), newest last, capped. Read by sb dash (toast, N inbox, header ✉).
// File: <stateDir>/inbox.jsonl, one InboxEntry per line. Writers rewrite it whole under inbox.lock (temp file + rename).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { withFileLock } from '../state/lock.ts';

export interface InboxEntry {
  id: string;
  at: number;
  /** needs-you | done | failed | escalation | ci-failed | merged | release | release-failed | todo | review | stale | train | … */
  kind: string;
  title: string;
  body: string;
  /** The session a click focuses. */
  session?: string;
  /** No session: the page it opens. */
  url?: string;
  read: boolean;
}

export const INBOX_KEEP = 200;

export function inboxFile(): string {
  return join(stateDir(), 'inbox.jsonl');
}

/** Pure: the lines of the file, malformed ones skipped. */
export function parseInbox(text: string): InboxEntry[] {
  const out: InboxEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Partial<InboxEntry>;
      if (typeof e.id === 'string' && typeof e.at === 'number' && typeof e.title === 'string') {
        out.push({ id: e.id, at: e.at, kind: String(e.kind ?? ''), title: e.title, body: String(e.body ?? ''), read: e.read === true, ...(typeof e.session === 'string' ? { session: e.session } : {}), ...(typeof e.url === 'string' ? { url: e.url } : {}) });
      }
    } catch {
      /* a torn line */
    }
  }
  return out;
}

/** Oldest first. A missing file is an empty inbox. */
export function readInbox(): InboxEntry[] {
  try {
    return parseInbox(readFileSync(inboxFile(), 'utf8'));
  } catch {
    return [];
  }
}

function writeInbox(list: InboxEntry[]): void {
  const file = inboxFile();
  mkdirSync(stateDir(), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  writeFileSync(tmp, list.map((e) => JSON.stringify(e)).join('\n') + (list.length ? '\n' : ''));
  renameSync(tmp, file);
}

function locked<T>(fn: () => T): T {
  mkdirSync(stateDir(), { recursive: true });
  return withFileLock(join(stateDir(), 'inbox.lock'), fn);
}

/** Append one entry, keep the last `keep`. Never throws: an inbox that cannot be written must not drop the banner. */
export function appendInbox(e: Omit<InboxEntry, 'id' | 'read'>, keep: number = INBOX_KEEP): InboxEntry | null {
  const entry: InboxEntry = { ...e, id: e.at.toString(36) + '-' + Math.random().toString(36).slice(2, 7), read: false };
  try {
    locked(() => writeInbox([...readInbox(), entry].slice(-Math.max(1, keep))));
    return entry;
  } catch {
    return null;
  }
}

/** Mark entries read ('all': every one). Returns how many changed. */
export function markInboxRead(ids: string[] | 'all'): number {
  try {
    return locked(() => {
      const list = readInbox();
      let n = 0;
      for (const e of list) {
        if (!e.read && (ids === 'all' || ids.includes(e.id))) { e.read = true; n++; }
      }
      if (n) writeInbox(list);
      return n;
    });
  } catch {
    return 0;
  }
}

export const unreadCount = (list: readonly InboxEntry[]): number => list.filter((e) => !e.read).length;
