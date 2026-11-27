// Contract: notification health, written by the notifier backend, read by list/dashboard/menubar/doctor.
// File: <stateDir>/notify-health.json  { ok: boolean, backend: string, reason: string | null, checkedAt: number }
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface NotifyHealth { ok: boolean; backend: string; reason: string | null; checkedAt: number }

export const NOTIFY_BLOCKED_WARNING = '⚠ notifications blocked — System Settings › Notifications › terminal-notifier (sb doctor)';

export function notifyHealthFile(): string {
  return join(stateDir(), 'notify-health.json');
}

/** A missing or malformed file reads as null: unknown, not blocked. */
export function readNotifyHealth(): NotifyHealth | null {
  const j = readJson<Partial<NotifyHealth>>(notifyHealthFile());
  if (!j || typeof j.ok !== 'boolean') return null;
  return { ok: j.ok, backend: String(j.backend ?? ''), reason: typeof j.reason === 'string' ? j.reason : null, checkedAt: Number(j.checkedAt ?? 0) };
}

/** Never throws: recording health must not break a notification or a hook. */
export function writeNotifyHealth(h: { ok: boolean; backend: string; reason?: string | null; checkedAt?: number }): void {
  try {
    writeJsonAtomic(notifyHealthFile(), { ok: h.ok, backend: h.backend, reason: h.reason ?? null, checkedAt: h.checkedAt ?? Date.now() } satisfies NotifyHealth);
  } catch {
    /* nothing left to try */
  }
}

/** The one-line warning for list, dashboard and menu bar, or null while notifications work or health is unknown. */
export function blockedWarning(h: NotifyHealth | null = readNotifyHealth()): string | null {
  return h && !h.ok ? NOTIFY_BLOCKED_WARNING : null;
}

export interface Diagnose {
  /** null when the output has no authorization line (older terminal-notifier). */
  authorized: boolean | null;
  authorization: string | null;
  /** "banners" | "alerts" | "none" as terminal-notifier prints it. */
  alertStyle: string | null;
}

/**
 * Parse `terminal-notifier -diagnose` (3.x): "authorization  authorized", "alert style  banners".
 * The command posts nothing visible and exits non-zero when notifications are not authorized.
 */
export function parseDiagnose(text: string): Diagnose {
  const auth = text.match(/^\s*authorization\s+(\S+)/im)?.[1] ?? null;
  const style = text.match(/^\s*alert style\s+(\S+)/im)?.[1]?.toLowerCase() ?? null;
  return { authorized: auth === null ? null : /^(authorized|provisional|ephemeral)$/i.test(auth), authorization: auth, alertStyle: style };
}

/** How to get notifications back, shared by doctor and its notification test. */
export const NOTIFY_FIX =
  'System Settings > Notifications > terminal-notifier > Allow Notifications (if it is not listed, run: tccutil reset UserNotification fr.julienxx.oss.terminal-notifier, then post once). Alerts fall back to osascript until then';

export const ALERTS_ADVICE =
  'alert style is Temporary: a needs-you alert disappears after a few seconds. For one that stays until dismissed set System Settings > Notifications > terminal-notifier > Alert Style > Persistent';
