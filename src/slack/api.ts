/**
 * The little of the Slack Web API this tool uses, with a user token (xoxp-): your own status and your own do-not-disturb. The fetch
 * is injected, so tests never reach the network. Requests are form-encoded (every method accepts that); the token is only ever sent
 * in the Authorization header and never appears in a message or an error.
 */
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export type SlackResult<T> = { ok: true; data: T } | { ok: false; error: string; retryAfter?: number };

export interface SlackProfile { text: string; emoji: string; expiration: number }
export interface SlackWho { user: string; team: string }

const BASE = 'https://slack.com/api/';

/** Pure: what to tell the person about a Slack error code. */
export function explainError(code: string, needed?: string): string {
  switch (code) {
    case 'invalid_auth': case 'not_authed': case 'token_revoked': case 'token_expired': case 'account_inactive':
      return 'Slack refused the token (' + code + '): run sb slack setup to make a new one';
    case 'not_allowed_token_type': return 'that is not a user token: it must start with xoxp-';
    case 'missing_scope': return 'the Slack app lacks a permission' + (needed ? ' (' + needed + ')' : '') + ': add it under OAuth & Permissions, then reinstall the app';
    case 'ratelimited': return 'Slack is rate limiting this token, try again in a moment';
    case 'profile_status_set_failed_not_valid_emoji': return 'Slack does not know that emoji in your workspace';
    case 'timeout': return 'Slack did not answer in time';
    case 'network': return 'could not reach Slack';
    default: return 'Slack said: ' + code;
  }
}

export class SlackClient {
  private token: string;
  private fetchFn: Fetch;
  private timeoutMs: number;
  constructor(token: string, fetchFn: Fetch = defaultFetch as unknown as Fetch, timeoutMs = 8000) {
    this.token = token;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  /** One call: never throws. */
  async call(method: string, params: Record<string, string>): Promise<SlackResult<Record<string, any>>> {
    let res;
    try {
      res = await this.fetchFn(BASE + method, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      return { ok: false, error: (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError' ? 'timeout' : 'network' };
    }
    if (res.status === 429) return { ok: false, error: 'ratelimited', retryAfter: Number(res.headers.get('retry-after')) || undefined };
    let body: any;
    try { body = await res.json(); } catch { return { ok: false, error: 'http_' + res.status }; }
    if (body && body.ok === true) return { ok: true, data: body };
    return { ok: false, error: typeof body?.error === 'string' ? body.error + (typeof body.needed === 'string' ? '|' + body.needed : '') : 'http_' + res.status };
  }

  async whoAmI(): Promise<SlackResult<SlackWho>> {
    const r = await this.call('auth.test', {});
    return r.ok ? { ok: true, data: { user: String(r.data.user ?? ''), team: String(r.data.team ?? '') } } : r;
  }

  async getProfile(): Promise<SlackResult<SlackProfile>> {
    const r = await this.call('users.profile.get', {});
    if (!r.ok) return r;
    const p = r.data.profile ?? {};
    return { ok: true, data: { text: String(p.status_text ?? ''), emoji: String(p.status_emoji ?? ''), expiration: Number(p.status_expiration ?? 0) || 0 } };
  }

  /** expiration: unix seconds, 0 = never. An empty text clears the status. */
  async setStatus(text: string, code: string, expiration: number): Promise<SlackResult<null>> {
    const r = await this.call('users.profile.set', { profile: JSON.stringify({ status_text: text, status_emoji: code ? ':' + code + ':' : '', status_expiration: expiration }) });
    return r.ok ? { ok: true, data: null } : r;
  }

  async snooze(minutes: number): Promise<SlackResult<null>> {
    const r = await this.call('dnd.setSnooze', { num_minutes: String(Math.max(1, Math.round(minutes))) });
    return r.ok ? { ok: true, data: null } : r;
  }

  async endSnooze(): Promise<SlackResult<null>> {
    const r = await this.call('dnd.endSnooze', {});
    // "snooze_not_active" is the state we wanted
    return r.ok || r.error === 'snooze_not_active' ? { ok: true, data: null } : r;
  }
}

/** The error of a failed result as one sentence. */
export function errorText(r: { ok: false; error: string }): string {
  const [code, needed] = r.error.split('|');
  return explainError(code, needed);
}

const defaultFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => fetch(url, init);
