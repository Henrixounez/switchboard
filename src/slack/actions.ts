/**
 * What switchboard does to Slack: set or clear your status, snooze or end your notifications with quiet mode. Each function returns
 * a sentence for the screen and never throws; nothing runs unless slack.enabled is on. The client is injectable for tests.
 */
import { slackConfig, type Config } from '../config.ts';
import { SlackClient, errorText } from './api.ts';
import { glyphFor } from './packs.ts';
import { readToken, storeToken, type StoreResult } from './token.ts';
import { readSlackState, updateSlackState } from './state.ts';

export interface Outcome { ok: boolean; message: string }

export const SLACK_OFF = 'Slack is off: set "slack": { "enabled": true } in config.json (sb slack setup explains the rest)';

export interface SlackDeps { client?: SlackClient | null; now?: () => number }

/** The client for the stored token, or why there is none. */
export function clientOrError(deps: SlackDeps): { client: SlackClient } | { error: string } {
  if (deps.client) return { client: deps.client };
  const t = readToken();
  return 'token' in t ? { client: new SlackClient(t.token) } : t;
}

/** Pure: "14:10", local time. */
export function hhmm(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** The durations of the status page, in the order t cycles through them. minutes: a number, 'auto' (the item's own, else the end of the day), 'eod', null = no expiry. */
export const STATUS_DURATIONS: Array<{ label: string; minutes: number | 'auto' | 'eod' | null }> = [
  { label: 'auto', minutes: 'auto' },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '2h', minutes: 120 },
  { label: 'today', minutes: 'eod' },
  { label: 'no expiry', minutes: null },
];

export const END_OF_DAY_HOUR = 19;

/** Pure: when the status ends (ms epoch; null = never) for a duration choice. */
export function endsAt(choice: number | 'auto' | 'eod' | null, itemMinutes: number | undefined, now: number): number | null {
  if (choice === null) return null;
  const eod = () => {
    const d = new Date(now);
    d.setHours(END_OF_DAY_HOUR, 0, 0, 0);
    return d.getTime() > now + 15 * 60_000 ? d.getTime() : now + 60 * 60_000;
  };
  if (choice === 'eod') return eod();
  if (choice === 'auto') return itemMinutes ? now + itemMinutes * 60_000 : eod();
  return now + choice * 60_000;
}

/** "Slack connected as henri in Lokki": the token works, and whether it can read your status. */
export async function verifyConnection(deps: SlackDeps = {}): Promise<Outcome> {
  const c = clientOrError(deps);
  if ('error' in c) return { ok: false, message: c.error };
  const who = await c.client.whoAmI();
  if (!who.ok) return { ok: false, message: errorText(who) };
  const prof = await c.client.getProfile();
  return prof.ok
    ? { ok: true, message: 'Slack connected as ' + who.data.user + ' in ' + who.data.team }
    : { ok: false, message: 'connected as ' + who.data.user + ' in ' + who.data.team + ', but ' + errorText(prof) };
}

export interface TokenDeps { makeClient?: (token: string) => SlackClient; store?: (token: string) => StoreResult }

/** A token typed into the dashboard: it must look like a user token and work before it is kept, so a wrong paste never replaces a good token. The message never holds it. */
export async function saveToken(token: string, deps: TokenDeps = {}): Promise<Outcome> {
  const t = token.trim();
  if (!t.startsWith('xoxp-')) return { ok: false, message: 'that is not a user token: it starts with xoxp-' };
  const who = await (deps.makeClient ?? ((x: string) => new SlackClient(x)))(t).whoAmI();
  if (!who.ok) return { ok: false, message: errorText(who) };
  const stored = (deps.store ?? storeToken)(t);
  if (!stored.ok) return { ok: false, message: stored.error };
  return { ok: true, message: 'token stored in the Keychain: connected as ' + who.data.user + ' in ' + who.data.team };
}

export async function setStatus(cfg: Config, item: { text: string; code: string }, until: number | null, deps: SlackDeps = {}): Promise<Outcome> {
  if (!slackConfig(cfg).enabled) return { ok: false, message: SLACK_OFF };
  const c = clientOrError(deps);
  if ('error' in c) return { ok: false, message: c.error };
  const now = (deps.now ?? Date.now)();
  const r = await c.client.setStatus(item.text, item.code, until === null ? 0 : Math.floor(until / 1000));
  if (!r.ok) return { ok: false, message: errorText(r) };
  updateSlackState((s) => ({ ...s, status: { text: item.text, code: item.code, at: now, until } }));
  return { ok: true, message: 'status set: ' + glyphFor(item.code) + ' ' + item.text + (until === null ? '' : ' (until ' + hhmm(until) + ')') };
}

export async function clearStatus(cfg: Config, deps: SlackDeps = {}): Promise<Outcome> {
  if (!slackConfig(cfg).enabled) return { ok: false, message: SLACK_OFF };
  const c = clientOrError(deps);
  if ('error' in c) return { ok: false, message: c.error };
  const r = await c.client.setStatus('', '', 0);
  if (!r.ok) return { ok: false, message: errorText(r) };
  updateSlackState((s) => ({ ...s, status: null }));
  return { ok: true, message: 'status cleared' };
}

/**
 * Quiet mode on: snooze Slack notifications for slack.dndMinutes; off: end the snooze this tool started. null when Slack is not
 * involved (off, dnd off, or nothing of ours to end), so the caller prints nothing.
 */
export async function syncQuiet(cfg: Config, quiet: boolean, deps: SlackDeps = {}): Promise<string | null> {
  const sc = slackConfig(cfg);
  if (!sc.enabled || !sc.dnd) return null;
  const now = (deps.now ?? Date.now)();
  if (!quiet && !readSlackState().dnd) return null;
  const c = clientOrError(deps);
  if ('error' in c) return 'slack: ' + c.error;
  if (quiet) {
    const r = await c.client.snooze(sc.dndMinutes);
    if (!r.ok) return 'slack: ' + errorText(r);
    updateSlackState((s) => ({ ...s, dnd: { at: now, until: now + sc.dndMinutes * 60_000 } }));
    return 'Slack notifications snoozed until ' + hhmm(now + sc.dndMinutes * 60_000);
  }
  const r = await c.client.endSnooze();
  if (!r.ok) return 'slack: ' + errorText(r);
  updateSlackState((s) => ({ ...s, dnd: null }));
  return 'Slack notifications back on';
}
