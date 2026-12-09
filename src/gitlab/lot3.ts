import { logError } from '../state/store.ts';
import type { Config, GitlabConfig, ProjectGitlabConfig } from '../config.ts';
import { fetchCommitBranches, fetchMrState } from './api.ts';
import { fetchBranchHead, fetchDeployments, fetchJobHistory, fetchManualJobs, fetchMasterPipelines, fetchPipelineJobs, fetchProof, fetchTodos, fetchTrainHistory } from './api.ts';
import { appendFleetEvents, readFleetCache, readJobs, writeJobs } from './cache.ts';
import type { ApiResult, GlabDeps } from './glab.ts';
import {
  patchBeyond, readBeyond, readDropped, readMerged, readProof, readSnoozes, readTodos, updateMerged, writeProof, writeTodos,
  type BeyondEntry, type DroppedEntry, type Snooze,
} from './lot3-cache.ts';
import { runUnits, stopOf, unit, type Unit } from './pool.ts';
import { gitlabProjects, projectFor, readKnownFlakes, type GitlabProject } from './projects.ts';
import {
  failedJobNames, greenAfterRetry, isSnoozed, lastDeploys, PAUSE, latestFinishedMaster, masterHealth, masterMovedBanner, mergeCommandArgv, mergeConfirmed, newTodos, nightPushText, overdueFlakes,
  proofLines, proofTokenDays, shardSpread, staleMrs, todoGroups, trainEtaSeconds, trainText, visibleTodos,
} from './rules.ts';
import { commandLine, failedJobs, fmtDuration, type CiLine, type CiTone } from './session.ts';
import { sanitize } from './sanitize.ts';
import { splitJobHistory } from './parse.ts';
import { headKey, type BranchHead, type Fleet, type FleetEvent, type Job, type Mr, type PipelineRef } from './types.ts';

/** Lot 3 reads: train heads before the diff, then the rest after the fleet is saved. Bounded per tick like lot 2's. */

const stop = (r: ApiResult) => r.status === 'auth' || r.status === 'rate-limited';

const TODOS_MAX_AGE = 2 * 60_000;
const MASTER_MAX_AGE = 5 * 60_000;
const DEPLOYS_MAX_AGE = 15 * 60_000;
const JOB_HISTORY_MAX_AGE = 30 * 60_000;
/** The train history (merged cars: ETA sample and the train detail's HISTORY) is read at most this often per project with cars on its train. */
export const TRAIN_HISTORY_MAX_AGE = 15 * 60_000;
const CONFIRM_WINDOW_MS = 30 * 60_000;
const CONFIRM_MAX_CHECKS = 30;
const PROOF_RETRY_MS = 10 * 60_000;
const proofTried = new Map<number, number>();

/**
 * The target heads of every MR riding a train (now or on the previous poll): read before the diff so "master moved while on
 * the train" is a transition of two polls. Returns the heads read and the first auth/rate-limit answer.
 */
export async function readTrainHeads(fleet: Fleet, prev: Fleet | null, glab: GlabDeps, now: number): Promise<{ heads: Record<string, BranchHead>; stopped: ApiResult | null }> {
  const pairs = new Map<string, { projectPath: string; branch: string }>();
  const riding = [...fleet.mrs.filter((m) => m.train), ...(prev?.mrs ?? []).filter((m) => m.train)];
  for (const m of riding) pairs.set(headKey(m.projectPath, m.targetBranch), { projectPath: m.projectPath, branch: m.targetBranch });
  const heads: Record<string, BranchHead> = {};
  const stopped = await runUnits([...pairs].slice(0, 3).map(([k, p]) => unit({
    read: () => fetchBranchHead(p.projectPath, p.branch, glab, now),
    stop: stopOf,
    apply: (r) => { if (r.value) heads[k] = r.value; },
  })));
  return { heads, stopped };
}

/**
 * The default branch of every project with an open MR of mine and no gitlab block, read with the defaults (the MR's target branch,
 * else master): the "also red on master" verdict needs it for projects nobody configured. Red MRs first, one entry per project.
 */
export function implicitMasters(mrs: Mr[], configured: GitlabProject[]): Array<{ projectPath: string; ref: string }> {
  const have = new Set(configured.map((p) => p.projectPath.toLowerCase()));
  const out = new Map<string, { projectPath: string; ref: string }>();
  const red = (m: Mr) => (m.pipeline && failedJobs(m.pipeline).length > 0 ? 0 : 1);
  for (const m of [...mrs].sort((a, b) => red(a) - red(b))) {
    const k = m.projectPath.toLowerCase();
    if (!have.has(k) && !out.has(k)) out.set(k, { projectPath: m.projectPath, ref: m.targetBranch || 'master' });
  }
  return [...out.values()];
}

/**
 * The failed jobs of the latest finished default-branch pipeline, read once per pipeline id (a green or manual one has none: no call, a unit with
 * nothing to read). One REST call at most; `budget.reads` is the tick's shared count, taken while planning. Null: nothing to do.
 */
function masterJobsUnit(projectPath: string, ref: string, pipelines: PipelineRef[], cached: BeyondEntry['masterJobs'], glab: GlabDeps, now: number, budget: { reads: number }): Unit<any> | null {
  const fin = latestFinishedMaster(pipelines);
  if (!fin || (cached?.pipelineId === fin.id && cached.ref === ref)) return null;
  if (fin.status !== 'failed') {
    return unit({ read: async () => null, apply: () => patchBeyond(projectPath, { masterJobs: { fetchedAt: now, pipelineId: fin.id, ref, failed: [] } }) });
  }
  if (budget.reads >= 5) return null;
  budget.reads++;
  return unit({
    read: () => fetchPipelineJobs(projectPath, fin.id, glab),
    stop: stopOf,
    apply: (r) => { if (r.value) patchBeyond(projectPath, { masterJobs: { fetchedAt: now, pipelineId: fin.id, ref, failed: failedJobNames(r.value) } }); },
  });
}

let seq = 0;
const lot3Event = (now: number, type: FleetEvent['type'], mr: string, data: Record<string, unknown>): FleetEvent => ({ ...data, id: 'l3-' + now + '-' + seq++, at: now, type, mr });

/** Lot 3's reads after each fleet poll. Returns the first auth or rate-limit answer so the poller holds every call. */
export async function afterFleetLot3(o: { glab: GlabDeps; now: number; prev: Fleet | null; next: Fleet; events: FleetEvent[]; cfg: GitlabConfig; projects: GitlabProject[] }): Promise<ApiResult | null> {
  const { glab, now, next, events, projects } = o;
  const out: FleetEvent[] = [];
  try {
    // 1. merged confirmation: GitLab's "merged" first, then its merge/squash commit must be on the target branch (or the top commit carries the MR title)
    // mr-left: the poller's state read failed; recorded unresolved, its state is read again below
    const merges = events.filter((e) => e.type === 'mr-merged' || e.type === 'mr-left');
    if (merges.length) {
      updateMerged((m) => {
        for (const e of merges) {
          if (m[e.mr]) continue;
          m[e.mr] = {
            iid: Number(e.iid), projectPath: String(e.projectPath ?? ''), sourceBranch: String(e.sourceBranch ?? ''), targetBranch: String(e.targetBranch ?? 'master'),
            title: String(e.title ?? ''), url: String(e.url ?? ''), mergedAt: typeof e.mergedAt === 'number' ? e.mergedAt : null, seenAt: now, confirmed: false, checks: 0, stateKnown: e.type === 'mr-merged',
            ...(e.type === 'mr-merged' && e.mergeSha !== undefined ? { commitSha: typeof e.mergeSha === 'string' ? e.mergeSha : null } : {}),
          };
        }
      });
    }
    const pending = Object.entries(readMerged()).filter(([, v]) => !v.confirmed && now - v.seenAt < CONFIRM_WINDOW_MS && v.checks < CONFIRM_MAX_CHECKS && v.projectPath);
    for (const [key, v] of pending.slice(0, 2)) {
      let sha = v.commitSha;
      // GitLab's own state: merged, and the commit it says landed on the target branch
      const readState = async (): Promise<ApiResult | 'gone' | 'failed' | null> => {
        const s = await fetchMrState(v.projectPath, v.iid, glab);
        if (!s.value) return stop(s.result) ? s.result : 'failed';
        if (s.value.state !== 'merged') return 'gone';
        sha = s.value.mergeCommitSha ?? s.value.squashCommitSha ?? null;
        updateMerged((m) => { if (m[key]) m[key] = { ...m[key], stateKnown: true, mergedAt: s.value!.mergedAt ?? m[key].mergedAt, commitSha: sha }; });
        return null;
      };
      const bump = () => updateMerged((m) => { if (m[key]) m[key] = { ...m[key], checks: m[key].checks + 1 }; });
      if (v.stateKnown === false) {
        const st = await readState();
        if (st === 'gone') {
          updateMerged((m) => { delete m[key]; }); // closed, or still open elsewhere: not ours to confirm
          continue;
        }
        if (st === 'failed') {
          bump();
          continue;
        }
        if (st) return st;
      }
      const h = await fetchBranchHead(v.projectPath, v.targetBranch, glab, now);
      if (!h.value) {
        if (stop(h.result)) return h.result;
        continue;
      }
      // fast path: the top commit is this MR's squash subject. It misses a second car merged right after, and a merge-commit project.
      let ok = mergeConfirmed('merged', v.title, h.value.title);
      if (!ok) {
        if (sha === undefined) {
          const st = await readState();
          if (st === 'gone') {
            updateMerged((m) => { delete m[key]; });
            continue;
          }
          if (st && st !== 'failed') return st;
        }
        if (sha) {
          const refs = await fetchCommitBranches(v.projectPath, sha, glab);
          if (!refs.value && stop(refs.result)) return refs.result;
          ok = !!refs.value?.includes(v.targetBranch);
        }
      }
      updateMerged((m) => {
        if (!m[key]) return;
        m[key] = { ...m[key], checks: m[key].checks + 1, confirmed: ok };
        for (const [k, e] of Object.entries(m)) if (now - e.seenAt > 7 * 86_400_000) delete m[k];
      });
      if (ok) out.push(lot3Event(now, 'mr-merge-confirmed', key, { iid: v.iid, title: v.title, url: v.url, projectPath: v.projectPath, sourceBranch: v.sourceBranch, targetBranch: v.targetBranch, sha: h.value.sha }));
    }

    // Steps 2 and 3 plan their reads from the state they find (the budget is counted while planning, in the order a sequential run would
    // take them), read them side by side (pool.ts), then apply what they answered in that same order: the disk ends up as after a
    // sequential run and the first auth / rate-limit answer (in plan order) is the one returned.
    const units: Array<Unit<any>> = [];

    // 2. todos: review requests, and new ones as alerts (a first read is silent)
    const tc = readTodos();
    if (!tc || now - tc.fetchedAt > TODOS_MAX_AGE) {
      units.push(unit({
        read: () => fetchTodos(glab),
        stop: stopOf,
        apply: (t) => {
          if (!t.value) return;
          for (const td of visibleTodos(newTodos(tc?.todos ?? null, t.value), o.cfg.todos ?? 'own', next.username)) {
            out.push(lot3Event(now, 'todo-new', td.projectPath + '!' + (td.targetIid ?? 0), { todoId: td.id, action: td.action, title: td.title, url: td.url, author: td.author, projectPath: td.projectPath, iid: td.targetIid, targetType: td.targetType }));
          }
          writeTodos({ fetchedAt: now, todos: t.value });
        },
      }));
    }

    // 3. per configured project: default branch health, its manual jobs, deployments, job history, train history.
    // Projects with an open MR of mine and no gitlab block first, defaults only: their default branch (one read per MASTER_MAX_AGE) and its failed jobs.
    const beyond = readBeyond();
    const budget = { reads: 0 };
    const riding = new Set(next.mrs.filter((m) => m.train).map((m) => m.projectPath));
    const implicit = implicitMasters(next.mrs, projects);
    // fallback: the pipelines kept when the read failed (not for an auth / rate-limit answer)
    const masterUnit = (projectPath: string, ref: string, b: BeyondEntry, withManual: boolean, fallback: PipelineRef[]) => unit({
      read: async (ctx) => {
        const r = await fetchMasterPipelines(projectPath, glab, ref);
        const top = r.value?.[0];
        // manual jobs are a reminder only: they are listed, never played (not started when a read before this one stopped: nothing of this one is kept)
        const mj = withManual && top && top.status === 'manual' && b.manual?.pipelineId !== top.id && !ctx.dropped() ? await fetchManualJobs(projectPath, top.id, glab) : null;
        return { r, mj, stop: stopOf(r) ?? stopOf(mj) };
      },
      stop: (x) => x.stop,
      partial: true,
      apply: ({ r, mj }) => {
        if (r.value) {
          patchBeyond(projectPath, { master: { fetchedAt: now, ref, pipelines: r.value, schedule: r.schedule } });
          if (!withManual) return;
          const top = r.value[0];
          if (mj) {
            if (mj.value) patchBeyond(projectPath, { manual: { fetchedAt: now, pipelineId: top.id, pipelineIid: top.iid, jobs: mj.value.map((j) => ({ id: j.id, name: j.name, stage: j.stage, allowFailure: j.allowFailure })) } });
          } else if (top && top.status !== 'manual' && b.manual) patchBeyond(projectPath, { manual: undefined });
        } else if (!stopOf(r)) patchBeyond(projectPath, { master: { fetchedAt: now, ref, pipelines: fallback } });
      },
    });
    const jobHistoryUnit = (projectPath: string, b: BeyondEntry) => unit({
      read: () => fetchJobHistory(projectPath, glab),
      stop: stopOf,
      apply: (r) => {
        if (r.value) patchBeyond(projectPath, { jobHistory: { fetchedAt: now, ...splitJobHistory(r.value) } });
        else patchBeyond(projectPath, { jobHistory: { fetchedAt: now, runs: b.jobHistory?.runs ?? [], other: b.jobHistory?.other ?? [] } });
      },
    });
    for (const t of implicit) {
      const b: BeyondEntry = beyond[t.projectPath] ?? {};
      if (budget.reads < 4 && !(b.master && b.master.ref === t.ref && now - b.master.fetchedAt <= MASTER_MAX_AGE)) {
        budget.reads++;
        units.push(masterUnit(t.projectPath, t.ref, b, false, b.master?.ref === t.ref ? b.master.pipelines : []));
      }
    }
    // the progress of a running job needs its green runs, whether or not the project has a gitlab block (it was read for configured
    // ones only): after every master read, so the budget goes to the verdict first
    for (const t of implicit) {
      const b: BeyondEntry = beyond[t.projectPath] ?? {};
      if (budget.reads < 4 && (!b.jobHistory || now - b.jobHistory.fetchedAt > JOB_HISTORY_MAX_AGE)) {
        budget.reads++;
        units.push(jobHistoryUnit(t.projectPath, b));
      }
    }
    // pinned projects first: they stay in the GitLab tab with no open MR, so their default branch is all they show
    for (const p of [...projects].sort((a, b) => Number(!!b.cfg.pinned) - Number(!!a.cfg.pinned))) {
      const b: BeyondEntry = beyond[p.projectPath] ?? {};
      const ref = p.cfg.defaultBranch || 'master';
      if (budget.reads < 4 && (!b.master || now - b.master.fetchedAt > MASTER_MAX_AGE || b.master.ref !== ref)) {
        budget.reads++;
        units.push(masterUnit(p.projectPath, ref, b, true, b.master?.pipelines ?? []));
      }
      if (budget.reads < 4 && (!b.deploys || now - b.deploys.fetchedAt > DEPLOYS_MAX_AGE)) {
        budget.reads++;
        units.push(unit({
          read: () => fetchDeployments(p.projectPath, glab),
          stop: stopOf,
          apply: (r) => {
            if (r.value) patchBeyond(p.projectPath, { deploys: { fetchedAt: now, list: r.value.slice(0, 50) } });
            else patchBeyond(p.projectPath, { deploys: { fetchedAt: now, list: [] } });
          },
        }));
      }
      if (budget.reads < 4 && (!b.jobHistory || now - b.jobHistory.fetchedAt > JOB_HISTORY_MAX_AGE)) {
        budget.reads++;
        units.push(jobHistoryUnit(p.projectPath, b));
      }
    }
    {
      const stopped = await runUnits(units);
      if (stopped) return stopped;
    }
    // the failed jobs of each default branch's latest finished pipeline, when that pipeline changed (a green one needs no call), and the merged-car
    // history of a project with cars on its train (mine or anyone's): ONE read per project per TRAIN_HISTORY_MAX_AGE
    const fresh = readBeyond();
    const tail: Array<Unit<any>> = [];
    for (const t of [...projects.map((p) => ({ projectPath: p.projectPath, ref: p.cfg.defaultBranch || 'master' })), ...implicit]) {
      const e = fresh[t.projectPath];
      if (!e?.master || e.master.ref !== t.ref) continue;
      const u = masterJobsUnit(t.projectPath, t.ref, e.master.pipelines, e.masterJobs, glab, now, budget);
      if (u) tail.push(u);
    }
    for (const pp of new Set([...riding, ...Object.entries(next.trains ?? {}).filter(([, cars]) => cars.length > 0).map(([p]) => p)])) {
      const b = beyond[pp] ?? {};
      if (budget.reads >= 5 || (b.trainDurations?.done && now - b.trainDurations.fetchedAt < TRAIN_HISTORY_MAX_AGE)) continue;
      budget.reads++;
      tail.push(unit({
        read: () => fetchTrainHistory(pp, glab),
        stop: stopOf,
        apply: (r) => { if (r.value) patchBeyond(pp, { trainDurations: { fetchedAt: now, secs: r.value, done: r.done ?? [] } }); },
      }));
    }
    {
      const stopped = await runUnits(tail);
      if (stopped) return stopped;
    }

    // 4. the proof job's report of each head pipeline, once it finished
    let proofs = 0;
    for (const m of next.mrs) {
      if (typeof m.pipeline?.id === 'number' && now - (proofTried.get(m.pipeline.id) ?? -Infinity) < PROOF_RETRY_MS) continue;
      const pc = projectFor(projects, m.projectPath)?.cfg.proof;
      const pid = m.pipeline?.id;
      if (!pc?.job || !pc.artifact || typeof pid !== 'number' || proofs >= 1 || readProof(pid)) continue;
      const pj = m.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === pc.job && !j.retried);
      if (!pj || (pj.status !== 'success' && pj.status !== 'failed')) continue;
      proofs++;
      proofTried.set(pid, now); // any failure below waits PROOF_RETRY_MS, so one bad pipeline never holds the slot of the others
      let jobs = readJobs(pid)?.jobs ?? null;
      if (!jobs?.some((j) => j.name === pc.job && j.id !== null)) {
        const r = await fetchPipelineJobs(m.projectPath, pid, glab);
        if (!r.value) {
          if (stop(r.result)) return r.result;
          continue;
        }
        jobs = r.value;
        writeJobs({ fetchedAt: now, pipelineId: pid, jobs });
      }
      const jid = jobs.filter((j) => j.name === pc.job && j.id !== null).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]?.id;
      if (!jid) continue;
      const pr = await fetchProof(m.projectPath, jid, pc.artifact, glab);
      if (pr.value) writeProof({ fetchedAt: now, pipelineId: pid, jobId: jid, report: { noProof: pr.value.noProof, units: pr.value.units } });
      else if (stop(pr.result)) return pr.result;
      // a missing artifact (expired, job crashed) is recorded as a refusal, so it is not asked for again
      else if (pr.result.status === 'not-found') writeProof({ fetchedAt: now, pipelineId: pid, jobId: jid, report: { noProof: 'no ' + pc.artifact + ' artifact', units: [] } });
    }
    return null;
  } catch (e) {
    logError('gitlab-lot3', e);
    return null;
  } finally {
    if (out.length) appendFleetEvents(out, o.cfg.eventsKeep);
  }
}

/* ---------- what a row adds ---------- */

export interface RowExtras { bits: string[]; details: CiLine[]; tone: CiTone | null; mergeCmd: string | null; snoozed: string | null }

export interface RowExtrasInput {
  mr: Mr;
  now: number;
  pushedAt: number | null;
  project: ProjectGitlabConfig | null;
  heads: Record<string, BranchHead> | undefined;
  beyond: BeyondEntry | null;
  attempts: Job[] | null;
  dropped: DroppedEntry | null;
  snooze: Snooze | null;
  proof: ReturnType<typeof readProof>;
}

const DROPPED_SHOWN_MS = 3 * 3600_000;
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function rowExtras(i: RowExtrasInput): RowExtras {
  const { mr, now } = i;
  const bits: string[] = [];
  const details: CiLine[] = [];
  let tone: CiTone | null = null;
  const argv = mergeCommandArgv(i.project?.mergeCommand, mr.iid, mr.diffHeadSha);
  const mergeCmd = argv ? commandLine(argv, null) : null;

  const train = trainText(mr, i.beyond?.trainDurations?.secs, now);
  if (train && mr.train) {
    bits.push(train);
    tone = 'wait';
    details.push({ text: 'merge train: car ' + mr.train.carId + ' at position ' + mr.train.position + ', ' + mr.train.status + (mr.train.pipelineId ? ', pipeline ' + mr.train.pipelineId + ' ' + mr.train.pipelineStatus : ', queued behind a car ahead'), tone: 'wait' });
    const eta = trainEtaSeconds(mr.train, i.beyond?.trainDurations?.secs, now);
    details.push({ text: 'train ~' + (eta !== null ? fmtDuration(eta) : '?') + ' — free to start something else', dim: true });
    const banner = masterMovedBanner(mr, i.heads?.[headKey(mr.projectPath, mr.targetBranch)]?.sha);
    if (banner) {
      bits.push('⚠ ' + banner);
      details.push({ text: '⚠ ' + banner + ': the train re-tests on the new ' + mr.targetBranch + ' by itself; a rebase restarts every pipeline', tone: 'wait' });
    }
  }
  const d = i.dropped;
  if (d && !mr.train && now - d.at < DROPPED_SHOWN_MS) {
    bits.push('⛔ train car dropped' + (mergeCmd ? ' · M copies the merge command' : ''));
    details.push({ text: 'the train dropped car ' + d.carId + ' (a car ahead failed or was removed): this MR may be fine. Re-run the merge once the car ahead settled, change no code', tone: 'bad' });
    if (mergeCmd) details.push({ text: 'M copies: ' + mergeCmd, dim: true });
    tone = 'bad';
  }

  const night = nightPushText(i.pushedAt ?? mr.pipeline?.createdAt ?? null, i.project?.nightWindowUtc, now);
  if (night) {
    bits.push('🌙 night push');
    details.push({ text: night, tone: 'wait' });
    if (tone !== 'bad') tone = 'wait';
  }

  const proof = proofLines(i.proof?.pipelineId === mr.pipeline?.id ? i.proof?.report ?? null : null);
  if (proof.line) {
    bits.push(proof.line);
    if (tone !== 'bad') tone = 'wait';
  }
  details.push(...proof.details);

  const retried = greenAfterRetry(mr.pipeline, i.attempts);
  if (retried.length) {
    bits.push('green after retry: ' + retried.join(', '));
    details.push({ text: 'green after retry: ' + retried.join(', ') + ' (a flake, or a defect that passed once)', tone: 'wait' });
  }
  details.push(...shardSpread(mr.pipeline, i.beyond?.jobHistory?.runs));

  let snoozed: string | null = null;
  if (isSnoozed(i.snooze, mr, now)) {
    snoozed = i.snooze!.until !== null && now < i.snooze!.until ? 'until ' + hhmm(i.snooze!.until) : 'until it changes';
    bits.push('💤 snoozed ' + snoozed);
  }
  const clean = (s: string) => sanitize(s).replace(/\n/g, ' ');
  return { bits: bits.map(clean), details: details.map((x) => ({ ...x, text: clean(x.text) })), tone, mergeCmd, snoozed };
}

/** Everything rowExtras needs that is shared by all rows of one refresh. */
export interface Lot3Context { beyond: Record<string, BeyondEntry>; dropped: Record<string, DroppedEntry>; snoozes: Record<string, Snooze> }
export function loadLot3Context(): Lot3Context {
  return { beyond: readBeyond(), dropped: readDropped(), snoozes: readSnoozes() };
}

/* ---------- the GitLab section (dashboard and menu bar) ---------- */

/** The item behind a section line, for the dashboard's cursor: `kind:id` is unique per line. Information-only lines have none. */
export interface SectionRef { kind: 'master' | 'manual' | 'mr' | 'todo' | 'todos' | 'project' | 'train'; id: string }
/** project: the project a line belongs to (default branch, manual jobs, deploys, warnings), for the GitLab tab's per-project groups. */
export interface SectionLine {
  text: string; tone?: CiTone; dim?: boolean; url?: string; ref?: SectionRef; project?: string;
  /** A release chain job of the project failed (the release lane): the attention queue names it. */
  releaseFailed?: string;
  /** A default-branch line's facts, for the GitLab tab's aligned row (the menu bar keeps reading `text`): newest pipeline first. */
  master?: MasterFacts;
  /** Not a row of the GitLab tab's list: the manual and deploy lines, which the project's release lane or peek shows instead. */
  detailOnly?: boolean;
  /** A merge train's entry in a list too narrow for `text`: the same line, shorter. */
  short?: string;
}
/** ref "master", glyphs "✓✓✗⏸⏸" (newest first, no spaces), the newest pipeline's status and creation time, the manual jobs it waits on (optional ones left out). */
export interface MasterFacts { ref: string; glyphs: string; head: string | null; at: number | null; gates: string[] }

const shortPath = (p: string) => p.split('/').pop() || p;
const ago = (now: number, at: number | null) => (at === null ? '' : fmtDuration(Math.max(0, now - at) / 1000) + ' ago');

/** What happens beyond the sessions: default-branch health, review requests, todos, stale MRs, manual jobs, deploys, warnings. */
export function gitlabSection(cfg: Pick<Config, 'projects' | 'gitlab'>, now: number, deps: { projects?: GitlabProject[]; fleet?: Fleet | null } = {}): SectionLine[] {
  const out: SectionLine[] = [];
  const clean = (s: string) => sanitize(s).replace(/\n/g, ' ');
  try {
    const projects = deps.projects ?? gitlabProjects(cfg);
    const beyond = readBeyond();
    const fleet = deps.fleet !== undefined ? deps.fleet : readFleetCache()?.fleet ?? null;
    for (const p of projects) {
      const first = out.length;
      const b = beyond[p.projectPath] ?? {};
      const name = shortPath(p.projectPath);
      if (b.master?.pipelines.length) {
        const h = masterHealth(b.master.pipelines);
        const top = b.master.pipelines[0];
        const gates = b.manual && b.manual.pipelineId === top.id ? b.manual.jobs.filter((j) => !j.allowFailure).map((j) => j.name) : [];
        out.push({ text: name + ' ' + b.master.ref + ' ' + h.glyphs + (h.manual ? '  (' + PAUSE + ' = green, waiting on a manual step)' : ''), tone: h.tone, url: top.webUrl || undefined, ref: { kind: 'master', id: p.projectPath }, master: { ref: b.master.ref, glyphs: h.glyphs.replace(/\s+/g, ''), head: top.status ?? null, at: top.createdAt ?? null, gates } });
      }
      const sched = b.master?.schedule;
      // a scheduled run (a purge, a nightly) is not the branch's health: shown apart, dim, and only when it failed
      if (sched && sched.status === 'failed') out.push({ text: '  schedule #' + (sched.iid ?? sched.id) + ' on ' + b.master!.ref + ' ✗ failed' + (sched.createdAt !== null ? ' · ' + ago(now, sched.createdAt) : '') + ' (a scheduled run, not ' + b.master!.ref + "'s health)", dim: true, url: sched.webUrl || undefined });
      if (b.manual?.jobs.length) {
        const list = b.manual.jobs.map((j) => j.name + (j.allowFailure ? ' (optional)' : '')).join(', ');
        out.push({ text: '  manual waiting on ' + (b.master?.ref ?? 'master') + ' #' + (b.manual.pipelineIid ?? b.manual.pipelineId) + ': ' + list + ' — play it yourself in GitLab', tone: 'wait', url: b.master?.pipelines[0]?.webUrl || undefined, ref: { kind: 'manual', id: p.projectPath }, detailOnly: true });
      }
      const deploys = lastDeploys(b.deploys?.list ?? [], p.cfg.deployEnvironments);
      if (deploys.length) out.push({ text: '  deploys: ' + deploys.map((d) => d.environment + ' ' + (d.status === 'success' ? '✓' : d.status === 'failed' ? '✗' : d.status) + ' ' + ago(now, d.createdAt) + ' ' + d.sha.slice(0, 8)).join(' · '), dim: true, detailOnly: true });
      const pr = p.cfg.proof;
      const days = proofTokenDays(pr?.tokenExpires, pr?.warnDays ?? 30, now);
      if (days !== null) out.push({ text: '  ⚠ ' + (pr!.tokenName || 'proof token') + ' ' + (days > 0 ? 'expires ' + pr!.tokenExpires + ' (in ' + days + ' day' + (days === 1 ? '' : 's') + ')' : 'EXPIRED on ' + pr!.tokenExpires) + ': renew it and replace the CI variable', tone: days > 0 ? 'wait' : 'bad' });
      for (const f of overdueFlakes(readKnownFlakes(p), now)) out.push({ text: '  ⚠ known flake past its deadline ' + f.deadline + ': ' + f.spec + ' › ' + f.case + ' — it licenses no retry', tone: 'bad' });
      for (let i = first; i < out.length; i++) out[i].project = p.projectPath;
    }
    const { reviews, others: otherTodos } = todoGroups(readTodos()?.todos ?? [], cfg.gitlab?.todos ?? 'own', fleet?.username ?? '');
    for (const t of reviews.slice(0, 5)) out.push({ text: 'todo: !' + (t.targetIid ?? '?') + ' ' + shortPath(t.projectPath) + ' ' + t.title + ' — ' + t.action.replace(/_/g, ' ') + (t.author ? ' by @' + t.author : ''), tone: 'wait', url: t.url || undefined, ref: { kind: 'todo', id: String(t.id) } });
    if (otherTodos.length > 0) {
      let url: string | undefined;
      try { url = new URL(otherTodos[0].url).origin + '/dashboard/todos'; } catch { /* no link */ }
      out.push({ text: 'todos: ' + otherTodos.length + ' other pending', dim: true, url, ref: { kind: 'todos', id: 'other' } });
    }
    for (const s of staleMrs(fleet?.mrs ?? [], cfg.gitlab?.staleDays ?? 3, now)) out.push({ text: 'stale: !' + s.mr.iid + ' ' + s.mr.title + ' — no activity for ' + s.days + 'd', tone: 'wait', url: s.mr.webUrl, ref: { kind: 'mr', id: s.mr.key } });
    const snoozes = readSnoozes();
    const snoozedKeys = Object.entries(snoozes).filter(([k, s]) => isSnoozed(s, fleet?.mrs.find((m) => m.key === k) ?? null, now)).map(([k]) => '!' + k.split('!').pop());
    if (snoozedKeys.length) out.push({ text: 'snoozed: ' + snoozedKeys.join(' '), dim: true });
  } catch (e) {
    logError('gitlab-section', e);
  }
  return out.map((l) => ({ ...l, text: clean(l.text) }));
}
