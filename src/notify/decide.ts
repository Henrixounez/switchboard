import type { Config } from '../config.ts';
import type { Reason, SessionState } from '../state/model.ts';

export type AlertKind = 'needs-you' | 'done' | 'failed';

/** What is currently on screen for a session (notifications.json). */
export interface ShownEntry {
  kind: AlertKind;
  since: number;
  backend: string;
  /** Pid of an osascript alert we started, so we can dismiss it. */
  pid?: number;
  postedAt: number;
}

export interface DecideInput {
  state: SessionState;
  reason: Reason | null;
  unseen: boolean;
  since: number;
  title: string;
  lastMessage: string | null;
  /** The session's tab is the one in front of the user. */
  tabFrontmost: boolean;
  quiet: boolean;
  cfg: Config;
  shown: ShownEntry | null;
}

export type Decision =
  | { action: 'none' }
  | { action: 'remove' }
  | { action: 'post'; kind: AlertKind; title: string; message: string; sound: string | null; persistent: boolean };

const NEEDS_LABEL: Record<string, string> = {
  permission: 'permission',
  question: 'question',
  plan: 'plan approval',
  elicitation: 'input requested',
  auth: 'sign-in',
  unknown: 'waiting',
};

function firstLine(s: string | null, n = 140): string {
  const l = (s ?? '').split('\n').find((x) => x.trim()) ?? '';
  return l.length > n ? l.slice(0, n - 1) + '…' : l;
}

/**
 * One notification per session, replaced as the state changes, removed when it stops applying
 * or when the user is already looking at the tab. Pure: the caller performs the action.
 */
export function decide(i: DecideInput): Decision {
  const clear: Decision = i.shown ? { action: 'remove' } : { action: 'none' };
  if (!i.cfg.notifications.enabled) return clear;

  let kind: AlertKind | null = null;
  if (i.state === 'needs-you') kind = 'needs-you';
  else if (i.state === 'done' && i.unseen) kind = 'done';
  else if (i.state === 'failed' && i.unseen) kind = 'failed';
  if (!kind) return clear;

  if (i.tabFrontmost) return clear;
  if (i.quiet && !i.cfg.quietAllows.includes(kind)) return clear;
  if (i.shown && i.shown.kind === kind && i.shown.since === i.since) return { action: 'none' };

  const sounds = i.cfg.notifications.sounds;
  if (kind === 'needs-you') {
    const label = NEEDS_LABEL[i.reason?.kind ?? 'unknown'] ?? 'waiting';
    return {
      action: 'post',
      kind,
      title: i.title + ' needs you',
      message: label + (i.reason?.detail ? ': ' + i.reason.detail : ''),
      sound: sounds.needsYou,
      persistent: i.cfg.notifications.persistentNeedsYou,
    };
  }
  if (kind === 'failed') {
    return { action: 'post', kind, title: i.title + ' failed', message: i.reason?.detail ?? 'stopped on an error', sound: sounds.failed, persistent: false };
  }
  return { action: 'post', kind, title: i.title + ' is done', message: firstLine(i.lastMessage) || 'finished its turn', sound: sounds.done, persistent: false };
}
