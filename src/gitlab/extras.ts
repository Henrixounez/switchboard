import { existsSync } from 'node:fs';
import { logError } from '../state/store.ts';
import { fetchDurations, fetchMasterPipelines, fetchMrPipelines, fetchPipelineJobs, fetchTestReport, fetchThreads, fetchTraceTail } from './api.ts';
import { fetchPipelineNeeds } from './needs.ts';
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

  // 1. red head pipelines, from the current state (an event is one-shot; a failed read must be caught up later):
  //    the attempts (job ids), the failing cases before any retry, the log tail for the brief, the project's classifier
  let reads = 0;
  for (const m of next.mrs) {
    const pid = m.pipeline?.id;
    const red = failedJobs(m.pipeline);
    if (typeof pid !== 'number' || red.length === 0) continue;
    if (!readJobs(pid) && reads < 4) {
      reads++;
      const r = await fetchPipelineJobs(m.projectPath, pid, glab);
      if (r.value) writeJobs({ fetchedAt: now, pipelineId: pid, jobs: r.value });
      else if (stop(r.result)) return r.result;
      if (!readReport(pid)) {
        const rep = await fetchTestReport(m.projectPath, pid, glab);
        if (rep.value) mergeReport(pid, rep.value, now);
        else if (stop(rep.result)) return rep.result;
      }
    }
    const attempts = readJobs(pid)?.jobs ?? [];
    const proj = projectFor(projects, m.projectPath);
    for (const j of red) {
      const jid = j.id ?? attempts.filter((a) => a.name === j.name && a.status === 'failed').sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]?.id ?? null;
      if (jid === null) continue;
      if (!existsSync(traceLogFile(jid)) && reads < 4) {
        reads++;
        const t = await fetchTraceTail(m.projectPath, jid, glab, deps.trace ?? {});
        if (t.value) {
          writeTrace({ fetchedAt: now, jobId: jid, status: 'failed', tail: t.value });
          writeTraceLog(jid, t.value.sectionText || t.value.text);
        } else if (stop(t.result)) return t.result;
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
    }
  }

  // 2. durations for the ETA: one GraphQL call per project, every few hours
  const paths = [...new Set(next.mrs.map((m) => m.projectPath))];
  const durs = readDurations();
  for (const pp of paths) {
    if (durs[pp] && now - durs[pp].fetchedAt < DURATIONS_MAX_AGE) continue;
    const refs = [...new Set(next.mrs.filter((m) => m.projectPath === pp).map((m) => m.targetBranch).filter(Boolean))].slice(0, 3);
    const d = await fetchDurations(pp, refs, glab);
    if (d.value) writeDurations(pp, { fetchedAt: now, ...d.value });
    else if (stop(d.result)) return d.result;
    // a failed read (no such project, an error) is tried again in half an hour, and the next project gets its turn
    else writeDurations(pp, { fetchedAt: now - DURATIONS_MAX_AGE + 30 * 60_000, mr: [], byRef: {} });
    break; // one project per tick
  }

  // 3. each MR's pipeline history, refreshed when its head pipeline changes
  let hist = 0;
  for (const m of next.mrs) {
    if (!m.pipeline || hist >= 2) continue;
    const h = readHistory(m.key);
    if (h && h.headPipelineId === m.pipeline.id) continue;
    hist++;
    const r = await fetchMrPipelines(m.projectPath, m.iid, glab);
    if (r.value) writeHistory(m.key, { fetchedAt: now, headPipelineId: m.pipeline.id, pipelines: r.value });
    else if (stop(r.result)) return r.result;
  }

  // 4. unresolved review threads, refreshed when their count moves
  let thr = 0;
  for (const m of next.mrs) {
    const t = readThreads(m.key);
    if (m.discussions.unresolved === 0) {
      if (t && t.threads.length) writeThreads(m.key, { fetchedAt: now, unresolved: 0, threads: [] });
      continue;
    }
    if (thr >= 2 || (t && t.unresolved === m.discussions.unresolved && now - t.fetchedAt < THREADS_MAX_AGE)) continue;
    thr++;
    const r = await fetchThreads(m.projectPath, m.iid, glab);
    if (r.value) writeThreads(m.key, { fetchedAt: now, unresolved: m.discussions.unresolved, threads: r.value });
    else if (stop(r.result)) return r.result;
  }

  // 5. flake history: the failing cases of recent red target-branch pipelines, while one of our MRs is red
  const redPaths = [...new Set(next.mrs.filter((m) => failedJobs(m.pipeline).length > 0).map((m) => m.projectPath))];
  const mh = readMasterHistory();
  for (const pp of redPaths.slice(0, 1)) {
    if (mh[pp] && now - mh[pp].fetchedAt < MASTER_HISTORY_MAX_AGE) continue;
    const target = next.mrs.find((m) => m.projectPath === pp)?.targetBranch || 'master';
    const list = await fetchMasterPipelines(pp, glab, target, 'failed');
    if (!list.value) {
      if (stop(list.result)) return list.result;
      continue;
    }
    const ids = list.value.map((p) => p.id);
    let reports = 0;
    for (const id of ids) {
      if (readReport(id) || reports >= 3) continue;
      reports++;
      const rep = await fetchTestReport(pp, id, glab);
      if (rep.value) mergeReport(id, rep.value, now);
      else if (stop(rep.result)) return rep.result;
    }
    // stays due until every report is saved, a few per tick
    if (ids.every((id) => readReport(id))) writeMasterHistory(pp, { fetchedAt: now, pipelineIds: ids });
  }

  // 6. attempts of a pipeline we already hold jobs for, re-read when its jobs moved (a retry): the coverage reminder needs them
  let jobsRead = 0;
  for (const m of next.mrs) {
    const pid = m.pipeline?.id;
    if (typeof pid !== 'number' || jobsRead >= 2 || !readJobs(pid)) continue;
    const before = jobSig(prevByKey.get(m.key), pid);
    if (before === null || before === jobSig(m, pid)) continue;
    jobsRead++;
    const r = await fetchPipelineJobs(m.projectPath, pid, glab);
    if (r.value) writeJobs({ fetchedAt: now, pipelineId: pid, jobs: r.value });
    else if (stop(r.result)) return r.result;
  }

  // 7. jobs of the downstream (child) pipelines of a failed or running head pipeline, for the GitLab tab's tree: once per pipeline id
  //    (jobs/<id>.json), again when its status moved or, while it runs, every CHILD_ACTIVE_MAX_AGE; at most two reads a tick
  let childReads = 0;
  for (const m of next.mrs) {
    const p = m.pipeline;
    if (!p || (p.status !== 'failed' && !isActive(p.status))) continue;
    for (const dn of p.downstream) {
      const id = dn.id;
      if (typeof id !== 'number' || !dn.projectPath || childReads >= 2) continue;
      const have = readJobs(id);
      if (have && have.status === dn.status && (!isActive(dn.status) || now - have.fetchedAt < CHILD_ACTIVE_MAX_AGE)) continue;
      if (now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
      childReads++;
      const r = await fetchPipelineJobs(dn.projectPath, id, glab);
      if (r.value) {
        childTried.delete(id);
        writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value, status: dn.status });
      } else if (stop(r.result)) return r.result;
      else childTried.set(id, now);
    }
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
  for (const w of wanted) {
    if (needsReads >= 2) break;
    if (readNeeds(w.id) || now - (needsTried.get(w.id) ?? -Infinity) < NEEDS_RETRY_MS) continue;
    needsReads++;
    const r = await fetchPipelineNeeds(w.projectPath, w.id, w.iid, glab, now);
    if (r.value) {
      needsTried.delete(w.id);
      writeNeeds(r.value);
    } else if (stop(r.result)) return r.result;
    else needsTried.set(w.id, now);
  }

  // 8b. the same for a pinned project's release pipeline, the one its lane draws as stage columns (the tag pipeline while it runs, else the
  //     default branch's): ONE read per pinned project per tick at most, once per pipeline id, only for a pipeline whose jobs the release
  //     watcher already read; a failed read waits NEEDS_RETRY_MS. Nothing else is read for it: the jobs are release.json's.
  try {
    const rs = readReleaseState();
    for (const p of projects.filter((x) => x.cfg.pinned === true)) {
      const w = rs.watch[p.projectPath];
      const tagActive = !!w?.tag && isActive(w.tag.status);
      const pick = [tagActive ? w?.tag : null, w?.master].find((s) => !!s && !!s.jobs?.length && typeof s.iid === 'number' && !readNeeds(s.id) && now - (needsTried.get(s.id) ?? -Infinity) >= NEEDS_RETRY_MS);
      if (!pick) continue;
      const r = await fetchPipelineNeeds(p.projectPath, pick.id, pick.iid!, glab, now);
      if (r.value) {
        needsTried.delete(pick.id);
        writeNeeds(r.value);
      } else if (stop(r.result)) return r.result;
      else needsTried.set(pick.id, now);
    }
  } catch (e) { logError('release-needs', e); }

  // 9. the jobs of the pipelines of the train cars that are not an MR of ours (the train detail draws each car's pipeline as stage columns):
  //    jobs/<id>.json again every CAR_ACTIVE_MAX_AGE while the pipeline runs, once when it is over; at most two reads a tick, a failed read
  //    waits CHILD_RETRY_MS. A car whose MR is in the fleet with that very pipeline needs none (its stages came with the fleet read).
  let carReads = 0;
  for (const [pp, cars] of Object.entries(next.trains ?? {})) {
    for (const car of cars) {
      const id = car.pipelineId;
      if (id === null || carReads >= 2) continue;
      if (next.mrs.some((m) => m.projectPath === pp && m.pipeline?.id === id)) continue;
      const have = readJobs(id);
      const active = isActive(car.pipelineStatus);
      if (have && (!active || now - have.fetchedAt < CAR_ACTIVE_MAX_AGE) && (!have.status || have.status === car.pipelineStatus)) continue;
      if (now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
      carReads++;
      const r = await fetchPipelineJobs(pp, id, glab);
      if (r.value) {
        childTried.delete(id);
        writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value, status: car.pipelineStatus });
      } else if (stop(r.result)) return r.result;
      else childTried.set(id, now);
    }
  }

  // 9b. a car that left the train and was not merged: the job that failed on its pipeline, noted in the departure ledger for the JAM alert.
  //     The jobs already read settle most; else one read (it shares the two a tick above, a failed read waits CHILD_RETRY_MS).
  try {
    for (const [pp, b] of Object.entries(readBeyond())) {
      const pending = (b.trainLeft ?? []).filter((l) => l.failedJob === undefined && l.pipelineId !== null && l.lastPipeline !== 'success' && now - l.at < LEFT_ATTRIBUTE_MAX_AGE);
      for (const l of pending) {
        const id = l.pipelineId!;
        const held = readJobs(id);
        if ((held && (failedJobOf(held.jobs) || held.fetchedAt >= l.at)) || carReads >= 2 || now - (childTried.get(id) ?? -Infinity) < CHILD_RETRY_MS) continue;
        carReads++;
        const r = await fetchPipelineJobs(pp, id, glab);
        if (r.value) {
          childTried.delete(id);
          writeJobs({ fetchedAt: now, pipelineId: id, jobs: r.value });
        } else if (stop(r.result)) return r.result;
        else childTried.set(id, now);
      }
      if (pending.length) {
        const cur = readBeyond()[pp]?.trainLeft ?? [];
        const next = fillFailedJobs(cur, (id) => readJobs(id), true);
        if (next !== cur) patchBeyond(pp, { trainLeft: next });
      }
    }
  } catch (e) { logError('train-left-jobs', e); }
  return null;
}
