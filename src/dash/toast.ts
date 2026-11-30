import type { Config } from '../config.ts';
import type { InboxEntry } from '../notify/inbox.ts';
import type { Toast } from './keys.ts';

/**
 * What the dashboard does with the inbox after a refresh: the newest notification it has not shown becomes the toast (for
 * notifications.toastSeconds), and a needs-you among the new ones rings the terminal bell once (notifications.bell), so the Dock
 * icon bounces. `shown` is updated: each notification toasts once. Notifications from before `since` (the dashboard's start) never do.
 * Pure but for `shown`.
 */
export function newToast(newestFirst: readonly InboxEntry[], shown: Set<string>, since: number, now: number, n: Pick<Config['notifications'], 'toastSeconds' | 'bell'>): { toast: Toast | null; bell: boolean } {
  const fresh = newestFirst.filter((e) => e.at >= since && !e.read && !shown.has(e.id));
  for (const e of fresh) shown.add(e.id);
  if (!fresh.length) return { toast: null, bell: false };
  const e = fresh[0];
  const secs = typeof n.toastSeconds === 'number' ? n.toastSeconds : 5;
  const toast: Toast | null = secs > 0 ? { id: e.id, kind: e.kind, title: e.title, body: e.body, until: now + secs * 1000, ...(e.session ? { session: e.session } : {}), ...(e.url ? { url: e.url } : {}) } : null;
  const bell = n.bell !== false && fresh.some((x) => x.kind === 'needs-you' || x.kind === 'escalation');
  return { toast, bell };
}
