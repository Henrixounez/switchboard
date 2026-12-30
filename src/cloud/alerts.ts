/**
 * Alerts for cloud sessions: no hook of ours runs there, so the dashboard compares two answers of the list and banners what
 * changed, through the same rules as a local session's (decide, deliver). Only the dashboard asks for the list, so only an
 * open dashboard alerts.
 */
import type { Config } from '../config.ts';
import type { NotifyBackend } from '../notify/backend.ts';
import { decide } from '../notify/decide.ts';
import { deliver, type Outgoing } from '../notify/deliver.ts';
import { cloudSession } from '../reconcile.ts';
import type { CloudEntry } from './sessions.ts';

const ASKS = new Set(['needs-you', 'done', 'failed']);

/**
 * A session that now waits, finished or failed is bannered once; one that went back to work loses its banner. A session the
 * list did not have before only speaks when it waits for you, and a finished one already read on claude.ai says nothing.
 */
export async function alertCloud(prev: CloudEntry[], next: CloudEntry[], deps: { cfg: Config; backend: NotifyBackend; quiet: boolean; now?: number; post?: (o: Outgoing) => Promise<unknown> }): Promise<void> {
  const now = deps.now ?? Date.now();
  const post = deps.post ?? ((o: Outgoing) => deliver(o, { backend: deps.backend, cfg: deps.cfg, now }));
  const before = new Map(prev.map((e) => [e.id, cloudSession(e, now, deps.cfg).state]));
  for (const e of next) {
    const s = cloudSession(e, now, deps.cfg);
    const was = before.get(e.id);
    if (was === s.state || (was === undefined && s.state !== 'needs-you')) continue;
    if (was !== undefined && ASKS.has(was) && !ASKS.has(s.state)) await deps.backend.remove(s.id).catch(() => {});
    const d = decide({ state: s.state, reason: s.reason, unseen: s.unseen, since: s.since, title: s.title, lastMessage: s.lastMessage, tabFrontmost: false, quiet: deps.quiet, cfg: deps.cfg, shown: null, context: { project: 'cloud' } });
    if (d.action !== 'post') continue;
    await post({ group: s.id, title: d.title, message: d.message, persistent: d.persistent, ...(d.subtitle ? { subtitle: d.subtitle } : {}), kind: d.kind, sound: d.sound, speak: d.kind === 'needs-you' ? s.title + ' needs you' : null, burst: { id: s.id, name: s.title } });
  }
}
