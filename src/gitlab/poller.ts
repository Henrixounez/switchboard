import { findBin } from '../project/forge.ts';
import { logError } from '../state/store.ts';
import type { GitlabConfig } from '../config.ts';
import { fetchFleet, fetchJob, fetchMrState, fetchPipelineJobs, fetchTestReport, fetchTraceTail, fetchTrains } from './api.ts';
import { appendFleetEvents, mergeReport, readDashAlive, readFleetCache, readFocus, readKick, setFocus, writeFleetCache, writeJobs, writeTrace, writeTraceLog, type FleetCache } from './cache.ts';
import { afterFleet, type Lot2Deps } from './extras.ts';
import { afterFleetLot3, readTrainHeads } from './lot3.ts';
import { patchBeyond, pendingMerge, readBeyond } from './lot3-cache.ts';
import { runUnits, stopOf, unit } from './pool.ts';
import { mergeLeft, trainDepartures } from './train-ledger.ts';
import { releaseBusy, releaseTick } from './release-watch.ts';
import { carryForward, diffFleet } from './diff.ts';
import type { ApiResult, GlabDeps } from './glab.ts';
import type { CiStatus, Fleet, FleetEvent, TrainCarInfo } from './types.ts';

const ACTIVE: ReadonlySet<CiStatus> = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'canceling']);
const JOB_DONE: ReadonlySet<CiStatus> = new Set(['success', 'failed', 'canceled', 'skipped', 'manual']);
const TRAINS_SKIP_MS = 60 * 60_000;
/** After a push: poll this often for this long, so the new pipeline shows within seconds of GitLab creating it. */
const KICK_WINDOW_MS = 3 * 60_000;
const KICK_INTERVAL_MS = 10_000;
/** A push needs a moment before GitLab has the pipeline: the first poll after a kick waits this long. */
const KICK_DELAY_MS = 3_000;
const DASH_ALIVE_MS = 15_000;

export function gitlabEnabled(cfg: Pick<GitlabConfig, 'enabled'> | undefined, find: (name: string) => string | null = findBin): boolean {
  if (!cfg) return false;
  return cfg.enabled === true || (cfg.enabled === 'auto' && !!find('glab'));
}

/** Something is moving: a pipeline queued or running (downstream included), or a merge train car. */
export function fleetActive(f: Fleet | null): boolean {
  return !!f?.mrs.some((m) => (m.pipeline && (ACTIVE.has(m.pipeline.status) || m.pipeline.downstream.some((d) => ACTIVE.has(d.status)))) || !!m.train);
}

/** Delay before the next fleet call after an error: base doubled per consecutive error, capped. */
export function backoffMs(cfg: GitlabConfig, consecutiveErrors: number): number {
  const base = cfg.activeSeconds * 1000;
  return Math.min(base * 2 ** Math.max(0, consecutiveErrors - 1), cfg.maxBackoffMinutes * 60_000);
}

/**
 * Fleet + focused-job polling, driven by tick(). All state lives in gitlab/fleet.json so a restarted watcher
 * inherits the cadence and the auth backoff. Read-only: every call goes through the runner's GET-only fence.
 */
export class GitlabPoller {
  readonly cfg: GitlabConfig;
  readonly glab: GlabDeps;
  readonly now: () => number;
  private lastFocusAt = 0;
  /** Set by enrich when a read answered auth or rate-limited: the tick stops calling. */
  private stopped: ApiResult | null = null;

  readonly lot2: Lot2Deps;

  constructor(cfg: GitlabConfig, glab: GlabDeps, now: () => number = Date.now, lot2: Lot2Deps = {}) {
    this.cfg = cfg;
    this.glab = { ...glab, writeActions: cfg.writeActions, now };
    this.now = now;
    this.lot2 = { trace: cfg.trace, ...lot2 };
  }

  /** Whether the watcher should stay up for us: something moves, or a job log is followed. */
  wantsAlive(): boolean {
    const c = readFleetCache();
    const now = this.now();
    if (c?.holdUntil && now < c.holdUntil && c.status === 'auth') return false;
    const kick = readKick();
    const dash = readDashAlive();
    return fleetActive(c?.fleet ?? null) || pendingMerge(now) || releaseBusy(now) || readFocus() !== null || (kick !== null && now - kick < KICK_WINDOW_MS) || (dash !== null && now - dash < DASH_ALIVE_MS);
  }

  /** Does whatever is due. Never throws. */
  async tick(): Promise<string[]> {
    const did: string[] = [];
    try {
      if (await this.focusTick()) did.push('focus');
      if (await this.fleetTick()) did.push('fleet');
    } catch (e) {
      logError('gitlab-poller', e);
    }
    return did;
  }

  private held(c: FleetCache | null, now: number): boolean {
    return !!(c?.holdUntil && now < c.holdUntil);
  }

  /** Record a failed call on the shared state: auth and rate limits hold every call, not only the fleet. */
  private failed(c: FleetCache | null, r: ApiResult, now: number): FleetCache {
    const errors = (c?.consecutiveErrors ?? 0) + 1;
    let hold: number | null = r.holdUntil;
    let nextAt = now + backoffMs(this.cfg, errors);
    if (r.status === 'auth') hold = now + this.cfg.authBackoffMinutes * 60_000;
    else if (r.status === 'rate-limited') hold = Math.max(hold ?? 0, nextAt);
    if (hold) nextAt = Math.max(nextAt, hold);
    const next: FleetCache = {
      fetchedAt: c?.fetchedAt ?? 0,
      fleet: c?.fleet ?? null,
      status: r.status === 'ok' ? 'error' : r.status,
      error: r.error,
      attemptedAt: now,
      nextAt,
      holdUntil: hold,
      consecutiveErrors: errors,
      ...(c?.trainsSkip ? { trainsSkip: c.trainsSkip } : {}),
    };
    writeFleetCache(next);
    return next;
  }

  async fleetTick(): Promise<boolean> {
    const now = this.now();
    const c = readFleetCache();
    const kick = readKick();
    const kicked = kick !== null && kick > (c?.attemptedAt ?? 0) && now >= kick + KICK_DELAY_MS;
    if (this.held(c, now) || (c && now < c.nextAt && !kicked)) return false;
    const got = await fetchFleet(this.glab, now);
    if (!got.value) {
      this.failed(c, got.result, now);
      return true;
    }
    let fleet = got.value;
    if (this.cfg.projects) {
      const allow = new Set(this.cfg.projects);
      fleet = { ...fleet, mrs: fleet.mrs.filter((m) => allow.has(m.projectPath)) };
    }
    const trainsSkip = { ...(c?.trainsSkip ?? {}) };
    const trainCars: Record<string, TrainCarInfo[]> = {};
    // one read per project, side by side; what they change (the MRs' train, the skip list, the departure ledger) is applied in project order
    const trainUnits = [...new Set(fleet.mrs.map((m) => m.projectPath))].filter((path) => !((trainsSkip[path] ?? 0) > now)).map((path) => unit({
      read: () => fetchTrains(path, this.glab),
      stop: stopOf,
      apply: (t) => {
        if (t.value) {
          for (const m of fleet.mrs) if (m.projectPath === path) m.train = t.value.get(m.iid) ?? null;
          if (t.cars?.length) trainCars[path] = t.cars;
          delete trainsSkip[path];
          // a car on the previous poll's train and not on this one: noted for the train detail's HISTORY (merged, restarted or dropped is decided there)
          const left = trainDepartures(c?.fleet?.trains?.[path], t.cars ?? [], now);
          if (left.length) {
            try { patchBeyond(path, { trainLeft: mergeLeft(readBeyond()[path]?.trainLeft, left, now) }); } catch (e) { logError('gitlab-train-left', e); }
          }
        } else if (t.result.status === 'forbidden' || t.result.status === 'not-found') {
          trainsSkip[path] = now + TRAINS_SKIP_MS; // no merge trains on this project (or no access): stop asking for a while
        }
      },
    }));
    const trainsStopped = await runUnits(trainUnits);
    if (trainsStopped) {
      this.failed(c, trainsStopped, now);
      return true;
    }
    const prev = c?.fleet ?? null;
    const heads = await readTrainHeads(fleet, prev, this.glab, now);
    if (heads.stopped) {
      this.failed(c, heads.stopped, now);
      return true;
    }
    if (Object.keys(heads.heads).length) fleet = { ...fleet, heads: heads.heads };
    // every car of each train read this tick (the train diagram); a project whose train is empty, or was not read, has none
    if (Object.keys(trainCars).length) fleet = { ...fleet, trains: trainCars };
    const next = carryForward(prev, fleet);
    const events = await this.enrich(diffFleet(prev, next), prev, next);
    appendFleetEvents(events, this.cfg.eventsKeep);
    const rateHold = got.result.rateLimitRemaining !== null && got.result.rateLimitRemaining < 10 ? got.result.holdUntil : null;
    let interval = (fleetActive(next) || pendingMerge(now) || releaseBusy(now) ? this.cfg.activeSeconds : this.cfg.idleSeconds) * 1000;
    if (kick !== null && now - kick < KICK_WINDOW_MS) interval = Math.min(interval, KICK_INTERVAL_MS);
    writeFleetCache({
      fetchedAt: now,
      fleet: next,
      status: 'ok',
      attemptedAt: now,
      nextAt: Math.max(now + interval, rateHold ?? 0),
      holdUntil: rateHold,
      consecutiveErrors: 0,
      ...(Object.keys(trainsSkip).length ? { trainsSkip } : {}),
    });
    if (this.stopped) {
      this.failed(readFleetCache(), this.stopped, now);
      return true;
    }
    // lot 2 reads after the fleet is saved: a slow or failing one never delays the fleet answer
    const stopped = await afterFleet({ glab: this.glab, now, prev, next, events, deps: this.lot2 }).catch((e) => {
      logError('gitlab-lot2', e);
      return null;
    });
    if (stopped) {
      this.failed(readFleetCache(), stopped, now);
      return true;
    }
    let projects: ReturnType<NonNullable<Lot2Deps['projects']>> = [];
    try {
      projects = this.lot2.projects?.() ?? [];
    } catch (e) {
      logError('gitlab-projects', e);
    }
    const stopped3 = await afterFleetLot3({ glab: this.glab, now, prev, next, events, cfg: this.cfg, projects }).catch((e) => {
      logError('gitlab-lot3', e);
      return null;
    });
    if (stopped3) {
      this.failed(readFleetCache(), stopped3, now);
      return true;
    }
    // the release lanes of pinned projects (lots 2 and 4): their own small read budget, after everything else
    try {
      const pinned = projects.filter((p) => p.cfg.pinned === true).map((p) => p.projectPath);
      if (pinned.length) {
        const rel = await releaseTick({ glab: this.glab, now, pinned, beyond: readBeyond() });
        appendFleetEvents(rel.events, this.cfg.eventsKeep);
        if (rel.stopped) this.failed(readFleetCache(), rel.stopped, now);
      }
    } catch (e) {
      logError('gitlab-release', e);
    }
    return true;
  }

  /**
   * Fill what the fleet query cannot say: failed job ids and failure_reason (REST jobs), the failing test cases
   * (saved before anyone retries: a retry overwrites GitLab's report), and whether a vanished MR was merged or closed.
   */
  private async enrich(events: FleetEvent[], prev: Fleet | null, next: Fleet): Promise<FleetEvent[]> {
    const byKey = new Map([...(prev?.mrs ?? []), ...next.mrs].map((m) => [m.key, m]));
    const jobsDone = new Map<number, Awaited<ReturnType<typeof fetchPipelineJobs>>['value']>();
    const out: FleetEvent[] = [];
    this.stopped = null;
    const halt = (r: ApiResult) => {
      if (r.status === 'auth' || r.status === 'rate-limited') this.stopped = r;
    };
    for (const e of events) {
      if (this.stopped) {
        if (e.type !== 'train-car-dropped') out.push(e); // an auth or rate-limit answer holds every further call; a dropped car cannot be verified, so it is no alert
        continue;
      }
      const mr = byKey.get(e.mr);
      if (e.type === 'train-car-dropped') {
        // the trains read and the fleet read are two requests: only an MR that still reads opened was dropped (a merged one just left the train)
        const s = mr ? await fetchMrState(mr.projectPath, mr.iid, this.glab) : null;
        if (s && !s.value) halt(s.result);
        if (s?.value?.state === 'opened') out.push(e);
        continue;
      }
      if ((e.type === 'first-job-failed' || e.type === 'job-failed') && mr && typeof e.pipelineId === 'number') {
        const pid = e.pipelineId;
        if (!jobsDone.has(pid)) {
          const jobs = await fetchPipelineJobs(mr.projectPath, pid, this.glab);
          jobsDone.set(pid, jobs.value);
          if (jobs.value) writeJobs({ fetchedAt: this.now(), pipelineId: pid, jobs: jobs.value });
          else halt(jobs.result);
          const report = this.stopped ? null : await fetchTestReport(mr.projectPath, pid, this.glab);
          if (report?.value) mergeReport(pid, report.value, this.now());
          else if (report) halt(report.result);
        }
        const j = jobsDone.get(pid)?.filter((x) => x.name === e.job && x.status === 'failed').sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
        out.push(j ? { ...e, jobId: j.id, failureReason: j.failureReason, jobUrl: j.webUrl } : e);
        continue;
      }
      if (e.type === 'mr-left' && mr) {
        const s = await fetchMrState(mr.projectPath, mr.iid, this.glab);
        if (!s.value) halt(s.result);
        const st = s.value?.state;
        out.push(st === 'merged' ? { ...e, type: 'mr-merged', mergedAt: s.value?.mergedAt ?? null, mergeSha: s.value?.mergeCommitSha ?? s.value?.squashCommitSha ?? null } : st === 'closed' ? { ...e, type: 'mr-closed' } : e);
        continue;
      }
      out.push(e);
    }
    return out;
  }

  async focusTick(): Promise<boolean> {
    const now = this.now();
    const f = readFocus();
    if (!f) return false;
    if (now - f.setAt > this.cfg.focusMaxMinutes * 60_000) {
      setFocus(null);
      return false;
    }
    const c = readFleetCache();
    if (this.held(c, now) || now - this.lastFocusAt < this.cfg.focusSeconds * 1000) return false;
    this.lastFocusAt = now;
    const job = await fetchJob(f.projectPath, f.jobId, this.glab);
    if (!job.value) {
      if (job.result.status === 'auth' || job.result.status === 'rate-limited') this.failed(c, job.result, now);
      else if (job.result.status === 'not-found' || job.result.status === 'forbidden') setFocus(null);
      return true;
    }
    const tail = await fetchTraceTail(f.projectPath, f.jobId, this.glab, this.cfg.trace);
    if (tail.value) {
      writeTrace({ fetchedAt: now, jobId: f.jobId, status: job.value.status, tail: tail.value });
      writeTraceLog(f.jobId, tail.value.sectionText || tail.value.text);
    }
    else if (tail.result.status === 'auth' || tail.result.status === 'rate-limited') this.failed(c, tail.result, now);
    if (JOB_DONE.has(job.value.status)) setFocus(null); // the log is final: one last read was enough
    return true;
  }
}
