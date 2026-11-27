import { headKey, type CiStatus, type Fleet, type FleetEvent, type FleetEventType, type Job, type Mr, type Pipeline } from './types.ts';

const TRANSIENT_MERGE = new Set(['checking', 'unchecked', 'unknown', 'preparing', 'approvals_syncing']);

function settledOf(m: Mr): string | null {
  if (m.settledMergeStatus !== undefined) return m.settledMergeStatus;
  return TRANSIENT_MERGE.has(m.mergeStatus) ? null : m.mergeStatus;
}

/**
 * Fold what the previous fleet knew into the next one: the last settled merge status,
 * and the train car when trains were not looked up this time. Pure; returns a new fleet.
 */
export function carryForward(prev: Fleet | null, next: Fleet): Fleet {
  const before = new Map((prev?.mrs ?? []).map((m) => [m.key, m]));
  const heads = { ...(prev?.heads ?? {}), ...(next.heads ?? {}) };
  return {
    ...next,
    ...(Object.keys(heads).length ? { heads } : {}),
    mrs: next.mrs.map((m) => {
      const p = before.get(m.key);
      const out: Mr = { ...m, settledMergeStatus: TRANSIENT_MERGE.has(m.mergeStatus) ? (p ? settledOf(p) : null) : m.mergeStatus };
      delete out.trainGone;
      // a car missing from the trains read may simply have merged since the fleet read: count the misses, alert on the second
      if (m.train === null && p?.train) out.trainGone = { car: p.train, polls: 1 };
      else if (m.train === null && p?.trainGone) out.trainGone = { car: p.trainGone.car, polls: p.trainGone.polls + 1 };
      else if (m.train === undefined && p?.trainGone) out.trainGone = p.trainGone;
      if (out.train === undefined && p && p.train !== undefined) out.train = p.train;
      // the target head when the car was first seen: "master moved while on the train" compares against it
      if (out.train) {
        const same = p?.train && p.train.carId === out.train.carId;
        out.trainBaseSha = same && p?.trainBaseSha ? p.trainBaseSha : heads[headKey(m.projectPath, m.targetBranch)]?.sha ?? null;
      } else if (out.train === null) out.trainBaseSha = null;
      else if (p?.trainBaseSha !== undefined) out.trainBaseSha = p.trainBaseSha;
      return out;
    }),
  };
}

/** Jobs that count: the latest attempt of each name, failing without allow_failure. */
function failedJobs(p: Pipeline | null): Job[] {
  if (!p) return [];
  return p.stages.flatMap((s) => s.jobs).filter((j) => !j.retried && j.status === 'failed' && !j.allowFailure);
}

const TERMINAL: Partial<Record<CiStatus, FleetEventType>> = { success: 'pipeline-succeeded', failed: 'pipeline-failed', canceled: 'pipeline-canceled' };

/** A merged-result or train pipeline runs a merge commit: its sha never equals the branch head, so only a detached one is compared. */
function shaMismatch(m: Mr): boolean {
  const t = m.pipeline?.eventType;
  if (t === 'merged_result' || t === 'merge_train') return false;
  return !!(m.pipeline?.sha && m.diffHeadSha && m.pipeline.sha !== m.diffHeadSha);
}

/**
 * prev fleet -> next fleet -> what changed. Only transitions emit: a null prev (first observation after a start)
 * emits nothing, and an unchanged fleet emits nothing, so a restart never replays alerts.
 */
export function diffFleet(prev: Fleet | null, next: Fleet): FleetEvent[] {
  if (!prev) return [];
  const at = next.fetchedAt;
  const out: FleetEvent[] = [];
  const emit = (type: FleetEventType, mr: string, data: Record<string, unknown> = {}) => out.push({ ...data, id: at + '-' + out.length, at, type, mr });
  const before = new Map(prev.mrs.map((m) => [m.key, m]));
  const now = new Set(next.mrs.map((m) => m.key));

  for (const m of next.mrs) {
    const p = before.get(m.key);
    if (!p) {
      emit('mr-opened', m.key, { title: m.title, url: m.webUrl });
      continue;
    }
    const p0 = p.pipeline;
    const p1 = m.pipeline;
    const samePipeline = !!(p0 && p1 && p0.id === p1.id);
    if (p1 && !samePipeline) emit('pipeline-started', m.key, { pipelineId: p1.id, sha: p1.sha, status: p1.status, eventType: p1.eventType ?? null });
    if (p1) {
      const had = samePipeline ? failedJobs(p0) : [];
      const seen = new Set(had.map((j) => j.name));
      const fresh = failedJobs(p1).filter((j) => !seen.has(j.name)).sort((a, b) => (a.finishedAt ?? Infinity) - (b.finishedAt ?? Infinity));
      fresh.forEach((j, i) => emit(had.length === 0 && i === 0 ? 'first-job-failed' : 'job-failed', m.key, {
        pipelineId: p1.id, job: j.name, stage: j.stage, jobId: j.id, failureReason: j.failureReason,
      }));
      const s0 = samePipeline ? p0!.status : null;
      const terminal = TERMINAL[p1.status];
      if (terminal && s0 !== p1.status) emit(terminal, m.key, { pipelineId: p1.id, sha: p1.sha, duration: p1.duration });
    }
    if (shaMismatch(m) && !shaMismatch(p)) emit('pipeline-sha-mismatch', m.key, { pipelineSha: m.pipeline!.sha, headSha: m.diffHeadSha });
    const ms0 = settledOf(p);
    const ms1 = settledOf(m);
    if (ms0 !== null && ms1 !== null && ms0 !== ms1) emit('merge-status-changed', m.key, { from: ms0, to: ms1 });
    if (m.conflicts !== p.conflicts) emit(m.conflicts ? 'conflicts-appeared' : 'conflicts-resolved', m.key);
    if (m.discussions.unresolved > p.discussions.unresolved) emit('new-unresolved-thread', m.key, { from: p.discussions.unresolved, to: m.discussions.unresolved });
    const added = m.approvedBy.filter((u) => !p.approvedBy.includes(u));
    const removed = p.approvedBy.filter((u) => !m.approvedBy.includes(u));
    if (added.length || removed.length || m.approved !== p.approved || m.approvalsLeft !== p.approvalsLeft) {
      emit('approval-changed', m.key, { approved: m.approved, approvalsLeft: m.approvalsLeft, added, removed });
    }
    if (m.draft !== p.draft) emit('draft-changed', m.key, { draft: m.draft });
    if (m.train !== undefined && p.train !== undefined && (m.train?.position ?? null) !== (p.train?.position ?? null)) {
      emit('train-position-changed', m.key, { from: p.train?.position ?? null, to: m.train?.position ?? null, status: m.train?.status ?? null });
    }
    // trains looked up on both polls: undefined says nothing, so no event may come from it
    if (m.train !== undefined && p.train !== undefined) {
      if (m.train && (!p.train || p.train.carId !== m.train.carId) && p.trainGone?.car.carId !== m.train.carId) emit('train-joined', m.key, { carId: m.train.carId, position: m.train.position, iid: m.iid });
      // still open (it is in the fleet) and off the train on two consecutive reads: GitLab dropped the car, usually because a car ahead failed.
      // The poller re-reads the MR state before this becomes an alert (a car that merged between the two reads is not dropped).
      if (!m.train && m.trainGone?.polls === 2 && p.trainGone?.polls === 1) emit('train-car-dropped', m.key, { carId: m.trainGone.car.carId, iid: m.iid, sha: m.diffHeadSha, pipelineStatus: m.trainGone.car.pipelineStatus });
      if (p.train && m.train && p.train.carId === m.train.carId && m.train.pipelineStatus === 'canceled' && p.train.pipelineStatus !== 'canceled') {
        emit('train-pipeline-canceled', m.key, { carId: m.train.carId, iid: m.iid, sha: m.diffHeadSha, pipelineId: m.train.pipelineId });
      }
    }
    const hk = headKey(m.projectPath, m.targetBranch);
    const h0 = prev.heads?.[hk]?.sha;
    const h1 = next.heads?.[hk]?.sha;
    if (m.train && p.train && h0 && h1 && h0 !== h1) emit('target-moved-on-train', m.key, { from: h0, to: h1, target: m.targetBranch, iid: m.iid });
  }
  for (const p of prev.mrs) if (!now.has(p.key)) emit('mr-left', p.key, { title: p.title, url: p.webUrl, iid: p.iid, projectPath: p.projectPath, sourceBranch: p.sourceBranch, targetBranch: p.targetBranch });
  return out;
}
