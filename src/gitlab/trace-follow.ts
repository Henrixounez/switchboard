import { parseTestProgress, type TestProgress } from '../dash/testprogress.ts';
import { glabRest, type ApiResult, type GlabDeps } from './glab.ts';
import { redactSecrets } from './parse.ts';
import { sanitize } from './sanitize.ts';

/**
 * Following one job's log while a log pane is open (the dashboard asks about every 5 s). Read-only REST
 * (GET projects/:id/jobs/:id/trace). Not the failure-brief tail of api.ts (fetchTraceTail: plain text, written to the cache).
 */

/** No more than one read of the same job's log per this long, whoever asks. */
export const TRACE_FOLLOW_MIN_MS = 4000;
const DEFAULT_LINES = 200;
const DEFAULT_TAIL_BYTES = 128 * 1024;

const SGR = /(\x1b\[[0-9;:]{0,32}m)/;
const SECTION_MARK = /section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]\r\n]*\])?\r?(?:\x1b\[0K)?/g;

/**
 * A log line made safe for a terminal: colours (SGR: ESC [ digits ; : m) are kept, every other escape sequence and control
 * character goes (a log is untrusted input: cursor moves, OSC 52 clipboard writes, bidi controls). A line that carried
 * colours and does not end on a reset gets one, so a colour never bleeds into the next row. A line holding a secret
 * loses its colours too, so the secret cannot hide between two codes.
 */
export function sgrOnly(line: string): string {
  const parts = line.split(SGR);
  const plain = parts.map((p, i) => (i % 2 ? '' : sanitize(p))).join('');
  const redacted = redactSecrets(plain);
  if (redacted !== plain) return redacted;
  const out = parts.map((p, i) => (i % 2 ? p : sanitize(p))).join('');
  const last = [...out.matchAll(/\x1b\[([0-9;:]*)m/g)].pop();
  const reset = !last || last[1] === '' || /^0*$/.test(last[1].replace(/[;:]/g, ''));
  return reset ? out : out + '\x1b[0m';
}

export interface TraceFollow {
  /** The last lines, ANSI colours kept (SGR only), secrets redacted. */
  lines: string[];
  /** Size of the whole log in bytes, as GitLab reports it (a running job's log grows). */
  totalBytes: number;
  /** false when totalBytes equals the sinceBytes the caller passed: nothing new since its last read. Always true without sinceBytes. */
  changed: boolean;
  /** Lines before these were left out (more than maxLines, or only the end of a long log was read). */
  truncated: boolean;
  /** The test count read over the WHOLE log, when the answer was the whole log: its header sits near the start, outside the lines kept. */
  tests?: TestProgress | null;
}

export interface TraceFollowResult {
  /** True when the read was refused because the same job was read less than TRACE_FOLLOW_MIN_MS ago: nothing was sent. */
  throttled: boolean;
  /** Milliseconds until a read is allowed again (0 when not throttled). */
  retryInMs: number;
  result: ApiResult | null;
  value: TraceFollow | null;
}

const lastRead = new Map<number, number>();
export function resetTraceFollow(): void { lastRead.clear(); }

/**
 * The per-job throttle every trace read goes through (the log pane's follow and the shard test counts alike): 0 when a read of
 * this job may be sent now (it is then recorded as sent), else the milliseconds until one may. So two readers never read the
 * same job twice within TRACE_FOLLOW_MIN_MS.
 */
export function claimTraceRead(jobId: number, now: number): number {
  const last = lastRead.get(jobId);
  if (last !== undefined && now - last >= 0 && now - last < TRACE_FOLLOW_MIN_MS) return TRACE_FOLLOW_MIN_MS - (now - last);
  lastRead.set(jobId, now);
  for (const [id, at] of lastRead) if (now - at > 10 * 60_000) lastRead.delete(id); // jobs nobody follows any more
  return 0;
}

/** Content-Range "bytes 6157-6656/6657" -> start and total. */
function contentRange(h: string | undefined): { start: number; total: number } | null {
  const m = /^bytes\s+(\d+)-\d+\/(\d+)$/i.exec(h ?? '');
  return m ? { start: Number(m[1]), total: Number(m[2]) } : null;
}

/** A raw log (or its end) -> its last lines. "\r" rewrites resolved per line, runner section markers dropped. */
export function followLines(raw: string, maxLines: number, dropFirst: boolean): { lines: string[]; truncated: boolean } {
  const cleaned = raw.replace(SECTION_MARK, '');
  let lines = cleaned.split('\n').map((l) => {
    const parts = l.split('\r').filter((p) => p !== '');
    return sgrOnly(parts.length ? parts[parts.length - 1] : '');
  });
  let truncated = false;
  if (dropFirst) {
    lines = lines.slice(1); // an end-of-log read starts mid-line
    truncated = true;
  }
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length > maxLines) {
    lines = lines.slice(-maxLines);
    truncated = true;
  }
  return { lines, truncated };
}

/**
 * The end of one job's log. Asks for the last tailBytes only (Range: bytes=-N): a finished job's log answers 206 with
 * its total in Content-Range; a running job's log ignores Range (verified 2026-11-27) and answers the whole log, which is cut here.
 * Refuses (throttled) to read the same job more than once every TRACE_FOLLOW_MIN_MS, failed reads included.
 */
export async function fetchTraceFollow(
  projectPath: string, jobId: number, deps: GlabDeps,
  opts: { sinceBytes?: number; maxLines?: number; tailBytes?: number } = {},
): Promise<TraceFollowResult> {
  const wait = claimTraceRead(jobId, (deps.now ?? Date.now)());
  if (wait > 0) return { throttled: true, retryInMs: wait, result: null, value: null };
  const tail = Math.max(1024, opts.tailBytes ?? DEFAULT_TAIL_BYTES);
  const result = await glabRest('projects/' + encodeURIComponent(projectPath) + '/jobs/' + jobId + '/trace', deps, 'GET', { Range: 'bytes=-' + tail });
  const maxLines = opts.maxLines ?? DEFAULT_LINES;
  const done = (value: TraceFollow | null): TraceFollowResult => ({ throttled: false, retryInMs: 0, result: { ...result, body: null }, value });
  // 416: a Range on an empty log is not satisfiable. That is an empty log, not a failure.
  if (result.httpStatus === 416) return done({ lines: [], totalBytes: 0, changed: opts.sinceBytes !== 0, truncated: false });
  if (result.status !== 'ok') return done(null);
  let text = typeof result.body === 'string' ? result.body : result.body == null ? '' : JSON.stringify(result.body);
  const range = result.httpStatus === 206 ? contentRange(result.headers['content-range']) : null;
  const totalBytes = range ? range.total : Buffer.byteLength(text);
  const tests = range ? null : parseTestProgress(followLines(text, Number.MAX_SAFE_INTEGER, false).lines);
  // a whole log (a running job ignores Range) can be tens of MB: only its end is worth cleaning
  let cut = (range?.start ?? 0) > 0;
  if (text.length > tail) {
    text = text.slice(-tail);
    cut = true;
  }
  const { lines, truncated } = followLines(text, maxLines, cut);
  return done({ lines, totalBytes, changed: opts.sinceBytes === undefined || opts.sinceBytes !== totalBytes, truncated, ...(tests ? { tests } : {}) });
}
