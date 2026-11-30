import { channelProven, type ChannelPending } from '../channel/state.ts';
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

/**
 * The row's channel is proven live: Claude Code delivered at least one permission request to it. A server that only started (the
 * handshake) proves nothing: an org that blocks channels runs it all the same and nothing is ever delivered.
 */
export function channelLive(r: DashRow | null | undefined): boolean {
  return channelProven(r?.channel);
}

/** r (reply) is offered on a needs-you session whose channel is proven live. */
export function canReply(r: DashRow | null | undefined): boolean {
  return channelLive(r) && r!.s.state === 'needs-you';
}

/** The marker of a session whose channel is proven live (list title and state line); nothing for one that is only loaded. */
export const CHANNEL_MARK = '⌁';

/** The state line's words for a channel that is loaded but never delivered anything. */
export const CHANNEL_UNCONFIRMED = 'channel loaded, not confirmed (org policy may block it)';