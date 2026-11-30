import type { Config } from '../config.ts';
import type { NotifyBackend, PostArgs } from './backend.ts';
import { BURST_GROUP, burstSummary, recordBurst } from './burst.ts';
import { type IconName, imageFor } from './icons.ts';
import { appendInbox, INBOX_KEEP } from './inbox.ts';
import { playSound, speak } from './sound.ts';

/**
 * Every banner goes out through here: it is recorded in the inbox (sb dash: toast, N, ✉), session alerts close together fold into
 * one summary banner, and the sound (at notifications.volume) and the spoken phrase follow.
 */
export interface Outgoing extends PostArgs {
  /** Inbox kind: needs-you, done, failed, escalation, ci-failed, merged, release, review, … */
  kind: string;
  sound: string | null;
  /** Spoken with `say` when notifications.speak is on. */
  speak?: string | null;
  /** Session alerts only: may fold into the burst summary (name = the session's name). */
  burst?: { id: string; name: string } | null;
  /** Badge shown in the banner when the kind alone does not say it (a release: staging or production). Default: by kind. */
  icon?: IconName;
}

export interface DeliverDeps {
  backend: NotifyBackend;
  cfg: Config;
  now?: number;
  /** Injected by tests; default: afplay at notifications.volume. */
  sound?: (name: string | null) => void;
  say?: (text: string) => void;
}

export interface Delivered {
  pid?: number;
  /** single: the banner itself went up; summary: the burst summary did instead. */
  posted: 'single' | 'summary';
  sounded: boolean;
}

export async function deliver(o: Outgoing, deps: DeliverDeps): Promise<Delivered> {
  const now = deps.now ?? Date.now();
  const n = deps.cfg.notifications;
  const sound = deps.sound ?? ((name: string | null) => playSound(name, { volume: n.volume }));
  const say = deps.say ?? speak;
  const session = o.focus ?? o.burst?.id;
  const url = o.open ?? o.link?.url;
  appendInbox({ at: now, kind: o.kind, title: o.title, body: [o.message, o.subtitle].filter(Boolean).join(' · '), ...(session ? { session } : {}), ...(url ? { url } : {}) }, n.inboxKeep ?? INBOX_KEEP);
  const windowMs = Math.max(0, (n.burstSeconds ?? 0) * 1000);
  const { kind: _k, sound: snd, speak: phrase, burst, icon, ...rest } = o;
  const image = imageFor(o.kind, deps.cfg, icon);
  const args: PostArgs = { ...rest, ...(image ? { image } : {}) };
  let posted: Delivered['posted'] = 'single';
  let pid: number | undefined;
  let sounded = true;
  if (burst && windowMs > 0 && !o.persistent) {
    const step = recordBurst({ id: burst.id, kind: o.kind, name: burst.name, at: now }, now, windowMs);
    sounded = step.playSound;
    if (step.mode === 'summary') {
      posted = 'summary';
      for (const g of step.removeGroups) await deps.backend.remove(g).catch(() => {});
      const s = burstSummary(step.next.items);
      const kinds = step.next.items.map((i) => i.kind);
      const top = kinds.some((k) => k === 'needs-you' || k === 'escalation') ? 'needs-you' : kinds.includes('failed') ? 'failed' : 'done';
      const sImage = imageFor(top, deps.cfg);
      await deps.backend.post({ group: BURST_GROUP, title: s.title, message: s.message, persistent: false, focus: s.focus, ...(sImage ? { image: sImage } : {}) });
    }
  }
  if (posted === 'single') pid = (await deps.backend.post(args)).pid;
  if (sounded && snd) sound(snd);
  if (phrase && n.speak) say(phrase);
  return { ...(pid ? { pid } : {}), posted, sounded };
}
