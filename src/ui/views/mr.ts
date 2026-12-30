/**
 * One opened thing on Ship: a merge request, a default-branch pipeline or a merge-train car. Its stages and jobs (shards folded,
 * child pipelines below), the log of the job under the cursor, and what may be done to it. Pure: the model is built once per
 * refresh from GlTabData, the log is read lazily through the getter the shell gave.
 */
import { pinId } from '../../dash/config-edit.ts';
import { ccSplit } from '../../dash/glrow.ts';
import { childStages, collapseShards, jobDelta, jobMedian, jobRefs, jobSeconds, queueNote, shardOf, traceWindow, triageVerdict, TRACE_FAILURE, TRACE_MARKER, type GlMr, type GlTabData } from '../../dash/gltab.ts';
import type { Key } from '../../dash/keys.ts';
import { playCommand, type LaneView } from '../../dash/lane.ts';
import { logMatches, logTop, normSgr, reduceLog, type LogData, type LogKey, type LogPane } from '../../dash/logpane.ts';
import { mrRetry, retryConfirm } from '../../dash/retry-key.ts';
import { masterVerdict } from '../../dash/rail.ts';
import { testProgressText } from '../../dash/testprogress.ts';
import { strWidth, stripSgr } from '../../dash/text.ts';
import { trainViewOf, mrTrainBlock, type CarView, type TrainView } from '../../dash/trainview.ts';
import { releaseProfile } from '../../gitlab/release.ts';
import { latestJobs } from '../../gitlab/release-watch.ts';
import { retryRefusal, type RetryTarget } from '../../gitlab/retry.ts';
import { sanitize } from '../../gitlab/sanitize.ts';
import { failedJobs, fmtDuration, isActive, median } from '../../gitlab/session.ts';
import type { CiStatus, Job, Stage } from '../../gitlab/types.ts';
import { WRITES_OFF } from '../../gitlab/write.ts';
import { formatAge } from '../../render.ts';
import { Canvas } from '../canvas.ts';
import { CORD, INK, cordOf } from '../theme.ts';
import type { Act, Command, Hit, Source } from '../view.ts';

/** Text from GitLab is untrusted: no escape sequence, no line break. */
export const clean = (s: string): string => sanitize(s).replace(/\s+/g, ' ').trim();
/** Reused sentences carry an em dash; this screen does not show one. */
export const plain = (s: string): string => s.replace(/\s*—\s*/g, ', ');
export const shortName = (p: string): string => p.split('/').pop() || p;
/** A title too long for its room loses its conventional-commit prefix first: the words after "fix(accounting): " say more. */
export const fitTitle = (title: string, room: number): string => (strWidth(title) <= room ? title : ccSplit(title).rest);
export const sameProject = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const GLYPH: Record<string, string> = { success: '✓', failed: '✗', running: '◐', canceling: '◐', manual: '‖', canceled: '⊘', skipped: '⊘' };
export const glyphOf = (s: CiStatus | null | undefined): string => (s ? GLYPH[s] ?? '○' : '·');
export const colorOf = (s: CiStatus | null | undefined): string => (s === 'failed' ? CORD.red : s === 'success' ? CORD.lime : s === 'running' || s === 'canceling' ? CORD.sky : s === 'manual' ? CORD.sun : INK.mut);
const WORD: Record<string, string> = { success: 'passed', failed: 'failed', running: 'running', manual: 'manual', canceled: 'canceled', skipped: 'skipped', created: 'waiting', pending: 'waiting' };

/** The session that owns a merge request: its number gives it its colour. */
export interface Owner { id: string; number: number }

/** What the actions of a merge request need; `id` is what the shell's runner reads ("mr:group/project!12"). */
export interface MrInfo {
  id: string;
  key: string;
  iid: number;
  url: string;
  project: string;
  owner: Owner | null;
  red: boolean;
  snoozed: boolean;
  unresolved: number;
  onTrain: boolean;
}

export const mrInfo = (m: GlMr): MrInfo => ({
  id: 'mr:' + m.mr.key, key: m.mr.key, iid: m.mr.iid, url: m.mr.webUrl, project: m.mr.projectPath,
  owner: m.agent ? { id: m.agent.id, number: m.agent.number } : null,
  red: !!failedJobs(m.mr.pipeline).length || m.mr.pipeline?.status === 'failed',
  snoozed: !!m.ci?.snoozed, unresolved: m.mr.discussions.unresolved, onTrain: !!m.mr.train,
});

export interface Retry { target: RetryTarget; verdict: string }
export interface JobAddr { projectPath: string; jobId: number; name: string }

export interface JobItem {
  key: string;
  name: string;
  status: CiStatus;
  allowFail: boolean;
  secs: number | null;
  start: number | null;
  /** Against the usual time, the wait in the queue, the tests counted in its log. */
  note: string;
  url: string | null;
  /** Null until the watcher read the job's id: no log to show yet. */
  log: JobAddr | null;
  retry?: Retry;
  /** A release gate: y copies this instead of the link. */
  copy?: { text: string; label: string };
  /** Failing tests of the saved report, for where the log is opened. */
  cases: Array<{ name: string; classname: string | null }>;
}

/** `stage`: not the parts of one job but a whole stage with nothing to look at, said in one line. */
export interface ShardItem { key: string; name: string; total: number; members: JobItem[]; stage?: boolean }
export type JobRowItem = JobItem | ShardItem;
/** `pipe`: a second pipeline shown with the first (a release tag) keeps its own clock. */
export interface StageBlock { name: string; rows: JobRowItem[]; pipe?: string }

export interface Note { text: string; color?: string }

export interface Detail {
  id: string;
  project: string;
  title: string;
  sub: string;
  side: string;
  color: string;
  url: string | null;
  /** What a flash calls it. */
  label: string;
  owner: Owner | null;
  mr: MrInfo | null;
  blocks: StageBlock[];
  notes: Note[];
  /** Said instead of the jobs when there are none. */
  empty: string;
}

const isShard = (r: JobRowItem): r is ShardItem => 'members' in r;

interface JobCtx {
  projectPath: string;
  sfx: string;
  now: number;
  d: GlTabData;
  ids: Map<string, number>;
  medQ: number | null;
  urls?: Job[] | null;
}

function jobItem(job: Job, c: JobCtx): JobItem {
  const runs = c.d.history.jobs[c.projectPath];
  const id = job.id ?? c.ids.get(job.name) ?? null;
  // the log is read every few seconds, the pipeline every half minute: a closed log settles the job now
  const end = job.status === 'running' && id !== null ? c.d.logEnd?.(id) : null;
  const j: Job = end ? { ...job, status: end.status, finishedAt: end.at, duration: null } : job;
  const read = id !== null ? c.d.testProgress?.(id) : null;
  // a count short of its total on a passed job is one read before it ended: not said
  const tp = read && !(j.status === 'success' && read.done < read.total) ? read : null;
  const usual = j.status === 'running' ? jobMedian(j.name, runs) : null;
  const ran = usual !== null ? jobSeconds(j, c.now) : null;
  const toGo = usual !== null && ran !== null && ran < usual ? '~' + fmtDuration(usual - ran) + ' left' : null;
  const note = [toGo ?? jobDelta(j, runs, c.now), queueNote(j, c.medQ), tp ? testProgressText(tp) : null, j.allowFailure && j.status === 'failed' ? 'allowed to fail' : null].filter(Boolean).join('  ');
  return {
    key: 'job:' + j.name + c.sfx, name: clean(j.name), status: j.status, allowFail: j.allowFailure,
    secs: j.status === 'manual' || j.status === 'skipped' ? null : jobSeconds(j, c.now), start: j.startedAt,
    note, url: j.webUrl ?? c.urls?.find((x) => x.name === j.name && !x.retried)?.webUrl ?? null,
    log: id === null ? null : { projectPath: c.projectPath, jobId: id, name: j.name }, cases: [],
  };
}

function stageBlocks(stages: Stage[], c: JobCtx, prefix = ''): StageBlock[] {
  return stages.flatMap((s) => {
    const jobs = s.jobs.filter((j) => !j.retried);
    if (!jobs.length) return [];
    const rows: JobRowItem[] = collapseShards(jobs).map((x) => ('base' in x
      ? { key: 'shard:' + x.base + c.sfx, name: clean(x.base), total: x.n, members: x.jobs.map((j) => jobItem(j, c)) }
      : jobItem(x, c)));
    return [{ name: prefix + clean(s.name), rows }];
  });
}

const idsOf = (jobs: Job[] | null | undefined): Map<string, number> => {
  const out = new Map<string, number>();
  for (const j of jobs ?? []) if (typeof j.id === 'number' && j.id > (out.get(j.name) ?? -1)) out.set(j.name, j.id);
  return out;
};

const queueMedian = (stages: Stage[]): number | null => median(stages.flatMap((s) => s.jobs).filter((j) => !j.retried).map((j) => j.queuedDuration ?? 0));

export const jobsOfRows = (blocks: StageBlock[]): JobItem[] => blocks.flatMap((b) => b.rows.flatMap((r) => (isShard(r) ? r.members : [r])));

const minutesAgo = (ms: number): string => {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return m + ' minute' + (m === 1 ? '' : 's') + ' ago';
  return formatAge(ms) + ' ago';
};

function pipelineSentence(p: GlMr['mr']['pipeline'], now: number): string {
  if (!p) return 'No pipeline yet.';
  if (isActive(p.status)) {
    const at = p.startedAt ?? p.createdAt;
    return 'Checks running' + (at !== null ? ' for ' + fmtDuration(Math.max(0, now - at) / 1000) : '') + (failedJobs(p).length ? ', a job already failed' : '') + '.';
  }
  const word = p.status === 'success' ? 'passed' : p.status === 'failed' ? 'failed' : p.status;
  return 'Checks ' + word + (p.finishedAt !== null ? ' ' + minutesAgo(now - p.finishedAt) : '') + '.';
}

const bandColor = (status: CiStatus | null | undefined, anyFailed: boolean): string => (status === 'failed' || anyFailed ? CORD.red : status === 'success' ? CORD.lime : status && isActive(status) ? CORD.sky : CORD.sand);

export function mrDetail(m: GlMr, d: GlTabData, now: number): Detail {
  const mr = m.mr;
  const p = mr.pipeline;
  const retries = mrRetry(m, d);
  const stages = p?.stages ?? [];
  const blocks = stageBlocks(stages, { projectPath: mr.projectPath, sfx: '', now, d, ids: idsOf(m.jobs), medQ: queueMedian(stages), urls: m.jobs });
  const notes: Note[] = [];
  for (const c of p?.downstream ?? []) {
    const jobs = typeof c.id === 'number' ? m.childJobs?.[c.id] : undefined;
    const name = shortName(c.projectPath) + (c.iid ? ' #' + c.iid : '');
    if (!jobs) { notes.push({ text: 'Child pipeline ' + name + ' ' + (WORD[c.status] ?? c.status) + ', its jobs are not read yet.', color: c.status === 'failed' ? CORD.red : INK.mut }); continue; }
    const live = childStages(jobs);
    blocks.push(...stageBlocks(live, { projectPath: c.projectPath, sfx: '@' + c.id, now, d, ids: idsOf(jobs), medQ: queueMedian(live) }, name + ' · '));
  }
  const red = m.ci?.view.red ?? null;
  const refs = jobRefs(m);
  for (const j of jobsOfRows(blocks)) {
    const ref = refs[j.key];
    if (ref && ref.id !== null) j.log = { projectPath: ref.projectPath, jobId: ref.id, name: ref.name };
    if (retries[j.key]) j.retry = retries[j.key];
    if (red && red.job === j.name && !j.key.includes('@')) j.cases = red.cases.map((c) => ({ name: c.name, classname: c.classname }));
  }
  let side = '';
  if (red) {
    const v = triageVerdict(red.cases, d.masterReports[mr.projectPath] === true, red.masterJob ?? null);
    side = v === 'also red on master — not yours' ? 'probably not your change' : v === 'known flake' ? 'known flaky test' : 'new failure';
    if (red.masterJob === true) notes.push({ text: clean(red.job) + ' also fails on ' + mr.targetBranch + '.' });
    if (red.alsoOn.length) notes.push({ text: 'Same failure on ' + red.alsoOn.map((n) => '!' + n).join(', ') + '.' });
    for (const c of red.cases.slice(0, 3)) notes.push({ text: '✗ ' + clean((c.classname ? c.classname + ' › ' : '') + c.name) + (c.known ? c.known === 'overdue' ? ' (known flaky, past its deadline)' : ' (known flaky)' : ''), color: CORD.red });
    if (red.cases.length > 3) notes.push({ text: (red.cases.length - 3) + ' more failing tests', color: INK.dim });
  }
  for (const l of mrTrainBlock(m, d, now)) notes.push({ text: clean(l.text.replace(/^TRAIN\s+/, 'Train: ').replace(/→ w opens the train/, 'w opens the train')), color: l.tone === 'bad' ? CORD.red : CORD.sun });
  const n = mr.discussions.unresolved;
  if (n > 0) notes.push({ text: '‖ ' + n + ' unresolved thread' + (n === 1 ? '' : 's') + '. C copies ' + (n === 1 ? 'it' : 'them') + ', t resolves one.', color: CORD.sun });
  if (mr.conflicts || mr.mergeStatus === 'conflict') notes.push({ text: '✗ Conflicts with ' + mr.targetBranch + '.', color: CORD.red });
  if (mr.draft) notes.push({ text: '○ Draft.', color: INK.mut });
  if (m.ci?.snoozed) notes.push({ text: 'Alerts snoozed ' + m.ci.snoozed + '.', color: INK.dim });
  const owned = m.agent ? 'Line ' + m.agent.number + ' owns it: ' + clean(m.agent.title) + '.' : 'No session owns it.';
  return {
    id: 'mr:' + mr.key, project: mr.projectPath, title: '!' + mr.iid + ' ' + clean(mr.title), sub: pipelineSentence(p, now) + ' ' + owned, side,
    color: bandColor(p?.status, !!failedJobs(p).length), url: mr.webUrl, label: '!' + mr.iid,
    owner: mrInfo(m).owner, mr: mrInfo(m), blocks, notes, empty: p ? 'The jobs of this pipeline are not read yet.' : 'No pipeline yet.',
  };
}

export function masterDetail(project: string, d: GlTabData, now: number): Detail {
  const lane: LaneView | undefined = Object.entries(d.lanes ?? {}).find(([k]) => sameProject(k, project))?.[1];
  const line = d.lines.find((l) => l.ref?.kind === 'master' && sameProject(l.ref.id, project));
  const grid = Object.entries(d.grids ?? {}).find(([k]) => sameProject(k, project))?.[1];
  const branch = line?.master?.ref ?? grid?.ref ?? 'master';
  const profile = releaseProfile(project);
  const blocks: StageBlock[] = [];
  const notes: Note[] = [];
  const pipes = [lane?.master ? { pipe: lane.master, prefix: '', sfx: '' } : null, lane?.tag ? { pipe: lane.tag, prefix: lane.tag.ref + ' · ', sfx: '@' + lane.tag.id } : null];
  for (const x of pipes) {
    if (!x?.pipe.jobs?.length) continue;
    const latest = latestJobs(x.pipe.jobs);
    const stages = childStages(latest);
    const found = stageBlocks(stages, { projectPath: project, sfx: x.sfx, now, d, ids: idsOf(latest), medQ: queueMedian(stages) }, x.prefix);
    const byName = new Map(latest.map((j) => [j.name, j] as const));
    for (const item of jobsOfRows(found)) {
      const j = byName.get(item.log?.name ?? '') ?? latest.find((q) => 'job:' + q.name + x.sfx === item.key);
      if (!j) continue;
      if (j.status === 'failed') item.retry = { target: { projectPath: project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual }, verdict: masterVerdict(j.name, lane?.runs, x.pipe.id) };
      if (j.status === 'manual' && j.id !== null && (j.name === profile?.stagingGate || j.name === profile?.productionGate)) item.copy = { text: playCommand(project, j.id), label: 'the play command of ' + j.name };
    }
    blocks.push(...(x.sfx ? found.map((b) => ({ ...b, pipe: x.sfx })) : found));
  }
  // no lane: the last pipeline the watcher kept for the job grid has names, states and times, no stages and no logs
  const run = [...(grid?.runs ?? [])].sort((a, b) => b.id - a.id)[0];
  if (!blocks.length && run) {
    blocks.push({ name: 'jobs', rows: run.jobs.map((j) => ({ key: 'job:' + j.n, name: clean(j.n), status: j.s, allowFail: false, secs: j.d, start: null, note: '', url: null, log: null, cases: [] })) });
  }
  const status = lane?.lane.master.pipelineStatus ?? (line?.master?.head as CiStatus | null | undefined) ?? run?.status ?? null;
  const url = lane?.master?.webUrl ?? line?.url ?? null;
  const at = lane?.master?.createdAt ?? line?.master?.at ?? null;
  if (lane) {
    const L = lane.lane;
    if (L.notOnStagingKnown) notes.push({ text: L.notOnStaging.length ? L.notOnStaging.length + ' commit' + (L.notOnStaging.length === 1 ? '' : 's') + ' not on staging.' : 'Staging has all of ' + branch + '.' });
    if (L.candidate?.known && L.candidate.notOnProduction.length) notes.push({ text: L.candidate.notOnProduction.length + ' not on production' + (L.candidate.tag ? ', candidate ' + L.candidate.tag : '') + '.' });
    for (const e of L.errors.slice(0, 2)) notes.push({ text: '○ ' + clean(e), color: CORD.sun });
  }
  for (const l of d.lines) if (l.detailOnly && l.project && sameProject(l.project, project)) notes.push({ text: plain(clean(l.text)), color: l.tone === 'wait' ? CORD.sun : INK.mut });
  return {
    id: 'master:' + project, project, title: shortName(project) + ' ' + branch,
    sub: status ? 'Pipeline ' + (status === 'manual' ? 'passed, waits on a manual step' : WORD[status] ?? status) + (at !== null ? ', started ' + minutesAgo(now - at) : '') + '.' : 'Not read yet.',
    side: lane?.lane.staging.tag ? 'staging ' + lane.lane.staging.tag : '', color: bandColor(status, jobsOfRows(blocks).some((j) => j.status === 'failed' && !j.allowFail)),
    url, label: shortName(project) + ' ' + branch, owner: null, mr: null, blocks, notes, empty: 'The jobs of this pipeline are not read yet.',
  };
}

export const carId = (project: string, iid: number): string => 'car:' + project + '!' + iid;

export function carDetail(v: TrainView, c: CarView, d: GlTabData, now: number): Detail {
  const gm = c.gm;
  const stages = c.pipeline?.stages ?? [];
  const blocks = stageBlocks(stages, { projectPath: v.project, sfx: '', now, d, ids: idsOf(c.rest), medQ: queueMedian(stages), urls: c.rest });
  for (const [cid, jobs] of Object.entries(c.graph?.childJobs ?? {})) {
    const live = childStages(jobs);
    blocks.push(...stageBlocks(live, { projectPath: v.project, sfx: '@' + cid, now, d, ids: idsOf(jobs), medQ: queueMedian(live) }, 'child · '));
  }
  const own = gm && gm.mr.pipeline?.id === c.car.pipelineId ? mrRetry(gm, d) : {};
  const all = [...stages.flatMap((s) => s.jobs), ...Object.values(c.graph?.childJobs ?? {}).flat()].filter((j) => !j.retried);
  for (const item of jobsOfRows(blocks)) {
    const j = all.find((q) => q.name === item.log?.name);
    if (own[item.key]) item.retry = own[item.key];
    else if (j && j.status === 'failed') item.retry = { target: { projectPath: v.project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual }, verdict: 'new failure' };
  }
  const notes: Note[] = [];
  notes.push({ text: (c.ahead.length ? 'Waits on ' + c.ahead.map((x) => '!' + x.iid).join(', ') + '.' : 'Nothing ahead of it.') + (c.behind.length ? ' If it fails, ' + c.behind.map((x) => '!' + x.iid).join(', ') + ' restart.' : '') });
  if (c.slow) notes.push({ text: '◐ ' + c.slow.text, color: CORD.sun });
  if (v.jam) notes.push({ text: '✗ Train jammed: ' + clean(v.jam.job) + ' dropped ' + v.jam.count + ' cars in a row.', color: CORD.red });
  notes.push({ text: 'Merged today: ' + v.mergedToday + (v.lastMerge !== null ? ', last ' + formatAge(Math.max(0, now - v.lastMerge)) + ' ago' : '') + (v.stats ? ', usually ' + fmtDuration(v.stats.median) : '') + '.', color: INK.mut });
  for (const e of v.ends.slice(0, 3)) notes.push({ text: (e.kind === 'merged' ? '✓ ' : '✗ ') + '!' + e.iid + ' ' + clean(e.title) + (e.kind === 'merged' ? ' merged' : ' left: ' + clean(e.reason ?? '')), color: e.kind === 'merged' ? INK.dim : CORD.red });
  const owner = gm?.agent ? { id: gm.agent.id, number: gm.agent.number } : null;
  return {
    id: carId(v.project, c.car.iid), project: v.project, title: '!' + c.car.iid + ' ' + clean(c.car.title),
    sub: 'Car ' + (c.index + 1) + ' of ' + c.n + ' on the ' + shortName(v.project) + ' train, ' + (owner ? 'yours, line ' + owner.number : gm ? 'yours, no session' : clean(c.car.user)) + (c.etaAt !== null ? ', lands ' + clock(c.etaAt) : '') + '. Pipeline ' + (WORD[c.word] ?? c.word) + '.',
    side: shortName(v.project), color: bandColor(c.car.pipelineStatus, c.word === 'failed'), url: c.url, label: '!' + c.car.iid, owner,
    mr: gm ? mrInfo(gm) : null, blocks, notes, empty: c.car.pipelineId === null ? 'No pipeline yet.' : 'The jobs of this car are not read yet.',
  };
}

/** A time of day in the reader's zone. */
export const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Every merge request, pinned or running default branch and train car that can be opened, by id. */
export function details(d: GlTabData, projects: string[], now: number): Record<string, Detail> {
  const out: Record<string, Detail> = {};
  for (const m of d.mrs) out['mr:' + m.mr.key] = mrDetail(m, d, now);
  for (const p of projects) {
    out['master:' + p] = masterDetail(p, d, now);
    const v = trainViewOf(p, d, now);
    for (const c of v.cars) out[carId(p, c.car.iid)] = carDetail(v, c, d, now);
  }
  return out;
}

/* ---------- actions ---------- */

export const flash = (text: string): Act => ({ t: 'flash', text });

export const urlAct = (kind: 'open' | 'copy-url', url: string | null, label: string): Act => (url ? { t: 'do', action: { t: 'gl-link', kind, url, label } } : flash('no link for ' + label + ' yet'));

/** r: the same guards and the same question as today, only after a y. */
export function retryAct(retry: Retry | undefined, writes: boolean): Act {
  if (!retry) return flash(writes ? 'only a failed job can be retried: put the cursor on one' : plain(retryRefusal({ projectPath: '', jobId: null, name: 'a job', stage: '', status: 'failed', manual: false }, false)!));
  const why = retryRefusal(retry.target, writes);
  if (why) return flash(plain(why));
  const q = retryConfirm(retry);
  return { t: 'confirm', text: plain(q.text), action: q.action };
}

/** The GitLab writes: refused with the reason while the switch is off, a question or a list otherwise. */
export function writeAct(cmd: 'write:draft' | 'write:reviewer' | 'write:label-add' | 'write:label-remove' | 'write:resolve', mr: Pick<MrInfo, 'id' | 'iid' | 'unresolved'>, writes: boolean): Act {
  if (!writes) return flash(plain(WRITES_OFF));
  const id = mr.id;
  if (cmd === 'write:draft') return { t: 'do', action: { t: 'write', id, kind: 'draft', arg: null } };
  if (cmd === 'write:resolve') {
    if (!mr.unresolved) return flash('!' + mr.iid + ' has no unresolved thread');
    return {
      t: 'pick', title: 'Resolve a thread of !' + mr.iid,
      options: Array.from({ length: mr.unresolved }, (_, i) => ({ label: 'thread ' + (i + 1), note: i === 0 ? 'numbered as C copies them' : undefined, act: { t: 'do' as const, action: { t: 'write' as const, id, kind: 'resolve' as const, arg: String(i + 1) } } })),
    };
  }
  const kind = cmd.slice(6) as 'reviewer' | 'label-add' | 'label-remove';
  const label = kind === 'reviewer' ? 'reviewer @' : kind === 'label-add' ? 'label +' : 'label -';
  return { t: 'ask', label, then: (text) => (text ? { t: 'do', action: { t: 'write', id, kind, arg: text } } : null) };
}

/** Every action of a merge request, the same list on its row and once opened. */
export function mrCommands(mr: MrInfo, writes: boolean): Command[] {
  const bang = '!' + mr.iid;
  const ci = (kind: 'brief' | 'comments' | 'classifier' | 'retry' | 'merge', label: string, key?: string): Command => ({ cmd: ('ci:' + kind) as Command['cmd'], label, key, act: { t: 'do', action: { t: 'ci', id: mr.id, kind } } });
  const off = writes ? '' : ' (gitlab.writeActions off)';
  const write = (cmd: Parameters<typeof writeAct>[0], label: string, key?: string): Command => ({ cmd, label: label + off, key, act: writeAct(cmd, mr, writes) });
  return [
    ci('brief', 'Copy the failure brief of ' + bang + (mr.owner ? ' and go to its line' : ''), 's'),
    ci('comments', 'Copy the unresolved review comments of ' + bang, 'C'),
    ci('classifier', 'Copy the ci-failures command', 'c'),
    ci('retry', 'Copy the retry command (when the verdict allows one)'),
    ci('merge', 'Copy the merge command', 'M'),
    { cmd: 'snooze:time', label: mr.snoozed ? 'Unsnooze the alerts of ' + bang : 'Snooze the alerts of ' + bang, key: 'z', act: { t: 'do', action: { t: 'snooze', id: mr.id, mode: 'time' } } },
    ...(mr.snoozed ? [] : [{ cmd: 'snooze:change' as const, label: 'Snooze the alerts of ' + bang + ' until it changes', key: 'Z', act: { t: 'do' as const, action: { t: 'snooze' as const, id: mr.id, mode: 'change' as const } } }]),
    write('write:draft', 'Toggle draft'),
    write('write:reviewer', 'Add a reviewer', 'R'),
    write('write:label-add', 'Add a label'),
    write('write:label-remove', 'Remove a label'),
    write('write:resolve', 'Resolve a thread', 't'),
  ];
}

/** Pin or unpin, through the settings writer: it needs a local checkout the shell knows. */
export function pinAct(project: string, pinned: boolean, known: boolean): Act {
  if (!known) return flash('no local checkout of ' + shortName(project) + ' known: open a session in it, or add it under "projects" in config.json');
  return { t: 'do', action: { t: 'setting', id: pinId(project), value: !pinned } };
}

export const jumpAct = (owner: Owner | null, label: string): Act => (owner ? { t: 'go', view: 'board', open: owner.id } : flash('no session owns ' + label + ': link one from its line'));

/* ---------- the state of an opened thing ---------- */

export interface LogState {
  /** The job it belongs to: another job under the cursor starts a new one. */
  key: string;
  focus: boolean;
  follow: boolean;
  /** First line shown (null: the end), meaningful once `touched`; before that the failing line decides. */
  top: number | null;
  touched: boolean;
  search: { q: string; cur: number } | null;
}

export interface DetailState {
  id: string;
  job: string | null;
  /** Shards the user folded or unfolded, against their default (open when one failed). */
  toggled: string[];
  off: number;
  log: LogState | null;
  /** The job whose log was closed with v. */
  closed: string | null;
  /** Log rows on screen, settled by drawing. */
  view: number;
}

export const openDetail = (id: string): DetailState => ({ id, job: null, toggled: [], off: 0, log: null, closed: null, view: 10 });

const failedIn = (r: ShardItem): boolean => r.members.some((j) => j.status === 'failed' && !j.allowFail);
/** The parts of a job show until folded; a folded stage stays shut until opened. */
const isOpenShard = (r: ShardItem, s: DetailState): boolean => (r.stage ? s.toggled.includes(r.key) : !s.toggled.includes(r.key));

/* ---------- stages with nothing to look at ---------- */

const RUNNING = new Set<CiStatus>(['running', 'pending', 'canceling']);
const DONE = new Set<CiStatus>(['success', 'failed', 'canceled']);
const NOT_YET = new Set<CiStatus>(['created', 'waiting_for_resource', 'preparing', 'scheduled']);

export const isRunning = (j: JobItem): boolean => RUNNING.has(j.status);
export const isBroken = (j: JobItem): boolean => j.status === 'failed' && !j.allowFail;
export const isGate = (j: JobItem): boolean => j.status === 'manual' && !!j.copy;

export interface StageState { status: CiStatus; done: number; total: number }

/** Where a stage stands. Skipped jobs and manual ones that gate nothing are not counted: nobody waits for them. */
export function stageState(jobs: JobItem[]): StageState {
  const counted = jobs.filter((j) => j.status !== 'skipped' && (j.status !== 'manual' || isGate(j)));
  const done = counted.filter((j) => DONE.has(j.status)).length;
  const status: CiStatus = counted.some(isBroken) ? 'failed'
    : counted.some(isRunning) ? 'running'
    : counted.some(isGate) ? 'manual'
    : !counted.length ? 'skipped'
    : done === counted.length ? (counted.some((j) => j.status === 'canceled') ? 'canceled' : 'success')
    : done ? 'running' : 'created';
  return { status, done, total: counted.length };
}

export const stageKey = (b: StageBlock): string => 'stage:' + b.name + (b.pipe ?? '');

/** On the pipeline of a branch, a stage that is over or not started is one line: what runs, fails or waits for you stays in view. */
function folds(dt: Detail, b: StageBlock): JobItem[] | null {
  if (!dt.id.startsWith('master:')) return null;
  const jobs = jobsOfRows([b]);
  if (jobs.length < 2) return null;
  const at = stageState(jobs).status;
  return at === 'failed' || at === 'running' || at === 'manual' ? null : jobs;
}

function stageSummary(jobs: JobItem[]): string {
  const n = (of: (j: JobItem) => boolean) => jobs.filter(of).length;
  const allowed = n((j) => j.status === 'failed');
  const waiting = n((j) => NOT_YET.has(j.status));
  const manual = n((j) => j.status === 'manual');
  return [jobs.length + ' jobs', waiting ? (waiting === jobs.length ? 'waiting' : waiting + ' waiting') : '', allowed ? allowed + ' ✗ allowed' : '', manual ? manual + ' manual' : ''].filter(Boolean).join(', ');
}

/** The cursor's job is never folded away: a stage that finishes under it stays open. */
export function reveal(dt: Detail, s: DetailState): DetailState {
  const b = s.job ? dt.blocks.find((x) => { const jobs = folds(dt, x); return !!jobs && (jobs.some((j) => j.key === s.job) || x.rows.some((r) => r.key === s.job)); }) : undefined;
  return b && !s.toggled.includes(stageKey(b)) ? { ...s, toggled: [...s.toggled, stageKey(b)] } : s;
}

/** The keys of the groups drawn unfolded. */
export const openShards = (dt: Detail, s: DetailState): string[] => dt.blocks.flatMap((b) => b.rows.flatMap((r) => (isShard(r) && isOpenShard(r, s) ? [r.key] : [])));

export interface Line {
  stage: string;
  pipe: string;
  /** First row of its stage: it carries the stage's name. */
  head: boolean;
  key: string;
  job: JobItem | null;
  shard: ShardItem | null;
  /** The shard a member row belongs to. */
  parent: string | null;
}

export function lines(dt: Detail, s: DetailState): Line[] {
  const out: Line[] = [];
  for (const b of dt.blocks) {
    let head = true;
    const push = (l: Omit<Line, 'stage' | 'head' | 'pipe'>) => { out.push({ stage: b.name, pipe: b.pipe ?? '', head, ...l }); head = false; };
    const over = folds(dt, b);
    if (over) {
      const group: ShardItem = { key: stageKey(b), name: stageSummary(over), total: over.length, members: over, stage: true };
      push({ key: group.key, job: null, shard: group, parent: null });
      if (!isOpenShard(group, s)) continue;
    }
    for (const r of b.rows) {
      if (!isShard(r)) { push({ key: r.key, job: r, shard: null, parent: null }); continue; }
      push({ key: r.key, job: null, shard: r, parent: null });
      if (isOpenShard(r, s)) for (const j of r.members) push({ key: j.key, job: j, shard: null, parent: r.key });
    }
  }
  return out;
}

const took = (l: Line): number => l.job?.secs ?? 0;

/** The job under the cursor, else where the tree opens: the first failure, the first running job, the gate that waits, else the job that took longest. */
export function cursorOf(ls: Line[], s: DetailState): Line | null {
  return ls.find((l) => l.key === s.job)
    ?? ls.find((l) => l.job?.status === 'failed' && !l.job.allowFail)
    ?? ls.find((l) => l.job?.status === 'running')
    ?? ls.find((l) => l.job?.copy)
    ?? ls.reduce<Line | null>((top, l) => (l.shard || (top && took(top) >= took(l)) ? top : l), null)
    ?? ls[0] ?? null;
}

const HAS_LOG = new Set<CiStatus>(['running', 'success', 'failed', 'canceled', 'canceling']);

/** The log shown under the jobs, or why none: it follows the cursor unless auto-show is off or it was closed. */
function shownLog(cur: Line | null, s: DetailState, auto: boolean): JobItem | null {
  const j = cur?.job;
  if (!j?.log || !HAS_LOG.has(j.status)) return null;
  if (s.log?.key === j.key) return j;
  // by itself only where there is something to look for: a passed job's log is asked for (v)
  return auto && s.closed !== j.key && (j.status === 'failed' || j.status === 'running') ? j : null;
}

const freshLog = (j: JobItem, focus: boolean): LogState => ({ key: j.key, focus, follow: j.status === 'running', top: null, touched: false, search: null });

/** A log line without anything but colour codes: it is untrusted, and written to a terminal. */
export function cleanLine(line: string): string {
  return normSgr(line).replace(/\t/g, '    ').replace(/\x1b(?!\[[0-9;]*m)(\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(\x07|\x1b\\)?|.)?/g, '').replace(/[\x00-\x1a\x1c-\x1f\x7f-\x9f]/g, '');
}

/** Where a failed job's log opens (the failing test a few lines down), and the line to mark. */
export function failAt(data: LogData, j: JobItem): { top: number | null; mark: number } {
  if (j.status !== 'failed') return { top: null, mark: -1 };
  const stripped = data.lines.map((l) => stripSgr(cleanLine(l)));
  const w = traceWindow(stripped, stripped.length, j.cases);
  if (!w.around) return { top: null, mark: -1 };
  const from = stripped.length - w.lines.length;
  const hit = (re: RegExp) => w.lines.findIndex((l) => re.test(l));
  const named = w.lines.findIndex((l) => j.cases.some((c) => l.includes(c.name)));
  const at = named >= 0 ? named : hit(TRACE_FAILURE) >= 0 ? hit(TRACE_FAILURE) : hit(TRACE_MARKER);
  return { top: from, mark: at < 0 ? -1 : from + at };
}

function paneOf(j: JobItem, st: LogState, data: LogData | null, view: number): LogPane {
  const top = st.touched || !data ? st.top : failAt(data, j).top ?? null;
  return {
    key: j.key, jobId: j.log!.jobId, projectPath: j.log!.projectPath, label: j.name, follow: st.follow,
    top: top === null ? null : logTop(data?.lines.length ?? 0, view, top), focus: st.focus, search: st.search ? { ...st.search, editing: false } : null,
  };
}

/** The search typed at the shell's prompt, applied to the log under the cursor: the view moves to the first match below it. */
export function searchLog(dt: Detail, s0: DetailState, q: string, get: Source['log']): DetailState {
  const s = reveal(dt, s0);
  const j = cursorOf(lines(dt, s), s)?.job;
  if (!j?.log) return s;
  const data = get(j.log);
  const base = s.log?.key === j.key ? s.log : freshLog(j, true);
  if (!q) return { ...s, job: j.key, closed: null, log: { ...base, focus: true, search: null } };
  const found = data ? logMatches(data.lines, q) : [];
  const here = data ? logTop(data.lines.length, s.view, paneOf(j, base, data, s.view).top) : 0;
  const cur = Math.max(0, found.findIndex((i) => i >= here));
  const top = found.length ? Math.max(0, found[cur] - Math.floor(s.view / 3)) : paneOf(j, base, data, s.view).top;
  return { ...s, job: j.key, closed: null, log: { ...base, focus: true, follow: false, touched: true, top, search: { q, cur } } };
}

/** v: the log takes the keys; again, it closes. */
export function toggleLog(dt: Detail, s0: DetailState, auto: boolean): { state: DetailState; act?: Act } {
  const s = reveal(dt, s0);
  const cur = cursorOf(lines(dt, s), s);
  if (cur?.shard) return { state: s, act: flash('open the shard (→) and pick one of its jobs') };
  const j = cur?.job;
  if (!j) return { state: s, act: flash('put the cursor on a job') };
  if (!j.log) return { state: s, act: flash('no job id for ' + j.name + ' yet: the watcher has not read this pipeline') };
  if (!HAS_LOG.has(j.status)) return { state: s, act: flash(j.name + ' has not started: no log yet') };
  const mine = s.log?.key === j.key ? s.log : null;
  if (mine?.focus) return { state: { ...s, job: j.key, log: null, closed: j.key } };
  return { state: { ...s, job: j.key, closed: null, log: { ...(mine ?? freshLog(j, true)), focus: true } } };
}

const LOG_KEYS = new Set<Key['t']>(['up', 'down', 'left', 'pgup', 'pgdn', 'esc', 'char']);

export interface DetailStep { state: DetailState; act?: Act; close?: boolean; auto?: boolean }

export function detailKey(dt: Detail, s1: DetailState, k: Key, o: { auto: boolean; writes: boolean; log: Source['log'] }): DetailStep | null {
  const s0 = reveal(dt, s1);
  const ls = lines(dt, s0);
  const cur = cursorOf(ls, s0);
  const s = { ...s0, job: cur?.key ?? null };
  const j = cur?.job ?? null;
  const shown = shownLog(cur, s, o.auto);
  const st = shown ? (s.log?.key === shown.key ? s.log : freshLog(shown, false)) : null;
  const ch = k.t === 'char' ? k.ch : '';

  if (ch === '/') {
    if (!shown) return { state: s, act: flash('no log to search: put the cursor on a job that ran') };
    return { state: s, act: { t: 'ask', label: 'search the log', value: st!.search?.q, then: (q) => ({ t: 'go', view: 'ship', open: 'search:' + q }) } };
  }
  if (ch === 'f' && shown) return { state: { ...s, log: { ...st!, follow: !st!.follow, touched: st!.follow ? st!.touched : false, top: st!.follow ? st!.top : null } } };
  if (shown && st!.focus && (LOG_KEYS.has(k.t) || (k.t === 'mouse' && k.kind.startsWith('wheel')))) {
    if (k.t === 'esc' && st!.search) return { state: { ...s, log: { ...st!, search: null } } };
    const data = o.log(shown.log!);
    const lk: LogKey = k.t === 'mouse' ? { t: k.kind as 'wheel-up' | 'wheel-down' } : (k as LogKey);
    const pane = paneOf(shown, st!, data, s.view);
    const r = reduceLog(pane, lk, data?.lines ?? [], Math.max(1, s.view));
    if (r.handled) {
      // closing the pane only gives the keys back: the log stays in sight
      if (!r.pane) return { state: { ...s, log: { ...st!, focus: false } } };
      const next: LogState = { ...st!, follow: r.pane.follow, top: r.pane.top, touched: st!.touched || !!data?.lines.length, search: r.pane.search ? { q: r.pane.search.q, cur: r.pane.search.cur } : null };
      return { state: { ...s, log: next }, ...(r.flash ? { act: flash(r.flash) } : {}) };
    }
  }

  const move = (d: number): DetailStep => {
    const i = Math.max(0, ls.findIndex((l) => l.key === s.job));
    const to = ls[Math.max(0, Math.min(ls.length - 1, i + d))];
    return { state: { ...s, job: to?.key ?? null, log: s.log && to && s.log.key === to.key ? s.log : null } };
  };
  const toggleShard = (key: string): DetailStep => ({ state: { ...s, job: key, toggled: s.toggled.includes(key) ? s.toggled.filter((x) => x !== key) : [...s.toggled, key], log: null } });
  const back = (): DetailStep => {
    return { state: s, close: true };
  };
  const link = (kind: 'open' | 'copy-url'): DetailStep => ({ state: s, act: j ? urlAct(kind, j.url, 'job ' + j.name) : urlAct(kind, dt.url, dt.label) });
  const right = (): DetailStep => {
    if (cur?.shard) return isOpenShard(cur.shard, s) ? { state: s } : toggleShard(cur.shard.key);
    const r = toggleLog(dt, { ...s, log: s.log?.focus ? { ...s.log, focus: false } : s.log }, o.auto);
    return { state: r.state, act: r.act };
  };

  switch (k.t) {
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return move(-10);
    case 'pgdn': return move(10);
    case 'left': return back();
    case 'esc': return back();
    case 'right': return right();
    case 'enter': return cur?.shard ? toggleShard(cur.shard.key) : link('open');
  }
  switch (ch) {
    case 'j': return move(1);
    case 'k': return move(-1);
    case 'h': return back();
    case 'l': return right();
    case 'o': return link('open');
    case 'y': return j?.copy ? { state: s, act: { t: 'do', action: { t: 'copy', text: j.copy.text, label: j.copy.label } } } : link('copy-url');
    case 'v': { const r = toggleLog(dt, s, o.auto); return { state: r.state, act: r.act }; }
    case 'V': return { state: { ...s, log: null, closed: null }, auto: !o.auto, act: flash('the log ' + (o.auto ? 'no longer opens by itself (v opens it)' : 'opens by itself again')) };
    case 'r': return { state: s, act: retryAct(j?.retry, o.writes) };
    case 'm': return { state: s, act: jumpAct(dt.owner, dt.label) };
  }
  return null;
}

export function detailHints(dt: Detail, s: DetailState, auto: boolean): Array<[string, string]> {
  const cur = cursorOf(lines(dt, s), s);
  const j = cur?.job ?? null;
  const st = s.log?.key === j?.key ? s.log : null;
  if (st?.focus) return [['↑↓', 'scroll'], ['←', 'back to the jobs'], ['/', 'search'], ['f', st.follow ? 'stop following' : 'follow'], ...(st.search ? [['n', 'next match'] as [string, string]] : []), ['o', 'open the job']];
  const out: Array<[string, string]> = [['←', 'back'], ['↑↓', 'jobs']];
  if (cur?.shard) out.push(['enter', (isOpenShard(cur.shard, s) ? 'fold the ' : 'open the ') + (cur.shard.stage ? 'stage' : 'shards')]);
  if (j?.retry) out.push(['r', 'retry']);
  if (j?.log && shownLog(cur, s, auto)) out.push(['v', 'read the log'], ['/', 'search']);
  else if (j?.log) out.push(['v', 'log']);
  if (j?.copy) out.push(['y', 'copy play command']);
  out.push(['o', 'open in GitLab']);
  if (dt.owner) out.push(['m', 'line ' + dt.owner.number]);
  if (dt.mr) out.push(['n', 'next merge request']);
  return out;
}

/* ---------- the time axis ---------- */

/** A wait this long (or as long as everything before it) starts another run: a gate played later, a retry, a job from another day. */
const PAUSE_MS = 20 * 60_000;
/** One job this long, and this many times longer than any other, is not what the window is sized on. */
const STUCK_SECS = 2 * 3600;
const STUCK_TIMES = 5;

export interface Run { t0: number; end: number }

/** The stretch of time most jobs of one pipeline ran in, so that their bars spread over it. */
export function runWindow(jobs: ReadonlyArray<{ start: number; secs: number }>): Run {
  const groups: Array<{ t0: number; end: number; jobs: Array<{ start: number; secs: number }> }> = [];
  for (const j of [...jobs].sort((a, b) => a.start - b.start)) {
    const g = groups[groups.length - 1];
    const end = j.start + j.secs * 1000;
    if (!g || j.start - g.end > Math.max(PAUSE_MS, g.end - g.t0)) groups.push({ t0: j.start, end, jobs: [j] });
    else { g.end = Math.max(g.end, end); g.jobs.push(j); }
  }
  const total = (g: (typeof groups)[number]) => g.jobs.reduce((n, j) => n + j.secs, 0);
  const main = groups.sort((a, b) => b.jobs.length - a.jobs.length || total(b) - total(a))[0];
  if (!main) return { t0: 0, end: 1000 };
  const [first, second] = [...main.jobs].sort((a, b) => b.secs - a.secs);
  const kept = second && first.secs > STUCK_SECS && first.secs > STUCK_TIMES * second.secs ? main.jobs.filter((j) => j !== first) : main.jobs;
  const t0 = Math.min(...kept.map((j) => j.start));
  return { t0, end: Math.max(t0 + 1000, ...kept.map((j) => j.start + j.secs * 1000)) };
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1440, 2880, 10_080];

/** The labels of an axis `mins` long over `cells` columns, at a step wide enough that two never touch. */
export function ticks(mins: number, cells: number): { unit: string; marks: Array<{ x: number; text: string }> } {
  const label = (m: number, step: number) => (step >= 1440 ? m / 1440 + 'd' : step >= 60 ? m / 60 + 'h' : String(m));
  const apart = (step: number) => (step / mins) * cells >= label(Math.floor(mins / step) * step, step).length + 3;
  let step = STEPS.find(apart) ?? 10_080;
  while (!apart(step) && step < mins) step += 10_080;
  const unit = step < 60 ? 'minutes' : '';
  const limit = cells - (unit ? unit.length + 2 : 0);
  const marks: Array<{ x: number; text: string }> = [];
  for (let m = 0; m <= mins; m += step) {
    const x = Math.round((m / mins) * cells);
    const text = label(m, step);
    if (x + text.length > limit) break;
    marks.push({ x, text });
  }
  return { unit, marks };
}

/* ---------- drawing ---------- */

/** Columns kept right of the bars for what a running job says after its own ("~12m left  261/293"): its bar is the longest one. */
function noteRoom(dt: Detail): number {
  const said = dt.blocks.flatMap((b) => jobsOfRows([b])).filter(isRunning).map((j) => j.note.length);
  return said.length ? Math.min(32, Math.max(8, ...said)) + 2 : 0;
}

const barColor = (j: JobItem): string => (j.status === 'failed' ? (j.allowFail ? CORD.sun : CORD.red) : j.status === 'running' ? CORD.sky : CORD.lime);

function shardState(r: ShardItem): CiStatus {
  if (failedIn(r)) return 'failed';
  if (r.members.some((j) => j.status === 'running')) return 'running';
  if (r.members.every((j) => j.status === 'success')) return 'success';
  return 'pending';
}

/** From this width an opened thing has its log in a column of its own, at full height. */
const SIDE = 170;

/**
 * The log never moves what is above it: beside the jobs in a wide window, else in the same place at the bottom, kept there
 * whether or not the job under the cursor has one.
 */
export function drawDetail(dt0: Detail, s1: DetailState, full: number, h: number, o: { auto: boolean; log: Source['log']; /** Shown beside the list, the keys elsewhere. */ aside?: boolean }): { cv: Canvas; state: DetailState; hits: Hit[] } {
  const cv = new Canvas(full, h);
  const hits: Hit[] = [];
  const side = !o.aside && full >= SIDE;
  const w = side ? Math.min(112, Math.max(86, Math.floor(full * 0.45))) : full;
  const s0 = reveal(dt0, s1);
  // beside the sentence when both fit, else on a line of its own: neither is cut
  const apart = !!dt0.side && strWidth(dt0.sub) + strWidth(dt0.side) + 5 > w;
  const dt: Detail = apart ? { ...dt0, side: '', notes: [{ text: dt0.side }, ...dt0.notes] } : dt0;
  const sideW = Math.min(30, shortName(dt.project).length);
  const [bang, ...words] = dt.title.split(' ');
  const titleRoom = w - sideW - 5;
  cv.text(2, 0, strWidth(dt.title) <= titleRoom || !bang.startsWith('!') ? dt.title : bang + ' ' + fitTitle(words.join(' '), titleRoom - bang.length - 1), INK.ink, { bold: true, max: titleRoom });
  // what went well is said in grey: colour is for what needs someone
  cv.text(2, 1, dt.sub, dt.color === CORD.red || dt.color === CORD.sun || dt.color === CORD.sky ? dt.color : INK.mut, { max: w - 3 });
  cv.right(w - 1, 0, shortName(dt.project), INK.mut, { max: sideW });
  cv.right(w - 1, 1, dt.side, INK.mut);

  const ls = lines(dt, s0);
  const cur = cursorOf(ls, s0);
  const s: DetailState = { ...s0, job: cur?.key ?? null };
  const shown = shownLog(cur, s, o.auto);
  const st = shown ? (s.log?.key === shown.key ? s.log : freshLog(shown, false)) : null;

  // the notes (conflicts, open threads) sit under the title, where they are read first
  const noteRows = Math.min(dt.notes.length, h >= 34 ? 6 : h >= 28 ? 3 : 1);
  dt.notes.slice(0, noteRows).forEach((n, i) => {
    const more = i === noteRows - 1 && dt.notes.length > noteRows ? '(+' + (dt.notes.length - noteRows) + ' more)' : '';
    cv.text(2, 2 + i, n.text, n.color ?? INK.mut, { max: w - 3 - (more ? more.length + 2 : 0) });
    if (more) cv.right(w - 1, 2 + i, more, INK.dim);
  });
  const top = 3 + noteRows;
  const avail = Math.max(1, h - top - 1);

  if (!ls.length) {
    cv.text(2, top, dt.empty, INK.mut, { max: w - 3 });
    return { cv, state: s, hits };
  }

  // the list beside keeps its log only where there is one; an opened thing keeps the room for it
  const under = !side && (!!shown || !o.aside);
  const logH = under ? Math.max(2, Math.min(Math.max(8, Math.floor((h - 3) * 0.4)), avail - 4)) : 0;
  const room = Math.max(1, avail - (under ? logH + 1 : 0));
  // a release tag's jobs follow the branch's own: a line says where one pipeline ends and the next starts
  const two = dt.id.startsWith('master:') && ls.some((l) => l.pipe);
  const tag = dt.blocks.find((b) => b.pipe)?.name.split(' · ')[0] ?? '';
  const rows: Array<Line | string> = two
    ? ls.flatMap((l, i): Array<Line | string> => (i === 0 || l.pipe !== ls[i - 1].pipe ? [l.pipe ? 'production, ' + tag : 'staging and checks, ' + dt.title.split(' ').slice(1).join(' '), { ...l, head: true }] : [l]))
    : ls;
  const listH = Math.min(rows.length, room);
  const at = rows.findIndex((l) => typeof l !== 'string' && l.key === s.job);
  let off = Math.max(0, Math.min(s.off, rows.length - listH));
  if (at < off) off = at;
  if (at >= off + listH) off = at - listH + 1;
  // the first job of a pipeline keeps its title in sight
  if (at === off && listH > 1 && typeof rows[at - 1] === 'string') off -= 1;
  off = Math.max(0, off);

  const stageW = w >= 120 ? 14 : 12;
  const nameW = Math.max(10, Math.min(32, Math.floor(w * 0.28), Math.max(...ls.map((l) => (l.shard?.name ?? l.job!.name).length + (l.parent ? 4 : 2)))));
  const xName = 2 + stageW;
  const xTime = xName + nameW + 2;
  const xBar = xTime + 10;
  // from every job, shown or folded: opening a shard must not move the other bars
  const clocks = new Map<string, Array<{ start: number; secs: number }>>();
  for (const b of dt.blocks) {
    for (const j of jobsOfRows([b])) if (j.start !== null && j.secs !== null) clocks.set(b.pipe ?? '', [...(clocks.get(b.pipe ?? '') ?? []), { start: j.start, secs: j.secs }]);
  }
  const windows = new Map([...clocks].map(([pipe, jobs]) => [pipe, runWindow(jobs)] as const));
  const bars = w >= 84 && windows.size > 0;
  const span = Math.max(1, ...[...windows.values()].map((r) => (r.end - r.t0) / 1000));
  // past 130 columns longer bars say nothing more
  const barW = Math.max(10, Math.min(130, w - xBar - 2 - noteRoom(dt)));

  cv.text(2, top, dt.mr || dt.id.startsWith('car:') ? 'Pipeline' : 'Jobs', INK.mut);
  if (bars && barW > 24) {
    const axis = ticks(span / 60, barW);
    for (const t of axis.marks) cv.text(xBar + t.x, top, t.text, INK.dim);
    cv.right(xBar + barW, top, axis.unit, INK.dim);
  }

  for (let i = 0; i < listH; i++) {
    const l = rows[off + i];
    const y = top + 1 + i;
    if (typeof l === 'string') { cv.text(2, y, l, INK.ink, { bold: true, max: w - 3 }); continue; }
    const on = l.key === s.job;
    if (on && !o.aside) { cv.fill(0, y, w, 1, INK.hi); cv.text(0, y, '▌', st?.focus ? INK.dim : INK.ink); }
    hits.push({ x: 0, y, w, h: 1, id: l.key });
    if (l.head || i === 0) cv.text(2, y, two && l.pipe ? l.stage.slice(tag.length + 3) : l.stage, INK.mut, { max: stageW - 1 });
    if (l.shard?.stage) {
      const state = stageState(l.shard.members).status;
      const ran = l.shard.members.filter((j) => j.start !== null && j.secs !== null);
      const from = Math.min(...ran.map((j) => j.start!));
      const stop = Math.max(...ran.map((j) => j.start! + j.secs! * 1000));
      cv.text(xName, y, glyphOf(state) + ' ' + l.shard.name, INK.mut, { bold: on && !o.aside, max: nameW });
      if (ran.length) cv.text(xTime, y, fmtDuration((stop - from) / 1000), INK.mut, { max: 9 });
      const run = windows.get(l.pipe);
      if (bars && run && ran.length && from <= run.end && stop >= run.t0) {
        const x = Math.min(barW - 1, Math.max(0, Math.round(((from - run.t0) / 1000 / span) * barW)));
        const cells = Math.max(1, Math.min(Math.round(((stop - from) / 1000 / span) * barW), barW - x));
        cv.text(xBar + x, y, '▁'.repeat(cells), INK.mut);
      }
      continue;
    }
    if (l.shard) {
      const state = shardState(l.shard);
      const fin = l.shard.members.filter((j) => ['success', 'failed', 'canceled'].includes(j.status)).length;
      const secs = Math.max(0, ...l.shard.members.map((j) => j.secs ?? 0));
      const dots = l.shard.members.map((j) => glyphOf(j.status)).join('') + '○'.repeat(Math.max(0, l.shard.total - l.shard.members.length));
      cv.text(xName, y, glyphOf(state) + ' ' + l.shard.name, state === 'failed' ? CORD.red : INK.ink, { bold: on && !o.aside, max: nameW });
      cv.text(xTime, y, secs ? fmtDuration(secs) : '', INK.mut);
      cv.text(xBar, y, dots, colorOf(state), { max: barW - 14 });
      cv.text(xBar + Math.min(l.shard.total, barW - 14) + 2, y, fin + '/' + l.shard.total + (isOpenShard(l.shard, s) ? '' : '  enter opens'), INK.dim);
      continue;
    }
    const j = l.job!;
    const bad = j.status === 'failed' && !j.allowFail;
    const indent = l.parent ? '  ' : '';
    const shardIx = l.parent ? shardOf(j.name) : null;
    const name = shardIx ? 'shard ' + shardIx.i : j.name;
    cv.text(xName, y, indent + glyphOf(j.status) + ' ' + name, bad ? CORD.red : j.status === 'running' ? CORD.sky : INK.ink, { bold: (on && !o.aside) || bad, max: nameW });
    cv.text(xTime, y, j.secs !== null ? fmtDuration(j.secs) : WORD[j.status] ?? j.status, INK.mut, { max: 9 });
    let end = xBar;
    const run = windows.get(l.pipe);
    if (bars && run && j.start !== null && j.secs !== null) {
      const stop = j.start + j.secs * 1000;
      // outside the window: said in words where its bar would be
      const away = j.start > run.end ? 'ran ' + formatAge(j.start - run.end) + ' later' : stop < run.t0 ? 'ran ' + formatAge(run.t0 - stop) + ' earlier' : null;
      if (away) end = cv.text(xBar, y, away, bad ? CORD.red : INK.dim) + 2;
      else {
        const from = Math.min(barW - 1, Math.max(0, Math.round(((j.start - run.t0) / 1000 / span) * barW)));
        const len = Math.max(1, Math.round((j.secs / span) * barW));
        const past = (stop - run.t0) / 1000 > span * 1.05;
        const tail = past ? 'goes on, ' + formatAge(j.secs * 1000) : '';
        const cells = Math.max(1, Math.min(len, barW - from - (past ? tail.length + 1 : 0)));
        cv.text(xBar + from, y, '▆'.repeat(cells), barColor(j));
        end = xBar + from + cells + 1;
        if (tail) end = cv.text(end, y, tail, INK.mut) + 2;
      }
    }
    if (j.note && w - end - 3 > 6) cv.text(end, y, j.note, INK.dim, { max: w - end - 3 });
    else if (j.note && !bars) cv.text(end, y, j.note, INK.dim, { max: w - end - 2 });
  }
  if (off > 0) cv.right(w - 1, top + 1, '↑ ' + off + ' above', INK.dim);
  const below = rows.length - off - listH;
  if (below) cv.right(w - 1, top + 1 + listH, '↓ ' + below + ' below', INK.dim);

  let view = s.view;
  if (side) {
    const x = w + 1;
    for (let i = 0; i < h; i++) cv.text(w, i, '│', INK.line);
    view = Math.max(1, h - 2);
    const pane = new Canvas(full - x, h, INK.up);
    if (shown) drawLog(pane, 0, h, shown, st!, o.log(shown.log!), view);
    else pane.text(3, 0, noLog(cur), INK.mut, { max: pane.w - 4 });
    cv.blit(x, 0, pane);
    hits.push({ x, y: 0, w: full - x, h, id: 'log' });
  } else if (under) {
    const y = h - logH;
    view = Math.max(1, logH - 2);
    if (shown) drawLog(cv, y, logH, shown, st!, o.log(shown.log!), view);
    else {
      cv.fill(0, y, w, logH, INK.up);
      cv.text(3, y, noLog(cur), INK.mut, { max: w - 4 });
    }
    hits.push({ x: 0, y, w, h: logH, id: 'log' });
  }
  return { cv, state: { ...s, off, view }, hits };
}

/** What the log's place says when nothing is in it. */
function noLog(cur: Line | null): string {
  if (cur?.shard) return 'Pick one job to read its log.';
  const j = cur?.job;
  if (!j) return 'No log here.';
  return j.log && HAS_LOG.has(j.status) ? 'v reads the log of ' + j.name : 'No log for ' + j.name + ' yet.';
}

function drawLog(cv: Canvas, y0: number, h: number, j: JobItem, st: LogState, data: LogData | null, view: number): void {
  const w = cv.w;
  cv.fill(0, y0, w, h, INK.up);
  const pane = paneOf(j, st, data, view);
  const found = data && st.search ? logMatches(data.lines, st.search.q) : [];
  const state = !data ? 'reading…' : data.error ? plain(clean(data.error)) : data.loading && data.fetchedAt === null ? 'reading…' : st.follow && j.status === 'running' ? 'following' : data.truncated ? 'last ' + data.lines.length + ' lines' : '';
  const search = st.search ? '/' + st.search.q + (found.length ? '  ' + (Math.min(st.search.cur, found.length - 1) + 1) + ' of ' + found.length : '  no match') : '';
  const right = (st.focus ? '' : 'v to scroll    ') + '/ search    f ' + (st.follow ? 'stop following' : 'follow');
  cv.text(1, y0, st.focus ? '▌' : ' ', INK.ink);
  const after = cv.text(3, y0, j.name, colorOf(j.status), { bold: true, max: Math.max(10, w - 50) });
  cv.text(after + 2, y0, [search, state].filter(Boolean).join('   '), data?.error ? CORD.red : INK.mut, { max: Math.max(0, w - after - right.length - 6) });
  cv.right(w - 3, y0, right, INK.mut);
  if (!data || !data.lines.length) {
    cv.text(3, y0 + 2, data && !data.loading ? data.error ? '' : '(empty log)' : 'reading the log…', INK.dim);
    return;
  }
  const first = logTop(data.lines.length, view, pane.follow ? null : pane.top);
  const gutter = String(data.lines.length).length;
  const hit = new Set(found);
  const current = found.length && st.search ? found[Math.min(st.search.cur, found.length - 1)] : -1;
  const mark = failAt(data, j).mark;
  for (let i = first, row = 0; i < data.lines.length && row < view; i++, row++) {
    const y = y0 + 2 + row;
    if (y >= y0 + h) break;
    const x = 3 + gutter + 2;
    cv.text(3, y, String(i + 1).padStart(gutter), i === current || hit.has(i) ? CORD.sun : INK.dim, { bold: i === current });
    const text = cleanLine(data.lines[i]);
    if (i === mark || i === current) {
      const bg = i === current ? CORD.sun : CORD.red;
      cv.fill(x - 1, y, w - x - 1, 1, bg);
      cv.text(x, y, stripSgr(text), INK.dark, { bold: true, max: w - x - 2 });
    } else {
      const sub = new Canvas(Math.max(0, w - x - 2), 1, INK.up);
      sub.ansi(0, 0, text, INK.mut);
      cv.blit(x, y, sub);
    }
  }
}

/** The colour of a session's line, or sand when nobody has it. */
export const ownerColor = (o: Owner | null): string => (o ? cordOf(o.number) : CORD.sand);
