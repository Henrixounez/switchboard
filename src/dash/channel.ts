import type { ChannelPending } from '../channel/state.ts';
import type { DashRow } from './view.ts';

/**
 * Pure rules of the channel in the dashboard (phase 3). A request is shown, and a / d answer it, only while the session needs
 * you: the channel server drops a request the session stopped waiting on, and this check covers the seconds before it does.
 */

/** A request older than the needs-you state by more than this belongs to an earlier prompt. */
export const REQUEST_SLACK_MS = 30_000;

/** The permission request the Wants block shows for this row, or null. */
export function channelRequest(r: DashRow | null | undefined): ChannelPending | null {
  const p = r?.channel?.pending;
  if (!r || !p || r.s.state !== 'needs-you') return null;
  return p.at >= r.s.since - REQUEST_SLACK_MS ? p : null;
}

/** r (reply) is offered on a needs-you session with a live channel. */
export function canReply(r: DashRow | null | undefined): boolean {
  return !!r?.channel && r.s.state === 'needs-you';
}

/** The marker of a session with a live channel (list title and state line). */
export const CHANNEL_MARK = '⌁';
