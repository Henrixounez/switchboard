/**
 * The I/O half of the cloud sessions: a headless claude asked for the list (from the dashboard's loop only), and cloud.json, which
 * is all every other command reads. The request is internal to the CLI and may change in any release: every failure says why.
 * The CLI refuses it to programs started inside a Claude Code session, on purpose: the environment is passed on as it is.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cloudConfig, type Config } from '../config.ts';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { summarizerDir } from '../summary.ts';
import { claudeBin } from '../terminal/open-tab.ts';
import { CLOUD_ID, oneLine, parseCloudList, type CloudEntry, type CloudResult } from './sessions.ts';

export const CLOUD_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--settings', '{"remoteControlAtStartup":false}'];
export const FETCH_TIMEOUT_MS = 20_000;
/** Rows of the last good answer are shown for this long, then only the reason. */
export const STALE_MS = 10 * 60_000;

export type CloudRunner = (signal?: AbortSignal) => Promise<CloudResult>;

/** Refused under node --test and SWITCHBOARD_NO_SPAWN: no test ever starts the real claude. */
const muted = (): boolean => !!process.env.NODE_TEST_CONTEXT || process.env.SWITCHBOARD_NO_SPAWN === '1';

export type CliAnswer = { ok: true; response: unknown } | { ok: false; reason: string };

/** initialize, then one control request, over stream-json; stdin closed on the answer, the child killed after `timeoutMs`. */
export function askCli(request: Record<string, unknown>, deps: { spawnFn?: typeof spawn; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CliAnswer> {
  const spawnFn = deps.spawnFn ?? spawn;
  if (spawnFn === spawn && muted()) return Promise.resolve({ ok: false, reason: 'not started (test run)' });
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;
  return new Promise((resolve) => {
    let result: CliAnswer | null = null;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      // summarizerDir: gather.ts hides the session file this child registers while it lives
      mkdirSync(summarizerDir(), { recursive: true });
      child = spawnFn(claudeBin(), CLOUD_ARGS, { cwd: summarizerDir(), stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, SWITCHBOARD_DISABLE: '1' }, signal: deps.signal, killSignal: 'SIGKILL' });
    } catch (e) {
      return resolve({ ok: false, reason: 'cannot start claude: ' + (e as Error).message });
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const end = (failure: string) => { clearTimeout(timer); resolve(result ?? { ok: false, reason: timedOut ? 'no answer after ' + Math.round(timeoutMs / 1000) + 's' : failure }); };
    const ask = (id: string, req: Record<string, unknown>) => child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: id, request: req }) + '\n');
    const done = (r: CliAnswer) => { result = r; child.stdin!.end(); };
    let buf = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      const lines = (buf + d).split('\n');
      buf = lines.pop()!;
      for (const line of lines) {
        let o: any;
        try { o = JSON.parse(line); } catch { continue; }
        const r = o?.type === 'control_response' ? o.response : null;
        if (!r || result || (r.request_id !== '1' && r.request_id !== '2')) continue;
        if (r.subtype !== 'success') done({ ok: false, reason: oneLine(r.error, 200) || 'the request was refused' });
        else if (r.request_id === '1') ask('2', request);
        else done({ ok: true, response: r.response });
      }
    });
    child.on('error', (e) => end('cannot start claude: ' + e.message));
    child.on('close', (code) => end('claude exited ' + code + ' without an answer'));
    child.stdin!.on('error', () => { /* the child died before reading: its exit says why */ });
    ask('1', { subtype: 'initialize' });
  });
}

export async function runCloudList(deps: Parameters<typeof askCli>[1] = {}): Promise<CloudResult> {
  const r = await askCli({ subtype: 'list_cloud_sessions' }, deps);
  return r.ok ? parseCloudList(r.response) : r;
}

export function cloudFile(): string { return join(stateDir(), 'cloud.json'); }

interface CloudCache { attemptedAt: number; fetchedAt: number | null; error: string | null; truncated: boolean; sessions: CloudEntry[] }

function readCache(): CloudCache | null {
  const c = readJson<CloudCache>(cloudFile());
  if (!c || typeof c.attemptedAt !== 'number' || !Array.isArray(c.sessions)) return null;
  return { ...c, sessions: c.sessions.filter((s) => !!s && typeof s.id === 'string' && CLOUD_ID.test(s.id) && typeof s.title === 'string') };
}

/** What the cache holds now: the rows while they are under STALE_MS old, and why the list is missing, late or cut. Never fetches. */
export function readCloud(cfg: Config, now: number): { sessions: CloudEntry[]; notice: string | null } {
  const c = cloudConfig(cfg).enabled ? readCache() : null;
  if (!c) return { sessions: [], notice: null };
  const fresh = c.fetchedAt !== null && now - c.fetchedAt < STALE_MS;
  const notice = c.error ? 'cloud list unavailable: ' + c.error
    : !fresh ? 'cloud list unavailable: last read ' + Math.floor((now - (c.fetchedAt ?? 0)) / 60_000) + 'm ago (sb dash reads it)'
    : c.truncated ? 'cloud list truncated by the service' : null;
  return { sessions: fresh ? c.sessions : [], notice };
}

let running: { done: Promise<void>; abort: AbortController } | null = null;

/** The dashboard's loop: one fetch at a time, every pollSeconds, written to cloud.json. null when nothing is due; never rejects. */
export function refreshCloud(cfg: Config, deps: { run?: CloudRunner; now?: () => number; /** Two answers in a row, both read: what the alerts compare. */ changed?: (prev: CloudEntry[], next: CloudEntry[]) => void } = {}): Promise<void> | null {
  const c = cloudConfig(cfg);
  if (!c.enabled || running || (!deps.run && muted())) return null;
  const now = deps.now ?? Date.now;
  const last = readCache();
  if (last && Math.abs(now() - last.attemptedAt) < c.pollSeconds * 1000) return null;
  const abort = new AbortController();
  const run = deps.run ?? ((signal) => runCloudList({ signal }));
  const done = Promise.resolve()
    .then(() => run(abort.signal))
    .catch((e: Error): CloudResult => ({ ok: false, reason: oneLine(e.message, 200) }))
    .then((r) => {
      if (abort.signal.aborted) return;
      const at = now();
      const prev = readCache();
      const next: CloudCache = r.ok
        ? { attemptedAt: at, fetchedAt: at, error: null, truncated: r.truncated, sessions: r.sessions }
        : { attemptedAt: at, fetchedAt: prev?.fetchedAt ?? null, error: r.reason, truncated: prev?.truncated ?? false, sessions: prev?.sessions ?? [] };
      // titles and summaries may hold secrets: readable by you alone
      writeJsonAtomic(cloudFile(), next, 0o600);
      // after a long silence there is nothing to compare with: everything would be news at once
      if (r.ok && prev && prev.fetchedAt !== null && at - prev.fetchedAt < STALE_MS) deps.changed?.(prev.sessions, r.sessions);
    })
    .catch(() => { /* a full disk must not stop the dashboard */ })
    .finally(() => { running = null; });
  running = { done, abort };
  return done;
}

/** The dashboard closes: a child still asking must not hold the command open. */
export function abortCloud(): void {
  running?.abort.abort();
}
