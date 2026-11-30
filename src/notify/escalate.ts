import { loadConfig, type Config } from '../config.ts';
import { readShown, updateShown } from '../state/runtime.ts';
import { readRecord } from '../state/store.ts';
import type { NotifyBackend } from './backend.ts';
import { deliver } from './deliver.ts';
import { isQuiet } from './smart-quiet.ts';
import { claudeTitleFor } from './titlefor.ts';

/**
 * Escalation: a needs-you still unanswered after notifications.escalateMinutes (3, then 10) is posted again, once per step,
 * with the escalation sound, then never again. Run by the watcher on its timer (the one long-lived process), not by a sleeping
 * process per session.
 */

/** Pure: the escalation step due now (1-based), or null. Steps already posted (`done`) never repeat; a late check posts only the latest step due. */
export function escalationDue(ageMs: number, minutes: readonly number[], done: number): number | null {
  let due = 0;
  for (let i = 0; i < minutes.length; i++) if (Number.isFinite(minutes[i]) && minutes[i] > 0 && ageMs >= minutes[i] * 60_000) due = i + 1;
  return due > done ? due : null;
}

/** "3m", "1h10". */
const ago = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
};

export interface EscalateDeps {
  backend: NotifyBackend | null;
  cfg?: Config;
  now?: number;
  quiet?: boolean;
  sound?: (name: string | null) => void;
  say?: (text: string) => void;
}

/** One pass over the needs-you alerts on screen. Returns the session ids escalated. */
export async function processEscalations(deps: EscalateDeps): Promise<string[]> {
  // CI and GitLab entries are prefixed: only a session's needs-you escalates. Nothing on screen: not even the config is read
  const waiting = Object.entries(readShown()).filter(([id, e]) => !id.includes(':') && e.kind === 'needs-you');
  if (!waiting.length || !deps.backend) return [];
  const cfg = deps.cfg ?? loadConfig();
  const n = cfg.notifications;
  if (!n.enabled || !n.escalate) return [];
  const now = deps.now ?? Date.now();
  const minutes = Array.isArray(n.escalateMinutes) ? n.escalateMinutes : [];
  const out: string[] = [];
  let quiet: boolean | undefined = deps.quiet;
  for (const [id, e] of waiting) {
    const level = escalationDue(now - e.since, minutes, e.escalated ?? 0);
    if (level === null) continue;
    const rec = readRecord(id);
    // answered (or a newer needs-you, which posted its own alert): nothing to escalate
    if (!rec || rec.state !== 'needs-you' || rec.since !== e.since) continue;
    quiet ??= isQuiet(cfg, now);
    if (quiet && !cfg.quietAllows.includes('needs-you')) continue;
    const name = claudeTitleFor(rec);
    const title = name + ' still needs you (' + ago(now - e.since) + ')';
    const message = e.message ?? 'waiting for you';
    if (e.pid) await deps.backend.remove(id, e.pid); // an osascript alert of the first post: the new one replaces it
    const r = await deliver(
      { group: id, title, message, persistent: n.persistentNeedsYou, ...(e.subtitle ? { subtitle: e.subtitle } : {}), focus: id, kind: 'escalation', sound: n.sounds.escalation ?? n.sounds.needsYou, speak: name + ' still needs you' },
      { backend: deps.backend, cfg, now, ...(deps.sound ? { sound: deps.sound } : {}), ...(deps.say ? { say: deps.say } : {}) },
    );
    // the user may have answered while the banner went up: only the same needs-you takes the step
    updateShown((m) => { if (m[id] && m[id].since === e.since) m[id] = { ...m[id], escalated: level, pid: r.pid }; });
    out.push(id);
  }
  return out;
}
