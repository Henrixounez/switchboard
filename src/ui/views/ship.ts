/**
 * Ship: what is on its way out. The release rails of the pinned projects, the merge trains, your merge requests, the default
 * branch's job history and what is asked of you, as one page that scrolls with the selection. Right opens a merge request, a
 * pipeline or a car (mr.ts). Pure: the model is read from GlTabData once per refresh.
 */
import { visibleWidth } from '../../dash/text.ts';
import { pipelineAge, sortMrs, type GlMr, type GlTabData } from '../../dash/gltab.ts';
import { gridColumns, gridRows } from '../../dash/jobgrid.ts';
import type { Key } from '../../dash/keys.ts';
import { chainEta, type LaneView } from '../../dash/lane.ts';
import { readyToBoard, trainViewOf } from '../../dash/trainview.ts';
import { releaseProfile } from '../../gitlab/release.ts';
import { readableTitle } from '../../gitlab/release-read.ts';
import { isBotAuthor } from '../../gitlab/rules.ts';
import { fmtDuration, isActive, median, blockerText } from '../../gitlab/session.ts';
import type { CiStatus, Pipeline } from '../../gitlab/types.ts';
import { formatAge } from '../../render.ts';
import { Canvas } from '../canvas.ts';
import { divide, drawRows, heading, quiet, row, split, type Row, type Seg } from '../list.ts';
import { CORD, INK, cordOf } from '../theme.ts';
import type { Act, Command, Drawn, Hit, Source, Step, View } from '../view.ts';
import {
  carId, clean, clock, colorOf, cursorOf, detailHints, detailKey, details, drawDetail, fitTitle, flash, glyphOf, jumpAct, lines, mrCommands, mrInfo,
  openDetail, ownerColor, pinAct, plain, retryAct, sameProject, searchLog, shortName, toggleLog, urlAct, writeAct,
  isBroken, isGate, isRunning, jobsOfRows, masterDetail, stageKey, stageState, type Detail, type DetailState, type JobItem, type MrInfo, type Owner, type Retry, type StageBlock,
} from './mr.ts';

/** `MIN` runs before "time left" is said, as everywhere else. */
const MIN = 5;

interface Item {
  key: string;
  project: string | null;
  /** What a flash calls it. */
  label: string;
  url: string | null;
  /** The detail → opens. */
  open: string | null;
  /** The job the detail's cursor starts on. */
  job?: string;
  owner: Owner | null;
  mr: MrInfo | null;
  copy?: { text: string; label: string };
  retry?: Retry;
}

interface Cell { text: string; color: string }
/** Staging or production: where it stands and what it is doing. */
interface Track { name: 'staging' | 'production'; at: string; state: Cell }
interface RailLine {
  /** Null: only read. */
  key: string | null;
  kind: 'track' | 'steps' | 'label' | 'gate' | 'commit' | 'job' | 'master';
  track?: Track;
  /** The stages of a pipeline, in its order. */
  steps?: Cell[];
  status: CiStatus | null;
  id: string;
  title: string;
  age: string;
  mark: 'staging' | 'production' | 'both' | null;
  markText: string;
}
interface Rail { project: string; say: string; color: string; lines: RailLine[]; foot: string[]; /** Empty for a project without a release profile. */ tracks: Track[] }
interface Car { key: string; iid: number; title: string; owner: string; fill: string; lands: string; share: number | null; warn: string | null; behind: number }
interface Train { project: string; cars: Car[]; idle: string; jam: { key: string | null; text: string } | null; ready: string }
interface MrRow {
  key: string;
  project: string;
  iid: number;
  title: string;
  owner: Owner | null;
  /** Listed last in its project and in grey, whatever its pipeline says. */
  draft: boolean;
  cells: Record<string, Cell>;
  checks: Cell;
  review: Cell;
  threads: number;
  age: string;
  marks: Cell[];
  /** What it needs next, in words. */
  say: Cell;
}
interface Grid { project: string; branch: string; n: number; rows: Array<{ name: string; cells: Array<CiStatus | null>; median: number | null; note: string; /** The last pipeline where it failed. */ failed: string | null }>; url: string | null }
interface Head { key: string; kids: string[] }
interface Review { key: string; iid: string; title: string; author: string; project: string }

export interface ShipModel {
  off: boolean;
  /** The watcher has not polled once: nothing may be said to be empty. */
  unread: boolean;
  writes: boolean;
  rails: Rail[];
  others: Array<{ key: string; project: string; text: string; color: string }>;
  trains: Train[];
  mrs: MrRow[];
  grids: Grid[];
  people: Review[];
  bots: Review[];
  /** The reviews come from the full list, not from the few lines the GitLab section keeps. */
  allReviews: boolean;
  unlisted: number;
  todos: number;
  bands: Array<{ text: string; color: string }>;
  items: Record<string, Item>;
  /** The rows of the list, and what each holds: → goes in, ← comes back. */
  heads: Head[];
  /** Every row, a head then what it holds. */
  order: string[];
  /** The projects of the page, in the order they are listed: each one's release, its merge requests, its train. */
  groups: string[];
  details: Record<string, Detail>;
  /** Projects the settings writer can pin (a local checkout is known), and those pinned, lower case. */
  pinnable: string[];
  pinned: string[];
  log: Source['log'];
}

export interface ShipState {
  sel: string | null;
  /** Where the selection stood, to land beside it when its line is gone. */
  at: number;
  off: number;
  open: DetailState | null;
  /** The log opens under the job the cursor rests on. */
  auto: boolean;
}

const sha8 = (s: string) => s.slice(0, 8);
const find = <T>(rec: Record<string, T> | undefined, p: string): T | undefined => Object.entries(rec ?? {}).find(([k]) => sameProject(k, p))?.[1];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const day = (iso: string) => Number(iso.slice(8, 10)) + ' ' + MONTHS[Number(iso.slice(5, 7)) - 1];
const left = (secs: number) => (secs < 90 ? 'about a minute left' : Math.round(secs / 60) + ' min left');

/* ---------- the rails ---------- */

/** The state of the release gate in words, most urgent first. */
function gateWords(v: LaneView | undefined, line: GlTabData['lines'][number] | undefined, waiting: Set<'staging' | 'production'>, now: number): { say: string; color: string } {
  const red = (say: string) => ({ say, color: CORD.red });
  const sun = (say: string) => ({ say, color: CORD.sun });
  const sky = (say: string) => ({ say, color: CORD.sky });
  const lime = (say: string) => ({ say, color: CORD.lime });
  if (!v) {
    const m = line?.master;
    if (!m) return { say: 'not read yet', color: CORD.sand };
    if (m.head === 'failed') return red('checks failed on ' + m.ref);
    if (m.gates.length) return sun(clean(m.gates[0]) + ' waits for you');
    if (m.head && isActive(m.head as CiStatus)) return sky('checks running');
    return m.head ? lime('checks passed') : { say: 'not read yet', color: CORD.sand };
  }
  const L = v.lane;
  if (L.chainInFlight.some((j) => j.status === 'failed') || L.failedRelease) return red('release failed');
  const status = L.master.pipelineStatus;
  if (status === 'failed') return red('checks failed on master');
  if (waiting.has('staging')) return sun('staging waits for you');
  const chain = L.chainInFlight;
  if (chain.length) {
    const eta = chainEta(chain);
    return sky('deploying to ' + (chain.some((j) => j.pipeline === 'tag') ? 'production' : 'staging') + (eta ? ', ' + left(eta) : ''));
  }
  if (status && isActive(status)) {
    const runs = (v.runs ?? []).filter((r) => r.id !== v.master?.id && r.ciSecs !== null).map((r) => r.ciSecs!);
    const at = v.master?.createdAt ?? null;
    const rest = runs.length >= MIN && at !== null ? median(runs)! - (now - at) / 1000 : null;
    return sky('checks running' + (rest === null ? '' : rest > 0 ? ', ' + left(rest) : ', later than usual'));
  }
  if (waiting.has('production')) return sun('production waits for you');
  if (!status) return { say: 'not read yet', color: CORD.sand };
  if (L.notOnStagingKnown) return L.notOnStaging.length ? lime(L.notOnStaging.length + ' not on staging') : lime('all on staging');
  return lime('checks passed');
}

const line = (kind: RailLine['kind'], o: Partial<RailLine> = {}): RailLine => ({ key: null, kind, status: null, id: '', title: '', age: '', mark: null, markText: '', ...o });

/** A stage in a few characters: its mark, its name, and how far it got. */
function step(b: StageBlock): Cell {
  const { status, done, total } = stageState(jobsOfRows([b]));
  const name = b.name.slice(b.name.indexOf(' · ') < 0 ? 0 : b.name.indexOf(' · ') + 3);
  const tail = status === 'running' ? ' ' + done + '/' + total : status === 'created' ? ' ' + total : '';
  return { text: glyphOf(status) + ' ' + name + tail, color: status === 'success' || status === 'created' || status === 'skipped' ? INK.mut : colorOf(status) };
}

/** Jobs listed under a track before the rest is counted. */
const NOW_MAX = 6;
/** Commits of what production already runs. */
const LIVE = 3;

function laneRail(project: string, v: LaneView, d: GlTabData, now: number, items: Record<string, Item>): Rail {
  const L = v.lane;
  const out: RailLine[] = [];
  const foot: string[] = [];
  const waiting = new Set<'staging' | 'production'>();
  const item = (key: string, it: Partial<Item> & { label: string }) => { items[key] = { key, project, url: null, open: 'master:' + project, owner: null, mr: null, ...it }; return key; };
  const dt = masterDetail(project, d, now);

  const rail = v.rail ?? [];
  const at = (sha: string | null) => (sha ? rail.findIndex((c) => c.sha === sha) : -1);
  const sIdx = at(L.staging.sha);
  const pIdx = at(L.production.sha);
  const version = (p: { sha: string | null; tag?: string }) => p.tag ?? (p.sha ? sha8(p.sha) : '');
  const [sv, pv] = [version(L.staging), version(L.production)];
  // a gate with nothing behind it is not waiting for anyone
  const open = {
    staging: !(L.notOnStagingKnown && !L.notOnStaging.length),
    production: !!L.candidate && !(L.candidate.known && !L.candidate.notOnProduction.length),
  };

  // which job gates which side is the profile's to say: a production gate may sit on the branch's own pipeline
  const profile = releaseProfile(project);
  const gatesOf = (side: 'staging' | 'production'): JobItem[] => {
    const name = side === 'staging' ? profile?.stagingGate : profile?.productionGate;
    const onTag = side === 'production' && profile?.productionGateOn === 'tag';
    return open[side] ? jobsOfRows(dt.blocks.filter((b) => !!b.pipe === onTag)).filter((j) => j.name === name && isGate(j)) : [];
  };
  // production can trail staging before any release tag names what would ship
  const trails = L.staging.sha === L.production.sha ? 0 : sIdx >= 0 && pIdx > sIdx ? pIdx - sIdx : L.candidate ? null : 0;

  const track = (side: 'staging' | 'production'): void => {
    // the tag pipeline is what goes to production, the branch's own is what goes to staging
    const blocks = dt.blocks.filter((b) => !!b.pipe === (side === 'production'));
    const jobs = jobsOfRows(blocks);
    const gates = gatesOf(side);
    const broken = jobs.filter(isBroken);
    const running = jobs.filter(isRunning);
    if (gates.length) waiting.add(side);
    const chain = L.chainInFlight.filter((j) => (j.pipeline === 'tag') === (side === 'production'));
    const eta = chain.length ? chainEta(chain) : null;
    const rest = eta ? ', ' + left(eta) : '';
    const behind = side === 'staging' ? (L.notOnStagingKnown ? L.notOnStaging.length : null) : L.candidate?.known ? L.candidate.notOnProduction.length : trails;
    const known = side === 'staging' ? L.staging.sha : L.production.sha;
    const state: Cell = L.failedRelease?.pipeline === (side === 'staging' ? 'master' : 'tag') ? { text: '✗ release failed', color: CORD.red }
      : broken.length ? { text: '✗ ' + broken.length + (broken.length === 1 ? ' job' : ' jobs') + ' failed', color: CORD.red }
      : gates.length ? { text: '‖ waits for you' + (behind ? ', ' + behind + ' behind' : ''), color: CORD.sun }
      : chain.length ? { text: '◐ deploying' + rest, color: CORD.sky }
      : running.length ? { text: '◐ ' + (side === 'staging' ? 'checks running' : 'deploying'), color: CORD.sky }
      : !known || behind === null ? { text: 'not read yet', color: CORD.sand }
      : behind ? { text: behind + ' behind ' + (side === 'staging' ? 'master' : 'staging'), color: INK.mut }
      : { text: '✓ up to date', color: INK.mut };
    const since = side === 'staging' ? L.staging.at : L.production.at;
    const t: Track = { name: side, at: [side === 'staging' ? sv : pv, since !== undefined ? formatAge(Math.max(0, now - since)) + ' ago' : ''].filter(Boolean).join('  '), state };
    // with nothing to look at, → lands on the first stage of this pipeline
    const head = jobsOfRows(blocks.slice(0, 1));
    const stage = head.length > 1 ? stageKey(blocks[0]) : head[0]?.key;
    const first = gates[0] ?? broken[0] ?? running[0];
    const url = (side === 'staging' ? v.master?.webUrl : v.tag?.webUrl) ?? null;
    const key = item('p:' + project + ':' + side, { label: 'the ' + side + ' pipeline', url, job: first?.key ?? stage, ...(gates[0]?.copy ? { copy: gates[0].copy } : {}), ...(blocks.length ? {} : { open: null }) });
    out.push(line('track', { key, track: t }));
    if (blocks.length) out.push(line('steps', { id: side === 'staging' ? 'master' : v.tag?.ref ?? 'tag', steps: blocks.map(step) }));

    for (const j of gates) {
      const g = item('g:' + project + ':' + side, { label: j.name, url: j.url, job: j.key, ...(j.copy ? { copy: j.copy } : {}) });
      out.push(line('gate', { key: g, status: 'manual', title: j.name + ' waits for you, y copies the play command' }));
    }
    const busy = [...broken, ...running];
    for (const j of busy.slice(0, NOW_MAX)) {
      const k = item('j:' + project + ':' + j.key.slice(4), { label: 'job ' + j.name, url: j.url, job: j.key, ...(j.retry ? { retry: j.retry } : {}) });
      out.push(line('job', { key: k, status: j.status, title: j.name + (j.status === 'failed' ? ' failed' : ''), age: [j.secs !== null && j.status !== 'failed' ? fmtDuration(j.secs) : '', j.status === 'failed' ? '' : j.note].filter(Boolean).join('  ') }));
    }
    if (busy.length > NOW_MAX) out.push(line('label', { title: (busy.length - NOW_MAX) + ' more, → on ' + side + ' shows them all' }));
  };

  const commit = (i: number): void => {
    const c = rail[i];
    const run = (v.runs ?? []).filter((r) => r.sha === c.sha).sort((a, b) => b.id - a.id)[0];
    const listed = (v.pipelines ?? []).filter((p) => p.sha === c.sha).sort((a, b) => b.id - a.id)[0];
    const raw = (i === 0 && v.master?.sha === c.sha ? v.master.status : null) ?? run?.status ?? listed?.status ?? null;
    // a pipeline that stops on its manual gate is green: the gate is said on its own
    const status = raw === 'manual' ? 'success' : raw;
    const owner = c.mrIid !== undefined ? v.owners[c.mrIid] : undefined;
    const bang = c.mrIid !== undefined ? '!' + c.mrIid : sha8(c.sha);
    const url = v.base ? (c.mrIid !== undefined ? v.base + '/-/merge_requests/' + c.mrIid : v.base + '/-/commit/' + c.sha) : null;
    const mark = i === sIdx && i === pIdx ? 'both' : i === sIdx ? 'staging' : i === pIdx ? 'production' : null;
    const markText = mark === 'both' ? (sv === pv ? 'staging, prod ' + pv : 'staging ' + sv + ', prod ' + pv) : mark === 'staging' ? 'staging ' + sv : mark === 'production' ? 'prod ' + pv : '';
    const key = item('c:' + project + ':' + c.sha, { label: bang, url, owner: owner ? { id: owner.id, number: owner.number } : null });
    out.push(line('commit', { key, status, id: bang, title: clean(readableTitle(c.title)), age: c.at !== null ? formatAge(Math.max(0, now - c.at)) : '', mark, markText }));
  };
  const group = (title: string, from: number, to: number): number => {
    if (to <= from) return 0;
    out.push(line('label', { title }));
    for (let i = from; i < to; i++) commit(i);
    return to - from;
  };

  // where each commit is: still to reach staging, on staging only, or in production
  const staged = sIdx < 0 ? rail.length : sIdx;
  const lived = pIdx < 0 ? rail.length : Math.max(pIdx, staged);
  track('staging');
  group(L.staging.sha ? 'not on staging yet' : 'on master, newest first', 0, staged);
  track('production');
  group(L.production.sha ? 'on staging, not in production' : 'on staging', staged, lived);
  const shown = lived + group('in production', lived, Math.min(rail.length, lived + LIVE));

  if (!rail.length) {
    const key = item('m:' + project, { label: shortName(project) + ' master', url: v.master?.webUrl ?? null });
    out.push(line('master', { key, status: L.master.pipelineStatus, title: 'master ' + (L.master.sha ? sha8(L.master.sha) : 'not read yet'), age: v.master?.createdAt ? formatAge(Math.max(0, now - v.master.createdAt)) : '' }));
  }
  if (rail.length > shown) foot.push((rail.length - shown) + ' older on master');
  // a position that is not among the commits shown still has to be said
  if (sIdx < 0 || sIdx >= shown) foot.push(L.staging.sha ? 'staging at ' + sv : 'staging not read yet');
  if (pIdx < 0 || pIdx >= shown) foot.push(L.production.sha ? 'production at ' + pv : 'production not read yet');
  for (const e of L.errors.slice(0, 1)) foot.push(clean(e));
  if (L.stale) foot.push('master moved since this was read');
  const master = d.lines.find((l) => l.ref?.kind === 'master' && sameProject(l.ref.id, project));
  return { project, ...gateWords(v, master, waiting, now), lines: out, foot, tracks: out.flatMap((l) => (l.track ? [l.track] : [])) };
}

/** A pinned project without a release profile: its default branch in one line, its gates and deploys. */
function plainRail(project: string, d: GlTabData, now: number, items: Record<string, Item>): Rail {
  const found = d.lines.find((l) => l.ref?.kind === 'master' && sameProject(l.ref.id, project));
  const key = 'm:' + project;
  items[key] = { key, project, label: shortName(project) + ' master', url: found?.url ?? null, open: 'master:' + project, owner: null, mr: null };
  const m = found?.master;
  const out: RailLine[] = [line('master', {
    key, status: (m?.head as CiStatus | undefined) ?? null,
    title: m ? m.ref + ' ' + m.glyphs + '  newest first' : 'default branch not read yet', age: m?.at ? formatAge(Math.max(0, now - m.at)) : '',
  })];
  const foot = d.lines.filter((l) => l.detailOnly && l.project && sameProject(l.project, project)).map((l) => plain(clean(l.text)));
  return { project, ...gateWords(undefined, found, new Set(), now), lines: out, foot, tracks: [] };
}

/* ---------- trains ---------- */

function trainOf(project: string, d: GlTabData, now: number, items: Record<string, Item>): Train {
  const v = trainViewOf(project, d, now);
  const cars: Car[] = v.cars.map((c) => {
    const key = 't:' + project + '!' + c.car.iid;
    const owner = c.gm?.agent ? { id: c.gm.agent.id, number: c.gm.agent.number } : null;
    items[key] = { key, project, label: '!' + c.car.iid, url: c.url, open: carId(project, c.car.iid), owner, mr: c.gm ? mrInfo(c.gm) : null };
    return {
      key, iid: c.car.iid, title: clean(c.car.title),
      owner: c.gm ? 'yours, ' + (owner ? 'line ' + owner.number : 'no session') : clean(c.car.user),
      fill: c.gm ? ownerColor(owner) : INK.hi,
      lands: c.etaAt !== null && c.word !== 'failed' ? 'lands ' + clock(c.etaAt) : c.word,
      share: c.elapsed !== null && v.stats ? Math.min(1, c.elapsed / v.stats.median) : null,
      warn: c.word === 'failed' ? '✗ failed, the train drops it' : c.slow ? '◐ ' + c.slow.text : null,
      behind: c.behind.length,
    };
  });
  let jam: Train['jam'] = null;
  if (v.jam) {
    const key = v.jamUrl ? 'jam:' + project : null;
    if (key) items[key] = { key, project, label: 'the last failing job', url: v.jamUrl, open: null, owner: null, mr: null };
    jam = { key, text: '✗ jammed: ' + clean(v.jam.job) + ' dropped ' + v.jam.count + ' cars in a row' };
  }
  const ready = d.mrs.filter((m) => sameProject(m.mr.projectPath, project) && readyToBoard(m)).map((m) => '!' + m.mr.iid);
  return { project, cars, jam, idle: v.lastMerge !== null ? 'last merge ' + clock(v.lastMerge) : '', ready: ready.length ? 'ready to board: ' + ready.join(', ') : '' };
}

/* ---------- your merge requests ---------- */

const DONE = new Set<CiStatus>(['success', 'failed', 'canceled']);

/** One stage in a few characters: passed count, or how far it got. */
function stageCell(jobs: Array<{ status: CiStatus; allowFailure: boolean }>): Cell {
  const run = jobs.filter((j) => j.status !== 'skipped' && j.status !== 'manual');
  if (!run.length) return jobs.some((j) => j.status === 'manual') ? { text: '‖ manual', color: CORD.sun } : { text: '', color: INK.mut };
  const ok = run.filter((j) => j.status === 'success' || (j.status === 'failed' && j.allowFailure)).length;
  const done = run.filter((j) => DONE.has(j.status)).length;
  if (run.some((j) => j.status === 'failed' && !j.allowFailure)) return { text: '✗ ' + ok + '/' + run.length, color: CORD.red };
  if (done === run.length) return run.some((j) => j.status === 'canceled') ? { text: '⊘ ' + ok + '/' + run.length, color: INK.mut } : { text: '✓ ' + run.length, color: CORD.lime };
  if (done || run.some((j) => j.status === 'running')) return { text: '◐ ' + done + '/' + run.length, color: CORD.sky };
  return { text: '○ ' + run.length, color: INK.mut };
}


function checksCell(p: Pipeline | null, cells: Record<string, Cell>): Cell {
  if (!p) return { text: 'no pipeline', color: INK.dim };
  const [name, w] = Object.entries(cells).find(([, c]) => c.text.startsWith('✗')) ?? Object.entries(cells).find(([, c]) => c.text.startsWith('◐')) ?? [];
  if (name && w) return { text: w.text.slice(0, 1) + ' ' + name + w.text.slice(1), color: w.color };
  return { text: glyphOf(p.status) + ' ' + (p.status === 'success' ? 'passed' : p.status === 'failed' ? 'failed' : p.status), color: colorOf(p.status) };
}

function mrRow(m: GlMr, d: GlTabData, now: number): MrRow {
  const mr = m.mr;
  const p = mr.pipeline;
  const cells: Record<string, Cell> = {};
  for (const s of p?.stages ?? []) cells[s.name] = stageCell(s.jobs.filter((j) => !j.retried));
  const stale = d.lines.find((l) => l.ref?.kind === 'mr' && l.ref.id === mr.key && l.text.startsWith('stale'));
  const quiet = /no activity for (\d+d)/.exec(stale?.text ?? '')?.[1];
  const marks: Cell[] = [];
  if (mr.conflicts || mr.mergeStatus === 'conflict') marks.push({ text: '✗ conflicts', color: CORD.red });
  if (mr.draft) marks.push({ text: '○ draft', color: INK.mut });
  if (p?.downstream.some((c) => c.status === 'failed')) marks.push({ text: '✗ child pipeline', color: CORD.red });
  if (mr.train) marks.push({ text: 'train ' + mr.train.position, color: CORD.sky });
  else if (m.dropped && now - m.dropped.at < 3 * 3_600_000) marks.push({ text: '✗ dropped from train', color: CORD.red });
  if (m.ci?.snoozed) marks.push({ text: 'snoozed', color: INK.dim });
  if (quiet) marks.push({ text: 'quiet ' + quiet, color: CORD.sun });
  const approved = mr.approvedBy.length > 0 || (!!mr.approvalsRequired && mr.approvalsLeft === 0);
  const review: Cell = blockerText(mr) === 'changes requested' ? { text: 'changes asked', color: CORD.coral }
    : approved ? { text: 'approved', color: CORD.lime }
    : mr.reviewers.length ? { text: clean(mr.reviewers[0]) + ' asked', color: INK.mut } : { text: 'none', color: INK.mut };
  const failing = Object.entries(cells).filter(([, c]) => c.text.startsWith('✗')).map(([n]) => n);
  const threads = mr.discussions.unresolved;
  const say: Cell = mr.train ? { text: 'on the train, position ' + mr.train.position, color: CORD.sky }
    : mr.conflicts || mr.mergeStatus === 'conflict' ? { text: 'conflicts, needs a rebase', color: CORD.red }
    : failing.length || p?.status === 'failed' ? { text: (failing.length ? failing.slice(0, 2).join(' and ') : 'the pipeline') + ' failed', color: CORD.red }
    : review.text === 'changes asked' ? { text: 'changes asked by a reviewer', color: CORD.coral }
    : threads ? { text: threads + (threads === 1 ? ' thread' : ' threads') + ' to answer', color: CORD.sun }
    : p?.status === 'running' || p?.status === 'pending' ? { text: 'checks running', color: CORD.sky }
    : mr.draft ? { text: 'draft', color: INK.mut }
    : readyToBoard(m) ? { text: 'ready to merge', color: CORD.lime }
    : approved ? { text: 'approved', color: CORD.lime }
    : { text: mr.reviewers.length ? 'waits for ' + clean(mr.reviewers[0]) : 'no reviewer yet', color: INK.mut };
  // what the one sentence above leaves out
  if (threads && !say.text.includes('answer')) marks.push({ text: threads + (threads === 1 ? ' thread' : ' threads') + ' to answer', color: CORD.sun });
  if (review.text !== 'none' && !/ready|approved|changes|waits/.test(say.text)) marks.push(review);
  const age = pipelineAge(p, now) || (mr.updatedAt !== null ? formatAge(Math.max(0, now - mr.updatedAt)) : '');
  return {
    key: 'mr:' + mr.key, project: mr.projectPath, iid: mr.iid, title: clean(mr.title), owner: m.agent ? { id: m.agent.id, number: m.agent.number } : null,
    draft: mr.draft, cells, checks: checksCell(p, cells), review, threads: threads, age, marks, say,
  };
}

/* ---------- the model ---------- */

/** The jobs with something to say: red at least once, or slower. */
const loudJobs = (g: Grid): Grid['rows'] => g.rows.filter((r) => (r.note && !r.note.startsWith('faster')) || r.cells.includes('failed'));
const LOUD = 8;
const runKey = (g: Grid, r: Grid['rows'][number]): string => 'run:' + g.project + ':' + r.name;

function gridOf(project: string, d: GlTabData): Grid | null {
  const input = find(d.grids, project);
  if (!input) return null;
  const cols = gridColumns(input, 30);
  if (!cols.length) return null;
  const line = d.lines.find((l) => l.ref?.kind === 'master' && sameProject(l.ref.id, project));
  const site = (line?.url ?? d.mrs.find((m) => sameProject(m.mr.projectPath, project))?.mr.webUrl)?.replace(/\/-\/.*$/, '');
  const failed = (cells: Array<CiStatus | null>): string | null => { const col = cols[cells.lastIndexOf('failed')]; return col && site ? site + '/-/pipelines/' + col.id : null; };
  return { project, branch: input.ref, n: cols.length, url: line?.url ?? null, rows: gridRows(cols).map((r) => ({ name: clean(r.name), cells: r.cells, median: r.median, note: r.note, failed: failed(r.cells) })) };
}

const TODO = /^todo: !(\S+) (\S+) (.*) — ([^—]*?)(?: by @(\S+))?$/;

/** The review requests: the recap's full list when it was read, else the few the GitLab section lists. */
function asked(d: GlTabData, full: ReadonlyArray<{ ref: string; title: string; author: string; url: string }> | null): Array<Review & { url: string | null }> {
  const lines = d.lines.filter((l) => l.ref?.kind === 'todo');
  if (full) {
    return full.map((t) => {
      const [project, n] = t.ref.split('!');
      // the todo's own id when its line is there, so that space lands on the same row
      const id = lines.find((l) => l.url === t.url)?.ref!.id ?? (t.url || t.ref);
      return { key: 'rev:' + id, iid: n ? '!' + n : '', title: clean(t.title), author: t.author, project: clean(project), url: t.url || null };
    });
  }
  return lines.map((l) => {
    const m = TODO.exec(l.text);
    return { key: 'rev:' + l.ref!.id, iid: m ? '!' + m[1] : '', title: clean(m ? m[3] : l.text), author: m?.[5] ?? '', project: m ? clean(m[2]) : '', url: l.url ?? null };
  });
}

function bandsOf(src: Source, d: GlTabData): ShipModel['bands'] {
  const out: ShipModel['bands'] = [];
  const h = src.col.health;
  const age = h?.ageMs != null ? formatAge(h.ageMs) : null;
  if (h?.auth) out.push({ text: 'GitLab sign-in expired, run: glab auth login' + (age ? '. Data from ' + age + ' ago.' : ''), color: CORD.red });
  else if (h && h.ageMs === null) out.push({ text: 'GitLab not read yet', color: CORD.sand });
  else if (h && h.stale !== 'fresh' && age) out.push({ text: 'GitLab data is ' + age + ' old', color: CORD.sun });
  for (const l of d.lines) {
    if (l.ref || l.detailOnly || !/^\s*(⚠|schedule )/.test(l.text)) continue;
    const flake = /known flake past its deadline (\d{4}-\d\d-\d\d): (.*?) — /.exec(l.text);
    const text = flake ? 'Known flaky test past its deadline of ' + day(flake[1]) + ': ' + clean(flake[2]) : plain(clean(l.text.replace(/^\s*⚠\s*/, '')));
    out.push({ text, color: flake || l.tone === 'bad' ? CORD.red : CORD.sun });
  }
  return out;
}

function model(src: Source): ShipModel {
  const d = src.gl;
  const empty: ShipModel = {
    off: true, unread: false, writes: false, rails: [], others: [], trains: [], mrs: [], grids: [], people: [], bots: [], allReviews: false, unlisted: 0, todos: 0,
    bands: [], items: {}, heads: [], order: [], groups: [], details: {}, pinnable: [], pinned: [], log: (j) => src.log(j),
  };
  if (!d) return empty;
  const now = src.now;
  const items: Record<string, Item> = {};
  const projects: string[] = [];
  const add = (p: string) => { if (!projects.some((x) => sameProject(x, p))) projects.push(p); };
  for (const p of d.pinned ?? []) add(p);
  for (const p of Object.keys(d.lanes ?? {})) add(p);

  const rails = projects.map((p) => { const v = find(d.lanes, p); return v ? laneRail(p, v, d, now, items) : plainRail(p, d, now, items); });
  const others: ShipModel['others'] = [];
  for (const l of d.lines) {
    if (l.ref?.kind !== 'master' || projects.some((p) => sameProject(p, l.ref!.id))) continue;
    const key = 'm:' + l.ref.id;
    items[key] = { key, project: l.ref.id, label: shortName(l.ref.id) + ' master', url: l.url ?? null, open: 'master:' + l.ref.id, owner: null, mr: null };
    others.push({ key, project: l.ref.id, text: l.master ? l.master.ref + ' ' + l.master.glyphs : plain(clean(l.text)), color: l.tone === 'bad' ? CORD.red : l.tone === 'ok' ? CORD.lime : CORD.sun });
  }

  const trained = [...projects];
  for (const [p, cars] of Object.entries(d.trains ?? {})) if (cars.length && !trained.some((x) => sameProject(x, p))) trained.push(p);
  const trains = trained.map((p) => trainOf(p, d, now, items));

  const sorted = sortMrs(d.mrs);
  // one project after the other (pinned first), each most urgent first, its drafts after the rest
  const groups: string[] = [];
  for (const p of [...projects, ...sorted.map((m) => m.mr.projectPath), ...others.map((o) => o.project), ...trained]) if (!groups.some((x) => sameProject(x, p))) groups.push(p);
  const byProject = groups.flatMap((p) => sorted.filter((m) => sameProject(m.mr.projectPath, p)).sort((a, b) => Number(a.mr.draft) - Number(b.mr.draft)));
  const mrs = byProject.map((m) => {
    const info = mrInfo(m);
    items[info.id] = { key: info.id, project: m.mr.projectPath, label: '!' + m.mr.iid, url: m.mr.webUrl, open: info.id, owner: info.owner, mr: info };
    return mrRow(m, d, now);
  });

  const gridded = [...projects];
  for (const p of [...Object.keys(d.grids ?? {}), ...byProject.map((m) => m.mr.projectPath)]) if (!gridded.some((x) => sameProject(x, p))) gridded.push(p);
  const grids = gridded.map((p) => gridOf(p, d)).filter((g): g is Grid => !!g);

  const full = src.recap()?.forMe ?? null;
  const reviews: Review[] = [];
  let origin = '';
  for (const r of asked(d, full)) {
    origin ||= /^https:\/\/[^/]+/.exec(r.url ?? '')?.[0] ?? '';
    if (items[r.key]) continue;
    items[r.key] = { key: r.key, project: null, label: r.iid || r.project, url: r.url, open: null, owner: null, mr: null };
    reviews.push({ key: r.key, iid: r.iid, title: r.title, author: clean(r.author), project: r.project });
  }
  const people = reviews.filter((r) => !isBotAuthor(r.author));
  const bots = reviews.filter((r) => isBotAuthor(r.author));
  const todoLine = d.lines.find((l) => l.ref?.kind === 'todos');
  const todoUrl = todoLine?.url ?? (origin ? origin + '/dashboard/todos' : null);
  const unlisted = Math.max(0, d.counts.reviews - (full ? full.length : reviews.length));
  const rest = (key: string, label: string, url: string | null) => { items[key] = { key, project: null, label, url, open: null, owner: null, mr: null }; };
  if (bots.length) rest('bots', 'the reviews from bots', todoUrl);
  if (unlisted) rest('more', 'your todos', todoUrl);
  if (d.counts.todos) rest('todos', 'your todos', todoUrl);
  if (grids.length) rest('grid', 'the job history', null);
  if (reviews.length || d.counts.todos || unlisted) rest('reviews', 'your todos', todoUrl);

  for (const g of grids) items['grid:' + g.project] = { key: 'grid:' + g.project, project: g.project, label: shortName(g.project) + ' master', url: g.url, open: 'master:' + g.project, owner: null, mr: null };
  for (const g of grids) for (const r of loudJobs(g)) if (r.failed) items[runKey(g, r)] = { key: runKey(g, r), project: g.project, label: 'the last failed pipeline of ' + r.name, url: r.failed, open: null, owner: null, mr: null };
  const heads: Head[] = [];
  for (const p of groups) {
    const r = rails.find((x) => sameProject(x.project, p));
    if (r) {
      const kids = r.lines.flatMap((l) => (l.key ? [l.key] : []));
      const own = kids.map((k) => items[k]);
      const gate = r.lines.flatMap((l) => (l.kind === 'gate' && l.key ? [items[l.key]] : []))[0];
      // the head stands for the pipeline: its gate, its failure, its log
      items['rail:' + r.project] = { key: 'rail:' + r.project, project: r.project, label: shortName(r.project) + ' master', url: gate?.url ?? d.lines.find((l) => l.ref?.kind === 'master' && sameProject(l.ref.id, r.project))?.url ?? null, open: 'master:' + r.project, owner: null, mr: null, copy: gate?.copy, retry: own.find((x) => x?.retry)?.retry };
      heads.push({ key: 'rail:' + r.project, kids });
    }
    for (const o of others) if (sameProject(o.project, p)) heads.push({ key: o.key, kids: [] });
    for (const m of mrs) if (sameProject(m.project, p)) heads.push({ key: m.key, kids: [] });
    for (const t of trains) {
      const kids = [...(t.jam?.key ? [t.jam.key] : []), ...t.cars.map((c) => c.key)];
      if (!sameProject(t.project, p) || !kids.length) continue;
      items['train:' + t.project] = { key: 'train:' + t.project, project: t.project, label: 'the ' + shortName(t.project) + ' train', url: null, open: null, owner: null, mr: null };
      heads.push({ key: 'train:' + t.project, kids });
    }
  }
  if (items.reviews) heads.push({ key: 'reviews', kids: [...people.map((r) => r.key), ...['bots', 'more', 'todos'].filter((k) => items[k])] });
  if (grids.length) heads.push({ key: 'grid', kids: grids.flatMap((g) => ['grid:' + g.project, ...loudJobs(g).slice(0, LOUD).map((r) => runKey(g, r)).filter((k) => items[k])]) });
  const order = heads.flatMap((h) => [h.key, ...h.kids]);
  const openable = [...projects, ...others.map((o) => o.project), ...trained.filter((p) => !projects.some((x) => sameProject(x, p)))];
  return {
    off: false, unread: !!src.col.health && src.col.health.ageMs === null, writes: src.cfg.gitlab?.writeActions === true, rails, others, trains, mrs, grids, people, bots, allReviews: !!full, unlisted, todos: d.counts.todos,
    bands: bandsOf(src, d), items, heads, order, groups, details: withReview(details(d, openable, now), mrs),
    pinnable: src.col.defs.filter((x) => x.id.startsWith('pin:')).map((x) => x.id.slice(4)), pinned: (d.pinned ?? []).map((p) => p.toLowerCase()),
    log: (j) => src.log(j),
  };
}

/* ---------- drawing the page ---------- */

/** A job name cut in its middle: matrix jobs share their start, the end tells them apart ("test:unit: […caisse-api]"). */
export function fitJob(name: string, w: number): string {
  if (visibleWidth(name) <= w || w < 12) return name;
  const head = Math.floor((w - 1) * 0.4);
  return name.slice(0, head) + '…' + name.slice(name.length - (w - 1 - head));
}

const title = (t: string): string => fitTitle(t, 0);

/** The room a title keeps before the columns beside it give way. */
const TITLE = 30;

/** A stage as its name and its mark: "test ✓", "test:e2e ✗ 3/4". */
function stagesByName(r: MrRow): Seg[] {
  return Object.entries(r.cells).filter(([, c]) => c.text).flatMap(([name, c], i): Seg[] => {
    const mark = c.text[0];
    const count = mark === '✗' || mark === '◐' ? c.text.slice(1) : '';
    return [{ text: (i ? '  ' : '') + name + ' ', color: mark === '✗' || mark === '◐' ? c.color : INK.mut }, { text: mark + count, color: c.color }];
  });
}

/** Where the names have no room: what failed or runs, by name, and how many stages passed. */
function stagesByCount(r: MrRow): Seg[] {
  const all = Object.entries(r.cells).filter(([, c]) => c.text);
  const out: Seg[] = all.filter(([, c]) => c.text[0] === '✗' || c.text[0] === '◐').slice(0, 2).map(([name, c]) => ({ text: c.text[0] + ' ' + name + '  ', color: c.color }));
  const passed = all.filter(([, c]) => c.text[0] === '✓').length;
  if (passed) out.push({ text: '✓ ' + passed + '/' + all.length, color: passed === all.length ? CORD.lime : INK.mut });
  return out;
}

const widthOf = (segs: Seg[]): number => segs.reduce((n, c) => n + visibleWidth(c.text), 0);
/** `segs` filled with spaces up to `w`, so that the column after them lines up. */
const column = (segs: Seg[], w: number): Seg[] => [...segs, { text: ' '.repeat(Math.max(0, w - widthOf(segs))), color: INK.mut }];

/** It asks nothing of the user while its checks run or a reviewer has it: said on its line when there is room, never on a second one. */
const calm = (r: MrRow): boolean => r.say.color === INK.mut || r.say.color === CORD.sky;

/**
 * A project's merge requests as a table: number, title, what it needs, its stages, its age. The drafts, which come last,
 * stand under their own label and in grey, a red stage included: colour is for what asks something.
 */
function mrTable(mrs: MrRow[], w: number): Row[] {
  if (!mrs.length) return [];
  // under the label, "draft" alone would say it twice
  const said = mrs.map((r) => (r.draft && r.say.text === 'draft' ? '' : r.say.text.split(',')[0]));
  const sayW = Math.max(0, ...said.map((t) => visibleWidth(t)));
  const ageW = Math.max(0, ...mrs.map((r) => r.age.length));
  const room = (stW: number, say: number) => w - 2 - 8 - (say ? say + 2 : 0) - (stW ? stW + 2 : 0) - ageW - 2;
  const widest = (f: (r: MrRow) => Seg[]) => Math.max(0, ...mrs.map((r) => widthOf(f(r))));
  const stages = room(widest(stagesByName), sayW) >= TITLE ? stagesByName : stagesByCount;
  const stW = widest(stages);
  const beside = room(stW, sayW) >= TITLE - 6;
  const rows = mrs.map((r, i): Row => {
    const shade = (c: Seg): Seg => (r.draft ? { ...c, color: INK.dim } : c);
    const say = shade({ text: said[i], color: r.say.color });
    return {
      key: r.key, indent: 10,
      segs: [{ text: '', color: INK.mut, w: 2 }, shade({ text: '!' + r.iid, color: INK.mut, w: 8 }), { text: title(r.title), color: r.draft ? INK.mut : INK.ink }],
      right: [
        ...(beside ? [...column([say], sayW), { text: '  ', color: INK.mut }] : []),
        ...column(stages(r).map(shade), stW),
        { text: '  ' + ' '.repeat(ageW - r.age.length) + r.age, color: INK.dim },
      ],
      ...(!beside && said[i] && !calm(r) ? { tall: [say] } : {}),
    };
  });
  const first = mrs.findIndex((r) => r.draft);
  if (first >= 0) rows.splice(first, 0, { key: null, segs: [{ text: '', color: INK.dim, w: 10 }, { text: 'drafts', color: INK.dim }] });
  return rows;
}

/** One block per project: its name, what master is doing, its merge requests, its train. */
function listRows(m: ShipModel, w: number): Row[] {
  const out: Row[] = [];
  for (const p of m.groups) {
    const rail = m.rails.find((r) => sameProject(r.project, p));
    const mrs = m.mrs.filter((r) => sameProject(r.project, p));
    const rows: Row[] = [];
    if (rail) {
      const [staging, production] = rail.tracks;
      const said = (t: Track): Seg[] => [{ text: t.name, color: INK.ink, w: 12 }, { text: t.state.text, color: quiet(t.state.color) }];
      // both at a glance: following a release is reading these two lines
      rows.push(staging && production
        // the second line has no column widths: its space is said in the state
        ? { key: 'rail:' + rail.project, indent: 2, segs: [{ text: '', color: INK.mut, w: 2 }, ...said(staging)], tall: [{ text: 'production', color: INK.ink }, { text: '  ' + production.state.text, color: quiet(production.state.color) }] }
        : { key: 'rail:' + rail.project, segs: [{ text: '', color: INK.mut, w: 2 }, { text: 'master', color: INK.ink, w: 8 }], right: [{ text: rail.say, color: quiet(rail.color) }] });
    }
    for (const o of m.others) if (sameProject(o.project, p)) rows.push({ key: o.key, segs: [{ text: '', color: INK.mut, w: 2 }, { text: 'master', color: INK.ink, w: 8 }], right: [{ text: o.text, color: quiet(o.color) }] });
    rows.push(...mrTable(mrs, w));
    for (const t of m.trains) {
      if (!sameProject(t.project, p) || !m.items['train:' + t.project]) continue;
      rows.push({
        key: 'train:' + t.project, segs: [{ text: '', color: INK.mut, w: 2 }, { text: 'train', color: INK.ink }],
        right: [t.jam ? { text: 'jammed', color: CORD.red } : { text: t.cars.length + (t.cars.length === 1 ? ' car' : ' cars'), color: INK.mut }],
      });
    }
    if (!rows.length) continue;
    const name = shortName(p);
    if (out.length) out.push(row());
    out.push(heading(name, w));
    out.push(...rows);
  }
  if (!m.mrs.length) out.push(...(out.length ? [row()] : []), row(m.unread ? 'merge requests not read yet' : 'no open merge request', INK.dim));
  const red = m.grids.flatMap((g) => g.rows).filter((x) => x.note.includes('red now')).length;
  const loose: Row[] = [];
  if (m.items.reviews) loose.push({ key: 'reviews', segs: [{ text: 'Reviews asked of you', color: INK.ink }], right: [{ text: m.people.length ? String(m.people.length) : m.unlisted ? m.unlisted + ' not listed' : 'none from people', color: INK.mut }] });
  if (m.items.grid) loose.push({ key: 'grid', segs: [{ text: 'Jobs on master', color: INK.ink }], right: [red ? { text: red + ' red now', color: CORD.red } : { text: 'green', color: INK.mut }] });
  if (loose.length) out.push(row(), ...loose);
  return out;
}

interface Pane { title: string; sub: Cell; rows: Row[] }

/** The stages of a pipeline side by side, on as many lines as they need. */
function stepRows(label: string, steps: Cell[], w: number): Row[] {
  const lead = 2 + Math.min(12, Math.max(8, label.length + 2));
  const rows: Seg[][] = [[]];
  let used = lead;
  for (const c of steps) {
    const size = visibleWidth(c.text) + 3;
    if (used + size > w && rows[rows.length - 1].length) { rows.push([]); used = lead; }
    rows[rows.length - 1].push({ ...c, w: size });
    used += size;
  }
  return rows.map((segs, i): Row => ({ key: null, segs: [{ text: '', color: INK.mut, w: 2 }, { text: i ? '' : label, color: INK.dim, w: lead - 2 }, ...segs] }));
}

function railPane(r: Rail, train: Train | undefined, w: number): Pane {
  const rows: Row[] = [];
  const idW = Math.max(4, ...r.lines.map((l) => (l.kind === 'commit' ? l.id.length : 0))) + 2;
  for (const l of r.lines) {
    const pad: Seg = { text: '', color: INK.mut, w: 2 };
    if (l.track) {
      if (rows.length) rows.push(row());
      const name = l.track.name === 'staging' ? 'Staging' : 'Production';
      rows.push({ key: l.key, bold: true, segs: [{ text: name, color: INK.ink, w: 12 }, { text: l.track.at, color: INK.mut }], right: [{ text: l.track.state.text, color: l.track.state.color }] });
    } else if (l.steps) rows.push(...stepRows(l.id, l.steps, w));
    else if (l.kind === 'label') rows.push({ key: null, segs: [pad, { text: l.title, color: INK.dim }] });
    else {
      const color = l.kind === 'gate' ? CORD.sun : l.status === 'failed' && l.kind === 'job' ? CORD.red : INK.ink;
      const glyph: Seg = { text: glyphOf(l.status), w: 3, color: l.status === 'success' ? INK.mut : colorOf(l.status) };
      rows.push({ key: l.key, segs: [pad, glyph, ...(l.id ? [{ text: l.id, color: INK.mut, w: idW }] : []), { text: l.kind === 'commit' ? title(l.title) : l.title, color }], right: l.markText ? [{ text: 'on ' + l.markText.replace(/^staging, prod /, 'staging and production '), color: CORD.sky }] : [{ text: l.age, color: INK.dim }] });
    }
  }
  if (r.foot.length) rows.push(row());
  rows.push(...r.foot.map((f) => row(f, INK.dim)));
  if (train && !train.cars.length) rows.push(row('merge train empty' + (train.idle ? ', ' + train.idle : ''), INK.dim));
  return { title: shortName(r.project), sub: { text: r.say, color: quiet(r.color) }, rows };
}

function trainPane(t: Train): Pane {
  const rows: Row[] = [];
  if (t.jam) rows.push({ key: t.jam.key, segs: [{ text: t.jam.text, color: CORD.red }] });
  t.cars.forEach((c, i) => rows.push({
    key: c.key, segs: [{ text: String(i + 1), color: INK.mut, w: 3 }, { text: '!' + c.iid, color: INK.mut, w: 8 }, { text: title(c.title), color: INK.ink }], right: [{ text: c.lands, color: INK.mut }],
    indent: 11, tall: [{ text: (c.warn ? c.warn.replace(/^\S /, '') : c.owner) + (c.behind ? ', ' + c.behind + ' behind it' : ''), color: c.warn ? CORD.red : INK.dim }],
  }));
  if (t.ready) rows.push(row(t.ready, INK.dim));
  return { title: shortName(t.project) + ' merge train', sub: { text: t.cars.length + (t.cars.length === 1 ? ' car' : ' cars'), color: INK.mut }, rows };
}

function reviewsPane(m: ShipModel): Pane {
  const idW = Math.max(4, ...m.people.map((r) => r.iid.length)) + 2;
  const rows: Row[] = m.people.map((r) => ({ key: r.key, segs: [{ text: r.iid, color: INK.mut, w: idW }, { text: title(r.title), color: INK.ink }], right: [{ text: r.author, color: INK.mut }] }));
  const more: Row[] = [];
  if (m.bots.length) more.push({ key: 'bots', segs: [{ text: m.bots.length + ' from bots', color: INK.mut }] });
  if (m.unlisted) more.push({ key: 'more', segs: [{ text: m.unlisted + ' more not listed here', color: INK.mut }] });
  if (m.todos) more.push({ key: 'todos', segs: [{ text: m.todos + (m.todos === 1 ? ' other todo' : ' other todos'), color: INK.mut }] });
  // without the full list, none from people among the few listed says nothing about the others
  const sub = m.people.length || (m.allReviews && !m.unlisted) ? m.people.length + ' from people' : m.unlisted ? m.unlisted + ' not listed' : m.unread ? 'not read yet' : 'nothing';
  return { title: 'Reviews asked of you', sub: { text: sub, color: INK.mut }, rows: [...rows, ...more] };
}

/** The jobs with something to say, per project: red at least once, or slower. */
function gridPane(m: ShipModel, w: number): Pane {
  const rows: Row[] = [];
  for (const g of m.grids) {
    const loud = loudJobs(g);
    const n = Math.max(1, Math.min(g.n, 12, Math.floor((w - 60) / 2)));
    const nameW = Math.min(34, Math.max(20, w - n * 2 - 40));
    if (rows.length) rows.push(row());
    rows.push({ key: 'grid:' + g.project, segs: [{ text: shortName(g.project), color: INK.ink }], right: [{ text: 'last ' + n + (n === 1 ? ' pipeline' : ' pipelines') + ', newest first', color: INK.dim }] });
    for (const r of loud.slice(0, LOUD)) {
      rows.push({
        key: m.items[runKey(g, r)] ? runKey(g, r) : null,
        segs: [{ text: fitJob(r.name, nameW - 1), color: INK.mut, w: nameW }, ...[...r.cells].reverse().slice(0, n).map((c): Seg => ({ text: glyphOf(c), w: 2, color: c === 'failed' ? CORD.red : INK.dim })), { text: '', color: INK.dim, w: 1 }, { text: r.note, color: r.note.includes('red now') ? CORD.red : INK.mut }],
        right: [{ text: r.median !== null ? fmtDuration(Math.round(r.median)) : '', color: INK.dim }],
      });
    }
    const calm = g.rows.length - loud.length;
    rows.push(row([loud.length > LOUD ? (loud.length - LOUD) + ' more like these' : '', calm ? (loud.length ? 'the other ' + calm : 'all ' + calm + ' jobs') + ' green and on time' : ''].filter(Boolean).join(', '), INK.dim));
  }
  return { title: 'Jobs on master', sub: { text: 'what failed or got slower', color: INK.mut }, rows };
}

function paneOf(m: ShipModel, head: string, w: number): Pane | null {
  const project = m.items[head]?.project ?? '';
  const train = m.trains.find((t) => t.project === project);
  if (head.startsWith('rail:')) return railPane(m.rails.find((r) => r.project === project)!, train, w);
  if (head.startsWith('train:')) return trainPane(train!);
  if (head === 'reviews') return reviewsPane(m);
  if (head === 'grid') return gridPane(m, w);
  const o = m.others.find((x) => x.key === head);
  return o ? { title: shortName(o.project), sub: { text: o.text, color: quiet(o.color) }, rows: [] } : null;
}

const headOf = (m: ShipModel, sel: string | null): Head | null => m.heads.find((h) => h.key === sel || h.kids.includes(sel ?? '')) ?? null;

/** The selection that exists: the one held, else whatever now stands where it stood. */
function settle(m: ShipModel, s: ShipState): ShipState {
  if (!m.order.length) return { ...s, sel: null, at: 0 };
  const i = s.sel ? m.order.indexOf(s.sel) : -1;
  const at = i >= 0 ? i : Math.max(0, Math.min(s.sel ? s.at : m.order.indexOf(m.mrs[0]?.key ?? ''), m.order.length - 1));
  const sel = m.order[at];
  return s.sel === sel && s.at === at ? s : { ...s, sel, at };
}

function hintsFor(m: ShipModel, s: ShipState): Array<[string, string]> {
  const it = s.sel ? m.items[s.sel] : null;
  if (!it) return [];
  const head = headOf(m, s.sel);
  const inside = head !== null && head.key !== s.sel;
  const out: Array<[string, string]> = [['↑↓', 'move']];
  if (inside) out.push(['←', 'back']);
  if (!inside && head?.kids.length) out.push(['→', 'go in']);
  else if (it.open) out.push(['→', 'jobs and log']);
  else if (s.sel === 'bots') out.push(['→', 'the bot reviews']);
  if (it.copy) out.push(['y', 'copy play command']);
  if (it.retry) out.push(['r', 'retry']);
  if (it.url) out.push(['o', 'open in GitLab']);
  if (it.owner) out.push(['m', 'line ' + it.owner.number]);
  if (it.mr?.red) out.push(['s', 'send to its session']);
  return out;
}

function draw(m: ShipModel, s0: ShipState, w: number, h: number): Drawn<ShipState> {
  const cv = new Canvas(w, h);
  if (m.off) {
    cv.text(3, 2, 'GitLab is off', INK.ink, { bold: true });
    cv.text(3, 4, 'Turn it on in the settings (gitlab.enabled), on Desk. It reads through glab.', INK.mut, { max: w - 6 });
    return { cv, state: { ...s0, open: null }, hits: [], hints: [] };
  }
  // the table of merge requests takes what a wide window leaves beside the pipeline
  const parts = split(w, Math.min(112, w - 140));
  const { two, list, detail } = parts;
  const dt = s0.open ? m.details[s0.open.id] : undefined;
  // an opened pipeline takes the window: its jobs, and its log beside or under them
  if (dt) {
    const r = drawDetail(dt, s0.open!, w, h, { auto: s0.auto, log: m.log });
    return { cv: r.cv, state: { ...s0, open: r.state }, hits: r.hits, hints: detailHints(dt, r.state, s0.auto) };
  }
  // what was open is gone (merged, off the train): back to the list
  const s = settle(m, s0.open && !dt ? { ...s0, open: null } : s0);
  const head = headOf(m, s.sel);
  const inside = head !== null && head.key !== s.sel;
  const bands = m.bands.slice(0, m.bands.length > 2 ? 1 : 2);
  if (m.bands.length > 2) bands.push({ text: 'and ' + (m.bands.length - 1) + ' more warnings', color: CORD.sun });
  const hits: Hit[] = [];
  const beside = (d: Detail, y: number): void => {
    const r = drawDetail(d, openDetail(d.id), detail.w + 3, h - y, { auto: s.auto, log: m.log, aside: true });
    cv.blit(detail.x - 2, y, r.cv);
    for (const x of r.hits) hits.push({ ...x, x: x.x + detail.x - 2, y: x.y + y });
  };
  if (two || !inside) {
    // the warnings stand under the list, on its side
    const low = bands.length ? bands.length + 1 : 0;
    bands.forEach((b, i) => cv.text(list.x, h - bands.length + i, '! ' + b.text, b.text.startsWith('GitLab') ? b.color : INK.dim, { max: list.w }));
    hits.push(...drawRows(cv, listRows(m, list.w), { ...list, y: 0, h: h - low }, head?.key ?? null, !inside));
  }
  if (head && (two || inside)) {
    const own = m.items[head.key]?.open;
    const whole = own ? m.details[own] : undefined;
    if (whole?.mr) beside(whole, 0);
    else {
      const pane = paneOf(m, head.key, detail.w);
      if (pane) {
        cv.text(cv.text(detail.x, 0, fitTitle(pane.title, detail.w), INK.ink, { bold: true, max: detail.w }) + 2, 0, pane.sub.text, pane.sub.color, { max: Math.max(0, detail.w - visibleWidth(pane.title) - 2) });
        // the pipeline of the branch goes under what it releases, in what is left
        const used = pane.rows.length + 1;
        // a release says itself in two blocks; only a branch without one needs its pipeline under it
        const room = two && whole && !m.rails.some((r) => r.tracks.length && sameProject(r.project, m.items[head.key].project ?? '')) && h - used - 1 >= 8;
        hits.push(...drawRows(cv, pane.rows, { ...detail, y: 1, h: room ? used - 1 : h - 1 }, inside ? s.sel : null, true));
        // what the release already says above is not said again
        if (room) beside({ ...whole!, notes: [], side: '' }, used + 1);
      }
    }
  }
  divide(cv, parts, 0, h);
  return { cv, state: s, hits, hints: hintsFor(m, s) };
}

/* ---------- keys ---------- */

const enterDetail = (s: ShipState, id: string, job?: string): ShipState => ({ ...s, open: { ...openDetail(id), job: job ?? null } });

/** The item under the cursor. */
const itemOf = (m: ShipModel, s: ShipState): Item | null => (s.sel ? m.items[s.sel] ?? null : null);

const botPick = (m: ShipModel): Act => ({
  t: 'pick', title: 'Review requests from bots',
  options: m.bots.map((b) => ({ label: b.iid + ' ' + b.title, note: b.author, act: urlAct('open', m.items[b.key].url, b.iid) })),
});

/** → on the selection. */
/** Who reviews it, and what else its line has no room for, beside the title of its pipeline. */
function withReview(all: Record<string, Detail>, mrs: MrRow[]): Record<string, Detail> {
  const out = { ...all };
  for (const r of mrs) {
    const more = r.marks.filter((k) => /^quiet |dropped/.test(k.text)).map((k) => k.text.replace(/^✗ /, ''));
    if (out[r.key]) out[r.key] = { ...out[r.key], side: [out[r.key].side, r.review.text === 'none' ? 'no reviewer yet' : r.review.text, ...more].filter(Boolean).join(', ') };
  }
  return out;
}

/** What the page shows in full: what is opened, else the merge request the list stands on. Its running tests are counted and its log is read. */
export function shown(m: ShipModel, s: ShipState): DetailState | null {
  if (s.open) return s.open;
  const own = s.sel ? m.items[s.sel]?.open : null;
  return own && m.details[own]?.mr ? openDetail(own) : null;
}

function goIn(m: ShipModel, s: ShipState): Step<ShipState> {
  const it = itemOf(m, s);
  if (!it) return { state: s };
  if (s.sel === 'bots') return { state: s, act: botPick(m) };
  const head = m.heads.find((h) => h.key === s.sel);
  if (head?.kids.length) return { state: settle(m, { ...s, sel: head.kids[0] }) };
  if (it.open && m.details[it.open]) return { state: enterDetail(s, it.open, it.job) };
  return { state: s, act: flash(it.url ? 'nothing to open here: o opens it in GitLab' : 'nothing to open here') };
}

/** A project's line in the job history, else the whole history. */
const gridKey = (m: ShipModel, project: string | null): string => {
  const g = project ? m.grids.find((x) => sameProject(x.project, project)) : undefined;
  return g ? 'grid:' + g.project : 'grid';
};

/** v: straight to the log of the job that matters. */
function readLog(m: ShipModel, s: ShipState, it: Item | null): Step<ShipState> {
  const dt = it?.open ? m.details[it.open] : null;
  if (!dt) return { state: s, act: flash('no log here: pick a merge request, a pipeline or a car') };
  const start = enterDetail(s, dt.id, it!.job).open!;
  const r = toggleLog(dt, start, s.auto);
  return { state: { ...s, open: r.state }, act: r.act };
}

const copyAct = (it: Item): Act => (it.copy ? { t: 'do', action: { t: 'copy', text: it.copy.text, label: it.copy.label } } : urlAct('copy-url', it.url, it.label));

/** The car to land on: this merge request's when it rides, else the first of the project's train. */
function carKey(m: ShipModel, project: string | null, iid: number | null): string | null {
  const t = m.trains.find((x) => project && sameProject(x.project, project));
  return t?.cars.find((c) => c.iid === iid)?.key ?? t?.cars[0]?.key ?? t?.jam?.key ?? null;
}

const trainAct = (m: ShipModel, project: string | null, mr: MrInfo | null): Act => {
  if (!project || !carKey(m, project, null)) return flash('no car on ' + (project ? 'the ' + shortName(project) + ' train' : 'a train here'));
  return { t: 'go', view: 'ship', open: 'train:' + project + (mr ? '!' + mr.iid : '') };
};

const pinFor = (m: ShipModel, project: string | null): Act => (project ? pinAct(project, m.pinned.includes(project.toLowerCase()), m.pinnable.includes(project.toLowerCase())) : flash('pick a line of a project to pin it'));

const CI: Record<string, 'brief' | 'comments' | 'classifier' | 'merge'> = { s: 'brief', C: 'comments', c: 'classifier', M: 'merge' };

/** The keys a merge request answers to, on its row and once opened. */
function mrKey(mr: MrInfo | null, ch: string, writes: boolean): Act | null {
  if (!'sCcMzZRt'.includes(ch) || !ch) return null;
  if (!mr) return flash(ch + ': on a merge request');
  if (CI[ch]) return { t: 'do', action: { t: 'ci', id: mr.id, kind: CI[ch] } };
  if (ch === 'z') return { t: 'do', action: { t: 'snooze', id: mr.id, mode: 'time' } };
  if (ch === 'Z') return mr.snoozed ? flash('already snoozed: z unsnoozes it') : { t: 'do', action: { t: 'snooze', id: mr.id, mode: 'change' } };
  return writeAct(ch === 'R' ? 'write:reviewer' : 'write:resolve', mr, writes);
}

function openKey(m: ShipModel, s: ShipState, k: Key): Step<ShipState> | null {
  const open = s.open!;
  const dt = m.details[open.id];
  if (!dt) return { state: { ...s, open: null } };
  const ch = k.t === 'char' ? k.ch : '';
  if ((ch === 'n' || ch === 'N') && dt.mr && !open.log?.focus) {
    const i = m.mrs.findIndex((r) => r.key === dt.id);
    const next = m.mrs[(i + (ch === 'n' ? 1 : m.mrs.length - 1)) % m.mrs.length];
    return next ? { state: enterDetail(settle(m, { ...s, sel: next.key }), next.key) } : { state: s };
  }
  if (ch === 'P') return { state: s, act: pinFor(m, dt.project) };
  if (ch === 'w') return { state: s, act: trainAct(m, dt.project, dt.mr) };
  if (ch === 'H') return { state: s, act: { t: 'go', view: 'ship', open: 'grid:' + dt.project } };
  const act = mrKey(dt.mr, ch, m.writes);
  if (act) return { state: s, act };
  const r = detailKey(dt, open, k, { auto: s.auto, writes: m.writes, log: m.log });
  if (!r) return null;
  return { state: { ...s, open: r.close ? null : r.state, auto: r.auto ?? s.auto }, act: r.act };
}

function key(m: ShipModel, s0: ShipState, k: Key): Step<ShipState> | null {
  if (m.off) return null;
  if (s0.open) return openKey(m, s0, k);
  const s = settle(m, s0);
  const it = itemOf(m, s);
  const head = headOf(m, s.sel);
  const inside = head !== null && head.key !== s.sel;
  // the arrows stay on their side: the list, or what the selected row holds
  const near = inside ? head.kids : m.heads.map((x) => x.key);
  const move = (d: number): Step<ShipState> => ({ state: settle(m, { ...s, sel: near[Math.max(0, Math.min(near.length - 1, near.indexOf(s.sel ?? '') + d))] ?? null }) });
  const back = (): Step<ShipState> | null => (inside ? { state: settle(m, { ...s, sel: head.key }) } : null);
  switch (k.t) {
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return move(-10);
    case 'pgdn': return move(10);
    case 'left': case 'esc': return back();
    case 'home': return move(-near.length);
    case 'end': return move(near.length);
    case 'mouse': return k.kind === 'wheel-up' ? move(-1) : k.kind === 'wheel-down' ? move(1) : null;
    case 'right': return goIn(m, s);
    // enter goes deeper like →; where nothing is deeper it opens the page in GitLab
    case 'enter': return !it ? null : head?.key === s.sel && head.kids.length || it.open || s.sel === 'bots' ? goIn(m, s) : { state: s, act: urlAct('open', it.url, it.label) };
  }
  if (k.t !== 'char') return null;
  switch (k.ch) {
    case 'j': return move(1);
    case 'k': return move(-1);
    case 'l': return goIn(m, s);
    case 'o': return it ? { state: s, act: urlAct('open', it.url, it.label) } : null;
    case 'y': return it ? { state: s, act: copyAct(it) } : null;
    case 'v': return readLog(m, s, it);
    case 'V': return { state: { ...s, auto: !s.auto }, act: flash('the log ' + (s.auto ? 'no longer opens by itself (v opens it)' : 'opens by itself again')) };
    case 'r': return { state: s, act: retryAct(it?.retry, m.writes) };
    case 'm': return { state: s, act: jumpAct(it?.owner ?? null, it?.label ?? 'it') };
    case 'P': return { state: s, act: pinFor(m, it?.project ?? null) };
    case 'w': return { state: s, act: trainAct(m, it?.project ?? null, it?.mr ?? null) };
    case 'h': return back();
    case 'H': return { state: m.items.grid ? settle(m, { ...s, sel: gridKey(m, it?.project ?? null) }) : s };
  }
  const act = mrKey(it?.mr ?? null, k.ch, m.writes);
  return act ? { state: s, act } : null;
}

function click(m: ShipModel, s0: ShipState, id: string): Step<ShipState> | null {
  if (s0.open) {
    const dt = m.details[s0.open.id];
    if (!dt) return null;
    const ls = lines(dt, s0.open);
    const cur = cursorOf(ls, s0.open);
    if (id === 'log') return s0.open.log?.focus ? null : openKey(m, s0, { t: 'char', ch: 'v' });
    if (!ls.some((l) => l.key === id)) return null;
    if (cur?.key === id) return openKey(m, s0, { t: 'right' });
    return { state: { ...s0, open: { ...s0.open, job: id, log: null } } };
  }
  if (!m.items[id]) {
    // a job of the pipeline shown beside the list: go in, on it
    const head = headOf(m, s0.sel);
    const own = head && m.items[head.key]?.open;
    return own && m.details[own] ? { state: enterDetail(settle(m, s0), own, id === 'log' ? undefined : id) } : null;
  }
  if (s0.sel === id) return goIn(m, settle(m, s0));
  return { state: settle(m, { ...s0, sel: id }) };
}

/** An id from another view, from space or from a command of this one. */
function open(m: ShipModel, s: ShipState, id: string): ShipState {
  const at = id.indexOf(':');
  const kind = id.slice(0, at);
  const rest = id.slice(at + 1);
  const select = (key: string | null | undefined): ShipState => (key && m.items[key] ? settle(m, { ...s, open: null, sel: key }) : s);
  if (/^(rail|rev):/.test(id) && m.items[id]) return settle(m, { ...s, open: null, sel: id });
  if (id === 'log:auto') return { ...s, auto: !s.auto };
  if (kind === 'log') {
    const dt = s.open ? m.details[s.open.id] : null;
    if (dt) return { ...s, open: toggleLog(dt, s.open!, s.auto).state };
    return readLog(m, s, m.items[rest] ?? null).state;
  }
  if (kind === 'search') {
    const dt = s.open ? m.details[s.open.id] : null;
    return dt ? { ...s, open: searchLog(dt, s.open!, rest, m.log) } : s;
  }
  if (kind === 'grid') return select(gridKey(m, rest));
  if (kind === 'train') {
    const [project, iid] = rest.split('!');
    return select(carKey(m, project, iid ? Number(iid) : null));
  }
  // a bot's request has no row of its own: it is folded into the bots line
  if (kind === 'todo') return select(m.bots.some((b) => b.key === 'rev:' + rest) ? 'bots' : 'rev:' + rest);
  if (kind === 'manual' || kind === 'project') {
    const rail = m.rails.find((r) => sameProject(r.project, rest));
    return select(rail ? 'rail:' + rail.project : 'm:' + rest);
  }
  // the link ledger writes its keys in lower case
  const found = Object.keys(m.details).find((x) => x.toLowerCase() === id.toLowerCase());
  if (!found) return s;
  // the line it was opened from, so ← lands there
  const dt = m.details[found];
  const row = found.startsWith('car:') ? 't:' + found.slice(4) : dt.mr ? found : m.rails.some((r) => r.project === dt.project) ? 'rail:' + dt.project : 'm:' + dt.project;
  return enterDetail(m.items[row] ? settle(m, { ...s, sel: row }) : s, found);
}

/* ---------- commands ---------- */

function commands(m: ShipModel, s0: ShipState): Command[] {
  if (m.off) return [];
  const dt = s0.open ? m.details[s0.open.id] : null;
  const s = s0.open ? s0 : settle(m, s0);
  const it = dt ? null : itemOf(m, s);
  const cur = dt ? cursorOf(lines(dt, s0.open!), s0.open!) : null;
  const job = cur?.job ?? null;
  const mr = dt ? dt.mr : it?.mr ?? null;
  const owner = dt ? dt.owner : it?.owner ?? null;
  const project = dt ? dt.project : it?.project ?? null;
  const label = dt ? dt.label : it?.label ?? 'this line';
  const url = dt ? (job ? job.url : dt.url) : it?.url ?? null;
  const what = job ? 'job ' + job.name : label;
  const copy = dt ? job?.copy : it?.copy;
  const grid = m.grids.find((g) => project && sameProject(g.project, project))?.project ?? m.grids[0]?.project;
  const find: Command[] = [
    ...m.mrs.map((r): Command => ({ cmd: 'open', label: '!' + r.iid + ' ' + r.title, quiet: true, words: 'merge request mr pipeline ' + shortName(r.project), act: { t: 'go', view: 'ship', open: r.key } })),
    ...m.people.map((r): Command => ({ cmd: 'open', label: r.iid + ' ' + r.title, quiet: true, words: 'review relecture ' + r.author, act: { t: 'go', view: 'ship', open: r.key } })),
    ...m.rails.map((r): Command => ({ cmd: 'open', label: 'Release of ' + shortName(r.project) + ': ' + r.say, quiet: true, words: 'deploy staging production livraison mise en prod', act: { t: 'go', view: 'ship', open: 'rail:' + r.project } })),
  ];
  // these act on the line under the cursor: the shell offers them on Ship only
  const picked: Command[] = [
    { cmd: 'focus', label: owner ? 'Go to the tab of line ' + owner.number : 'Open ' + what + ' (no session owns it)', ...(owner ? { key: String(owner.number) } : {}), act: owner ? { t: 'do', action: { t: 'focus', id: owner.id } } : urlAct('open', url, what) },
    ...(mr ? mrCommands(mr, m.writes) : []),
    { cmd: 'open', label: 'Open ' + what + ' in GitLab', key: 'o', act: urlAct('open', url, what) },
    { cmd: 'copy-url', label: copy ? 'Copy ' + copy.label : 'Copy the link of ' + what, key: 'y', act: copy ? { t: 'do', action: { t: 'copy', text: copy.text, label: copy.label } } : urlAct('copy-url', url, what) },
    { cmd: 'log', label: 'Read the job log', key: 'v', act: (dt ? toggleLog(dt, s0.open!, s.auto) : readLog(m, s, it)).act ?? { t: 'go', view: 'ship', open: 'log:' + (s.sel ?? '') } },
    { cmd: 'jump', label: owner ? 'Jump to line ' + owner.number + ' on Board' : 'Jump to the owning line', key: 'm', act: jumpAct(owner, label) },
    { cmd: 'retry-job', label: 'Retry the failed job (asks first)' + (m.writes ? '' : ' (gitlab.writeActions off)'), key: 'r', act: retryAct(dt ? job?.retry : it?.retry, m.writes) },
    { cmd: 'pin-project', label: project ? (m.pinned.includes(project.toLowerCase()) ? 'Unpin ' : 'Pin ') + shortName(project) : 'Pin or unpin a project', key: 'P', act: pinFor(m, project) },
  ];
  return [
    ...find,
    ...picked.map((c): Command => ({ ...c, onSelection: true })),
    { cmd: 'log:auto', label: 'Open the log by itself: ' + (s.auto ? 'on, turn off' : 'off, turn on'), key: 'V', act: { t: 'go', view: 'ship', open: 'log:auto' } },
    { cmd: 'job-grid', label: 'Job history of the default branch', key: 'H', act: grid ? { t: 'go', view: 'ship', open: 'grid:' + grid } : flash('no default-branch pipeline read yet') },
    { cmd: 'train', label: project ? 'Merge train of ' + shortName(project) : 'Merge train', key: 'w', act: trainAct(m, project, mr) },
  ];
}

export const ship: View<ShipModel, ShipState> = {
  id: 'ship',
  title: 'Ship',
  init: () => ({ sel: null, at: 0, off: 0, open: null, auto: true }),
  model,
  draw,
  key,
  click,
  open,
  commands,
};
