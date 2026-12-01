import type { Config } from '../config.ts';
import type { NotifyBackend, PostArgs } from './backend.ts';
import { BURST_GROUP, burstSummary, recordBurst, urgency } from './burst.ts';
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
  /** The key looked up in notifications.banners when it is not the kind (a release: release-staging / release-production). */
  policy?: string;
  sound: string | null;
  /** Spoken with `say` when notifications.speak is on. */
  speak?: string | null;
  /** May fold into the burst summary: a session (id, its name) or a GitLab alert (id "mr:<key>", "!123"; focus = the session a click goes to, null = open the url). */
  burst?: { id: string; name: string; focus?: string | null } | null;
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
  /** single: the banner itself went up; summary: the burst summary did instead; inbox / off: notifications.banners kept it off the screen. */
  posted: 'single' | 'summary' | 'inbox' | 'off';
  sounded: boolean;
}

export type BannerMode = 'banner' | 'inbox' | 'off';

/** What notifications.banners says for a kind: a banner (default), the inbox only, or nothing at all. Pure. */
export function bannerMode(n: { banners?: Record<string, string> }, key: string): BannerMode {
  const v = n.banners?.[key];
  return v === 'inbox' || v === 'off' ? v : 'banner';
}

export async function deliver(o: Outgoing, deps: DeliverDeps): Promise<Delivered> {
  const now = deps.now ?? Date.now();
  const n = deps.cfg.notifications;
  const mode = bannerMode(n, o.policy ?? o.kind);
  if (mode === 'off') return { posted: 'off', sounded: false };
  const sound = deps.sound ?? ((name: string | null) => playSound(name, { volume: n.volume }));
  const say = deps.say ?? speak;
  const session = o.focus ?? o.burst?.id;
  const url = o.open ?? o.link?.url;
  appendInbox({ at: now, kind: o.kind, title: o.title, body: [o.message, o.subtitle].filter(Boolean).join(' · '), ...(session ? { session } : {}), ...(url ? { url } : {}) }, n.inboxKeep ?? INBOX_KEEP);
  if (mode === 'inbox') return { posted: 'inbox', sounded: false };
  const windowMs = Math.max(0, (n.burstSeconds ?? 0) * 1000);
  const { kind: _k, policy: _p, sound: snd, speak: phrase, burst, icon, ...rest } = o;
  const image = imageFor(o.kind, deps.cfg, icon);
  const args: PostArgs = { ...rest, ...(image ? { image } : {}) };
  let posted: Delivered['posted'] = 'single';
  let pid: number | undefined;
  let sounded = true;
  if (burst && windowMs > 0 && !o.persistent) {
    const step = recordBurst({ id: burst.id, kind: o.kind, name: burst.name, at: now, ...(o.group !== burst.id ? { group: o.group } : {}), ...(burst.focus !== undefined ? { focus: burst.focus } : {}), ...(url ? { open: url } : {}) }, now, windowMs);
    sounded = step.playSound;
    for (const g of step.removeGroups) await deps.backend.remove(g).catch(() => {});
    if (step.mode === 'summary') {
      posted = 'summary';
      const s = burstSummary(step.next.items);
      const kinds = step.next.items.map((i) => i.kind);
      const top = kinds.some((k) => k === 'needs-you' || k === 'escalation') ? 'needs-you' : kinds.some((k) => urgency(k) >= 2) ? 'failed' : 'done';
      const sImage = imageFor(top, deps.cfg);
      await deps.backend.post({ group: BURST_GROUP, title: s.title, message: s.message, persistent: false, ...(s.focus ? { focus: s.focus } : {}), ...(s.open ? { open: s.open } : {}), ...(sImage ? { image: sImage } : {}) });
    }
  }
  if (posted === 'single') pid = (await deps.backend.post(args)).pid;
  if (sounded && snd) sound(snd);
  if (phrase && n.speak) say(phrase);
  return { ...(pid ? { pid } : {}), posted, sounded };
}
