/**
 * CI health (Insights tab): per project, the default branch's pass rate and median pipeline time per day, and the flakiest jobs
 * (failed then green again in the same pipeline). Pipelines are merged by id from four caches already on disk, richest first:
 * insights/ci.json (our own hourly paginated read), the watcher's beyond.json pipelines, the release watcher's runs (real CI
 * seconds) and, for the flaky table, beyond.json's job history. The reader never throws and never reaches GitLab; refreshCi is
 * the only part that reads, GET only, through the injected glab.
 */
import { statSync } from 'node:fs';
import { groupName } from '../dash/jobgrid.ts';
import { clipW, padW, strWidth, truncateVisible } from '../dash/text.ts';
import { beyondFile, readBeyond } from '../gitlab/lot3-cache.ts';
import { glabRest } from '../gitlab/glab.ts';
import { ciStatus, isBranchHealthPipeline, type JobRun } from '../gitlab/parse.ts';
import { readReleaseState, releaseFile, type MasterRun } from '../gitlab/release-watch.ts';
import { dayKey, dayStart, fmtSpan, hbar, heading, lastDays, median, notEnough, spark } from './charts.ts';
import { insightsFile, readCache, writeCache } from './store.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

const PASS = new Set(['success', 'manual']); // a master pipeline waiting on its release gate has passed CI
const FAIL = new Set(['failed']);
const TERMINAL = new Set(['success', 'manual', 'failed', 'canceled', 'skipped']);

/** One default-branch pipeline, merged from every source. secs: the CI time; wall: it is wall time (created to last update), not CI time. */
export interface CiPipe { id: number; status: string; createdAt: number; secs: number | null; wall: boolean }
export interface CiDay { day: number; passed: number; failed: number; medianSecs: number | null }
export interface FlakyRow { name: string; retried: number; failed: number; total: number }
/** A job's median time over its green runs; only jobs that ran `MIN_RUNS` times. */
export interface SlowJob { name: string; secs: number; runs: number }
/** Below this many items a median says nothing. */
export const MIN_RUNS = 3;
export interface CiProject {
  project: string;
  perDay: CiDay[];
  passed: number;
  failed: number;
  medianSecs: number | null;
  latestSecs: number | null;
  /** Pipelines that have a duration: what the median is over. */
  timed: number;
  /** The slowest jobs, slowest first. */
  slow: SlowJob[];
  /** Days with at least one counted pipeline. */
  recordedDays: number;
  /** Some durations are wall time. */
  wall: boolean;
  flaky: FlakyRow[];
  /** How many job runs the flaky table looked at, and the oldest one's time (null = none). */
  jobRuns: number;
  jobSince: number | null;
}
export interface CiData { daysRecorded: number; days: number[]; projects: CiProject[]; wall: boolean }

/* ---------- our own cache (insights/ci.json) ---------- */

interface CachedPipe { id: number; status: string; createdAt: number; finishedAt: number | null; source?: string }
interface CiCacheProject {
  fetchedAt: number;
  ref: string;
  /** The oldest instant the pipelines are complete from (a wider period than this asks for a full read). */
  since?: number;
  pipelines: CachedPipe[];
}
type CiCache = { v: 1 } & Record<string, any>;

/** The longest period the tab offers: the cache keeps that much so flipping 7d -> 30d does not lose what was paid for. */
const KEEP_DAYS = 30;
/** A project read less than this long ago is not read again (refresh.ts's hourly TTL is the normal gate; this guards a forced refresh). */
export const FRESH_MS = 10 * 60_000;
/** An incremental read starts this far before the last one, to catch pipelines that were still running. */
const OVERLAP_MS = 2 * 3600_000;
const PER_PAGE = 100;

const cachedOf = (c: CiCache | null, project: string): CiCacheProject | null => {
  const e = c && c.v === 1 ? c[project] : null;
  return e && typeof e === 'object' && Array.isArray(e.pipelines) ? (e as CiCacheProject) : null;
};

/* ---------- pure aggregation ---------- */

export interface CiSources {
  cache: CachedPipe[];
  beyond: Array<{ id: number; status: string; createdAt: number | null; source?: string }>;
  runs: MasterRun[];
  jobHistory: { runs: JobRun[]; other?: JobRun[] } | null;
}

/** Merges the sources by id (first source wins, but a finished status beats an unfinished one); the CI seconds come from the release runs when known. */
export function mergePipes(s: CiSources): CiPipe[] {
  const by = new Map<number, { status: string; createdAt: number; secs: number | null; wallSecs: number | null }>();
  const take = (id: number, status: string, createdAt: number | null, secs: number | null, wallSecs: number | null) => {
    const cur = by.get(id);
    if (!cur) {
      if (createdAt !== null) by.set(id, { status, createdAt, secs, wallSecs });
      return;
    }
    if (!TERMINAL.has(cur.status) && TERMINAL.has(status)) cur.status = status;
    if (cur.secs === null && secs !== null) cur.secs = secs;
    if (cur.wallSecs === null && wallSecs !== null) cur.wallSecs = wallSecs;
  };
  for (const p of s.cache) {
    if (!isBranchHealthPipeline(p as never)) continue;
    const fin = p.finishedAt;
    // wall time only for a finished pipeline: a manual one (waiting on its gate) would count the wait
    take(p.id, p.status, p.createdAt, null, fin !== null && fin > p.createdAt && (p.status === 'success' || p.status === 'failed') ? (fin - p.createdAt) / 1000 : null);
  }
  for (const p of s.beyond) if (isBranchHealthPipeline(p as never)) take(p.id, p.status, p.createdAt, null, null);
  for (const r of s.runs) take(r.id, r.status, r.createdAt, r.ciSecs !== null && r.ciSecs > 0 ? r.ciSecs : null, null);
  const out: CiPipe[] = [];
  for (const [id, v] of by) {
    const secs = v.secs ?? v.wallSecs;
    out.push({ id, status: v.status, createdAt: v.createdAt, secs, wall: v.secs === null && secs !== null });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Per-day and overall figures of one project's pipelines over the given local days (oldest first). */
export function dayStats(pipes: CiPipe[], days: number[]): Pick<CiProject, 'perDay' | 'passed' | 'failed' | 'medianSecs' | 'latestSecs' | 'timed' | 'recordedDays' | 'wall'> {
  const idx = new Map(days.map((d, i) => [dayKey(d), i]));
  const perDay: CiDay[] = days.map((day) => ({ day, passed: 0, failed: 0, medianSecs: null }));
  const secsBy: number[][] = days.map(() => []);
  const all: number[] = [];
  let passed = 0;
  let failed = 0;
  let wall = false;
  let latest: CiPipe | null = null;
  for (const p of pipes) {
    const i = idx.get(dayKey(p.createdAt));
    if (i === undefined) continue;
    const ok = PASS.has(p.status);
    const ko = FAIL.has(p.status);
    if (!ok && !ko) continue;
    if (ok) { perDay[i].passed++; passed++; } else { perDay[i].failed++; failed++; }
    if (p.secs !== null) {
      secsBy[i].push(p.secs);
      all.push(p.secs);
      if (p.wall) wall = true;
      if (!latest || p.createdAt > latest.createdAt) latest = p;
    }
  }
  perDay.forEach((d, i) => { d.medianSecs = median(secsBy[i]); });
  const m = median(all);
  return {
    perDay, passed, failed,
    medianSecs: m === null ? null : m,
    latestSecs: latest ? latest.secs : null,
    timed: all.length,
    recordedDays: perDay.filter((d) => d.passed + d.failed > 0).length,
    wall,
  };
}

/** One attempt of a job in one pipeline. */
interface Attempt { name: string; pipelineId: number | null; ok: boolean; at: number | null }

/** Flaky jobs: a job that failed and then passed in the same pipeline counts as retried-green; shard groups ("x 2/4") are one row. */
export function flakyJobs(attempts: Attempt[], top = 5): { rows: FlakyRow[]; runs: number; since: number | null } {
  const per = new Map<string, { retried: Set<number>; failed: number; total: number }>();
  const seen = new Map<string, { ok: boolean; ko: boolean }>(); // pipeline|exact name
  let since: number | null = null;
  for (const a of attempts) {
    const g = groupName(a.name);
    const e = per.get(g) ?? { retried: new Set<number>(), failed: 0, total: 0 };
    per.set(g, e);
    e.total++;
    if (!a.ok) e.failed++;
    if (a.at !== null && (since === null || a.at < since)) since = a.at;
    if (a.pipelineId === null) continue;
    const k = a.pipelineId + '|' + a.name;
    const s = seen.get(k) ?? { ok: false, ko: false };
    if (a.ok) s.ok = true; else s.ko = true;
    seen.set(k, s);
    if (s.ok && s.ko) e.retried.add(a.pipelineId);
  }
  const rows: FlakyRow[] = [];
  for (const [name, e] of per) if (e.retried.size > 0) rows.push({ name, retried: e.retried.size, failed: e.failed, total: e.total });
  rows.sort((a, b) => b.retried - a.retried || b.failed / b.total - a.failed / a.total || (a.name < b.name ? -1 : 1));
  return { rows: rows.slice(0, top), runs: attempts.length, since };
}

/** The job attempts of one project inside the window: the job history (green + failed runs), plus the release runs' jobs of pipelines the history lacks (their newest attempt only). */
export function attemptsOf(h: CiSources['jobHistory'], runs: MasterRun[], from: number): Attempt[] {
  const out: Attempt[] = [];
  const covered = new Set<number>();
  const add = (r: JobRun, ok: boolean) => {
    if (r.at != null && r.at < from) return;
    if (r.pipelineId !== null) covered.add(r.pipelineId);
    out.push({ name: r.name, pipelineId: r.pipelineId, ok, at: r.at ?? null });
  };
  for (const r of h?.runs ?? []) add(r, true);
  for (const r of h?.other ?? []) if (r.status === 'failed') add(r, false);
  for (const run of runs) {
    if (covered.has(run.id) || run.createdAt === null || run.createdAt < from) continue;
    for (const j of run.jobs) {
      if (j.s !== 'success' && j.s !== 'failed') continue;
      out.push({ name: j.n, pipelineId: run.id, ok: j.s === 'success', at: run.createdAt });
    }
  }
  return out;
}

/** The jobs that take longest: the median of each one's green runs inside the window, shard groups as one row. */
export function slowJobs(h: CiSources['jobHistory'], from: number, top = 8): SlowJob[] {
  const per = new Map<string, number[]>();
  for (const r of h?.runs ?? []) {
    if ((r.at != null && r.at < from) || !(r.duration > 0)) continue;
    const g = groupName(r.name);
    per.set(g, [...(per.get(g) ?? []), r.duration]);
  }
  return [...per].filter(([, secs]) => secs.length >= MIN_RUNS).map(([name, secs]) => ({ name, secs: median(secs)!, runs: secs.length }))
    .sort((a, b) => b.secs - a.secs || (a.name < b.name ? -1 : 1)).slice(0, top);
}

/** Pure: everything the view needs from the already-read sources. */
export function buildCi(projects: string[], sources: Record<string, CiSources>, now: number, days: number): CiData {
  const ds = lastDays(now, days);
  const out: CiProject[] = [];
  for (const project of projects) {
    const s = sources[project] ?? { cache: [], beyond: [], runs: [], jobHistory: null };
    const st = dayStats(mergePipes(s), ds);
    const fl = flakyJobs(attemptsOf(s.jobHistory, s.runs, ds[0]));
    out.push({ project, ...st, flaky: fl.rows, slow: slowJobs(s.jobHistory, ds[0]), jobRuns: fl.runs, jobSince: fl.since });
  }
  return { daysRecorded: Math.max(0, ...out.map((p) => p.recordedDays)), days: ds, projects: out, wall: out.some((p) => p.wall) };
}

/* ---------- reader (memoised by the files' mtime/size) ---------- */

const sig = (f: string): string => {
  try { const s = statSync(f); return s.mtimeMs + ':' + s.size; } catch { return '-'; }
};
let memo: { key: string; data: CiData } | null = null;

export function readCi(d: ReadDeps): CiData {
  try {
    const key = [d.days, dayKey(d.now), d.pinned.join(','), sig(insightsFile('ci')), sig(beyondFile()), sig(releaseFile())].join('|');
    if (memo && memo.key === key) return memo.data;
    const cache = readCache<CiCache>('ci');
    const beyond = readBeyond();
    const watch = readReleaseState().watch;
    const names = d.pinned.length ? [...d.pinned] : [...new Set([...Object.keys(cache ?? {}).filter((k) => k !== 'v'), ...Object.keys(beyond), ...Object.keys(watch)])].sort();
    const sources: Record<string, CiSources> = {};
    for (const p of names) {
      const b = beyond[p];
      sources[p] = {
        cache: cachedOf(cache, p)?.pipelines ?? [],
        beyond: (b?.master?.pipelines ?? []).map((x) => ({ id: x.id, status: x.status, createdAt: x.createdAt, ...(x.source ? { source: x.source } : {}) })),
        runs: Array.isArray(watch[p]?.runs) ? (watch[p].runs as MasterRun[]) : [],
        jobHistory: b?.jobHistory ?? null,
      };
    }
    const data = buildCi(names, sources, d.now, d.days);
    memo = { key, data };
    return data;
  } catch {
    return { daysRecorded: 0, days: lastDays(d.now, d.days), projects: [], wall: false };
  }
}

/* ---------- renderer ---------- */

const GREEN = '32';
const AMBER = '38;5;214';
const RED = '31';
const CYAN = '36';
const GREY = '90';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateLabel = (ms: number, long: boolean): string => { const d = new Date(ms); return long ? MONTHS[d.getMonth()] + ' ' + String(d.getDate()).padStart(2, '0') : String(d.getDate()).padStart(2, '0'); };

/** Cells per day: the width gives each day as many cells as the sparkline may take (40% of the line), 1 to 3. */
export const cellWidth = (w: number, days: number): number => Math.max(1, Math.min(3, Math.floor((w * 0.4) / Math.max(1, days))));

const rateColour = (rate: number): string => (rate >= 1 ? GREEN : rate < 0.8 ? RED : AMBER);
const pctOf = (n: number, t: number): string => Math.round((100 * n) / t) + '%';

/** The two sparkline rows' left column label width. */
const LABEL_W = 10;
const INDENT = 2;

interface Block { lines: string[]; w: number }

function trendBlock(p: CiProject, o: ViewOpts, cw: number): Block {
  const { c } = o;
  const n = p.perDay.length;
  const sw = n * cw;
  const pad = ' '.repeat(INDENT + LABEL_W);
  // axis: first and last date under the ends of the strip
  const long = sw >= 14;
  const first = dateLabel(p.perDay[0].day, long);
  const last = dateLabel(p.perDay[n - 1].day, long);
  const axis = pad + c(GREY, first + ' '.repeat(Math.max(1, sw - strWidth(first) - strWidth(last))) + last);
  // pass rate per day, one colour per cell
  const rates = p.perDay.map((d) => (d.passed + d.failed > 0 ? d.passed / (d.passed + d.failed) : null));
  const sp = [...spark(rates, { lo: 0, hi: 1 })];
  const passRow = sp.map((g, i) => c(rates[i] === null ? GREY : rateColour(rates[i] as number), g.repeat(cw))).join('');
  const total = p.passed + p.failed;
  const passTxt = total ? pctOf(p.passed, total) + '  ' + p.passed + '/' + total + ' passed' : 'no finished pipeline';
  // median pipeline time per day
  const meds = p.perDay.map((d) => d.medianSecs);
  const sd = [...spark(meds)];
  const durRow = sd.map((g, i) => c(meds[i] === null ? GREY : CYAN, g.repeat(cw))).join('');
  const durTxt = p.medianSecs === null ? 'no duration yet' : p.timed < MIN_RUNS ? 'too few timed for a median' : 'median ' + fmtSpan(p.medianSecs * 1000) + (p.latestSecs !== null ? ' · latest ' + fmtSpan(p.latestSecs * 1000) : '');
  const gap = '   ';
  const lines = [
    axis,
    ' '.repeat(INDENT) + padW('pass rate', LABEL_W) + passRow + gap + passTxt,
    ' '.repeat(INDENT) + padW('CI time', LABEL_W) + durRow + gap + durTxt,
  ];
  return { lines, w: Math.max(...lines.map((l) => strWidth(l.replace(/\x1b\[[0-9;]*m/g, '')))) };
}

function flakyBlock(p: CiProject, o: ViewOpts, maxW: number): Block {
  const { c } = o;
  const since = p.jobSince !== null ? ' since ' + dateLabel(p.jobSince, true) : '';
  const title = ' '.repeat(INDENT) + c(GREY, 'flaky jobs · failed then green in one pipeline' + (p.jobRuns ? ' · ' + p.jobRuns + ' job runs' + since : ''));
  if (!p.flaky.length) {
    const msg = p.jobRuns ? 'no job failed then passed again in this period' : 'no job history yet';
    return { lines: [title, ' '.repeat(INDENT + 1) + c(GREY, msg)], w: maxW };
  }
  const show = p.flaky.map((r) => {
    const base = /^(.*\S)\s+(\d+)$/.exec(r.name);
    return { ...r, shown: base ? base[1] + ' x' + base[2] : r.name }; // groupName keeps the shard count: "test:unit:api 4" -> "test:unit:api x4"
  });
  const retriedTxt = show.map((r) => r.retried + ' retried-green');
  const failTxt = show.map((r) => pctOf(r.failed, r.total) + ' failed (' + r.failed + '/' + r.total + ')');
  const rW = Math.max(...retriedTxt.map(strWidth));
  const fW = Math.max(...failTxt.map(strWidth));
  const barW = maxW >= 90 ? 16 : maxW >= 70 ? 10 : 6;
  const fixed = INDENT + 1 + 2 + rW + 3 + fW + 2 + barW;
  const nameW = Math.max(12, Math.min(Math.max(...show.map((r) => strWidth(r.shown))), maxW - fixed));
  const rows = show.map((r, i) => {
    const rate = r.failed / r.total;
    // a bar is full at a 50% failure rate: flaky is about the small rates, a full bar is already a broken job
    const bar = c(rate >= 0.2 ? RED : AMBER, hbar(Math.min(1, rate * 2), barW));
    return ' '.repeat(INDENT + 1) + padW(clipW(r.shown, nameW), nameW) + '  ' + padW(retriedTxt[i], rW) + ' · ' + padW(failTxt[i], fW) + '  ' + bar;
  });
  return { lines: [title, ...rows], w: INDENT + 1 + nameW + 2 + rW + 3 + fW + 2 + barW };
}

/** Left and right blocks on the same rows. */
function sideBySide(l: Block, r: Block, gap: number): string[] {
  const n = Math.max(l.lines.length, r.lines.length);
  return Array.from({ length: n }, (_, i) => (r.lines[i] === undefined ? l.lines[i] ?? '' : padW(l.lines[i] ?? '', l.w + gap) + r.lines[i]));
}

export function ciView(d: CiData, o: ViewOpts): ViewOut {
  const { c, w } = o;
  const legend = 'per day: pass rate (green 100%, amber <100%, red <80%) and median pipeline time' + (d.wall ? ' (≈ wall time)' : '') + ' · flaky: failed then green again';
  if (!d.projects.length) return { lines: [' ' + c(GREY, notEnough(0))], legend };
  const lines: string[] = [];
  for (const p of d.projects) {
    if (lines.length) lines.push('');
    lines.push(heading(p.project, w, c));
    if (p.recordedDays < 1) {
      lines.push(' '.repeat(INDENT) + c(GREY, notEnough(p.recordedDays, 'master pipelines')));
      if (p.flaky.length) lines.push(...flakyBlock(p, o, w).lines);
      continue;
    }
    const cw = cellWidth(w, p.perDay.length);
    const t = trendBlock(p, o, cw);
    const side = w - t.w - 4;
    // beside the trends when there is room for a useful table, below them otherwise
    if (side >= 80) lines.push(...sideBySide(t, flakyBlock(p, o, side), 4));
    else lines.push(...t.lines, ...flakyBlock(p, o, w - 2).lines);
  }
  return { lines: lines.map((l) => truncateVisible(l, w)), legend };
}

/* ---------- refresher ---------- */

const iso = (ms: number): string => new Date(ms).toISOString();

/** REST pipeline list -> cache rows. The list has created_at / updated_at and no duration: a finished pipeline's updated_at stands for its end (wall time). */
export function parsePipelineList(body: unknown): CachedPipe[] {
  const out: CachedPipe[] = [];
  if (!Array.isArray(body)) return out;
  for (const v of body) {
    const p = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
    const id = p && typeof p.id === 'number' && Number.isInteger(p.id) ? p.id : null;
    const created = p && typeof p.created_at === 'string' ? Date.parse(p.created_at) : NaN;
    if (!p || id === null || !Number.isFinite(created)) continue;
    const status = ciStatus(p.status);
    const upd = typeof p.updated_at === 'string' ? Date.parse(p.updated_at) : NaN;
    const row: CachedPipe = { id, status, createdAt: created, finishedAt: (status === 'success' || status === 'failed' || status === 'canceled') && Number.isFinite(upd) ? upd : null };
    if (typeof p.source === 'string' && p.source) row.source = p.source;
    if (isBranchHealthPipeline(row as never)) out.push(row);
  }
  return out;
}

/**
 * At most one paginated pipelines read per project (one read per page, pages bounded by this project's share of the budget): the
 * default branch's pipelines updated since the window opened (since the last read when the cache already covers the window).
 * Merged into insights/ci.json by id; a failed read leaves the cache as it was. Returns the reads spent.
 */
export async function refreshCi(c: RefreshCtx): Promise<number> {
  const beyond = readBeyond();
  const projects = c.pinned.length ? c.pinned : Object.keys(beyond);
  const stored = readCache<CiCache>('ci');
  const next: CiCache = stored && stored.v === 1 ? { ...stored } : { v: 1 };
  const windowStart = lastDays(c.now, c.days)[0];
  const keepFrom = lastDays(c.now, KEEP_DAYS)[0];
  let reads = 0;
  let dirty = false;
  for (let i = 0; i < projects.length; i++) {
    const project = projects[i];
    const left = c.maxReads - reads;
    if (left < 1) break;
    // an even split of what is left, a page at least: more projects than reads means the first ones are read
    const share = Math.max(1, Math.floor(left / (projects.length - i)));
    const ref = beyond[project]?.master?.ref || 'master';
    const old = cachedOf(next, project);
    const usable = old !== null && old.ref === ref && old.since !== undefined && old.since <= windowStart;
    if (usable && old.fetchedAt <= c.now && c.now - old.fetchedAt < FRESH_MS) continue;
    const from = usable ? Math.max(windowStart, old.fetchedAt - OVERLAP_MS) : windowStart;
    const got: CachedPipe[] = [];
    let ok = false;
    let stop = false;
    for (let page = 1; page <= share; page++) {
      const path = 'projects/' + encodeURIComponent(project) + '/pipelines?ref=' + encodeURIComponent(ref) + '&updated_after=' + iso(from) + '&order_by=id&sort=desc&per_page=' + PER_PAGE + '&page=' + page;
      const r = await glabRest(path, c.glab);
      reads++;
      if (r.status !== 'ok' || !Array.isArray(r.body)) { stop = r.status === 'rate-limited' || r.status === 'auth'; break; }
      ok = true;
      const rows = parsePipelineList(r.body);
      got.push(...rows);
      const oldest = rows.reduce<number | null>((m, p) => (m === null || p.createdAt < m ? p.createdAt : m), null);
      // the list is newest first: a short page, or one that reached before the window, is the last
      if (r.body.length < PER_PAGE || (oldest !== null && oldest < from)) break;
    }
    if (ok) {
      const by = new Map<number, CachedPipe>();
      for (const p of old && old.ref === ref ? old.pipelines : []) if (p.createdAt >= keepFrom) by.set(p.id, p);
      for (const p of got) if (p.createdAt >= keepFrom) by.set(p.id, p);
      next[project] = { fetchedAt: c.now, ref, since: usable ? old.since : windowStart, pipelines: [...by.values()].sort((a, b) => b.id - a.id) } satisfies CiCacheProject;
      dirty = true;
    }
    if (stop) break;
  }
  if (dirty) { try { writeCache('ci', next); } catch { /* unwritable state dir: the reads are spent, the view shows what it had */ } }
  return reads;
}
