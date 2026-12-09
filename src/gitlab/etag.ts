import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

/**
 * ETag revalidation of GitLab reads. glab spends 0.7 to 1 s on every call whatever it carries, but a 304 answer skips the body:
 * 280 KB of todos took 11 s once and 1.2 s revalidated (measured 2026-12-09). The answer is validated by the server, so a 304
 * can never be stale; the 24 h limit below is a belt and braces one.
 */

/** Path patterns (relative to /api/v4) whose answers mostly stay the same from one poll to the next. Anything else is read whole, as before. */
const ELIGIBLE: RegExp[] = [
  /^projects\/[^/?]+\/repository\/branches\/[^/?]+$/,
  /^projects\/[^/?]+\/pipelines\?(?:ref|scope)=/,
  /^projects\/[^/?]+\/deployments\?/,
  /^projects\/[^/?]+\/repository\/commits\?/,
  /^projects\/[^/?]+\/repository\/commits\/[^/?]+\/refs\?/,
  /^projects\/[^/?]+\/merge_trains\?/,
  /^projects\/[^/?]+\/jobs\/\d+\/trace$/,
  /^projects\/[^/?]+\/merge_requests\/\d+\/pipelines\?/,
  /^projects\/[^/?]+\/pipelines\/\d+\/jobs\?/,
  /^todos\?/,
];
/** A path that carries a moving time is never asked twice: caching it would only evict the entries that do repeat. */
const MOVING = /[?&](?:updated_after|updated_before|created_after|created_before|since|until)=/;

/** Only reads with no extra request header qualify: a Range (a log tail) answers a part, never the whole the validator stands for. */
export function etagEligible(method: string, path: string, headers: Record<string, string>): boolean {
  if (method.toUpperCase() !== 'GET' || Object.keys(headers).length > 0) return false;
  return !MOVING.test(path) && ELIGIBLE.some((re) => re.test(path));
}

export const ETAG_MAX_ENTRIES = 300;
/** A body above this is not stored (todos, 280 KB, is the largest read in use). */
export const ETAG_MAX_BODY = 1_000_000;
export const ETAG_MAX_AGE_MS = 24 * 3_600_000;

export interface EtagEntry { etag: string; body: unknown; at: number; path: string }

export function etagDir(): string { return join(stateDir(), 'gitlab', 'etag'); }
const keyOf = (path: string) => createHash('sha256').update(path).digest('hex').slice(0, 40);
const fileOf = (path: string) => join(etagDir(), keyOf(path) + '.json');

/** A header value that can be sent back as If-None-Match: printable ASCII, no line break. */
const SAFE_ETAG = /^[\x20-\x7e]{1,200}$/;

/** The stored entry for this exact path, or null: none, corrupt, written for another path, or older than 24 h. */
export function readEtag(path: string, now: number): EtagEntry | null {
  const e = readJson<EtagEntry>(fileOf(path));
  if (!e || typeof e !== 'object' || e.path !== path || typeof e.etag !== 'string' || !SAFE_ETAG.test(e.etag) || typeof e.at !== 'number') return null;
  if (!('body' in e) || e.body === undefined) return null;
  if (now - e.at > ETAG_MAX_AGE_MS || now < e.at) return null;
  return e;
}

/** Keep one answer. Only a 200 with an etag and a body of at most 1 MB gets here (the caller checks). Evicts the oldest files beyond 300, on write only. */
export function writeEtag(path: string, etag: string, body: unknown, now: number): void {
  if (!SAFE_ETAG.test(etag)) return;
  try {
    const file = fileOf(path);
    if (!existsSync(file)) evictOldest(ETAG_MAX_ENTRIES - 1);
    writeJsonAtomic(file, { etag, body, at: now, path } satisfies EtagEntry);
  } catch { /* a cache that cannot be written is a cache that is not there */ }
}

/** Delete the oldest entries (by mtime) until at most `keep` remain. */
export function evictOldest(keep: number): void {
  let names: string[];
  try { names = readdirSync(etagDir()).filter((n) => n.endsWith('.json')); } catch { return; }
  if (names.length <= keep) return;
  const aged = names.map((n) => {
    try { return { n, t: statSync(join(etagDir(), n)).mtimeMs }; } catch { return { n, t: 0 }; }
  }).sort((a, b) => a.t - b.t);
  for (const { n } of aged.slice(0, aged.length - keep)) {
    try { unlinkSync(join(etagDir(), n)); } catch { /* already gone */ }
  }
}
