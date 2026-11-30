/**
 * The merge train as a place of its own (owner request 2026-11-30): one entry per project in the GitLab tab's TRAINS section, and a
 * detail for it in the right pane: the track with every car (status, pipeline progress, who it waits on, when it merges), the car
 * under the cursor with its pipeline as the same stage columns an MR has, the MRs ready to board, and the history (merged cars, the
 * cars that left the train without merging). Also the one-block TRAIN line of an MR that rides one. Pure: every input is a cache the
 * watcher already fills (fleet.trains, beyond.json trainDurations / trainLeft, jobs/<pipeline id>.json); nothing here calls GitLab.
 * Model of the ETA: the cars' pipelines run in parallel (a car's pipeline is its MR on top of the cars ahead), so a car merges when its
 * own ride has lasted the median merged car's, and never before the car ahead of it.
 */
import { failedJobs, fmtDuration, type CiTone } from '../gitlab/session.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import type { Job, Pipeline, TrainCarInfo, TrainDone, TrainLeft } from '../gitlab/types.ts';
import { trainEtaSeconds } from '../gitlab/rules.ts';
import { DEFAULT_TRAIN_HEALTH } from '../config.ts';
import { carElapsed, jamJobUrl, jamText, MERGE_READ_LAG_MS, projectUrlOf, slowOfCar, trainJam, type SlowCar, type TrainJam } from '../gitlab/train-health.ts';
import { childStages, collapseShards, DONE, shardOf, type GlMr, type GlTabData, type JobRef, type TreeCtx, type TreeLine } from './gltab.ts';
import { graphBlocksFor, graphGrid, graphKeys, graphView, GRAPH_MIN_W, type GBlock, type GraphInput } from './glgraph.ts';
import { paintSpans } from './lane.ts';
import { clipW, padW, strWidth } from './text.ts';
import { trainStats } from './train.ts';

type Paint = (code: string, s: string) => string;
/** A piece of a line and its SGR code ('' = none). */
export type Span = [string, string];

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const pick = <T>(rec: Record<string, T> | undefined, p: string): T | undefined => Object.entries(rec ?? {}).find(([k]) => same(k, p))?.[1];
const short = (p: string) => p.split('/').pop() || p;
const clean = (s: string) => sanitize(s).replace(/\s+/g, ' ').trim();

const GLYPH: Record<string, string> = { success: '✓', failed: '✗', canceled: '⊘', running: '●', pending: '○', created: '○', preparing: '○', scheduled: '○', waiting_for_resource: '○' };
const glyphOf = (s: string) => GLYPH[s] ?? '○';
const TONE: Record<CiTone, string> = { ok: '32', bad: '31', wait: '33', none: '90' };
const toneOfStatus = (s: string): CiTone => (s === 'failed' ? 'bad' : s === 'success' ? 'ok' : s === 'canceled' || s === 'skipped' || s === 'manual' ? 'none' : 'wait');

// ---------- the view ----------

export interface CarView {
  /** "car:<iid>": the cursor's key for this car. */
  key: string;
  car: TrainCarInfo;
  /** 0-based place among the cars of its target branch, and how many there are. */
  index: number;
  n: number;
  mine: boolean;
  gm: GlMr | null;
  /** "running", "queued" (no pipeline yet), "failed" … */
  word: string;
  glyph: string;
  tone: CiTone;
  /** Seconds its pipeline has run (null: not started). */
  elapsed: number | null;
  /** When it should merge (epoch ms): the median ride minus its time on the train, never before the car ahead; null without history. */
  etaAt: number | null;
  ahead: TrainCarInfo[];
  behind: TrainCarInfo[];
  pipeline: Pipeline | null;
  /** What the stage columns draw for it (the key and sfx are the detail's). */
  graph: Pick<GraphInput, 'needs' | 'childJobs' | 'childNeeds'> | null;
  /** The REST jobs of its pipeline (ids, urls), when cached. */
  rest: Job[] | null;
  url: string | null;
  /** Running longer than gitlab.train.slowFactor times the median car time: "slow: 31m vs ~14m". */
  slow: SlowCar | null;
}
export interface TrainSection { target: string; cars: CarView[] }
export type EndKind = 'merged' | 'dropped';
export interface TrainEnd { kind: EndKind; at: number; iid: number; title: string; user: string; mine: boolean; secs: number | null; reason: string | null }
export interface TrainView {
  project: string;
  name: string;
  /** The branch an empty train is about (the busiest target, else the one merged cars went to, else master). */
  target: string;
  sections: TrainSection[];
  cars: CarView[];
  stats: { median: number; spread: number; n: number } | null;
  ends: TrainEnd[];
  merged: TrainDone[];
  /** Merged cars today, the last merge, the cars that left without merging among the recent ones. */
  mergedToday: number;
  lastMerge: number | null;
  drops: number;
  ready: GlMr[];
  url: string | null;
  mineCount: number;
  /** The same job dropping car after car (train-health.ts trainJam); cleared by a car merging. */
  jam: TrainJam | null;
  /** The page of the last failing job of the jam (o opens it), when known. */
  jamUrl: string | null;
}

/** The project's merge train as the detail and the list entry draw it. */
export function trainViewOf(project: string, d: GlTabData, now: number): TrainView {
  const cars = pick(d.trains, project) ?? [];
  const samples = pick(d.history.trains, project) ?? null;
  const hist = pick(d.trainHist, project);
  const st = trainStats(samples);
  const cfg = d.trainCfg ?? DEFAULT_TRAIN_HEALTH;
  const own = d.mrs.filter((m) => same(m.mr.projectPath, project));
  const byIid = new Map(own.map((m) => [m.mr.iid, m]));
  const merged = hist?.done ?? [];
  const sorted = [...new Set(cars.map((c) => c.target))].sort((a, b) => cars.filter((c) => c.target === b).length - cars.filter((c) => c.target === a).length || a.localeCompare(b));
  const sections: TrainSection[] = sorted.map((target) => {
    const list = cars.filter((c) => c.target === target).sort((a, b) => a.carId - b.carId);
    let prev = now;
    return {
      target,
      cars: list.map((car, i): CarView => {
        const gm = byIid.get(car.iid) ?? null;
        const base = st ? trainEtaSeconds({ createdAt: car.createdAt ?? car.startedAt }, samples, now) : null;
        const etaAt = base === null ? null : Math.max(prev, now + base * 1000);
        if (etaAt !== null) prev = etaAt;
        const p = carPipeline(car, gm, d);
        const elapsed = carElapsed(car, now);
        const over = slowOfCar(car, st?.median, cfg.slowFactor, now);
        return {
          key: 'car:' + car.iid, car, index: i, n: list.length, mine: !!gm, gm,
          word: car.pipelineId === null ? 'queued' : car.pipelineStatus === 'unknown' ? car.status : car.pipelineStatus,
          glyph: glyphOf(car.pipelineStatus), tone: car.pipelineStatus === 'failed' ? 'bad' : car.pipelineId === null || car.pipelineStatus === 'unknown' ? 'none' : toneOfStatus(car.pipelineStatus),
          elapsed, etaAt,
          ahead: list.slice(0, i), behind: list.slice(i + 1), pipeline: p.pipeline, graph: p.graph, rest: p.rest, url: car.url ?? gm?.mr.webUrl ?? null, slow: over,
        };
      }),
    };
  });
  const flat = sections.flatMap((s) => s.cars);
  const ends = trainEnds(project, d, hist?.left ?? [], merged, flat, now);
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const target = sections[0]?.target ?? merged[0]?.target ?? 'master';
  const anyUrl = flat.find((c) => c.url)?.url ?? own[0]?.mr.webUrl ?? null;
  const jam = trainJam({ left: hist?.left ?? [], merged, riding: new Set(flat.map((c) => c.car.iid)), jamCount: cfg.jamCount, now, jobsOf: (id) => d.carJobs?.[id] });
  const jamUrl = jam ? jamJobUrl(jam, projectUrlOf(anyUrl)) : null;
  return {
    project, name: short(project), target, sections, cars: flat, stats: st, ends, merged,
    mergedToday: merged.filter((m) => (m.mergedAt ?? 0) >= day.getTime()).length,
    lastMerge: merged.reduce<number | null>((a, m) => (m.mergedAt !== null && (a === null || m.mergedAt > a) ? m.mergedAt : a), null),
    drops: ends.filter((e) => e.kind === 'dropped').length,
    ready: own.filter((m) => readyToBoard(m)),
    url: anyUrl ? anyUrl.replace(/\/-\/merge_requests\/\d+.*$/, '') + '/-/merge_trains' : null,
    mineCount: flat.filter((c) => c.mine).length,
    jam, jamUrl,
  };
}

/** Approved, green, not on a train, nothing blocking it that the fleet read can see. */
export function readyToBoard(m: GlMr): boolean {
  const mr = m.mr;
  return !mr.train && !mr.draft && !mr.conflicts && mr.approved && mr.pipeline?.status === 'success' && mr.discussions.unresolved === 0;
}

function carPipeline(car: TrainCarInfo, gm: GlMr | null, d: GlTabData): { pipeline: Pipeline | null; graph: CarView['graph']; rest: Job[] | null } {
  if (gm?.mr.pipeline && car.pipelineId !== null && gm.mr.pipeline.id === car.pipelineId) return { pipeline: gm.mr.pipeline, graph: { needs: gm.needs, childJobs: gm.childJobs, childNeeds: gm.childNeeds }, rest: gm.jobs ?? null };
  const jobs = car.pipelineId !== null ? d.carJobs?.[car.pipelineId] ?? null : null;
  if (!jobs?.length) return { pipeline: null, graph: null, rest: null };
  const pipeline: Pipeline = { id: car.pipelineId, iid: null, status: car.pipelineStatus, sha: '', createdAt: car.startedAt, startedAt: car.startedAt, finishedAt: null, duration: null, queuedDuration: null, stages: childStages(jobs), downstream: [], eventType: 'merge_train' };
  return { pipeline, graph: { needs: null }, rest: jobs };
}

/**
 * What became of each car that left the active train: merged (the merged list holds it: left out, it is a ✓ there), restarted (its MR
 * rides under a new car: nothing), dropped (the MR is still open and off the train; or its pipeline had failed or been cancelled; or
 * long enough passed that the merged list would hold it). Newest first, with the merged cars.
 */
export function trainEnds(project: string, d: GlTabData, left: TrainLeft[], merged: TrainDone[], riding: CarView[], now: number): TrainEnd[] {
  const out: TrainEnd[] = merged.map((m) => ({ kind: 'merged', at: m.mergedAt ?? 0, iid: m.iid, title: m.title, user: m.user, mine: d.mrs.some((x) => same(x.mr.projectPath, project) && x.mr.iid === m.iid), secs: m.secs, reason: null }));
  const ridingIids = new Set(riding.map((c) => c.car.iid));
  for (const l of left) {
    if (ridingIids.has(l.iid)) continue;
    if (merged.some((m) => m.iid === l.iid && (m.mergedAt ?? 0) >= l.at - MERGE_READ_LAG_MS)) continue;
    const gm = d.mrs.find((x) => same(x.mr.projectPath, project) && x.mr.iid === l.iid);
    const failed = l.lastPipeline === 'failed' || l.lastPipeline === 'canceled';
    if (!(gm && !gm.mr.train) && !failed && now - l.at < MERGE_READ_LAG_MS) continue;
    const jobs = l.pipelineId !== null ? d.carJobs?.[l.pipelineId] : undefined;
    const held = jobs ? [...new Set(jobs.filter((j) => j.status === 'failed' && !j.allowFailure && !j.retried).map((j) => j.name))] : [];
    const bad = held.length ? held : l.failedJob ? [l.failedJob.name] : [];
    const reason = bad.length ? bad.slice(0, 2).join(', ') + (bad.length > 2 ? ' +' + (bad.length - 2) : '') + ' failed' : l.lastPipeline === 'failed' ? 'pipeline failed' : l.lastPipeline === 'canceled' ? 'pipeline canceled' : 'left the train';
    out.push({ kind: 'dropped', at: l.at, iid: l.iid, title: l.title, user: l.user, mine: !!gm, secs: null, reason });
  }
  return out.sort((a, b) => b.at - a.at);
}

// ---------- strings ----------

const dur = (s: number) => fmtDuration(s);
/** "2m / ~14m" (elapsed against the median ride), else the elapsed alone. */
function progressText(c: CarView, v: TrainView): string {
  if (c.elapsed === null) return '';
  if (c.word === 'success' || c.word === 'failed' || c.word === 'canceled') return dur(c.elapsed);
  return v.stats ? dur(c.elapsed) + ' / ~' + dur(v.stats.median) : dur(c.elapsed);
}
const idList = (cars: TrainCarInfo[], max = 2) => cars.slice(0, max).map((c) => '!' + c.iid).join(', ') + (cars.length > max ? ' +' + (cars.length - max) : '');
const bar6 = (pct: number) => { const f = Math.max(0, Math.min(6, Math.round(pct / (100 / 6)))); return '▰'.repeat(f) + '▱'.repeat(6 - f); };
const etaText = (c: CarView, v: TrainView) => (c.etaAt !== null ? 'ETA ' + hhmm(c.etaAt) + (v.stats && c.index === 0 ? ' ±' + dur(Math.max(1, v.stats.spread)) : '') : '');

/** The list entry: "lokki-caisse  ━[1 ●]━[2 ○]━▶ master  !235 (you) running 2m/~14m · ETA 11:41". */
export function trainListLine(v: TrainView): { text: string; short: string; tone: CiTone | undefined; dim: boolean } {
  const head = v.name + '  ';
  // the health flags close the line: a jam (red) and the slowest car (amber), each in a short form for a narrow list
  const slows = v.cars.filter((c) => c.slow).sort((a, b) => (b.slow!.elapsed / b.slow!.median) - (a.slow!.elapsed / a.slow!.median));
  const jamPart = v.jam ? '  ' + jamText(v.jam) : '';
  const slowPart = slows.length ? '  ' + slows[0].slow!.text + (slows.length > 1 || !slows[0].mine ? ' (!' + slows[0].car.iid + (slows.length > 1 ? ' +' + (slows.length - 1) : '') + ')' : '') : '';
  const jamShort = v.jam ? ' JAM ' + v.jam.job + ' x' + v.jam.count : '';
  const slowShort = slows.length ? ' slow ' + dur(slows[0].slow!.elapsed) : '';
  if (!v.cars.length) return { text: head + '━▶ ' + v.target + '  no car' + (v.lastMerge !== null ? ' · last merge ' + hhmm(v.lastMerge) : '') + jamPart, short: v.name + ' ━▶ ' + v.target + ' · no car' + jamShort, tone: v.jam ? 'bad' : undefined, dim: !v.jam };
  const first = v.sections[0];
  const list = first.cars;
  const chain = list.slice(0, 6).map((c) => '[' + (c.index + 1) + ' ' + c.glyph + ']').join('━') + (list.length > 6 ? '━+' + (list.length - 6) : '');
  const lead = list.find((c) => c.mine) ?? list[0];
  const prog = progressText(lead, v).replace(' / ', '/');
  const text = head + '━' + chain + '━▶ ' + first.target + '  !' + lead.car.iid + (lead.mine ? ' (you)' : '') + ' ' + lead.word + (prog ? ' ' + prog : '') + (lead.etaAt !== null ? ' · ETA ' + hhmm(lead.etaAt) : '') + jamPart + slowPart;
  // for a narrow list: the chain without its gaps, the lead car's progress in a few characters
  const shortLead = '!' + lead.car.iid + (lead.mine ? ' you' : '') + ' ' + (prog || lead.word) + (lead.etaAt !== null ? ' ~' + hhmm(lead.etaAt) : '');
  const short = v.name + ' ' + list.slice(0, 6).map((c) => '[' + (c.index + 1) + c.glyph + ']').join('') + (list.length > 6 ? '+' + (list.length - 6) : '') + '▶ ' + shortLead + jamShort + slowShort;
  return { text, short, tone: v.cars.some((c) => c.tone === 'bad') || v.jam ? 'bad' : 'wait', dim: false };
}

/**
 * The one TRAIN block of an MR's detail (replaces the strip and the car lines): where its car stands, what it waits on, when it merges,
 * and the key that opens the train. Or, red, that the train dropped its car and why. Empty when the MR is not on a train and none dropped it.
 */
export function mrTrainBlock(gm: GlMr, d: GlTabData, now: number): TreeLine[] {
  const mr = gm.mr;
  const hasTrain = !!pick(d.trains, mr.projectPath)?.length;
  if (!mr.train) {
    const dr = gm.dropped;
    if (!dr || now - dr.at > 3 * 3600_000) return [];
    const bad = failedJobs(mr.pipeline).map((j) => j.name);
    const why = bad.length ? ': ' + bad.slice(0, 2).join(', ') + (bad.length > 2 ? ' +' + (bad.length - 2) : '') + ' failed' : ', a car ahead failed or was removed (this MR may be fine)';
    return [{ key: null, text: 'TRAIN  dropped from the train ' + hhmm(dr.at) + why + (hasTrain ? '   → w opens the train' : ''), tone: 'bad', bold: true }];
  }
  const v = trainViewOf(mr.projectPath, d, now);
  const c = v.cars.find((x) => x.car.iid === mr.iid) ?? null;
  if (!c) {
    // trains read without the whole car list (an older cache): the car as the fleet read it
    const t = mr.train;
    return [{ key: null, text: 'TRAIN  car ' + t.position + ' · ' + (t.pipelineId === null ? 'queued' : t.pipelineStatus) + (hasTrain ? '   → w opens the train' : ''), tone: 'wait', bold: true }];
  }
  const parts = ['car ' + (c.index + 1) + ' of ' + c.n];
  if (c.word === 'failed') parts.push('pipeline failed' + (failedJobs(mr.pipeline).length ? ': ' + failedJobs(mr.pipeline).slice(0, 2).map((j) => j.name).join(', ') : ''), 'the train drops this car' + (c.behind.length ? ' and restarts ' + idList(c.behind) : ''));
  else {
    parts.push(c.ahead.length ? 'waits on ' + idList(c.ahead, 3) : 'nothing ahead');
    const prog = progressText(c, v);
    parts.push(c.pipeline === null && c.car.pipelineId === null ? 'no pipeline yet' : 'pipeline ' + (prog ? prog.replace(' / ', ' of ') : c.word));
    if (c.etaAt !== null) parts.push('merges ~' + hhmm(c.etaAt) + (v.stats ? ' (±' + dur(Math.max(1, v.stats.spread)) + ')' : ''));
    if (c.slow) parts.push(c.slow.text);
  }
  return [{ key: null, text: 'TRAIN  ' + parts.join(' · ') + (hasTrain ? '   → w opens the train' : ''), tone: c.word === 'failed' ? 'bad' : 'wait', bold: true }];
}

// ---------- stage strip ----------

const JOB_G = (j: Job) => (j.status === 'success' ? ['✓', '32'] : j.status === 'failed' ? ['✗', j.allowFailure ? '90' : '31'] : j.status === 'running' ? ['●', '33'] : j.status === 'canceled' ? ['⊘', '90'] : ['○', '90']);

/**
 * "lint ✓✓✓●● test ●●●○ test:e2e 0/6": each stage's jobs as dots (a stage of more than 12 jobs as a count), a stage that is one group of
 * shards as that group's count.
 */
export function stageSpans(p: Pipeline | null): Span[] {
  const out: Span[] = [];
  for (const s of p?.stages ?? []) {
    const jobs = s.jobs.filter((j) => !j.retried && j.status !== 'skipped' && j.status !== 'manual');
    if (!jobs.length) continue;
    const groups = collapseShards(jobs);
    const done = jobs.filter((j) => DONE.has(j.status)).length;
    const bad = jobs.some((j) => j.status === 'failed' && !j.allowFailure);
    if (groups.length === 1 && 'base' in groups[0] && groups[0].base === s.name) out.push([s.name + ' ' + done + '/' + jobs.length, bad ? '31' : done === jobs.length ? '32' : '33'], [' ', '']);
    else {
      out.push([s.name + ' ', '90']);
      if (jobs.length > 12) out.push([done + '/' + jobs.length, bad ? '31' : done === jobs.length ? '32' : '33']);
      else for (const j of jobs) { const [g, k] = JOB_G(j); out.push([g, k]); }
      out.push([' ', '']);
    }
  }
  return out;
}

// ---------- the detail ----------

interface TRow { key: string | null; spans?: Span[]; text?: string }

const CAR_RE = /^car:(\d+)$/;
const SFX_RE = /#(\d+)(?:@\d+)?$/;
/** The car a cursor key belongs to: a car line, or a cell of that car's pipeline ("job:lint#235"). */
export function carOfKey(key: string | null | undefined): number | null {
  if (!key) return null;
  const m = CAR_RE.exec(key) ?? SFX_RE.exec(key);
  return m ? Number(m[1]) : null;
}

/** The car the columns open for when the cursor names none: one of mine, else a failed one, else the first. */
export function defaultCar(v: TrainView): CarView | null {
  return v.cars.find((c) => c.mine) ?? v.cars.find((c) => c.word === 'failed') ?? v.cars[0] ?? null;
}
export function selectedCar(v: TrainView, cursor: string | null | undefined): CarView | null {
  const iid = carOfKey(cursor);
  return (iid !== null ? v.cars.find((c) => c.car.iid === iid) : null) ?? defaultCar(v);
}

export const trainGraphKey = (project: string): string => 'train:' + project;
/** The cursor's key for the JAM banner (o opens the last failing job); only a jam with a known job page is selectable. */
export const jamKey = (project: string): string => 'jam:' + project;

/** The selected car's pipeline as the graph's input, its cell keys suffixed "#<iid>". */
function carGraphInput(v: TrainView, c: CarView): GraphInput | null {
  if (!c.pipeline || !c.graph) return null;
  return { key: trainGraphKey(v.project), projectPath: v.project, pipeline: c.pipeline, sfx: '#' + c.car.iid, ...c.graph };
}
function carBlocks(v: TrainView, c: CarView, d: Pick<GlTabData, 'history' | 'testProgress'>, open: readonly string[], now: number): GBlock[] {
  const input = carGraphInput(v, c);
  return input ? graphBlocksFor(input, d, open, now) : [];
}

/** The keys of the ready-to-board lines. */
const readyKey = (m: GlMr) => 'rdy:' + m.mr.iid;

/**
 * What the reducer needs of the train detail: the keys in display order (the car lines, the selected car's cells below its own, the
 * ready MRs), the cursor's grid, the log pane's job refs, urls, retry targets, the session of each car's MR (m), the list line of its MR (enter).
 * `graph`: the detail is drawn as stage columns (the runner's glGraph), so the selected car's cells are keys. The selected car follows the cursor.
 */
export function trainTreeCtx(v: TrainView, d: Pick<GlTabData, 'history' | 'testProgress'>, o: { graph: boolean; open: readonly string[]; cursor: string | null; now: number }): TreeCtx {
  const sel = selectedCar(v, o.cursor);
  const blocks = o.graph && sel ? carBlocks(v, sel, d, o.open, o.now) : [];
  const g = graphKeys(blocks);
  const urls: Record<string, string> = {};
  const agents: Record<string, string> = {};
  const goto: Record<string, string> = {};
  const labels: Record<string, string> = {};
  const into: Record<string, string> = {};
  const jobs: Record<string, JobRef> = {};
  const retry: NonNullable<TreeCtx['retry']> = {};
  const keys: string[] = [];
  const before: string[] = [];
  const after: string[] = [];
  let seen = false;
  for (const c of v.cars) {
    keys.push(c.key);
    (seen ? after : before).push(c.key);
    if (c.url) urls[c.key] = c.url;
    labels[c.key] = '!' + c.car.iid;
    if (c.gm) { goto[c.key] = 'mr:' + c.gm.mr.key; if (c.gm.agent) agents[c.key] = c.gm.agent.id; }
    if (c === sel) { seen = true; keys.push(...g.keys); if (g.keys.length) into[c.key] = g.keys[0]; }
  }
  const cells = blocks.flatMap((b) => b.columns.flatMap((col) => col.cells));
  if (sel) {
    const live = (sel.pipeline?.stages.flatMap((s) => s.jobs) ?? []).filter((j) => !j.retried);
    const ids = new Map<string, number>();
    for (const j of sel.rest ?? []) if (typeof j.id === 'number' && j.id > (ids.get(j.name) ?? -1)) ids.set(j.name, j.id);
    const sfx = '#' + sel.car.iid;
    for (const j of live) {
      const key = 'job:' + j.name + sfx;
      jobs[key] = { id: j.id ?? ids.get(j.name) ?? null, projectPath: v.project, name: j.name, status: j.status };
      if (j.webUrl) urls[key] = j.webUrl;
      if (sel.gm?.agent) agents[key] = sel.gm.agent.id;
      if (j.status === 'failed') retry[key] = { target: { projectPath: v.project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual }, verdict: 'new failure' };
    }
    for (const [cid, cjobs] of Object.entries(sel.graph?.childJobs ?? {})) {
      for (const j of cjobs.filter((x) => !x.retried)) {
        const key = 'job:' + j.name + sfx + '@' + cid;
        jobs[key] = { id: j.id, projectPath: v.project, name: j.name, status: j.status };
        if (j.webUrl) urls[key] = j.webUrl;
        if (j.status === 'failed') retry[key] = { target: { projectPath: v.project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual }, verdict: 'new failure' };
      }
    }
    if (sel.gm?.agent) for (const k of g.keys) agents[k] = sel.gm.agent.id;
  }
  for (const m of v.ready) {
    const k = readyKey(m);
    keys.push(k);
    after.push(k);
    urls[k] = m.mr.webUrl;
    goto[k] = 'mr:' + m.mr.key;
    labels[k] = '!' + m.mr.iid;
    if (m.agent) agents[k] = m.agent.id;
  }
  if (v.jam && v.jamUrl) {
    const jk = jamKey(v.project);
    keys.unshift(jk);
    before.unshift(jk);
    urls[jk] = v.jamUrl;
    labels[jk] = 'the last failing job (' + v.jam.failed.name + ')';
  }
  const grid: string[][][] = [];
  if (before.length) grid.push([before]);
  grid.push(...graphGrid(blocks));
  if (after.length) grid.push([after]);
  return {
    keys, shards: g.shards, parent: g.parent, initial: defaultCar(v)?.key ?? keys[0] ?? null, urls, mrKey: trainGraphKey(v.project), jobs, lane: 'train:' + v.project, agents, train: v.project,
    ...(o.graph ? { grid } : {}), into, ...(sel && g.keys.length ? { back: sel.key } : {}), goto, labels, ...(Object.keys(retry).length ? { retry } : {}),
  };
}

/** The cars that restart if the one under the cursor drops: every car behind it on its track ("↻"). */
const restarting = (v: TrainView, s: TrainSection, cursor: string | null | undefined): Set<number> => {
  const iid = carOfKey(cursor);
  const at = iid === null ? undefined : s.cars.find((c) => c.car.iid === iid);
  return new Set(at ? at.behind.map((c) => c.iid) : []);
};

const track = (v: TrainView, s: TrainSection, tw: number, cursor: string | null | undefined): Span[][] => {
  const pre = s.target + ' ◀';
  const restart = restarting(v, s, cursor);
  const cols = s.cars.map((c) => {
    const rows: Span[] = [
      ['!' + c.car.iid + (c.mine ? ' you' : c.car.user ? ' ' + c.car.user : ''), c.mine ? '1;32' : ''],
      [c.glyph + ' ' + c.word, TONE[c.tone] ?? ''],
      [progressText(c, v), ''],
      [c.index === 0 ? 'next to merge' : 'waits on ' + idList(c.ahead), c.index === 0 ? '90' : ''],
      [etaText(c, v), '33'],
      [c.slow ? c.slow.text : '', '1;33'],
      [restart.has(c.car.iid) ? '↻ restarts' : '', '1;33'],
    ];
    const w = Math.max(...rows.map((r) => strWidth(r[0]))) + 3;
    return { c, rows, w: Math.max(12, w) };
  });
  const total = strWidth(pre) + cols.reduce((a, x) => a + x.w, 0);
  if (total > tw) return [[[pre + '━', '90'], ...s.cars.flatMap((c, i): Span[] => [[(i ? '━' : '') + (restart.has(c.car.iid) ? '[↻' : '[') + (c.index + 1) + ' ', restart.has(c.car.iid) ? '1;33' : '90'], [c.glyph, TONE[c.tone] ?? ''], [']', restart.has(c.car.iid) ? '1;33' : '90']])]];
  const out: Span[][] = [];
  const head: Span[] = [[pre, '90']];
  for (const x of cols) {
    const lab = '[ ' + (x.c.index + 1) + ' ]';
    const last = x === cols[cols.length - 1];
    head.push(['━', '90'], [lab, restart.has(x.c.car.iid) ? '1;33' : x.c.mine ? '1;32' : '1'], ['━'.repeat(last ? 2 : Math.max(1, x.w - 1 - strWidth(lab))), '90']);
  }
  out.push(head);
  for (let r = 0; r < 7; r++) {
    if (cols.every((x) => !x.rows[r][0])) continue;
    const line: Span[] = [[' '.repeat(strWidth(pre) + 1), '']];
    for (const x of cols) line.push([padW(x.rows[r][0], x.w - 1), x.rows[r][1]]);
    out.push(line);
  }
  return out;
};

const SPARK = '▁▂▃▄▅▆▇█';
const spark = (xs: number[]): string => {
  if (!xs.length) return '';
  const lo = Math.min(...xs), hi = Math.max(...xs);
  return xs.map((x) => SPARK[hi === lo ? 3 : Math.round(((x - lo) / (hi - lo)) * 7)]).join('');
};

export interface TrainDetail { lines: string[]; keys: Array<string | null>; cells: Array<{ y: number; x0: number; x1: number; key: string }>; graph: boolean }

/**
 * The train detail, `h` rows of `w` columns. The rows scroll to keep the cursor in view (a third down). `graph`: the selected car's
 * pipeline is drawn as stage columns (wide enough, the car has jobs): the runner then makes the cell keys the cursor's.
 */
export function trainDetail(v: TrainView, d: Pick<GlTabData, 'history' | 'testProgress'>, o: { w: number; h: number; cursor: string | null; c: Paint; now: number; stale: boolean; open: readonly string[]; focused: boolean }): TrainDetail {
  const { c } = o;
  const tw = Math.max(10, o.w - 2);
  const rows: TRow[] = [];
  const cells: TrainDetail['cells'] = [];
  const sp = (key: string | null, ...spans: Span[]) => rows.push({ key, spans });
  const blank = () => rows.push({ key: null, spans: [] });
  const sel = selectedCar(v, o.cursor);
  const wantGraph = o.w >= GRAPH_MIN_W && !!sel && !!carGraphInput(v, sel);
  let graph = false;

  // header
  sp(null, ['MERGE TRAIN', '1;33'], [' · ' + v.project + ' → ' + v.target, '1']);
  const st = v.stats;
  const facts = [
    v.cars.length ? v.cars.length + ' car' + (v.cars.length === 1 ? '' : 's') : 'no car on the train',
    st ? 'median car ' + dur(st.median) + ' ±' + dur(Math.max(1, st.spread)) + ' (n=' + st.n + ')' : 'median car: needs 5 merged cars read',
    v.merged.length ? 'merged today ' + v.mergedToday : '',
    v.lastMerge !== null ? 'last merge ' + hhmm(v.lastMerge) : '',
    v.merged.length + v.drops > 0 ? (v.drops ? 'dropped ' + v.drops + ' of the last ' + (v.merged.length + v.drops) + ' cars (' + Math.round((v.drops / (v.merged.length + v.drops)) * 100) + '%)' : 'no drop in the last ' + v.merged.length + ' cars') : '',
  ].filter(Boolean);
  // the facts flow onto as many lines as the pane needs
  let line = '';
  for (const f of facts) {
    if (line && strWidth(line) + 3 + strWidth(f) > tw) { sp(null, [line, '90']); line = ''; }
    line += (line ? ' · ' : '') + f;
  }
  if (line) sp(null, [line, '90']);
  if (v.jam) {
    const jk = v.jamUrl ? jamKey(v.project) : null;
    const on = jk !== null && jk === o.cursor;
    sp(jk, [on && o.focused ? '▸' : ' ', '1;36'], [jamText(v.jam), '1;31'], ['  since ' + hhmm(v.jam.since) + ' · last !' + v.jam.last.iid + ' ' + hhmm(v.jam.lastAt) + (v.jam.rule === 'window' ? ' · ' + v.jam.count + ' of the last 5 drops' : ''), '31'], [jk ? '  ↑ here, o opens the last failing job' : '', '90']);
  }
  blank();
  for (const s of v.sections) {
    for (const line of track(v, s, tw, o.cursor)) sp(null, ...line);
    blank();
  }
  if (!v.cars.length) { sp(null, ['no car on the train: an approved, green MR you merge from GitLab shows here as car 1', '90']); blank(); }

  // the cars
  if (v.cars.length) {
    sp(null, ['CARS', '1;90'], ['  ↑↓ walk · → its pipeline · m its session · o its MR · enter goes to the MR in the list', '90']);
    for (const car of v.cars) {
      const cur = car.key === o.cursor;
      const mark: Span = [cur ? (o.focused ? '▸' : '›') : ' ', cur && o.focused ? '1;36' : '90'];
      const right = car.mine ? 'you' + (car.gm?.agent ? ' · ' + car.gm.agent.number + ' ' + car.gm.agent.title + ' (m jumps)' : '') : car.car.user || '?';
      const left = ' ' + (car.index + 1) + ' !' + car.car.iid + ' ' + car.glyph + ' ';
      const titleW = Math.max(8, tw - 1 - strWidth(left) - 2 - Math.min(strWidth(right), Math.floor(tw / 2)));
      sp(car.key, mark, [' ' + (car.index + 1) + ' ', '90'], ['!' + car.car.iid + ' ', car.mine ? '1;32' : '1'], [car.glyph + ' ', TONE[car.tone] ?? ''], [clipW(clean(car.car.title), titleW), car.mine ? '1' : ''], ['  ' + clipW(right, Math.floor(tw / 2)), car.mine ? '32' : '90']);
      const prog = progressText(car, v);
      const pct = v.stats && car.elapsed !== null && car.word === 'running' ? Math.round(Math.min(100, (car.elapsed / v.stats.median) * 100)) : null;
      const l2: Span[] = [['    ', '']];
      let extra: Span[] | null = null;
      if (car.car.pipelineId === null) l2.push(['no pipeline yet: it starts when the car ahead leaves room, or GitLab creates it', '90']);
      else {
        l2.push([(car.car.pipelineStatus === 'unknown' ? car.word : 'pipeline #' + car.car.pipelineId) + ' ', '90'], [car.glyph + ' ' + car.word + (prog ? ' ' + prog : ''), TONE[car.tone] ?? '']);
        if (pct !== null) l2.push([' ' + bar6(pct) + ' ' + pct + '%', '33']);
        if (car.slow) l2.push(['  ' + car.slow.text, '1;33']);
        const strip = stageSpans(car.pipeline);
        const used = l2.reduce((a, x) => a + strWidth(x[0]), 0);
        const stripW = strip.reduce((a, x) => a + strWidth(x[0]), 0);
        if (!strip.length) l2.push(['   jobs not read yet', '90']);
        else if (used + 3 + stripW <= tw) l2.push(['   ', ''], ...strip);
        else extra = strip;
      }
      sp(null, ...l2);
      if (extra) sp(null, ['    ', ''], ...extra);
      const l3: Span[] = [];
      if (car.word === 'failed') {
        const bad = (car.pipeline?.stages.flatMap((s) => s.jobs) ?? []).filter((j) => j.status === 'failed' && !j.allowFailure && !j.retried).map((j) => j.name);
        l3.push(['✗ ' + (bad.length ? bad.slice(0, 3).join(', ') + ' failed' : 'pipeline failed') + ': GitLab drops this car' + (car.behind.length ? ', ' + idList(car.behind) + ' restart' : ''), '31']);
      } else {
        const bits = [car.etaAt !== null ? 'merges ~' + hhmm(car.etaAt) : '', car.ahead.length ? 'waits on ' + idList(car.ahead, 3) : '', car.behind.length ? 'if it fails: ' + idList(car.behind) + ' restart' + (st ? ' (+~' + dur(st.median) + ')' : '') : ''].filter(Boolean);
        if (bits.length) l3.push([bits.join(' · '), '90']);
      }
      if (l3.length) sp(null, ['    ', ''], ...l3);
      if (sel === car && wantGraph) {
        const blocks = carBlocks(v, car, d, o.open, o.now);
        const cursorCell = o.cursor && o.cursor !== car.key && carOfKey(o.cursor) === car.car.iid ? o.cursor : null;
        const gw = o.w - 4;
        const g = graphView(blocks, { w: gw, h: 400, cursor: o.focused ? cursorCell : null, c, stale: o.stale });
        const y0 = rows.length;
        for (const l of g.lines) rows.push({ key: null, text: '   ' + l });
        for (const x of g.cells) cells.push({ ...x, y: x.y + y0, x0: x.x0 + 3, x1: x.x1 + 3 });
        graph = true;
      } else if (sel === car && o.w >= GRAPH_MIN_W && !carGraphInput(v, car) && car.car.pipelineId !== null) {
        sp(null, ['    ', ''], ['jobs of pipeline #' + car.car.pipelineId + ' not read yet (the watcher reads them on its next poll)', '90']);
      }
    }
    blank();
  }

  // ready to board
  if (v.ready.length) {
    sp(null, ['READY TO BOARD', '1;90'], ['  approved · green · not on the train (' + v.ready.length + ')', '90']);
    for (const m of v.ready.slice(0, 5)) {
      const k = readyKey(m);
      const cur = k === o.cursor;
      sp(k, [cur && o.focused ? '▸' : ' ', '1;36'], [' ○ ', '90'], ['!' + m.mr.iid + ' ', '1'], [clipW(clean(m.mr.title), Math.max(8, tw - 12)), '']);
    }
    if (v.ready.length > 5) sp(null, ['    … ' + (v.ready.length - 5) + ' more', '90']);
    blank();
  }

  // history
  if (v.ends.length) {
    const recent = v.ends.slice(0, 20);
    const strip: Span[] = [];
    for (const e of [...recent].reverse()) strip.push([e.kind === 'merged' ? '✓' : '✗', e.kind === 'merged' ? '32' : '31']);
    const secs = [...v.merged].slice(0, 20).reverse().map((m) => m.secs);
    sp(null, ['HISTORY', '1;90'], ['  last ' + recent.length + ' cars  ', '90'], ...strip, ['  ' + spark(secs), '36'], [secs.length ? ' ' + dur(Math.min(...secs)) + '–' + dur(Math.max(...secs)) : '', '90']);
    for (const e of v.ends.slice(0, 8)) {
      const when = e.at ? hhmm(e.at) : '?';
      const day = e.at && new Date(e.at).toDateString() !== new Date(o.now).toDateString() ? new Date(e.at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }) + ' ' : '';
      if (e.kind === 'merged') sp(null, ['  ✓ ', '32'], [day + when + '  ', '90'], ['!' + e.iid + ' ', e.mine ? '1;32' : ''], [(e.secs !== null ? dur(e.secs) + '  ' : ''), '90'], [clipW(clean(e.title), Math.max(8, tw - 30)), ''], ['  ' + (e.mine ? 'you' : e.user), '90']);
      else sp(null, ['  ✗ ', '31'], [day + when + '  ', '90'], ['!' + e.iid + ' ', e.mine ? '1;32' : ''], [(e.reason ?? 'dropped') + '  ', '31'], [clipW(clean(e.title), Math.max(8, tw - 40)), '90'], ['  ' + (e.mine ? 'you' : e.user), '90']);
    }
    if (v.ends.length > 8) sp(null, ['    … ' + (v.ends.length - 8) + ' earlier', '90']);
  } else if (!v.cars.length) sp(null, ['HISTORY', '1;90'], ['  nothing read yet (the watcher reads the merged cars while a car rides)', '90']);

  // window: the cursor's row a third down
  const cursorRow = (() => {
    if (o.cursor) {
      const i = rows.findIndex((r) => r.key === o.cursor);
      if (i >= 0) return i;
      const cell = cells.find((x) => x.key === o.cursor);
      if (cell) return cell.y;
    }
    return -1;
  })();
  const room = Math.max(1, o.h);
  let start = 0;
  if (rows.length > room) start = cursorRow < 0 ? 0 : Math.max(0, Math.min(cursorRow - Math.floor((room - 1) / 3), rows.length - room));
  const lines: string[] = [];
  const keys: Array<string | null> = [];
  const shownCells: TrainDetail['cells'] = [];
  rows.slice(start, start + room).forEach((r, i) => {
    const spans = o.stale && r.spans ? r.spans.map(([t]): Span => [t, '90']) : r.spans;
    lines.push(r.text !== undefined ? padW(' ' + r.text, o.w) : ' ' + (spans ? paintSpans(spans, c, tw) : ''));
    keys.push(r.key);
  });
  if (start > 0) lines[0] = c('90', ' ↑ ' + start + ' more');
  if (start + room < rows.length) lines[lines.length - 1] = c('90', ' ↓ ' + (rows.length - start - room + 1) + ' more');
  for (const x of cells) if (x.y >= start && x.y < start + room) shownCells.push({ ...x, y: x.y - start, x0: x.x0 + 1, x1: x.x1 + 1 });
  return { lines, keys, cells: shownCells, graph };
}
