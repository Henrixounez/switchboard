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
  /** What the banner said, so an escalation can say it again (needs-you only). */
  title?: string;
  message?: string;
  subtitle?: string;
  /** Escalations already posted for this needs-you (index into notifications.escalateMinutes). */
  escalated?: number;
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
  /** The subtitle's parts: project folder, git branch, how long the turn ran. Absent = no subtitle. */
  context?: { project?: string | null; branch?: string | null; turnMs?: number | null };
}

export type Decision =
  | { action: 'none' }
  | { action: 'remove' }
  | { action: 'post'; kind: AlertKind; title: string; message: string; sound: string | null; persistent: boolean; subtitle?: string };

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
  return clip(l.trim(), n);
}

/** One line, at most n characters (an ellipsis marks the cut). */
export function clip(s: string, n: number): string {
  const l = s.replace(/\s+/g, ' ').trim();
  return l.length > n ? l.slice(0, n - 1) + '…' : l;
}

/** "14m", "1h05", "40s". */
export function fmtTurn(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm';
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
}

/** The banner's second line: "lokki-caisse · fix/refund-method · 14m turn". Empty parts are left out; null when nothing is known. */
export function subtitleFor(ctx: DecideInput['context']): string | null {
  if (!ctx) return null;
  const parts = [ctx.project ? clip(ctx.project, 40) : null, ctx.branch ? clip(ctx.branch, 48) : null, typeof ctx.turnMs === 'number' && ctx.turnMs >= 1000 ? fmtTurn(ctx.turnMs) + ' turn' : null].filter((x): x is string => !!x);
  return parts.length ? parts.join(' · ') : null;
}

/** What a needs-you wants: "permission · Bash: pnpm test:e2e --shard 3", "question · Which base branch?". */
export function needsBody(reason: Reason | null): string {
  const label = NEEDS_LABEL[reason?.kind ?? 'unknown'] ?? 'waiting';
  const detail = reason?.detail ? clip(reason.detail, 160) : '';
  if (!detail) return label;
  const tool = reason?.tool;
  // the PermissionRequest detail is the command or path alone: name the tool before it, unless the detail already does
  if (tool && reason?.kind === 'permission' && !detail.startsWith(tool)) return label + ' · ' + tool + ': ' + detail;
  return label + (reason?.tool ? ' · ' : ': ') + detail;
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
  const sub = subtitleFor(i.context);
  const subtitle = sub ? { subtitle: sub } : {};
  if (kind === 'needs-you') {
    return {
      action: 'post',
      kind,
      title: i.title + ' needs you',
      message: needsBody(i.reason),
      sound: sounds.needsYou,
      persistent: i.cfg.notifications.persistentNeedsYou,
      ...subtitle,
    };
  }
  if (kind === 'failed') {
    return { action: 'post', kind, title: i.title + ' failed', message: i.reason?.detail ? clip(i.reason.detail, 200) : 'stopped on an error', sound: sounds.failed, persistent: false, ...subtitle };
  }
  return { action: 'post', kind, title: i.title + ' is done', message: firstLine(i.lastMessage) || 'finished its turn', sound: sounds.done, persistent: false, ...subtitle };
}
