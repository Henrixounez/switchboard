/**
 * The GitLab tab: every merge request of the fleet (red → running → train → green), the default branch, then the collapsed
 * review and todo groups; and the detail of one MR: its head, train strip, pipeline header, job tree (shards collapsed) and,
 * when red, a triage block under the failing job. Pure: the runner reads the caches once per refresh into GlTabData.
 */
import type { CiEntry } from '../gitlab/rows.ts';
import type { MasterFacts, SectionLine } from '../gitlab/lot3.ts';
import type { JobRun } from '../gitlab/parse.ts';
import { latestAttempts, markSuperseded } from '../gitlab/rules.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { failedJobs, fmtDuration, isActive, median, type CiTone } from '../gitlab/session.ts';
import type { Job, Mr, Pipeline, PipelineNeeds, Stage } from '../gitlab/types.ts';
import { formatAge } from '../render.ts';
import { refKey, type GlTarget } from './gltarget.ts';
import type { TestProgress } from './testprogress.ts';
import { whyText, type LinkSource } from '../gitlab/links.ts';
import type { LaneView } from './lane.ts';
import type { RetryTarget } from '../gitlab/retry.ts';
import type { TrainCarInfo, TrainDone, TrainLeft } from '../gitlab/types.ts';
import type { TrainHealthConfig } from '../config.ts';
import type { GridInput } from './jobgrid.ts';
import { restartHint } from './train.ts';
import { mrTrainBlock, trainListLine, trainViewOf } from './trainview.ts';

/** History needs this many samples before an ETA, a "vs usual" or a Δ is shown: fewer is noise. */
export const MIN_SAMPLES = 5;

export interface GlAgent { id: string; number: number; title: string }
export interface GlMr {
  mr: Mr;
  /** The CI view (red job, verdict, failing cases, log path): the owning session's, else built from the MR alone. */
  ci: CiEntry | null;
  /** The owning session: the link ledger's owner, else the session whose checkout is on the MR's source branch. */
  agent: GlAgent | null;
  /** Why that session owns it (ledger source and when); null = the live branch match. */
  why?: { source: LinkSource; at: number } | null;
  /** Last lines of the red job's saved log; null when the watcher has not saved it yet. */
  trace?: string[] | null;
  /** REST jobs of the head pipeline (ids, web urls), when cached. */
  jobs?: Job[] | null;
  /** REST jobs of the downstream (child) pipelines the watcher read, by pipeline id. */
  childJobs?: Record<number, Job[]>;
  /** needs/<head pipeline id>.json when the watcher read it (stage columns dim what the selected job does not touch); null = not read, no dimming. */
  needs?: PipelineNeeds | null;
  /** The same, per child pipeline id. */
  childNeeds?: Record<number, PipelineNeeds>;
  /** The merge-train car GitLab dropped from this MR's train while the MR stayed open (dropped.json), when it is still worth saying. */
  dropped?: { carId: number; at: number } | null;
}
export interface GlHistory {
  /** durations.json: recent green MR pipeline durations (s), per project. */
  pipelines: Record<string, number[]>;
  /** beyond.json jobHistory: recent successful job runs, per project. */
  jobs: Record<string, JobRun[]>;
  /** beyond.json trainDurations, per project. */
  trains: Record<string, number[]>;
}
export interface GlTabData {
  mrs: GlMr[];
  /** gitlabSection(): default branch, manual jobs, deploys, warnings, review todos, other todos. */
  lines: SectionLine[];
  counts: { reviews: number; todos: number };
  history: GlHistory;
  /** Projects with failed default-branch JUnit reports cached (the case rule of "also red on master"). The job rule reads RedInfo.masterJob, set from beyond.json masterJobs. */
  masterReports: Record<string, boolean>;
  /** Project paths pinned in config (projects.<checkout>.gitlab.pinned): listed with 0 open MRs. */
  pinned?: string[];
  /** The release lanes of the pinned projects that have a release profile (lane.ts), by project path. */
  lanes?: Record<string, LaneView>;
  /** Test-count progress of a job whose log is loaded (the log pane's cache), shown in its cell instead of the time-based %. */
  testProgress?: (jobId: number) => TestProgress | null;
  /** A job whose loaded log is closed, ahead of the slower pipeline poll. */
  logEnd?: (jobId: number) => import('./logauto.ts').LogEnd | null;
  /** Every active merge-train car per project (fleet.trains): the train diagram in an MR's detail. */
  trains?: Record<string, TrainCarInfo[]>;
  /** The job history grid's inputs per project (H on a default-branch line). */
  grids?: Record<string, GridInput>;
  /** Per project, the train history the watcher cached: the merged cars (beyond.json trainDurations.done) and the cars that left the active train (trainLeft). */
  trainHist?: Record<string, { done: TrainDone[]; left: TrainLeft[] }>;
  /** gitlab.train: when a car is slow and how many same-job drops make a jam (default: DEFAULT_TRAIN_HEALTH). */
  trainCfg?: TrainHealthConfig;
  /** REST jobs of the pipelines of the train cars (jobs/<id>.json), by pipeline id: what the train detail draws as stage columns for a car that is not an MR of ours. */
  carJobs?: Record<number, Job[]>;
}

export const emptyHistory = (): GlHistory => ({ pipelines: {}, jobs: {}, trains: {} });

// ---------- the list ----------

export type MrBucket = 'red' | 'running' | 'train' | 'other';
const RANK: Record<MrBucket, number> = { red: 0, running: 1, train: 2, other: 3 };

/** Red: the pipeline failed, or a job that may not fail already did while it runs. A car on a train ranks as train. */
export function mrBucket(mr: Mr): MrBucket {
  const p = mr.pipeline;
  if (p && (p.status === 'failed' || (isActive(p.status) && failedJobs(p).length > 0))) return 'red';
  if (mr.train) return 'train';
  if (p && isActive(p.status)) return 'running';
  return 'other';
}

const redAt = (mr: Mr): number => mr.pipeline?.finishedAt ?? failedJobs(mr.pipeline)[0]?.finishedAt ?? mr.pipeline?.createdAt ?? 0;

/** red (newest failure first) → running → on a train → green and the rest (most recently updated first). */
export function sortMrs<T extends { mr: Mr }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const ba = mrBucket(a.mr), bb = mrBucket(b.mr);
    if (ba !== bb) return RANK[ba] - RANK[bb];
    if (ba === 'red') return redAt(b.mr) - redAt(a.mr) || a.mr.key.localeCompare(b.mr.key);
    return (b.mr.updatedAt ?? 0) - (a.mr.updatedAt ?? 0) || a.mr.key.localeCompare(b.mr.key);
  });
}

/** The row glyph (single width): ✗ red · ● running · ⇡ train · ✓ green · ○ anything else. */
export function mrGlyph(mr: Mr): { glyph: string; tone: CiTone } {
  const b = mrBucket(mr);
  if (b === 'red') return { glyph: '✗', tone: 'bad' };
  if (b === 'running') return { glyph: '●', tone: 'wait' };
  if (b === 'train') return { glyph: '⇡', tone: 'wait' };
  return mr.pipeline?.status === 'success' ? { glyph: '✓', tone: 'ok' } : { glyph: '○', tone: 'none' };
}

/** What makes the unseen dot: the pipeline, its status, how many jobs failed, the train position. */
export function mrSig(mr: Mr): string {
  const p = mr.pipeline;
  return [mrBucket(mr), p?.id ?? '', p?.status ?? '', failedJobs(p).length, mr.train?.position ?? ''].join('|');
}

export const DONE = new Set(['success', 'failed', 'canceled']);
const counted = (jobs: Job[]) => jobs.filter((j) => !j.retried && j.status !== 'skipped' && j.status !== 'manual');

/** "lint ✓ test 7/12 test:e2e ●": each stage's state, a count while it is under way. */
export function stageStrip(p: Pipeline | null): string {
  if (!p) return '';
  const parts: string[] = [];
  for (const s of p.stages) {
    const jobs = counted(s.jobs);
    if (jobs.length === 0) continue;
    const failed = jobs.some((j) => j.status === 'failed' && !j.allowFailure);
    const done = jobs.filter((j) => DONE.has(j.status)).length;
    const g = failed ? '✗' : done === jobs.length ? '✓' : jobs.some((j) => j.status === 'running') ? (done > 0 ? done + '/' + jobs.length : '●') : '○';
    parts.push(s.name + ' ' + g);
  }
  return parts.join(' ');
}

/**
 * The list's second line under an MR: the whole pipeline in a few columns, however many stages it has. Finished stages fold into
 * one ✓ each, pending ones into ○, and only the stage under way ("● test 3/7") or the failing job ("✗ test:unit:api") is named:
 * "✓✓✓ ● test 3/7 ✓✓". '' for anything but a running or failed pipeline (a green one has nothing to glance at).
 */
export function glanceStrip(p: Pipeline | null): string {
  if (!p || !(isActive(p.status) || p.status === 'failed')) return '';
  const parts: string[] = [];
  let run: { g: string; n: number } | null = null;
  const flush = () => { if (run) parts.push(run.g.repeat(run.n)); run = null; };
  const fold = (g: string) => { if (run && run.g === g) run.n++; else { flush(); run = { g, n: 1 }; } };
  for (const s of p.stages) {
    const jobs = counted(s.jobs);
    if (jobs.length === 0) continue;
    const failed = jobs.filter((j) => j.status === 'failed' && !j.allowFailure);
    const done = jobs.filter((j) => DONE.has(j.status)).length;
    if (failed.length) { flush(); parts.push('✗ ' + failed[0].name + (failed.length > 1 ? ' +' + (failed.length - 1) : '')); }
    else if (done === jobs.length) fold('✓');
    else if (jobs.some((j) => j.status === 'running')) { flush(); parts.push('● ' + s.name + ' ' + done + '/' + jobs.length); }
    else fold('○');
  }
  flush();
  return parts.join(' ');
}

/** How old the pipeline is: since it started while it runs, since it finished after. */
export function pipelineAge(p: Pipeline | null, now: number): string {
  if (!p) return '';
  const at = isActive(p.status) ? p.startedAt ?? p.createdAt : p.finishedAt ?? p.startedAt ?? p.createdAt;
  return at === null ? '' : formatAge(Math.max(0, now - at));
}

export type GlItem =
  | { kind: 'header'; label: string; project?: string; pinned?: boolean }
  | { kind: 'mr'; key: string; m: GlMr; /** Its car rides behind a running one: "↻ if !301 drops" (train.ts restartHint). */ restart?: string }
  | { kind: 'line'; key: string | null; line: SectionLine; parent?: string; /** A default-branch row's state phrase (masterPhrase). */ phrase?: string }
  | { kind: 'group'; key: string; label: string; count: number; open: boolean };

export const GROUP_REVIEWS = 'grp:reviews';
export const GROUP_TODOS = 'grp:todos';

/**
 * The tab's lines in display order, grouped by project (owner request 2026-11-27): a project heading, its default-branch
 * pipeline line (and the manual / deploy / warning lines the section gives that project), then its MRs red → running → train →
 * green. Projects are ordered by their most urgent MR, projects with no MR after; lines tied to no project follow under
 * OTHER, then the collapsed review and todo groups. "open" holds the expanded groups' keys.
 */
export function glItems(d: GlTabData, open: readonly string[] = [], now: number = Date.now()): GlItem[] {
  const out: GlItem[] = [];
  const mrs = sortMrs(d.mrs);
  if (mrs.length === 0) out.push({ kind: 'line', key: null, line: { text: 'no open merge request in the fleet', dim: true } });
  // a "stale: !iid" line is about an MR already listed; review and todo lines go to their groups
  // the manual and deploy lines are the detail's (the release lane or the peek of the default-branch row), not list rows
  const side = d.lines.filter((l) => l.ref?.kind !== 'todo' && l.ref?.kind !== 'todos' && l.ref?.kind !== 'mr' && !l.detailOnly);
  const projectOf = (l: SectionLine): string | null => l.project ?? (l.ref && (l.ref.kind === 'master' || l.ref.kind === 'manual') ? l.ref.id : null);
  const projects: string[] = [];
  const pinned = new Set((d.pinned ?? []).map((p) => p.toLowerCase()));
  // a pinned project is listed even with no open MR and nothing read yet
  for (const p of [...mrs.map((m) => m.mr.projectPath), ...side.map(projectOf), ...(d.pinned ?? [])]) if (p && !projects.some((x) => x.toLowerCase() === p.toLowerCase())) projects.push(p);
  const lineItem = (l0: SectionLine): GlItem => {
    // a failed job of a release chain turns the project's default-branch line red (the attention queue then lands on its lane)
    const ml = l0.ref?.kind === 'master' ? d.lanes?.[l0.ref.id]?.lane : undefined;
    const failed = ml?.chainInFlight.find((j) => j.status === 'failed')?.job ?? ml?.failedRelease?.jobs[0];
    const l: SectionLine = failed ? { ...l0, tone: 'bad', text: l0.text + '  ✗ ' + failed + ' failed', releaseFailed: failed } : l0;
    const phrase = l.master ? masterPhrase(l.master, l.ref ? d.lanes?.[l.ref.id] : undefined) : '';
    return { kind: 'line', key: l.ref ? refKey(l.ref) : null, line: l, ...(phrase ? { phrase } : {}) };
  };
  for (const p of projects) {
    const isPinned = pinned.has(p.toLowerCase());
    out.push({ kind: 'header', label: p.split('/').pop() || p, project: p, ...(isPinned ? { pinned: true } : {}) });
    const lines = side.filter((l) => projectOf(l) === p);
    const own = mrs.filter((m) => m.mr.projectPath === p);
    for (const l of lines) out.push(lineItem(l));
    const cars = Object.entries(d.trains ?? {}).find(([k]) => k.toLowerCase() === p.toLowerCase())?.[1] ?? [];
    for (const m of own) {
      const restart = restartHint(cars, m.mr.iid);
      out.push({ kind: 'mr', key: 'mr:' + m.mr.key, m, ...(restart ? { restart } : {}) });
    }
    if (isPinned && lines.length === 0 && own.length === 0) {
      const ref = { kind: 'project' as const, id: p };
      out.push({ kind: 'line', key: refKey(ref), line: { text: 'no open MR · default branch not read yet', dim: true, ref, project: p } });
    }
  }
  // TRAINS: each pinned project's merge train (always listed) and any other project with a car on its train, one entry each: → opens its detail
  // (trainview.ts). No call: fleet.trains is the watcher's
  const riding = Object.entries(d.trains ?? {}).filter(([, cars]) => cars.length > 0).map(([p]) => p).filter((p) => !(d.pinned ?? []).some((x) => x.toLowerCase() === p.toLowerCase()));
  if (d.pinned?.length || riding.length) {
    out.push({ kind: 'header', label: 'TRAINS' });
    for (const p of [...(d.pinned ?? []), ...riding]) out.push(...trainItems(p, d, now));
  }
  const loose = side.filter((l) => projectOf(l) === null);
  if (loose.length) {
    out.push({ kind: 'header', label: 'OTHER' });
    for (const l of loose) out.push(lineItem(l));
  }
  const group = (key: string, label: string, count: number, children: SectionLine[]) => {
    if (count <= 0 && children.length === 0) return;
    const isOpen = open.includes(key);
    out.push({ kind: 'group', key, label, count: Math.max(count, children.length), open: isOpen });
    if (isOpen) for (const l of children) out.push({ kind: 'line', key: l.ref ? refKey(l.ref) : null, line: l, parent: key });
  };
  const reviews = d.lines.filter((l) => l.ref?.kind === 'todo');
  group(GROUP_REVIEWS, 'Reviews for me', Math.max(d.counts.reviews, reviews.length), reviews);
  group(GROUP_TODOS, 'Todos', d.counts.todos, d.lines.filter((l) => l.ref?.kind === 'todos'));
  return out;
}

/**
 * A project's merge train as ONE selectable list entry ("lokki-caisse  ━[1 ●]━[2 ○]━▶ master  !235 (you) running 2m/~14m · ETA 11:41",
 * dim "no car" when empty): → or enter opens its detail (trainview.ts). From fleet.trains, which the watcher reads every poll: no call.
 */
export function trainItems(project: string, d: GlTabData, now: number): GlItem[] {
  const v = trainViewOf(project, d, now);
  const l = trainListLine(v);
  const ref = { kind: 'train' as const, id: project };
  return [{ kind: 'line', key: refKey(ref), line: { text: l.text, short: l.short, ...(l.tone ? { tone: l.tone } : {}), ...(l.dim ? { dim: true } : {}), ref, project, ...(v.url ? { url: v.url } : {}) } }];
}

const CHAIN_GLYPH: Record<string, string> = { success: '✓', failed: '✗', running: '●', manual: '⏸', canceled: '⊘', skipped: '·' };

/**
 * What a default-branch row says between its name and its pipeline strip, most urgent first: a release chain that failed
 * ("release ✗ 13 failed") or runs ("→ production ●●○"), the manual jobs the newest pipeline waits on ("waits on approve:staging",
 * optional ones left out), then the lane's counts ("3 not on staging · 30 not in prod"). '' when there is nothing to say.
 */
export function masterPhrase(m: MasterFacts, lane?: LaneView | null): string {
  const out: string[] = [];
  const chain = lane?.lane.chainInFlight ?? [];
  const failed = chain.filter((j) => j.status === 'failed');
  const fr = lane?.lane.failedRelease;
  if (failed.length) out.push(failed.length === 1 ? '✗ ' + failed[0].job + ' failed' : 'release ✗ ' + failed.length + ' failed');
  else if (fr) out.push('release ' + (fr.version ?? 'master') + ' ✗ ' + (fr.jobs.length === 1 ? fr.jobs[0] + ' failed' : fr.jobs.length + ' failed') + (fr.at !== null ? ' ' + new Date(fr.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : ''));
  else if (chain.length) out.push('→ ' + (chain.some((j) => j.pipeline === 'tag') ? 'production' : 'staging') + ' ' + chain.map((j) => CHAIN_GLYPH[j.status] ?? '○').join('').slice(0, 8));
  const laneGates = lane?.master?.jobs?.filter((j) => j.status === 'manual' && !j.allowFailure).map((j) => j.name) ?? [];
  const gates = m.gates.length ? m.gates : m.head === 'manual' ? laneGates : [];
  if (!chain.length && gates.length) out.push('waits on ' + [...new Set(gates)].join(', '));
  const L = lane?.lane;
  if (L?.notOnStagingKnown && L.notOnStaging.length) out.push(L.notOnStaging.length + ' not on staging');
  if (L?.candidate?.known && L.candidate.notOnProduction.length) out.push(L.candidate.notOnProduction.length + ' not in prod');
  return out.join(' · ');
}

/** The lines the cursor can stand on, in display order. */
export function glTargets(items: GlItem[]): GlTarget[] {
  const out: GlTarget[] = [];
  for (const it of items) {
    if (it.kind === 'mr') {
      const { mr, ci, agent } = it.m;
      const g = mrGlyph(mr);
      const red = mrBucket(mr) === 'red';
      out.push({
        key: it.key, ref: { kind: 'mr', id: mr.key }, url: mr.webUrl, text: '!' + mr.iid + ' ' + mr.title, tone: g.tone, sig: mrSig(mr),
        mr: { agentId: agent?.id ?? null, red, redAt: redAt(mr), snoozed: !!ci?.snoozed, retry: !!ci?.view.red?.retryCmd },
      });
    } else if (it.kind === 'group') {
      out.push({ key: it.key, ref: { kind: 'todos', id: it.key }, url: undefined, text: it.label + ' (' + it.count + ')', group: it.key });
    } else if (it.kind === 'line' && it.key && it.line.ref) {
      out.push({ key: it.key, ref: it.line.ref, url: it.line.url, text: it.line.text, tone: it.line.tone, ...(it.parent ? { parent: it.parent } : {}), ...(it.line.releaseFailed ? { releaseFailed: it.line.releaseFailed } : {}) });
    }
  }
  return out;
}

// ---------- the job tree ----------

export interface TreeLine { key: string | null; text: string; tone?: CiTone; dim?: boolean; bold?: boolean; url?: string | null }
export interface JobTree {
  lines: TreeLine[];
  /** Where the tree opens: the first failing job (its triage block follows it); null when nothing failed. */
  anchor: number | null;
  /** Keys of shard lines (→ expands them), and each shard member's shard key while expanded. */
  shards: string[];
  parent: Record<string, string>;
}

/** "test:e2e 3/6" → base "test:e2e", index 3, total 6. GitLab's parallel: N names; a matrix job ("x: [a]") is not a shard. */
export const SHARD_RE = /^(.*\S)\s+(\d+)\/(\d+)$/;
export function shardOf(name: string): { base: string; i: number; n: number } | null {
  const m = SHARD_RE.exec(name);
  return m ? { base: m[1], i: Number(m[2]), n: Number(m[3]) } : null;
}

/** One stage's jobs with the shards of one base (two or more, same total) gathered into a group, in first-seen order. */
export function collapseShards(jobs: Job[]): Array<Job | { base: string; n: number; jobs: Job[] }> {
  const groups = new Map<string, Job[]>();
  for (const j of jobs) {
    const s = shardOf(j.name);
    if (s) groups.set(s.base + '\0' + s.n, [...(groups.get(s.base + '\0' + s.n) ?? []), j]);
  }
  const out: Array<Job | { base: string; n: number; jobs: Job[] }> = [];
  const placed = new Set<string>();
  for (const j of jobs) {
    const s = shardOf(j.name);
    const k = s ? s.base + '\0' + s.n : '';
    if (!s || (groups.get(k)?.length ?? 0) < 2) { out.push(j); continue; }
    if (placed.has(k)) continue;
    placed.add(k);
    out.push({ base: s.base, n: s.n, jobs: [...groups.get(k)!].sort((a, b) => shardOf(a.name)!.i - shardOf(b.name)!.i) });
  }
  return out;
}

const JOB_GLYPH: Record<string, string> = { success: '✓', failed: '✗', running: '●', canceled: '⊘', skipped: '·', manual: '○' };
export const jobGlyph = (j: Job): string => JOB_GLYPH[j.status] ?? '○';
export const jobTone = (j: Job): CiTone => (j.status === 'failed' ? (j.allowFailure ? 'wait' : 'bad') : j.status === 'success' ? 'ok' : j.status === 'skipped' || j.status === 'manual' || j.status === 'canceled' ? 'none' : 'wait');
/** A shard's dot: ● passed · ✗ failed · ▸ running · ○ not started. */
export const DOT: Record<string, string> = { success: '●', failed: '✗', running: '▸' };

/** Seconds the job took, or has been running. */
export function jobSeconds(j: Job, now: number): number | null {
  if (j.status === 'running' && j.startedAt !== null) return Math.max(0, (now - j.startedAt) / 1000);
  return j.duration ?? (j.startedAt !== null && j.finishedAt !== null ? (j.finishedAt - j.startedAt) / 1000 : null);
}

/** The job's median from history, only with MIN_SAMPLES runs or more. */
export function jobMedian(name: string, runs: JobRun[] | null | undefined): number | null {
  const xs = (runs ?? []).filter((r) => r.name === name).map((r) => r.duration);
  return xs.length >= MIN_SAMPLES ? median(xs) : null;
}

const signed = (s: number) => (s >= 0 ? '+' : '-') + fmtDuration(Math.abs(s));

/** "+2m" against the job's median: finished jobs either way, a running one only once it is over. Null under MIN_SAMPLES. */
export function jobDelta(j: Job, runs: JobRun[] | null | undefined, now: number): string | null {
  const med = jobMedian(j.name, runs);
  const s = jobSeconds(j, now);
  if (med === null || s === null || j.status === 'skipped' || j.status === 'manual') return null;
  const d = s - med;
  if (j.status === 'running' && d <= 0) return null;
  return Math.abs(d) >= 15 ? signed(d) : null;
}

/** "queued 6m" only when the job waited more than twice the pipeline's median queue (and over a minute). */
export function queueNote(j: Job, medianQueue: number | null): string | null {
  const q = j.queuedDuration ?? 0;
  if (medianQueue === null || q < 60 || q <= 2 * medianQueue) return null;
  return 'queued ' + fmtDuration(q);
}

/**
 * The triage verdict: "also red on master — not yours" > "known flake" > "new failure". Two ways to the first: every failing JUnit case
 * also failed in a cached master report (masterChecked: those reports were really read), or the same job is red in master's latest
 * finished pipeline (jobOnMaster; null = master's jobs were not read). The job rule is not enough when the reports were read and none of
 * this MR's failing cases is on master (any case absent from every cached master report): a new failure inside a job that is red for another reason is still yours.
 */
export function triageVerdict(cases: Array<{ masterFails: number; known: 'known' | 'overdue' | null }>, masterChecked: boolean, jobOnMaster: boolean | null = null): string {
  if (masterChecked && cases.length && cases.every((c) => c.masterFails > 0)) return 'also red on master — not yours';
  const newCases = masterChecked && cases.some((c) => c.masterFails === 0);
  if (jobOnMaster === true && !newCases) return 'also red on master — not yours';
  if (cases.length && cases.every((c) => c.known === 'known')) return 'known flake';
  return 'new failure';
}

export const TRACE_LINES = 30;
/** What the runner keeps of a failing job's saved log: the window below picks its 30 lines from these. */
export const TRACE_KEEP = 200;

/** A line that starts the interesting part of a failing log. */
export const TRACE_MARKER = /error|failed|fail:|✗|×|assert|exception|threshold|ERR!/i;
/** A test runner's own failure line (Playwright ✘, vitest/jest FAIL and "● ", node:test ✗, "3 failed"): the failure itself, not a logged error that came before it. */
export const TRACE_FAILURE = /✘|✗|×|\bFAIL\b|AssertionError|\bExpected\b|^\s*● |\b\d+ failed\b/;
const TRACE_CONTEXT = 3;
export type TraceAnchor = 'test' | 'failure' | 'error';

/**
 * The log lines worth showing under a failing job, at most `max`, from 3 lines before the first of: (1) the line naming a failing JUnit
 * case (its name, or its file; a title a runner truncated with "…" counts by its head), a runner failure line preferred over
 * a plain mention; (2) a test-runner failure line (✘, FAIL, AssertionError, "N failed"…); (3) an error marker; else the tail (a long
 * coverage table at the end of a log would otherwise push the failure out of the last 30 lines). A logged, expected "ERROR: …" with a
 * stack trace before the failing test is thus skipped over.
 */
export function traceWindow(lines: readonly string[], max = TRACE_LINES, cases: ReadonlyArray<{ name: string; classname?: string | null }> = []): { lines: string[]; around: boolean; anchor: TraceAnchor | null } {
  const needles = cases.flatMap((c) => [c.classname, c.name]).filter((n): n is string => !!n && n.length >= 8);
  // a runner cuts a long title with "…" ("› E2E — a s…"): that head is a prefix of the case name
  const names = cases.map((c) => c.name);
  const mentions = (l: string) => needles.some((n) => l.includes(n)) || (l.endsWith('…') && ((h) => h.length >= 6 && names.some((n) => n.startsWith(h)))(l.slice(l.lastIndexOf('› ') + 2, -1)));
  const named = needles.length ? lines.flatMap((l, i) => (mentions(l) ? [i] : [])) : [];
  let at = named.find((i) => TRACE_FAILURE.test(lines[i])) ?? named[0] ?? -1;
  let anchor: TraceAnchor = 'test';
  if (at < 0) { at = lines.findIndex((l) => TRACE_FAILURE.test(l)); anchor = 'failure'; }
  if (at < 0) { at = lines.findIndex((l) => TRACE_MARKER.test(l)); anchor = 'error'; }
  if (at < 0) return { lines: lines.slice(-max), around: false, anchor: null };
  const from = Math.max(0, at - TRACE_CONTEXT);
  return { lines: lines.slice(from, from + max), around: true, anchor };
}

/** Under the failing job: failure_reason · verdict · failing JUnit cases (≤5) · 30 log lines (from the first error, else the last). */
export function triageLines(m: GlMr, masterChecked: boolean): TreeLine[] {
  const red = m.ci?.view.red;
  if (!red) return [];
  const bar = '  ┃ ';
  const out: TreeLine[] = [];
  out.push({ key: null, text: bar + (red.failureReason ?? 'no failure_reason yet') + ' · ' + triageVerdict(red.cases, masterChecked, red.masterJob ?? null) + ' · ' + red.verdict.text, tone: 'bad' });
  for (const c of red.cases.slice(0, 5)) out.push({ key: null, text: bar + '✘ ' + (c.classname ? c.classname + ' › ' : '') + c.name + (c.known ? '  [known flake' + (c.known === 'overdue' ? ' PAST DEADLINE' : '') + ']' : ''), tone: 'bad' });
  if (red.cases.length > 5) out.push({ key: null, text: bar + '… ' + (red.cases.length - 5) + ' more failing tests', dim: true });
  if (!red.cases.length) out.push({ key: null, text: bar + 'no failing test in the saved report', dim: true });
  if (m.trace == null) out.push({ key: null, text: bar + 'log not fetched yet (the watcher reads it on its next poll)', dim: true });
  else {
    const w = traceWindow(m.trace, TRACE_LINES, red.cases);
    const from = w.anchor === 'test' ? 'the failing test' : w.anchor === 'failure' ? 'the first test failure' : 'the first error';
    out.push({ key: null, text: bar + (w.around ? w.lines.length + ' log lines from ' + from : 'last ' + w.lines.length + ' log lines') + (red.jobId ? ' (o opens the job)' : '') + ':', dim: true });
    for (const l of w.lines) out.push({ key: null, text: bar + '│ ' + l, dim: true });
  }
  return out;
}

/** A child pipeline's REST jobs as stages: the newest attempt of each job, in id order (the order GitLab created them, stage by stage), stages in order of first job. */
export function childStages(jobs: Job[], keepAttempts = false): Stage[] {
  const sorted = (keepAttempts ? markSuperseded(jobs).slice() : latestAttempts(jobs)).sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity));
  const stages: Stage[] = [];
  for (const j of sorted) {
    let s = stages.find((x) => x.name === j.stage);
    if (!s) stages.push((s = { name: j.stage, status: 'running', jobs: [] }));
    s.jobs.push(j);
  }
  return stages;
}

/**
 * The job tree by stage. Shards collapse into one line ("test:e2e ●●▸✗○○ 3/6"), expanded when "<mr key> shard:<base>" is in
 * "open". A red pipeline's first failing job carries the triage block. A child pipeline's jobs (when the watcher read them) hang
 * under its "↳ child" line, shards folded the same way, keys suffixed "@<pipeline id>"; without them it shows its status only.
 */
export function jobTree(m: GlMr, d: GlTabData, open: readonly string[], now: number): JobTree {
  const p = m.mr.pipeline;
  const out: JobTree = { lines: [], anchor: null, shards: [], parent: {} };
  if (!p) return out;
  const runs = d.history.jobs[m.mr.projectPath] ?? null;
  const all = p.stages.flatMap((s) => s.jobs).filter((j) => !j.retried);
  const medQ = median(all.map((j) => j.queuedDuration ?? 0));
  const redJob = m.ci?.view.red?.job ?? null;
  const urlOf = (j: Job) => j.webUrl ?? m.jobs?.find((x) => x.name === j.name && !x.retried)?.webUrl ?? null;
  const padFor = (jobs: Job[]) => {
    const w = Math.min(36, Math.max(8, ...jobs.map((j) => (shardOf(j.name)?.base.length ?? j.name.length) + 2)));
    return (s: string) => (s.length >= w ? s : s + ' '.repeat(w - s.length));
  };
  const triage = () => triageLines(m, d.masterReports[m.mr.projectPath] === true);
  /**
   * One pipeline's stages: heading, then a line per job, shards folded. sfx tells a child's keys from the parent's ("" for the parent,
   * "@<pipeline id>" for a child: two pipelines may run a job of the same name). Only the parent carries the triage block.
   */
  const draw = (stages: Stage[], o: { ind: string; sfx: string; pad: (s: string) => string; medQ: number | null; runs: JobRun[] | null; red: string | null }) => {
    const jobLine = (j: Job, indent: string, key: string): TreeLine => {
      const secs = jobSeconds(j, now);
      const bits = [secs !== null && j.status !== 'skipped' && j.status !== 'manual' ? fmtDuration(secs) : j.status === 'manual' ? 'manual' : j.status === 'skipped' ? 'skipped' : j.status, jobDelta(j, o.runs, now), queueNote(j, o.medQ), j.allowFailure && j.status === 'failed' ? 'allowed to fail' : null].filter(Boolean);
      return { key, text: indent + jobGlyph(j) + ' ' + o.pad(j.name) + bits.join('  '), tone: jobTone(j), url: urlOf(j) };
    };
    for (const s of stages) {
      const jobs = s.jobs.filter((j) => !j.retried);
      if (!jobs.length) continue;
      const failed = jobs.some((j) => j.status === 'failed' && !j.allowFailure);
      out.lines.push({ key: null, text: o.ind + s.name, bold: true, tone: failed ? 'bad' : undefined });
      for (const x of collapseShards(jobs)) {
        if ('base' in x) {
          const key = 'shard:' + x.base + o.sfx;
          out.shards.push(key);
          const isOpen = open.includes(m.mr.key + ' ' + key);
          const fin = x.jobs.filter((j) => DONE.has(j.status)).length;
          const bad = x.jobs.some((j) => j.status === 'failed' && !j.allowFailure);
          const g = bad ? '✗' : x.jobs.every((j) => j.status === 'success') ? '✓' : x.jobs.some((j) => j.status === 'running') ? '●' : '○';
          const secs = Math.max(0, ...x.jobs.map((j) => jobSeconds(j, now) ?? 0));
          const dots = x.jobs.map((j) => DOT[j.status] ?? '○').join('') + (x.jobs.length < x.n ? '○'.repeat(x.n - x.jobs.length) : '');
          out.lines.push({ key, text: o.ind + '  ' + g + ' ' + o.pad(x.base) + dots + ' ' + fin + '/' + x.n + (secs ? '  ' + fmtDuration(secs) : '') + (isOpen ? '' : '  →'), tone: bad ? 'bad' : g === '✓' ? 'ok' : 'wait' });
          const hasRed = !!o.red && x.jobs.some((j) => j.name === o.red);
          if (isOpen) {
            for (const j of x.jobs) {
              out.parent['job:' + j.name + o.sfx] = key;
              out.lines.push(jobLine(j, o.ind + '    ', 'job:' + j.name + o.sfx));
              if (j.name === o.red) { out.anchor = out.lines.length - 1; out.lines.push(...triage()); }
            }
          } else if (hasRed) { out.anchor = out.lines.length - 1; out.lines.push(...triage()); }
        } else {
          out.lines.push(jobLine(x, o.ind + '  ', 'job:' + x.name + o.sfx));
          if (x.name === o.red) { out.anchor = out.lines.length - 1; out.lines.push(...triage()); }
        }
      }
    }
  };
  draw(p.stages, { ind: '', sfx: '', pad: padFor(all), medQ, runs, red: redJob });
  p.downstream.forEach((c, i) => {
    const jobs = typeof c.id === 'number' ? m.childJobs?.[c.id] ?? null : null;
    out.lines.push({ key: 'child:' + i, text: '↳ child ' + (c.projectPath.split('/').pop() || c.projectPath) + (c.iid ? ' #' + c.iid : '') + ': ' + c.status + (jobs ? '' : ' (jobs not fetched)'), tone: c.status === 'failed' ? 'bad' : c.status === 'success' ? 'ok' : 'wait' });
    if (!jobs) return;
    const live = latestAttempts(jobs);
    draw(childStages(jobs), { ind: '  ', sfx: '@' + c.id, pad: padFor(live), medQ: median(live.map((j) => j.queuedDuration ?? 0)), runs: d.history.jobs[c.projectPath] ?? runs, red: null });
  });
  // a red job the tree did not draw (a retried name, a child's job): the block still shows, at the end
  if (redJob && out.anchor === null && m.ci?.view.red) { out.lines.push({ key: null, text: '✗ ' + redJob, tone: 'bad' }); out.anchor = out.lines.length - 1; out.lines.push(...triage()); }
  out.lines = out.lines.map((l) => ({ ...l, text: sanitize(l.text).replace(/\n/g, ' ') }));
  return out;
}

// ---------- the detail head ----------

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * "● running 14m · ETA 11:42 (+4m vs usual)". The ETA needs MIN_SAMPLES green MR pipelines; "vs usual" is how far the
 * finish moved past the usual one: running jobs over their own median (each with MIN_SAMPLES runs), or the clock past it.
 */
export function pipelineHeader(p: Pipeline | null, samples: number[] | null | undefined, runs: JobRun[] | null | undefined, now: number): TreeLine {
  if (!p) return { key: null, text: 'no pipeline yet', dim: true };
  const start = p.startedAt ?? p.createdAt;
  if (isActive(p.status)) {
    let text = '● ' + p.status + (start !== null ? ' ' + fmtDuration(Math.max(0, now - start) / 1000) : '');
    const usual = (samples ?? []).length >= MIN_SAMPLES ? median(samples ?? []) : null;
    if (usual !== null && start !== null) {
      const expected = start + usual * 1000;
      let lag = 0;
      for (const j of p.stages.flatMap((s) => s.jobs)) {
        if (j.retried || j.status !== 'running') continue;
        const med = jobMedian(j.name, runs);
        const secs = jobSeconds(j, now);
        if (med !== null && secs !== null) lag = Math.max(lag, secs - med);
      }
      const due = expected + lag * 1000;
      // past its ETA the pipeline is late: a time that slides with the clock (or one already behind us) would promise a finish that is not coming
      if (due <= now) text += ' · ETA late (+' + fmtDuration((now - due) / 1000) + ')';
      else text += ' · ETA ' + hhmm(due) + (lag >= 60 ? ' (+' + fmtDuration(lag) + ' vs usual)' : '');
    }
    return { key: null, text, tone: failedJobs(p).length ? 'bad' : 'wait' };
  }
  const dur = p.duration ?? (start !== null && p.finishedAt !== null ? (p.finishedAt - start) / 1000 : null);
  const ago = p.finishedAt !== null ? ' · ' + formatAge(Math.max(0, now - p.finishedAt)) + ' ago' : '';
  if (p.status === 'success') return { key: null, text: '✓ passed' + (dur !== null ? ' in ' + fmtDuration(dur) : '') + ago, tone: 'ok' };
  if (p.status === 'failed') return { key: null, text: '✗ failed' + (dur !== null ? ' after ' + fmtDuration(dur) : '') + ago, tone: 'bad' };
  return { key: null, text: '○ ' + p.status + ago, tone: 'none' };
}

/** The lines above the tree: title, branch and review facts, the owning agent, the TRAIN block, the pipeline header. */
export function mrHead(m: GlMr, d: GlTabData, now: number): TreeLine[] {
  const { mr } = m;
  const proj = mr.projectPath.split('/').pop() || mr.projectPath;
  const facts: string[] = [mr.sourceBranch + ' → ' + mr.targetBranch];
  if (mr.draft) facts.push('draft');
  if (mr.conflicts || mr.mergeStatus === 'conflict') facts.push('conflicts');
  if (mr.approvalsRequired) facts.push('approvals ' + Math.max(0, mr.approvalsRequired - (mr.approvalsLeft ?? 0)) + '/' + mr.approvalsRequired);
  else if (mr.approvedBy.length) facts.push('approved by ' + mr.approvedBy.join(', '));
  if (mr.discussions.unresolved > 0) facts.push(mr.discussions.unresolved + ' unresolved thread' + (mr.discussions.unresolved === 1 ? '' : 's'));
  const out: TreeLine[] = [
    { key: null, text: '!' + mr.iid + ' ' + proj + ' · ' + mr.title, bold: true },
    { key: null, text: facts.join(' · '), tone: mr.conflicts ? 'bad' : undefined, dim: !mr.conflicts },
    m.agent ? { key: null, text: 'agent: ' + m.agent.number + ' ' + m.agent.title + ' · ' + (m.why ? whyText(m.why.source, m.why.at) : 'same branch') + ' · m jumps there', tone: 'ok' } : { key: null, text: 'no agent (link one from its session: ? then link)', dim: true },
  ];
  // the TRAIN block: where its car stands, what it waits on, when it merges (or why the train dropped it); w opens the train
  out.push(...mrTrainBlock(m, d, now));
  out.push(pipelineHeader(mr.pipeline, d.history.pipelines[mr.projectPath], d.history.jobs[mr.projectPath], now));
  if (m.ci?.snoozed) out.push({ key: null, text: 'alerts snoozed ' + m.ci.snoozed, dim: true });
  return out.map((l) => ({ ...l, text: sanitize(l.text).replace(/\n/g, ' ') }));
}

/** What the reducer needs of the selected MR's tree: its selectable keys, which are shards, each member's shard, job urls. */
/** A job the log pane can follow: its REST id (null until the watcher read the pipeline's jobs), project and status. */
export interface JobRef { id: number | null; projectPath: string; name: string; status: string; /** "attempt 3" when the job was retried: the log title says which one it reads. */ attempt?: string }
export interface TreeCtx {
  keys: string[]; shards: string[]; parent: Record<string, string>; initial: string | null; urls: Record<string, string>; mrKey: string;
  /** Stage-column grid (blocks → columns → keys), for the cursor when the detail is drawn as columns (glgraph.ts). */
  grid?: string[][][];
  /** Job keys ("job:<name>[@<child id>]") to what the log pane needs. */
  jobs?: Record<string, JobRef>;
  /** A release lane (lane.ts), not an MR: its project. Enter / o on a line with a url opens it. */
  lane?: string;
  /** Lane lines whose MR a session owns: m jumps to it (session id). */
  agents?: Record<string, string>;
  /** Lane gates: y copies this (the play command) instead of the url. */
  copies?: Record<string, { text: string; label: string }>;
  /** Failed jobs r may offer to retry (retry-key.ts), with the verdict the confirm line names. */
  retry?: Record<string, { target: RetryTarget; verdict: string }>;
  /** A merge train's detail (trainview.ts; `lane` is then "train:<project>", so the lane's gates apply: m, o, y, v, r act on the key under the cursor). Its project. */
  train?: string;
  /** Train: a car's key → the key of the first cell of its pipeline's columns (→ goes in). */
  into?: Record<string, string>;
  /** Train: the key ← goes back to from the first column of the selected car's pipeline (that car's line). */
  back?: string;
  /** Train: a car's (or a ready MR's) key → the GitLab tab line key of its MR in the list (enter goes there). */
  goto?: Record<string, string>;
  /** Train: the name a flash gives a key ("!235"). */
  labels?: Record<string, string>;
}

/** The newest attempt's REST id of each job name. */
const restIds = (jobs: Job[] | null | undefined): Map<string, number> => {
  const out = new Map<string, number>();
  for (const j of jobs ?? []) if (typeof j.id === 'number' && j.id > (out.get(j.name) ?? -1)) out.set(j.name, j.id);
  return out;
};

/** Every job of the head pipeline and of the child pipelines read, by tree key, with the REST id the log pane reads it by. */
export function jobRefs(m: GlMr): Record<string, JobRef> {
  const out: Record<string, JobRef> = {};
  const p = m.mr.pipeline;
  if (!p) return out;
  const ids = restIds(m.jobs);
  for (const j of p.stages.flatMap((s) => s.jobs)) if (!j.retried) out['job:' + j.name] = { id: j.id ?? ids.get(j.name) ?? null, projectPath: m.mr.projectPath, name: j.name, status: j.status };
  for (const c of p.downstream) {
    const jobs = typeof c.id === 'number' ? m.childJobs?.[c.id] : undefined;
    if (!jobs) continue;
    for (const j of latestAttempts(jobs)) {
      const tries = jobs.filter((x) => x.name === j.name).length;
      out['job:' + j.name + '@' + c.id] = { id: j.id, projectPath: c.projectPath, name: j.name, status: j.status, ...(tries > 1 ? { attempt: 'attempt ' + tries } : {}) };
    }
  }
  return out;
}

export function treeCtx(m: GlMr, d: GlTabData, open: readonly string[], now: number): TreeCtx {
  const t = jobTree(m, d, open, now);
  const keys = t.lines.flatMap((l) => (l.key ? [l.key] : []));
  const urls: Record<string, string> = {};
  for (const l of t.lines) if (l.key && l.url) urls[l.key] = l.url;
  const initial = t.anchor !== null ? t.lines[t.anchor].key : null;
  return { keys, shards: t.shards, parent: t.parent, initial: initial ?? keys[0] ?? null, urls, mrKey: m.mr.key, jobs: jobRefs(m) };
}
