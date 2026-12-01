import { loadConfig, type Config } from '../config.ts';
import { decide, type Decision } from '../notify/decide.ts';
import type { NotifyBackend } from '../notify/backend.ts';
import { deliver } from '../notify/deliver.ts';
import { smartQuiet } from '../notify/smart-quiet.ts';
import { readGitFs, type GitFs } from '../project/gitfs.ts';
import { readRuntime, readShown, updateShown } from '../state/runtime.ts';
import { listRecords, logError } from '../state/store.ts';
import type { HookRecord } from '../state/model.ts';
import { readAlertCursor, readFleetCache, readFleetEvents, readReport, readVerdicts, writeAlertCursor } from './cache.ts';
import { casesForJob, failedJobs, heuristicVerdict, mrFor, projectPathOf, type Verdict } from './session.ts';
import type { Fleet, FleetEvent, Mr } from './types.ts';
import { readSnoozes } from './lot3-cache.ts';
import { inQuietHours, isSnoozed } from './rules.ts';

/**
 * Lot 2 alerts: the first failed job of a pipeline posts one notification, through the same decide/quiet/backend path as the
 * session alerts. The shown entry is "ci:<session id>" so a session's own needs-you notification is never replaced, and the
 * watcher's sweep clears it when the owning tab comes to the front.
 */

export const CI_PREFIX = 'ci:';
/** A CI alert nobody looked at stops keeping the watcher up after this. */
export const CI_ALERT_TTL_MS = 30 * 60_000;

export interface Owner { id: string; title: string; tty: string | null }

/** The live session working on this MR's branch, the most recently active one when several are. */
export function ownerOf(mr: Mr, records: HookRecord[], gitFs: (cwd: string) => GitFs | null = readGitFs): Owner | null {
  const cands = records.filter((r) => r.state !== 'ended').filter((r) => {
    const g = gitFs(r.cwd);
    if (!g) return false;
    const fleet: Fleet = { username: '', fetchedAt: 0, mrs: [mr] };
    return mrFor(fleet, projectPathOf(g.originUrl), g.branch) !== null;
  }).sort((a, b) => b.lastEventAt - a.lastEventAt);
  const r = cands[0];
  return r ? { id: r.sessionId, title: r.name ?? (r.cwd.split('/').pop() || 'session'), tty: r.tty } : null;
}

/** Events after the cursor, in file order. A cursor trimmed out of the file falls back to its timestamp. */
export function eventsAfter(events: FleetEvent[], cursor: { id: string; at: number } | null): FleetEvent[] {
  if (!cursor) return [];
  const i = events.findIndex((e) => e.id === cursor.id);
  return i >= 0 ? events.slice(i + 1) : events.filter((e) => e.at > cursor.at);
}

/** Still true now: the alert is for the MR's current head pipeline and that job is still red (not retried, not re-running). */
export function stillRed(e: FleetEvent, fleet: Fleet | null): Mr | null {
  const mr = fleet?.mrs.find((m) => m.key === e.mr) ?? null;
  if (!mr || mr.pipeline?.id !== e.pipelineId) return null;
  return failedJobs(mr.pipeline).some((j) => j.name === e.job) ? mr : null;
}

export function ciMessage(e: FleetEvent, verdict: Verdict, firstCase: string | null): string {
  return String(e.job) + ' failed' + (firstCase ? ': ' + firstCase : '') + ' · ' + verdict.kind;
}

export interface CiAlertDeps {
  backend: NotifyBackend | null;
  /** The tty in front, to skip an alert for a tab the user is looking at. */
  frontTty?: () => Promise<string | null>;
  cfg?: Config;
  now?: number;
  records?: HookRecord[];
  gitFs?: (cwd: string) => GitFs | null;
  sound?: (name: string | null) => void;
}

/** Handle the new transition events. Returns the decisions taken, for tests. Never replays: the first run only sets the cursor. */
export async function processCiAlerts(deps: CiAlertDeps): Promise<Array<{ event: FleetEvent; decision: Decision; owner: Owner | null }>> {
  const now = deps.now ?? Date.now();
  const events = readFleetEvents();
  const cursor = readAlertCursor();
  const last = events[events.length - 1];
  if (!cursor) {
    // an empty file: every later event is new, whatever clock stamped it
    writeAlertCursor(last ? { id: last.id, at: last.at } : { id: '', at: 0 });
    return [];
  }
  const todo = eventsAfter(events, cursor);
  if (todo.length === 0) return [];
  const cfg = deps.cfg ?? loadConfig();
  const settleMs = cfg.notifications.settleSeconds * 1000;
  const out: Array<{ event: FleetEvent; decision: Decision; owner: Owner | null }> = [];
  let fleet: Fleet | null | undefined;
  let records: HookRecord[] | undefined;
  const handle = async (e: FleetEvent): Promise<void> => {
    fleet ??= readFleetCache()?.fleet ?? null;
    const mr = stillRed(e, fleet);
    if (!mr) return;
    if (isSnoozed(readSnoozes()[mr.key], mr, now)) return; // snoozed MR: its alerts are dropped, not delayed
    records ??= deps.records ?? listRecords();
    const owner = ownerOf(mr, records, deps.gitFs);
    const key = CI_PREFIX + (owner?.id ?? mr.key);
    const pid = mr.pipeline!.id!;
    const jobId = typeof e.jobId === 'number' ? e.jobId : null;
    const cv = jobId !== null ? readVerdicts(pid)?.jobs[String(jobId)] : undefined;
    const verdict: Verdict = cv && (cv.kind === 'infra' || cv.kind === 'retry-once' || cv.kind === 'fix' || cv.kind === 'unknown')
      ? { kind: cv.kind, retry: cv.retry, text: cv.text, source: 'classifier' }
      : heuristicVerdict(typeof e.failureReason === 'string' ? e.failureReason : null);
    const first = casesForJob(readReport(pid)?.report ?? null, String(e.job))[0];
    const front = owner?.tty && deps.frontTty ? await deps.frontTty().catch(() => null) : null;
    const decision = decide({
      state: 'failed',
      reason: { kind: 'error', detail: ciMessage(e, verdict, first ? first.name : null) },
      unseen: true,
      since: e.at,
      title: (owner ? owner.title + ' · ' : '') + '!' + mr.iid + ' CI',
      lastMessage: null,
      tabFrontmost: !!owner?.tty && owner.tty === front,
      quiet: readRuntime().quiet || inQuietHours(now, cfg.gitlab?.quietHours) || smartQuiet(cfg, now) !== null,
      cfg,
      shown: readShown()[key] ?? null,
    });
    out.push({ event: e, decision, owner });
    if (decision.action === 'post' && deps.backend) {
      const prev = readShown()[key];
      if (prev?.pid) await deps.backend.remove(key, prev.pid);
      const jobUrl = typeof e.jobUrl === 'string' && e.jobUrl ? e.jobUrl : null;
      const link = jobUrl ? { url: jobUrl, label: 'Open job' } : mr.webUrl ? { url: mr.webUrl, label: 'Open MR' } : null;
      const { pid: alertPid } = await deliver(
        { group: key, title: decision.title, message: decision.message, persistent: false, ...(owner ? { focus: owner.id } : { open: mr.webUrl }), ...(link ? { link } : {}), kind: 'ci-failed', sound: cfg.notifications.sounds.pipelineFailed ?? decision.sound, burst: { id: 'mr:' + mr.key, name: '!' + mr.iid, focus: owner?.id ?? null } },
        { backend: deps.backend, cfg, now, ...(deps.sound ? { sound: deps.sound } : {}) },
      );
      updateShown((m) => { m[key] = { kind: 'failed', since: e.at, backend: deps.backend!.name, pid: alertPid, postedAt: now }; });
    }
  };
  for (const e of todo) {
    if (e.type === 'first-job-failed') {
      if (now < e.at + settleMs) break; // settle: decide on a later pass, against a fresher fleet
      // one event failing (a notifier down, a bad record) never blocks the others, and is never replayed
      try {
        await handle(e);
      } catch (err) {
        logError('gitlab-alert', err);
      }
    }
    writeAlertCursor({ id: e.id, at: e.at });
  }
  return out;
}
