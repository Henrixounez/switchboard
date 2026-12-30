/**
 * Claude cloud sessions (claude.ai/code), the pure half: the answer of the CLI's list_cloud_sessions request read into entries,
 * and the branch match that gives one its merge request. Every string of that answer is untrusted and may hold secrets: it is
 * sanitized for the terminal here and never logged.
 */
import { sanitize } from '../gitlab/sanitize.ts';
import type { Mr } from '../gitlab/types.ts';

export interface CloudEntry {
  id: string;
  title: string;
  /** idle | running | requires_action. */
  worker: string | null;
  /** review_ready | completed | need_input | blocked | waiting | failed. */
  category: string | null;
  detail: string;
  needs: string;
  unread: boolean;
  /** last_event_at, epoch ms. */
  at: number;
  created: number | null;
  branch: string | null;
  repo: { owner: string; name: string } | null;
}

export type CloudResult = { ok: true; sessions: CloudEntry[]; truncated: boolean } | { ok: false; reason: string };

/** The ids a url may be built from: nothing else of the service reaches `open`. */
export const CLOUD_ID = /^(session|cse)_[A-Za-z0-9]+$/;
export const cloudUrl = (id: string): string => 'https://claude.ai/code/' + id.replace(/^cse_/, 'session_');

export const oneLine = (v: unknown, max: number): string => (typeof v === 'string' ? sanitize(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');
const epoch = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** One row of the answer, or null when it is not a live cloud session: a 'bridge' one is a local session under Remote Control. */
function entryOf(r: any): CloudEntry | null {
  if (!r || typeof r.id !== 'string' || !CLOUD_ID.test(r.id) || r.environment_kind === 'bridge' || r.lifecycle_status !== 'active') return null;
  const s = r.summary && typeof r.summary === 'object' ? r.summary : {};
  const name = oneLine(r.repository?.name, 100);
  return {
    id: r.id,
    title: oneLine(r.title, 200),
    worker: oneLine(r.worker_status, 30) || null,
    category: oneLine(s.status_category, 30) || null,
    detail: oneLine(s.status_detail, 500),
    needs: oneLine(s.needs_action, 500),
    unread: r.unread === true,
    at: epoch(r.last_event_at) ?? epoch(r.updated_at) ?? epoch(r.created_at) ?? 0,
    created: epoch(r.created_at),
    branch: oneLine(r.current_branch, 200) || oneLine(r.branch, 200) || null,
    repo: name ? { owner: oneLine(r.repository?.owner, 100), name } : null,
  };
}

/** The `response` of the control answer: { status: 'ok', sessions, truncated }, anything else says why there is no list. */
export function parseCloudList(r: any): CloudResult {
  if (r?.status !== 'ok' || !Array.isArray(r.sessions)) {
    return { ok: false, reason: oneLine([r?.status === 'ok' ? 'unreadable answer' : r?.status, r?.reason].filter((x) => typeof x === 'string' && x).join(': '), 200) || 'unreadable answer' };
  }
  return { ok: true, sessions: r.sessions.map(entryOf).filter((x: CloudEntry | null): x is CloudEntry => x !== null), truncated: r.truncated === true };
}

/** The open merge requests whose description names this session, most recently updated first: surer than any branch. */
export function namedMrs(id: string, mrs: readonly Mr[]): Mr[] {
  const name = id.replace(/^cse_/, 'session_');
  return mrs.filter((m) => m.cloudSession === name).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/** Branches that many sessions start from: sitting on one says nothing about which merge request is theirs. */
const TRUNKS = new Set(['master', 'main', 'develop', 'dev', 'trunk', 'staging', 'production']);

/** The merge request of a cloud session: the only open one of the fleet on its branch (in a project of its repository's name, when known). */
export function cloudMr(c: { branch: string | null; repo: string | null }, mrs: readonly Mr[]): Mr | null {
  if (!c.branch || TRUNKS.has(c.branch)) return null;
  const name = c.repo?.split('/').pop()?.toLowerCase();
  const hits = mrs.filter((m) => m.sourceBranch === c.branch && (!name || m.projectPath.split('/').pop()?.toLowerCase() === name));
  return hits.length === 1 ? hits[0] : null;
}
