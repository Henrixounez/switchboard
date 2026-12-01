import { loadConfig, trainHealthConfig, type Config } from '../config.ts';
import type { NotifyBackend } from '../notify/backend.ts';
import { deliver } from '../notify/deliver.ts';
import type { IconName } from '../notify/icons.ts';
import { smartQuiet } from '../notify/smart-quiet.ts';
import type { GitFs } from '../project/gitfs.ts';
import { readRuntime } from '../state/runtime.ts';
import { listRecords, logError } from '../state/store.ts';
import type { HookRecord } from '../state/model.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { eventsAfter, ownerOf, type Owner } from './alerts.ts';
import { readFleetCache, readFleetEvents, readJobs } from './cache.ts';
import { readBeyond, readLot3Cursor, readSnoozes, readTodos, takeOnce, updateDropped, writeLot3Cursor } from './lot3-cache.ts';
import { gitlabProjects, projectFor, type GitlabProject } from './projects.ts';
import { inQuietHours, inUtcWindow, isSnoozed, mergeCommandArgv, proofTokenDays, reviewNudges, staleMrs, trainEtaSeconds, waitedText } from './rules.ts';
import { commandLine, fmtDuration, heuristicVerdict } from './session.ts';
import { refreshTabTitle } from './title-refresh.ts';
import { jamJobUrl, jamText, projectUrlOf, slowOfCar, trainJam, trainMedian } from './train-health.ts';
import type { Fleet, FleetEvent, Mr } from './types.ts';

/**
 * Lot 3 alerts: train (car dropped, joined = free time), merge confirmed, new todos, night push, stale MRs, proof token.
 * Own cursor over events.jsonl, so lot 2's CI alerts are untouched; the first run only sets the cursor (no replay).
 * Banners are fire-and-forget: nothing is recorded in notifications.json, which would keep the watcher up forever.
 */

/** Events after which a session's phase (and so its tab title) may have changed without a hook firing. */
const TITLE_EVENTS = new Set(['first-job-failed', 'pipeline-failed', 'pipeline-started', 'conflicts-appeared', 'conflicts-resolved', 'mr-merge-confirmed']);

export interface Lot3Alert { event: FleetEvent | null; kind: string; title: string; message: string; posted: boolean; why?: string }

export interface Lot3Deps {
  backend: NotifyBackend | null;
  adapter?: TerminalAdapter | null;
  cfg?: Config;
  now?: number;
  records?: HookRecord[];
  gitFs?: (cwd: string) => GitFs | null;
  projects?: GitlabProject[];
  sound?: (name: string | null) => void;
  /** Whether switchboard owns tab titles (tests); default: read from the installed settings. */
  ownsTitle?: boolean;
}

function mrOf(e: FleetEvent, fleet: Fleet | null): Mr | null {
  const m = fleet?.mrs.find((x) => x.key === e.mr);
  if (m) return m;
  if (typeof e.projectPath !== 'string' || typeof e.sourceBranch !== 'string') return null;
  // gone from the fleet (merged): enough of an MR to find the session working on its branch
  return { key: e.mr, iid: Number(e.iid), projectPath: e.projectPath, sourceBranch: e.sourceBranch, targetBranch: String(e.targetBranch ?? ''), title: String(e.title ?? ''), webUrl: String(e.url ?? ''), updatedAt: e.at } as Mr;
}

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export async function processLot3Alerts(deps: Lot3Deps): Promise<Lot3Alert[]> {
  const now = deps.now ?? Date.now();
  const events = readFleetEvents();
  const cursor = readLot3Cursor();
  const last = events[events.length - 1];
  if (!cursor) {
    writeLot3Cursor(last ? { id: last.id, at: last.at } : { id: '', at: 0 });
    return [];
  }
  const cfg = deps.cfg ?? loadConfig();
  const gl = cfg.gitlab;
  const fleet = readFleetCache()?.fleet ?? null;
  let projects: GitlabProject[] = [];
  try {
    projects = deps.projects ?? gitlabProjects(cfg, deps.gitFs);
  } catch (e) {
    logError('gitlab-projects', e);
  }
  let records: HookRecord[] | undefined;
  const recs = () => (records ??= deps.records ?? listRecords());
  const snoozes = readSnoozes();
  const muted = readRuntime().quiet || inQuietHours(now, gl?.quietHours) || smartQuiet(cfg, now) !== null;
  const out: Lot3Alert[] = [];

  const post = async (a: { event: FleetEvent | null; kind: string; title: string; message: string; mr: Mr | null; owner: Owner | null; open?: string; sound?: string | null; snoozeKey?: string; icon?: IconName; policy?: string; skip?: string }) => {
    let why: string | undefined;
    const sz = a.snoozeKey ? snoozes[a.snoozeKey] : undefined;
    if (a.skip) why = a.skip;
    else if (muted) why = 'quiet';
    else if (a.mr && isSnoozed(snoozes[a.mr.key], a.mr, now)) why = 'snoozed';
    // an MR gone from the fleet has no state to compare: only a time snooze can hold it
    else if (sz && sz.until !== null && now < sz.until) why = 'snoozed';
    else if (!deps.backend) why = 'no backend';
    const rec: Lot3Alert = { event: a.event, kind: a.kind, title: a.title, message: a.message, posted: !why, ...(why ? { why } : {}) };
    out.push(rec);
    if (why) return;
    const group = 'gl:' + a.kind + ':' + (a.mr?.key ?? a.event?.id ?? now);
    const url = a.open ?? a.mr?.webUrl;
    // one MR is one line of a burst summary, whatever it posts in the window; the others (a release, a train alert) are their own line
    const mrKey = a.mr?.key ?? a.snoozeKey ?? (a.kind === 'todo' ? a.event?.mr : undefined);
    const iid = a.mr?.iid ?? a.event?.iid;
    const burst = { id: mrKey ? 'mr:' + mrKey : group, name: iid ? '!' + String(iid) : a.kind, focus: a.owner?.id ?? null };
    await deliver(
      { group, title: a.title, message: a.message, persistent: false, ...(a.owner ? { focus: a.owner.id } : a.open ? { open: a.open } : {}), ...(url ? { link: { url, label: a.mr || a.kind === 'merged' || a.kind === 'review' ? 'Open MR' : 'Open' } } : {}), kind: a.kind, sound: a.sound ?? null, ...(a.icon ? { icon: a.icon } : {}), ...(a.policy ? { policy: a.policy } : {}), burst },
      { backend: deps.backend!, cfg, now, ...(deps.sound ? { sound: deps.sound } : {}) },
    );
  };

  const todo = eventsAfter(events, cursor);
  for (const e of todo) {
    try {
      const mr = mrOf(e, fleet);
      const owner = mr ? ownerOf(mr, recs(), deps.gitFs) : null;
      const label = (owner ? owner.title + ' · ' : '') + '!' + (mr?.iid ?? e.iid ?? '?');
      if (TITLE_EVENTS.has(e.type) && owner && deps.adapter) {
        const rec = recs().find((r) => r.sessionId === owner.id);
        if (rec) await refreshTabTitle(rec, { adapter: deps.adapter, cfg, now, ...(deps.ownsTitle !== undefined ? { owned: deps.ownsTitle } : {}) }).catch((err) => logError('gitlab-title', err));
      }
      switch (e.type) {
        case 'train-car-dropped':
        case 'train-pipeline-canceled': {
          if (!mr || !takeOnce('dropped:' + String(e.carId), now)) break;
          const sha = typeof e.sha === 'string' && e.sha ? e.sha : mr.diffHeadSha;
          updateDropped((m) => { m[mr.key] = { carId: Number(e.carId), at: now, sha, iid: mr.iid }; });
          const argv = mergeCommandArgv(projectFor(projects, mr.projectPath)?.cfg.mergeCommand, mr.iid, sha);
          await post({ event: e, kind: 'train-dropped', mr, owner, title: label + ' train car ' + (e.type === 'train-car-dropped' ? 'dropped' : 'canceled'), message: 'a car ahead failed? this MR may be fine' + (argv ? ' · rerun: ' + commandLine(argv, null) : ''), sound: cfg.notifications.sounds.failed });
          break;
        }
        case 'train-joined': {
          if (!mr?.train || !takeOnce('train:' + String(e.carId), now)) break;
          const eta = trainEtaSeconds(mr.train, readBeyond()[mr.projectPath]?.trainDurations?.secs, now);
          await post({ event: e, kind: 'train-joined', mr, owner, title: label + ' on the merge train (#' + mr.train.position + ')', message: 'train ~' + (eta !== null ? fmtDuration(eta) : '?') + ' — free to start something else' });
          break;
        }
        case 'mr-merge-confirmed': {
          if (!mr) break;
          updateDropped((m) => { delete m[mr.key]; });
          await post({ event: e, kind: 'merged', mr: null, snoozeKey: mr.key, owner, open: mr.webUrl || undefined, title: label + ' merged ✅', message: String(e.title ?? '') + ' is on top of ' + String(e.targetBranch ?? 'master'), sound: cfg.notifications.sounds.mrMerged ?? cfg.notifications.sounds.done });
          break;
        }
        case 'todo-new': {
          const url = typeof e.url === 'string' ? e.url : undefined;
          // a "build failed" todo on an MR we watch repeats the CI alert (same pipeline, same job): only the CI alert speaks
          const covered = e.action === 'build_failed' && !!fleet?.mrs.some((m) => m.key === e.mr);
          await post({ event: e, kind: 'todo', mr: null, owner: null, open: url, ...(covered ? { skip: 'ci alert' } : {}), title: 'GitLab: ' + String(e.action ?? 'todo').replace(/_/g, ' ') + (e.author ? ' by @' + String(e.author) : ''), message: (e.iid ? '!' + String(e.iid) + ' ' : '') + String(e.title ?? '') });
          break;
        }
        case 'release-deployed':
        case 'release-job-failed': {
          // the release lane (lot 4): a gated chain reached its environment, or one of its jobs failed. Same quiet / snooze rules
          const project = String(e.projectPath ?? '');
          const name = project.split('/').pop() || project;
          const url = typeof e.url === 'string' ? e.url : undefined;
          const where = e.env === 'production' ? 'in production' : 'deployed to staging';
          const sounds = cfg.notifications.sounds;
          const deployed = e.env === 'production' ? sounds.releasedProduction : sounds.deployedStaging;
          if (e.type === 'release-deployed') await post({ event: e, kind: 'release', mr: null, owner: null, open: url, snoozeKey: 'release:' + project, title: name + ' ' + String(e.version ?? '') + ' ' + where, message: String(e.job ?? 'deploy') + ' succeeded', sound: deployed === undefined ? sounds.done : deployed, icon: e.env === 'production' ? 'released-production' : 'deployed-staging', policy: e.env === 'production' ? 'release-production' : 'release-staging' });
          else await post({ event: e, kind: 'release-failed', mr: null, owner: null, open: url, snoozeKey: 'release:' + project, title: name + ' ' + String(e.job ?? 'a release job') + ' failed', message: String(e.version ?? '') + ' → ' + String(e.env ?? '') + ' · ' + heuristicVerdict(typeof e.failureReason === 'string' ? e.failureReason : null).text, sound: cfg.notifications.sounds.failed });
          break;
        }
        case 'pipeline-started': {
          const w = mr ? projectFor(projects, mr.projectPath)?.cfg.nightWindowUtc : undefined;
          // a train pipeline starts when a car joins, not on a push
          if (e.eventType === 'merge_train') break;
          if (!mr || !w || !inUtcWindow(e.at, w) || !takeOnce('night:' + String(e.pipelineId), now)) break;
          await post({ event: e, kind: 'night', mr, owner, title: label + ' pushed at ' + new Date(e.at).toISOString().slice(11, 16) + ' UTC', message: 'inside the ' + w.start + ':00-' + w.end + ':00 UTC window: date-sensitive specs may fail and no proof is reused' });
          break;
        }
      }
    } catch (err) {
      logError('gitlab-lot3-alert', err);
    }
  }
  if (todo.length) {
    const lastDone = todo[todo.length - 1];
    writeLot3Cursor({ id: lastDone.id, at: lastDone.at });
  }

  // daily nudges, not transitions: once a day per MR (stale) and per project (proof token)
  try {
    for (const s of staleMrs(fleet?.mrs ?? [], gl?.staleDays ?? 0, now)) {
      if (isSnoozed(snoozes[s.mr.key], s.mr, now) || muted) continue;
      if (!takeOnce('stale:' + s.mr.key + ':' + day(now), now)) continue;
      const owner = ownerOf(s.mr, recs(), deps.gitFs);
      await post({ event: null, kind: 'stale', mr: s.mr, owner, open: s.mr.webUrl, title: '!' + s.mr.iid + ' has had no activity for ' + s.days + ' days', message: s.mr.title });
    }
    // review queue: an MR waiting for your review longer than notifications.reviewNudgeHours, once a day per MR
    const n = cfg.notifications;
    if (!muted && (n.reviewNudgeHours ?? 0) > 0 && gl?.todos !== 'off') {
      for (const r of reviewNudges(readTodos()?.todos ?? [], n.reviewNudgeHours, n.reviewNudgeWorkingHours !== false, now)) {
        const key = r.todo.projectPath + '!' + String(r.todo.targetIid ?? r.todo.id);
        if (snoozes[key] && snoozes[key].until !== null && now < snoozes[key].until!) continue;
        if (!takeOnce('review:' + key + ':' + day(now), now)) continue;
        await post({ event: null, kind: 'review', mr: null, owner: null, open: r.todo.url || undefined, title: '!' + String(r.todo.targetIid ?? '?') + ' has waited ' + waitedText(r.waitedMs) + ' for your review', message: r.todo.title + (r.todo.author ? ' · @' + r.todo.author : '') + ' · ' + (r.todo.projectPath.split('/').pop() ?? '') });
      }
    }
    // the merge train's health: a car past slowFactor x the project's median car time (one inbox line per car, silent unless
    // notifications.sounds.trainSlow names a sound) and a jam, the same job dropping cars (one banner per episode, the pipelineFailed sound)
    if (!muted) {
      const th = trainHealthConfig(cfg);
      const all = readBeyond();
      for (const [pp, cars] of Object.entries(fleet?.trains ?? {})) {
        const median = trainMedian(all[pp]?.trainDurations?.secs);
        for (const car of cars) {
          const slow = slowOfCar(car, median, th.slowFactor, now);
          if (!slow || !takeOnce('slow:' + String(car.carId), now)) continue;
          await post({ event: null, kind: 'train-slow', mr: null, owner: null, open: car.url || undefined, title: (pp.split('/').pop() ?? pp) + ' !' + car.iid + ' is slow on the merge train', message: slow.text + ' · ' + car.title, sound: cfg.notifications.sounds.trainSlow ?? null });
        }
      }
      for (const [pp, b] of Object.entries(all)) {
        if (!b.trainLeft?.length) continue;
        const riding = new Set((fleet?.trains?.[pp] ?? []).map((c) => c.iid));
        const jam = trainJam({ left: b.trainLeft, merged: b.trainDurations?.done ?? [], riding, jamCount: th.jamCount, now, jobsOf: (id) => readJobs(id)?.jobs });
        if (!jam || !takeOnce('jam:' + pp + ':' + jam.episode, now)) continue;
        const url = jamJobUrl(jam, projectUrlOf(fleet?.trains?.[pp]?.find((c) => c.url)?.url ?? fleet?.mrs.find((m) => m.projectPath === pp)?.webUrl));
        await post({ event: null, kind: 'train-jam', mr: null, owner: null, open: url ?? undefined, title: (pp.split('/').pop() ?? pp) + ' ' + jamText(jam), message: 'last: !' + jam.last.iid + ' ' + jam.last.title + (url ? ' · open the failing job' : ''), sound: cfg.notifications.sounds.pipelineFailed });
      }
    }
    for (const p of projects) {
      const pr = p.cfg.proof;
      const days = proofTokenDays(pr?.tokenExpires, pr?.warnDays ?? 30, now);
      if (days === null || muted || !takeOnce('token:' + p.projectPath + ':' + day(now), now)) continue;
      await post({ event: null, kind: 'token', mr: null, owner: null, title: p.projectPath.split('/').pop() + ': ' + (pr!.tokenName || 'proof token') + ' ' + (days > 0 ? 'expires in ' + days + ' days' : 'has expired'), message: 'renew the token and replace the CI variable before ' + pr!.tokenExpires });
    }
  } catch (err) {
    logError('gitlab-lot3-nudge', err);
  }
  return out;
}
