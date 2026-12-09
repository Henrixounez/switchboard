import { execFile } from 'node:child_process';
import { classifyFailure, findBin, type RunCli } from '../project/forge.ts';
import { home } from '../paths.ts';
import { ETAG_MAX_BODY, etagEligible, readEtag, writeEtag } from './etag.ts';

export type ApiStatus = 'ok' | 'auth' | 'rate-limited' | 'forbidden' | 'not-found' | 'refused' | 'error';

export interface ApiResult {
  status: ApiStatus;
  /** Parsed JSON, or the raw text when the answer is not JSON (a job trace). */
  body: unknown;
  httpStatus: number | null;
  headers: Record<string, string>;
  /** Epoch ms before which no further call should be made (Retry-After, or RateLimit-Reset once the budget is spent). */
  holdUntil: number | null;
  rateLimitRemaining: number | null;
  error?: string;
}

export interface GlabDeps {
  run?: RunCli;
  /** null = glab is not installed. Omitted = looked up on PATH. */
  bin?: string | null;
  /** config gitlab.writeActions: false refuses every non-GET REST call. GraphQL mutations are refused whatever it says. */
  writeActions?: boolean;
  now?: () => number;
}

const MAX_BUFFER = 32_000_000; // a job trace can be tens of MB; forge.ts's runCli caps at 8 MB

/** glab spawned directly (argv, no shell), never prompting, never checking for updates. */
export const runGlab: RunCli = (bin, args, cwd) => new Promise((resolve) => {
  execFile(bin, args, {
    cwd,
    timeout: 25_000,
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false', NO_COLOR: '1' },
  }, (err, stdout, stderr) => resolve({
    code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0,
    stdout: String(stdout),
    stderr: String(stderr) + (err && !stderr ? String(err.message) : ''),
  }));
});

/**
 * Does the GraphQL document declare a mutation or subscription operation? Looks at the top level only (outside braces and
 * parentheses, strings and comments skipped), so a branch name, an alias or a variable that says "mutation" is a read,
 * while a second operation after a query is still found. Case-insensitive: fails closed.
 */
export function writesGraphql(doc: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < doc.length) {
    const ch = doc[i];
    if (ch === '#') {
      while (i < doc.length && doc[i] !== '\n' && doc[i] !== '\r') i++;
    } else if (doc.startsWith('"""', i)) {
      const end = doc.indexOf('"""', i + 3);
      i = end < 0 ? doc.length : end + 3;
    } else if (ch === '"') {
      i++;
      while (i < doc.length && doc[i] !== '"' && doc[i] !== '\n') i += doc[i] === '\\' ? 2 : 1;
      i++;
    } else if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      i++;
    } else if (ch === '}' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < doc.length && /[A-Za-z0-9_]/.test(doc[j])) j++;
      if (depth === 0 && /^(mutation|subscription)$/i.test(doc.slice(i, j))) return true;
      i = j;
    } else i++;
  }
  return false;
}

/**
 * The read-only fence. Returns why a call is refused, or null. A GraphQL mutation or subscription is refused whatever
 * gitlab.writeActions says: no write goes through GraphQL.
 */
export function refusal(req: { method?: string; path?: string; graphql?: string }, writeActions: boolean): string | null {
  if (req.graphql !== undefined) {
    if (writesGraphql(req.graphql)) return 'GraphQL mutations and subscriptions are disabled: writes never use GraphQL';
    return null;
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (!/^[A-Z]+$/.test(method)) return 'bad method';
  const path = req.path ?? '';
  if (!path || path.startsWith('-') || /\s/.test(path)) return 'bad path';
  if (/^\/?(api\/v4\/)?graphql\b/.test(path)) return 'GraphQL goes through glabGraphql';
  if (method !== 'GET' && !writeActions) return method + ' is disabled (gitlab.writeActions is false)';
  return null;
}

/** "glab api -i" prints the status line and headers, a blank line, then the body. Without them, all of it is body. */
export function splitHeaders(raw: string): { httpStatus: number | null; headers: Record<string, string>; body: string } {
  // glab may print notices (a deprecation warning, say) before the status line: start at the first line that is one
  const at = raw.search(/^HTTP\/[\d.]+\s+\d{3}/m);
  const out = at > 0 ? raw.slice(at) : raw;
  const m = /^HTTP\/[\d.]+\s+(\d{3})[^\n]*\r?\n/.exec(out);
  if (!m) return { httpStatus: null, headers: {}, body: out };
  const end = /\r?\n\r?\n/.exec(out.slice(m[0].length - 1));
  const headerBlock = end ? out.slice(m[0].length, m[0].length - 1 + end.index) : out.slice(m[0].length);
  const body = end ? out.slice(m[0].length - 1 + end.index + end[0].length) : '';
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { httpStatus: Number(m[1]), headers, body };
}

function holdFrom(headers: Record<string, string>, now: number): { holdUntil: number | null; remaining: number | null } {
  let holdUntil: number | null = null;
  const ra = headers['retry-after'];
  if (ra) {
    const secs = Number(ra);
    const at = Number.isFinite(secs) ? now + secs * 1000 : Date.parse(ra);
    if (Number.isFinite(at)) holdUntil = at;
  }
  const remainingRaw = headers['ratelimit-remaining'];
  const remaining = remainingRaw !== undefined && Number.isFinite(Number(remainingRaw)) ? Number(remainingRaw) : null;
  const reset = Number(headers['ratelimit-reset']);
  if (remaining !== null && remaining <= 0 && Number.isFinite(reset) && reset > 0) holdUntil = Math.max(holdUntil ?? 0, reset * 1000);
  return { holdUntil, remaining };
}

function classify(httpStatus: number | null, text: string): ApiStatus {
  const code = httpStatus ?? Number(/\b(401|403|404|429)\b/.exec(text)?.[1] ?? NaN);
  if (code === 429 || /rate limit|too many requests/i.test(text)) return 'rate-limited';
  if (code === 401) return 'auth';
  if (code === 403) return 'forbidden';
  if (code === 404) return 'not-found';
  return classifyFailure(text) === 'auth' ? 'auth' : 'error';
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);

async function call(args: string[], deps: GlabDeps): Promise<ApiResult> {
  const now = (deps.now ?? Date.now)();
  const empty = { body: null, httpStatus: null, headers: {}, holdUntil: null, rateLimitRemaining: null };
  // Tests never reach the real glab: without an injected runner, spawning is refused under node --test.
  if (!deps.run && process.env.NODE_TEST_CONTEXT) return { ...empty, status: 'refused', error: 'real glab is never spawned under tests' };
  const bin = deps.bin === undefined ? findBin('glab') : deps.bin;
  if (!bin) return { ...empty, status: 'error', error: 'glab is not installed' };
  const r = await (deps.run ?? runGlab)(bin, args, home());
  const { httpStatus, headers, body } = splitHeaders(r.stdout);
  const { holdUntil, remaining } = holdFrom(headers, now);
  let parsed: unknown = body;
  try { parsed = JSON.parse(body); } catch { /* a trace is plain text */ }
  // 304 (a conditional GET that matched): glab exits 1 and prints the status line only. Not a failure; glabRest puts the stored body back.
  const notModified = httpStatus === 304;
  const failed = (r.code !== 0 && !notModified) || (httpStatus !== null && httpStatus >= 400);
  if (!failed) return { status: 'ok', body: parsed, httpStatus, headers, holdUntil, rateLimitRemaining: remaining };
  const text = r.stderr + '\n' + (typeof parsed === 'string' ? parsed : JSON.stringify(parsed ?? ''));
  return { status: classify(httpStatus, text), body: parsed, httpStatus, headers, holdUntil, rateLimitRemaining: remaining, error: oneLine(r.stderr || body) };
}

/** Request headers a read may add (a Range for a log tail). Credentials, cookies and method overrides (a GET turned into a write) are never ours to set. */
const FORBIDDEN_HEADERS = /^(authorization|private-token|job-token|deploy-token|cookie|host|x-http-method-override|x-http-method|x-method-override)$/i;
export function headerRefusal(headers: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(k) || FORBIDDEN_HEADERS.test(k)) return 'header ' + k + ' is not allowed';
    if (/[\r\n\0]/.test(v)) return 'header ' + k + ' contains a newline or NUL';
  }
  return null;
}

/** A REST call. path is relative to /api/v4 ("projects/a%2Fb/pipelines/1/jobs?include_retried=true"). */
export async function glabRest(path: string, deps: GlabDeps, method = 'GET', headers: Record<string, string> = {}): Promise<ApiResult> {
  // reads only: every write goes through glabWrite and its endpoint allowlist, whatever writeActions says
  const why = method.toUpperCase() !== 'GET' ? method + ' goes through glabWrite' : refusal({ method, path }, deps.writeActions === true) ?? headerRefusal(headers);
  if (why) return { status: 'refused', body: null, httpStatus: null, headers: {}, holdUntil: null, rateLimitRemaining: null, error: why };
  // "-X GET" always: glab switches to POST by itself as soon as a field is passed.
  const extra = Object.entries(headers).flatMap(([k, v]) => ['-H', k + ': ' + v]);
  if (!etagEligible(method, path, headers)) return call(['api', '-i', '-X', method.toUpperCase(), ...extra, path], deps);
  return revalidated(path, deps);
}

/**
 * A read of the etag allowlist (src/gitlab/etag.ts): sent with If-None-Match when an answer is stored, a 304 gives the stored body
 * back as the same ok result a full answer would (httpStatus 200, the fresh headers so the rate-limit hold still works), a 200 with an
 * etag and a body of at most 1 MB is stored. Only 200s are ever stored.
 */
async function revalidated(path: string, deps: GlabDeps): Promise<ApiResult> {
  const now = (deps.now ?? Date.now)();
  const stored = readEtag(path, now);
  const r = await call(['api', '-i', '-X', 'GET', ...(stored ? ['-H', 'If-None-Match: ' + stored.etag] : []), path], deps);
  if (r.status !== 'ok') return r;
  if (r.httpStatus === 304) return stored ? { ...r, body: stored.body, httpStatus: 200 } : { ...r, status: 'error', error: 'HTTP 304 without a stored answer' };
  const etag = r.headers['etag'];
  if (r.httpStatus === 200 && etag && JSON.stringify(r.body).length <= ETAG_MAX_BODY) writeEtag(path, etag, r.body, now);
  return r;
}

/**
 * The write fence, checked on top of refusal() even when gitlab.writeActions is true. This module must never be able
 * to merge, cancel, rebase or play a job: only these four endpoints exist, matched whole (no query string, no trailing
 * slash), so /merge, /rebase, /approve, merge_trains, pipelines, jobs/:id/play and jobs/:id/cancel can never match.
 * The one job write is the MANUAL retry of a failed job (owner decision 2026-11-27): POST jobs/:id/retry, reached only from
 * sb dash's r key after a y confirmation (src/gitlab/retry.ts re-reads the job and refuses manual and shipping jobs).
 * Auto-retry, cancel, merge and play stay forbidden.
 */
const ENC = '[A-Za-z0-9._-]+(?:%2F[A-Za-z0-9._-]+)+';
const WRITE_ALLOWED: Array<{ method: string; path: RegExp }> = [
  { method: 'PUT', path: new RegExp('^projects/' + ENC + '/merge_requests/\\d+$') },
  { method: 'POST', path: new RegExp('^projects/' + ENC + '/merge_requests/\\d+/notes$') },
  { method: 'PUT', path: new RegExp('^projects/' + ENC + '/merge_requests/\\d+/discussions/[0-9a-f]+$', 'i') },
  { method: 'POST', path: new RegExp('^projects/' + ENC + '/jobs/\\d+/retry$') },
];

export function writeRefusal(method: string, path: string): string | null {
  const ok = WRITE_ALLOWED.some((a) => a.method === method && a.path.test(path));
  return ok ? null : method + ' ' + path + ' is not an allowed write endpoint';
}

/** A light write (title, labels, a note, resolving a thread). Opt-in: refused unless deps.writeActions is true. Fields go as -f (raw): -F would read a file for a value starting with "@". */
export async function glabWrite(method: 'PUT' | 'POST', path: string, fields: Record<string, string>, deps: GlabDeps): Promise<ApiResult> {
  const refused = (error: string): ApiResult => ({ status: 'refused', body: null, httpStatus: null, headers: {}, holdUntil: null, rateLimitRemaining: null, error });
  const why = refusal({ method, path }, deps.writeActions === true) ?? writeRefusal(method, path);
  if (why) return refused(why);
  const args = ['api', '-i', '-X', method, path];
  for (const [k, v] of Object.entries(fields)) {
    if (/[\r\n\0]/.test(v)) return refused('field ' + k + ' contains a newline or NUL');
    args.push('-f', k + '=' + v);
  }
  return call(args, deps);
}

/** A GraphQL query. Sent with -f (raw string): -F would read a file for a value starting with "@". */
export async function glabGraphql(query: string, deps: GlabDeps): Promise<ApiResult> {
  const why = refusal({ graphql: query }, deps.writeActions === true);
  if (why) return { status: 'refused', body: null, httpStatus: null, headers: {}, holdUntil: null, rateLimitRemaining: null, error: why };
  return call(['api', 'graphql', '-i', '-f', 'query=' + query], deps);
}
