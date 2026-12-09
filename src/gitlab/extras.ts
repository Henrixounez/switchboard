import { existsSync } from 'node:fs';
import { logError } from '../state/store.ts';
import { fetchDurations, fetchMasterPipelines, fetchMrPipelines, fetchPipelineJobs, fetchTestReport, fetchThreads, fetchTraceTail } from './api.ts';
import { fetchPipelineNeeds } from './needs.ts';
import { runUnits, stopOf, unit, type Unit } from './pool.ts';
import {
  mergeReport, readDurations, readFleetCache, readHistory, readJobs, readMasterHistory, readNeeds, readReport, readThreads, readVerdicts, traceLogFile,
  writeDurations, writeHistory, writeJobs, writeMasterHistory, writeNeeds, writeThreads, writeTrace, writeTraceLog,
} from './cache.ts';
import { classifyJob, type RunCmd } from './classifier.ts';
import type { ApiResult, GlabDeps } from './glab.ts';
import { patchBeyond, readBeyond } from './lot3-cache.ts';
import { projectFor, type GitlabProject } from './projects.ts';
import { failedJobs, isActive } from './session.ts';
import { readReleaseState } from './release-watch.ts';
import { fillFailedJobs, failedJobOf } from './train-health.ts';
import type { Fleet, FleetEvent, Mr } from './types.ts';

/** What lot 2 adds to the poller: the project configs and how the classifier runs (replaced in tests). */
export interface Lot2Deps {
  projects?: () => GitlabProject[];
  runCmd?: RunCmd;
  trace?: { maxLines: number; maxBytes: number };
}

const DURATIONS_MAX_AGE = 6 * 3600_000;
const MASTER_HISTORY_MAX_AGE = 30 * 60_000;
const THREADS_MAX_AGE = 10 * 60_000;
/** A running child pipeline's jobs are read again at most this often; a failed read waits CHILD_RETRY_MS. */
const CHILD_ACTIVE_MAX_AGE = 2 * 60_000;
const CHILD_RETRY_MS = 5 * 60_000;
/** A running train car's pipeline jobs are read again at most this often. */
const CAR_ACTIVE_MAX_AGE = 60_000;
/** A car that left the train gets its failing job attributed (JAM alert) for this long after it left. */
const LEFT_ATTRIBUTE_MAX_AGE = 2 * 3600_000;
const childTried = new Map<number, number>();
/** Job dependencies (needs): one GraphQL read per pipeline id; a failed read waits NEEDS_RETRY_MS. */
const NEEDS_RETRY_MS = 5 * 60_000;
const needsTried = new Map<number, number>();

/** One classifier at a time for the whole watcher; a job without a verdict is tried again after CLASSIFIER_RETRY_MS. */
let classifierChain: Promise<unknown> = Promise.resolve();
const classified = new Map<string, number>();
const CLASSIFIER_RETRY_MS = 10 * 60_000;
export function classifierIdle(): Promise<unknown> { return classifierChain; }
export function resetClassifierState(): void {
  classified.clear();
  childTried.clear();
  needsTried.clear();
  classifierChain = Promise.resolve();
}

const stop = (r: ApiResult) => r.status === 'auth' || r.status === 'rate-limited';

const jobSig = (m: Mr | undefined, pipelineId: number) =>
  m?.pipeline?.id === pipelineId ? m.pipeline.stages.flatMap((s) => s.jobs.map((j) => j.name + ':' + j.status + ':' + j.retried)).join('|') : null;

/**
 * Lot 2's reads after each fleet poll, each bounded per tick. Returns the first auth or rate-limit answer, so the poller
 * holds every call (never probe a credential we cannot fix); other errors are skipped and retried on a later tick.
 */
export async function afterFleet(o: { glab: GlabDeps; now: number; prev: Fleet | null; next: Fleet; events: FleetEvent[]; deps: Lot2Deps }): Promise<ApiResult | null> {
  const { glab, now, prev, next, deps } = o;
  const byKey = new Map(next.mrs.map((m) => [m.key, m]));
  const prevByKey = new Map((prev?.mrs ?? []).map((m) => [m.key, m]));
  let projects: GitlabProject[] = [];
  try {
    projects = deps.projects?.() ?? [];
  } catch (e) {
    logError('gitlab-projects', e);
  }

  // Every step below plans its reads from the state it finds (the caps and budgets are counted while planning, in the order a
  // sequential run would take them), reads them side by side (pool.ts), then applies what they answered in that same order, so the
  // disk ends up as after a sequential run and the first auth / rate-limit answer (in plan order) is the one returned.

  // 1. red head pipelines, from the current state (an event is one-shot; a failed read must be caught up later):
  //    the attempts (job ids), the failing cases before any retry, the log tail for the brief, the project's classifier
  let reads = 0;
  let units: Array<Unit<any>> = [];
  const queuedJobs = new Set<number>();
  const queuedTraces = new Set<number>();
  const flush = (): Promise<ApiResult | null> => {
    const u = units;
    units = [];
    queuedJobs.clear();
    queuedTraces.clear();
    return runUnits(u);
  };
  for (const m of next.mrs) {
    const pid = m.pipeline?.id;
    const red = failedJobs(m.pipeline);
    if (typeof pid !== 'number' || red.length === 0) continue;
    if (!readJobs(pid) && !queuedJobs.has(pid) && reads < 4) {
      reads++;
      queuedJobs.add(pid);
      units.push(unit({
        read: () => fetchPipelineJobs(m.projectPath, pid, glab),
        stop: stopOf,
        apply: (r) => { if (r.value) writeJobs({ fetchedAt: now, pipelineId: pid, jobs: r.value }); },
      }));
      // the failing cases do not depend on the attempts: read beside them (a stop on the jobs read drops them, as it skipped them)
      if (!readReport(pid)) {
        units.push(unit({
          read: () => fetchTestReport(m.projectPath, pid, glab),
          stop: stopOf,
          apply: (rep) => { if (rep.value) mergeReport(pid, rep.value, now); },
        }));
      }
    }
    // a failed job without an id is resolved from the attempts: those are the answer of the read just queued
    if (queuedJobs.has(pid) && red.some((j) => j.id == null)) {
      const stopped = await flush();
      if (stopped) return stopped;
    }
    const attempts = readJobs(pid)?.jobs ?? [];
    const proj = projectFor(projects, m.projectPath);
    for (const j of red) {
      const jid = j.id ?? attempts.filter((a) => a.name === j.name && a.status === 'failed').sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]?.id ?? null;
      if (jid === null) continue;
      const wantTrace = !existsSync(traceLogFile(jid)) && !queuedTraces.has(jid) && reads < 4;
      if (wantTrace) {
        reads++;
        queuedTraces.add(jid);
      }
      units.push(unit({
        read: async () => (wantTrace ? fetchTraceTail(m.projectPath, jid, glab, deps.trace ?? {}) : null),
        stop: stopOf,
        apply: (t) => {
          if (t?.value) {
            writeTrace({ fetchedAt: now, jobId: jid, status: 'failed', tail: t.value });
            writeTraceLog(jid, t.value.sectionText || t.value.text);
          }
          const key = pid + ':' + jid;
          const tried = classified.get(key);
          if (proj?.cfg.ciFailures?.command?.length && !readVerdicts(pid)?.jobs[String(jid)] && (tried === undefined || now - tried > CLASSIFIER_RETRY_MS)) {
            classified.set(key, now);
            classifierChain = classifierChain.then(() => {
              // the classifier calls glab itself: it must not run while every call is held (auth, rate limit)
              const hold = readFleetCache()?.holdUntil;
              if (hold && Date.now() < hold) return null;
              return classifyJob(proj, pid, jid, Date.now, deps.runCmd);
            }).catch((err) => logError('ci-failures', err));
          }
        },
      }));
    }
  }
  {
    const stopped = await flush();
    if (stopped) return stopped;
  }

  // 2, 3, 4 and the list of 5 read different caches: one batch (flushed after 5's list is queued).
  units = [];
  // 2. durations for the ETA: one GraphQL call per project, every few hours
  const paths = [...new Set(next.mrs.map((m) => m.projectPath))];
  const durs = readDurations();
  const durPath = paths.find((pp) => !(durs[pp] && now - durs[pp].fetchedAt < DURATIONS_MAX_AGE)); // one project per tick
  if (durPath !== undefined) {
    const pp = durPath;
    const refs = [...new Set(next.mrs.filter((m) => m.projectPath === pp).map((m) => m.targetBranch).filter(Boolean))].slice(0, 3);
    units.push(unit({
      read: () => fetchDurations(pp, refs, glab),
      stop: stopOf,
      apply: (d) => {
        if (d.value) writeDurations(pp, { fetchedAt: now, ...d.value });
        // a failed read (no such project, an error) is tried again in half an hour, and the next project gets its turn
        else writeDurations(pp, { fetchedAt: now - DURATIONS_MAX_AGE + 30 * 60_000, mr: [], byRef: {} });
      },
    }));
  }

  // 3. each MR's pipeline history, refreshed when its head pipeline changes
  let hist = 0;
  for (const m of next.mrs) {
    if (!m.pipeline || hist >= 2) continue;
    const h = readHistory(m.key);
    if (h && h.headPipelineId === m.pipeline.id) continue;
    hist++;
    const headId = m.pipeline.id;
    units.push(unit({
      read: () => fetchMrPipelines(m.projectPath, m.iid, glab),
      stop: stopOf,
      apply: (r) => { if (r.value) writeHistory(m.key, { fetchedAt: now, headPipelineId: headId, pipelines: r.value }); },
    }));
  }

  // 4. unresolved review threads, refreshed when their count moves
  let thr = 0;
  for (const m of next.mrs) {
    const t = readThreads(m.key);
    if (m.discussions.unresolved === 0) {
      if (t && t.threads.length) units.push(unit({ read: async () => null, apply: () => writeThreads(m.key, { fetchedAt: now, unresolved: 0, threads: [] }) }));
      continue;
    }
    if (thr >= 2 || (t && t.unresolved === m.discussions.unresolved && now - t.fetchedAt < THREADS_MAX_AGE)) continue;
    thr++;
    const unresolved = m.discussions.unresolved;
    units.push(unit({
      read: () => fetchThreads(m.projectPath, m.iid, glab),
      stop: stopOf,
      apply: (r) => { if (r.value) writeThreads(m.key, { fetchedAt: now, unresolved, threads: r.value }); },
    }));
  }
  // 5. flake history: the failing cases of recent red target-branch pipelines, while one of our MRs is red. The list is read beside 2, 3 and 4;
  //    the reports of the pipelines it names (at most three, not depending on each other) beside 6 and 7.
  const redPaths = [...new Set(next.mrs.filter((m) => failedJobs(m.pipeline).length > 0).map((m) => m.projectPath))];
  const mh = readMasterHistory();
  const histPath = redPaths.slice(0, 1).find((pp) => !(mh[pp] && now - mh[pp].fetchedAt < MASTER_HISTORY_MAX_AGE));
  const listed: { v: Awaited<ReturnType<typeof fetchMasterPipelines>> | null } = { v: null };
  if (histPath !== undefined) {
    const target = next.mrs.find((m) => m.projectPath === histPath)?.targetBranch || 'master';
    units.push(unit({
      read: () => fetchMasterPipelines(histPath, glab, target, 'failed'),
      stop: stopOf,
      apply: (list) => { listed.v = list; },
    }));
  }
  {
    const stopped = await flush();
    if (stopped) return stopped;
  }
  if (histPath !== undefined) {
    const ids = listed.v?.value?.map((p) => p.id);
    if (ids) {
      for (const id of ids.filter((i) => !readReport(i)).slice(0, 3)) {
        units.push(unit({
          read: () => fetchTestReport(histPath, id, glab),
          stop: stopOf,
          apply: (rep) => { if (rep.value) mergeReport(id, rep.value, now); },
        }));
      }
      // stays due until every report is saved, a few per tick
      units.push(unit({ read: async () => null, apply: () => { if (ids.every((id) => readReport(id))) writeMasterHistory(histPath, { fetchedAt: now, pipelineIds: ids }); } }));
    }
  }

  // 6 and 7 are read beside the reports of 5.
  // 6. attempts of a pipeline we already hold jobs for, re-read when its jobs moved (a retry): the coverage reminder needs them
  let jobsRead = 0;
  for (const m of next.mrs) {
    const pid = m.pipeline?.id;
    if (typeof pid !== 'number' || jobsRead >= 2 || !readJobs(pid)) continue;
    const before = jobSig(prevByKey.get(m.key), pid);
    if (before === null || before === jobSig(m, pid)) continue;
    jobsRead++;
    units.push(unit({
      read: () => fetchPipelineJobs(m.projectPath, pid, glab),
      stop: stopOf,
      apply: (r) => { if (r.value) writeJobs({ fetchedAt: now, pipelineId: pid, jobs: r.value }); },
    }));
  }

  // 7. jobs of the downstream (child) pipelines of a failed or running head pipeline, for the GitLab tab's tree: once per pipeline id
  //    (jobs/<id>.json), again when its status moved or, while it runs, every CHILD_ACTIVE_MAX_AGE; at most two reads a tick
  let childReads = 0;
  const childPlanned = new Set<number>();
  for (const m of next.mrs) {
    const p = m.pipeline;
    if (!p || (p.status !== 'failed' && !isActive(p.status))) continue;
    for (const dn of p.downstream) {
      const id = dn.id;
      if (typeof id !== 'number' || !dn.projectPath || childReads >= 2 || childPlanned.has(id)) continue;
      const have = readJobs(id);
      if (have && have.status === dn.status && (!isActive(dn.status) || now - have.fetchedAt < CHILD_ACTIVE_MAX_AGE)) continue;
      if (now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
      childReads++;
      childPlanned.add(id);
      const dnPath = dn.projectPath;
      units.push(unit({
        read: () => fetchPipelineJobs(dnPath, id, glab),
        stop: stopOf,
        apply: (r) => {
          if (r.value) {
            childTried.delete(id);
            writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value, status: dn.status });
          } else childTried.set(id, now);
        },
      }));
    }
  }
  {
    const stopped = await flush();
    if (stopped) return stopped;
  }

  // 8. job dependencies (needs:) for the pipeline graph: the head pipeline of an MR that is running or failed, and its child
  //    pipelines whose jobs step 7 holds. Once per pipeline id (needs do not change inside a pipeline), at most two reads a tick.
  let needsReads = 0;
  const wanted: Array<{ projectPath: string; id: number; iid: number }> = [];
  for (const m of next.mrs) {
    const p = m.pipeline;
    if (!p || (p.status !== 'failed' && !isActive(p.status))) continue;
    if (typeof p.id === 'number' && typeof p.iid === 'number') wanted.push({ projectPath: m.projectPath, id: p.id, iid: p.iid });
    for (const dn of p.downstream) {
      if (typeof dn.id === 'number' && typeof dn.iid === 'number' && dn.projectPath && readJobs(dn.id)) wanted.push({ projectPath: dn.projectPath, id: dn.id, iid: dn.iid });
    }
  }
  const needsPlanned = new Set<number>();
  for (const w of wanted) {
    if (needsReads >= 2) break;
    if (readNeeds(w.id) || needsPlanned.has(w.id) || now - (needsTried.get(w.id) ?? -Infinity) < NEEDS_RETRY_MS) continue;
    needsReads++;
    needsPlanned.add(w.id);
    units.push(unit({
      read: () => fetchPipelineNeeds(w.projectPath, w.id, w.iid, glab, now),
      stop: stopOf,
      apply: (r) => {
        if (r.value) {
          needsTried.delete(w.id);
          writeNeeds(r.value);
        } else needsTried.set(w.id, now);
      },
    }));
  }
  {
    const stopped = await flush();
    if (stopped) return stopped;
  }

  // 8b. the same for a pinned project's release pipeline, the one its lane draws as stage columns (the tag pipeline while it runs, else the
  //     default branch's): ONE read per pinned project per tick at most, once per pipeline id, only for a pipeline whose jobs the release
  //     watcher already read; a failed read waits NEEDS_RETRY_MS. Nothing else is read for it: the jobs are release.json's.
  let releaseNeedsStop: ApiResult | null = null;
  try {
    const rs = readReleaseState();
    for (const p of projects.filter((x) => x.cfg.pinned === true)) {
      const w = rs.watch[p.projectPath];
      const tagActive = !!w?.tag && isActive(w.tag.status);
      const pick = [tagActive ? w?.tag : null, w?.master].find((s) => !!s && !!s.jobs?.length && typeof s.iid === 'number' && !readNeeds(s.id) && !needsPlanned.has(s.id) && now - (needsTried.get(s.id) ?? -Infinity) >= NEEDS_RETRY_MS);
      if (!pick) continue;
      needsPlanned.add(pick.id);
      units.push(unit({
        read: () => fetchPipelineNeeds(p.projectPath, pick.id, pick.iid!, glab, now),
        stop: stopOf,
        apply: (r) => {
          if (r.value) {
            needsTried.delete(pick.id);
            writeNeeds(r.value);
          } else needsTried.set(pick.id, now);
        },
      }));
    }
    releaseNeedsStop = await flush();
  } catch (e) { logError('release-needs', e); }
  if (releaseNeedsStop) return releaseNeedsStop;

  // 9. the jobs of the pipelines of the train cars that are not an MR of ours (the train detail draws each car's pipeline as stage columns):
  //    jobs/<id>.json again every CAR_ACTIVE_MAX_AGE while the pipeline runs, once when it is over; at most two reads a tick, a failed read
  //    waits CHILD_RETRY_MS. A car whose MR is in the fleet with that very pipeline needs none (its stages came with the fleet read).
  let carReads = 0;
  const carPlanned = new Set<number>();
  for (const [pp, cars] of Object.entries(next.trains ?? {})) {
    for (const car of cars) {
      const id = car.pipelineId;
      if (id === null || carReads >= 2 || carPlanned.has(id)) continue;
      if (next.mrs.some((m) => m.projectPath === pp && m.pipeline?.id === id)) continue;
      const have = readJobs(id);
      const active = isActive(car.pipelineStatus);
      if (have && (!active || now - have.fetchedAt < CAR_ACTIVE_MAX_AGE) && (!have.status || have.status === car.pipelineStatus)) continue;
      if (now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
      carReads++;
      carPlanned.add(id);
      units.push(unit({
        read: () => fetchPipelineJobs(pp, id, glab),
        stop: stopOf,
        apply: (r) => {
          if (r.value) {
            childTried.delete(id);
            writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value, status: car.pipelineStatus });
          } else childTried.set(id, now);
        },
      }));
    }
  }
  {
    const stopped = await flush();
    if (stopped) return stopped;
  }

  // 9b. a car that left the train and was not merged: the job that failed on its pipeline, noted in the departure ledger for the JAM alert.
  //     The jobs already read settle most; else one read (it shares the two a tick above, a failed read waits CHILD_RETRY_MS).
  let leftStop: ApiResult | null = null;
  try {
    const leftPlanned = new Set<number>();
    for (const [pp, b] of Object.entries(readBeyond())) {
      const pending = (b.trainLeft ?? []).filter((l) => l.failedJob === undefined && l.pipelineId !== null && l.lastPipeline !== 'success' && now - l.at < LEFT_ATTRIBUTE_MAX_AGE);
      for (const l of pending) {
        const id = l.pipelineId!;
        const held = readJobs(id);
        if ((held && (failedJobOf(held.jobs) || held.fetchedAt >= l.at)) || carReads >= 2 || leftPlanned.has(id) || now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
        carReads++;
        leftPlanned.add(id);
        units.push(unit({
          read: () => fetchPipelineJobs(pp, id, glab),
          stop: stopOf,
          apply: (r) => {
            if (r.value) {
              childTried.delete(id);
              writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value });
            } else childTried.set(id, now);
          },
        }));
      }
      // after this project's reads: what the jobs now held say about its departures
      if (pending.length) {
        units.push(unit({
          read: async () => null,
          apply: () => {
            const cur = readBeyond()[pp]?.trainLeft ?? [];
            const filled = fillFailedJobs(cur, (id) => readJobs(id), true);
            if (filled !== cur) patchBeyond(pp, { trainLeft: filled });
          },
        }));
      }
    }
    leftStop = await flush();
  } catch (e) { logError('train-left-jobs', e); }
  return leftStop;
}
