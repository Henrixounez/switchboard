/**
 * Release calendar (Insights, 6th view): weeks as rows, Monday..Sunday as columns, per pinned project. A day shows its production
 * releases (a green ▲ with the version, how many MRs rode along) and, lighter, its staging deploys (△n). Under the grid, the period's
 * production releases newest first.
 *
 * The reader merges four sources that already sit on disk, by sha: our own cache (insights/releases.json, written by refreshReleases),
 * the watcher's release-deployed events, lot 3's deployments list and the release lane's positions and tags. The renderer is pure.
 * The refresher spends the hourly read budget: tags, the deployments of each environment, then the compare behind the "MRs that
 * rode along" figure of at most 3 new releases (kept forever by sha, never recomputed).
 */
import { statSync } from 'node:fs';
import { gitlabEventsFile, readFleetEvents } from '../gitlab/cache.ts';
import { glabRest, type ApiResult, type GlabDeps } from '../gitlab/glab.ts';
import { beyondFile, readBeyond } from '../gitlab/lot3-cache.ts';
import { parseDeployments } from '../gitlab/parse.ts';
import { fetchCompare, mrIidOf, parseTags, releaseProfile, semver, semverCmp, type ReleaseProfile, type TagLite } from '../gitlab/release.ts';
import { readReleaseState, releaseFile, type ReleaseState } from '../gitlab/release-watch.ts';
import type { FleetEvent } from '../gitlab/types.ts';
import type { Paint } from '../dash/timeline.ts';
import { addDays, dayKey, dayStart, distinctDays, fmtSpan, heading, hhmm, notEnough, padW } from './charts.ts';
import { readCache, writeCache, insightsFile } from './store.ts';
import { clipW, strWidth, truncateVisible } from '../dash/text.ts';
import type { ReadDeps, RefreshCtx, ViewOpts, ViewOut } from './types.ts';

/** A production release (mrs: commits that rode along since the previous production release, null: not worked out yet). */
export interface ReleaseMark { at: number; version: string; sha: string; mrs: number | null; /** at is a tag's commit date, not a deploy time. */ approx?: boolean; /** compares that failed (never retried past TRIES_MAX). */ tries?: number }
export interface StagingMark { at: number; version: string; sha: string; approx?: boolean }
export interface ReleasesProject { project: string; label: string; /** Newest first. */ prod: ReleaseMark[]; /** Newest first. */ staging: StagingMark[] }
export interface ReleasesData { projects: ReleasesProject[]; /** Distinct days any release or deploy is known for. */ daysRecorded: number }

/** The calendar's weeks for a period: 7 days -> 4 weeks, 14 -> 5, 30 -> 6. */
export const weeksFor = (days: number): number => (days >= 30 ? 6 : days >= 14 ? 5 : 4);
/** Local midnight of the Monday that opens the calendar. */
export function calendarStart(now: number, weeks: number): number {
  const dow = (new Date(now).getDay() + 6) % 7;
  return addDays(addDays(now, -dow), -(weeks - 1) * 7);
}

const CACHE = 'releases';
const FULL_SHA = /^[0-9a-f]{40}$/;
const isTag = (s: string): boolean => /^v\d/.test(s);
const sha8 = (s: string): string => s.slice(0, 8);
const DAY = 86_400_000;
/** Marks older than this are dropped from the cache (the calendar shows 6 weeks at most; the rest is the "previous release" margin). */
const KEEP_DAYS = 130;
const PROD_CAP = 300;
const STAGING_CAP = 600;
const TRIES_MAX = 2;
/** New releases whose compare one refresh may spend reads on. */
export const COMPARES_PER_REFRESH = 3;

// ---- merge ------------------------------------------------------------------------------------------------------------

interface Mark extends ReleaseMark {}

/** One mark per sha: an exact time beats a tag's commit date, the earliest exact time wins (a release runs several deploy jobs), a v-tag beats "master abc". */
export function mergeMarks(items: Mark[]): Mark[] {
  const groups = new Map<string, Mark[]>();
  for (const m of items) {
    const k = m.sha || m.version;
    const g = groups.get(k);
    if (g) g.push(m); else groups.set(k, [m]);
  }
  const out: Mark[] = [];
  for (const g of groups.values()) {
    const exact = g.filter((m) => !m.approx);
    const at = Math.min(...(exact.length ? exact : g).map((m) => m.at));
    const tries = Math.max(0, ...g.map((m) => m.tries ?? 0));
    out.push({
      at, version: g.find((m) => isTag(m.version))?.version ?? g[0].version, sha: g[0].sha,
      mrs: g.find((m) => m.mrs !== null && m.mrs !== undefined)?.mrs ?? null,
      ...(exact.length ? {} : { approx: true }), ...(tries ? { tries } : {}),
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

// ---- the sources on disk -------------------------------------------------------------------------------------------------

interface Sources { events: FleetEvent[]; beyond: ReturnType<typeof readBeyond>; state: ReleaseState }
const loadSources = (): Sources => ({ events: readFleetEvents(), beyond: readBeyond(), state: readReleaseState() });

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** What the watcher's own files say about one project: events, lot 3's deployments, the lane's positions and tags. No cache of ours. */
export function localMarks(project: string, s: Sources, profile: ReleaseProfile | null = releaseProfile(project)): { prod: Mark[]; staging: Mark[] } {
  const prod: Mark[] = [];
  const staging: Mark[] = [];
  const lane = s.state.lanes[project];
  // a release tag only: the real repo also holds a stray "1.231.0" next to "v1.231.0"
  const tags: TagLite[] = (lane?.tags ?? []).filter((t) => isTag(t.name));
  const tagOf = (sha: string): TagLite | undefined => tags.find((t) => t.sha === sha);
  const mark = (at: number, version: string, sha: string, approx = false): Mark => ({ at, version, sha, mrs: null, ...(approx ? { approx: true } : {}) });

  for (const e of s.events) {
    if (e.type !== 'release-deployed' || e.projectPath !== project || !finite(e.at)) continue;
    const sha = typeof e.sha === 'string' && FULL_SHA.test(e.sha) ? e.sha : '';
    if (!sha) continue;
    const ver = typeof e.version === 'string' ? e.version : '';
    if (e.env === 'production') prod.push(mark(e.at, isTag(ver) ? ver : tagOf(sha)?.name ?? sha8(sha), sha));
    else if (e.env === 'staging') staging.push(mark(e.at, isTag(ver) ? ver : tagOf(sha)?.name ?? 'master ' + sha8(sha), sha));
  }

  const prodEnv = profile?.production.kind === 'deployments' ? [profile.production.environment] : profile ? [] : ['production', 'prod'];
  const stagingEnv = profile?.staging.kind === 'deployments' ? [profile.staging.environment] : profile ? [] : ['staging'];
  for (const d of s.beyond[project]?.deploys?.list ?? []) {
    if (d.status !== 'success' || !FULL_SHA.test(d.sha) || !finite(d.createdAt)) continue;
    if (prodEnv.includes(d.environment)) prod.push(mark(d.createdAt, isTag(d.ref) ? d.ref : tagOf(d.sha)?.name ?? sha8(d.sha), d.sha));
    else if (stagingEnv.includes(d.environment)) staging.push(mark(d.createdAt, tagOf(d.sha)?.name ?? 'master ' + sha8(d.sha), d.sha));
  }

  const p = lane?.production;
  if (p?.sha) {
    const t = tagOf(p.sha);
    const ver = p.tag ?? (p.ref && isTag(p.ref) ? p.ref : t?.name ?? sha8(p.sha));
    if (finite(p.at)) prod.push(mark(p.at, ver, p.sha));
    else if (t && finite(t.at)) prod.push(mark(t.at, ver, p.sha, true));
  }
  const st = lane?.staging;
  if (st?.sha && finite(st.at)) staging.push(mark(st.at, tagOf(st.sha)?.name ?? 'master ' + sha8(st.sha), st.sha));
  // a gitops project cuts its tag once staging has the commit: each tag is a staging deploy, dated by its commit
  if (profile?.staging.kind === 'gitops') for (const t of tags) if (finite(t.at)) staging.push(mark(t.at, t.name, t.sha, true));
  return { prod, staging };
}

// ---- our cache -----------------------------------------------------------------------------------------------------------

interface CacheProject { fetchedAt: number; prod: ReleaseMark[]; staging: StagingMark[] }

function cleanMark(v: unknown): Mark | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Record<string, unknown>;
  if (!finite(m.at) || typeof m.version !== 'string' || typeof m.sha !== 'string') return null;
  return {
    at: m.at, version: m.version, sha: m.sha, mrs: finite(m.mrs) ? m.mrs : null,
    ...(m.approx === true ? { approx: true } : {}), ...(finite(m.tries) && m.tries > 0 ? { tries: m.tries } : {}),
  };
}
function cleanProject(v: unknown): CacheProject | null {
  if (!v || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  const list = (x: unknown): Mark[] => (Array.isArray(x) ? x.map(cleanMark).filter((m): m is Mark => m !== null) : []);
  return { fetchedAt: finite(p.fetchedAt) ? p.fetchedAt : 0, prod: list(p.prod), staging: list(p.staging).map(stripStaging) };
}
function readOurCache(): Record<string, CacheProject> {
  const raw = readCache<Record<string, unknown>>(CACHE);
  const out: Record<string, CacheProject> = {};
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) { if (k === 'v') continue; const p = cleanProject(v); if (p) out[k] = p; }
  return out;
}
const stripStaging = (m: Mark): StagingMark => ({ at: m.at, version: m.version, sha: m.sha, ...(m.approx ? { approx: true } : {}) });

// ---- reader --------------------------------------------------------------------------------------------------------------

const statKey = (p: string): string => { try { const s = statSync(p); return s.mtimeMs + ':' + s.size; } catch { return '-'; } };
let memo: { key: string; byProject: Map<string, ReleasesProject> } | null = null;

const labelOf = (project: string): string => project.slice(project.lastIndexOf('/') + 1);

/** Merges cache + events + deployments + lane for the pinned projects. Memoised by the four files' mtime and size. Never throws, never reaches GitLab. */
export function readReleases(d: ReadDeps): ReleasesData {
  try {
    const ours = readOurCache();
    const projects = d.pinned.filter((p) => releaseProfile(p) !== null || p in ours);
    const list = projects.length ? projects : Object.keys(ours);
    const key = [insightsFile(CACHE), releaseFile(), gitlabEventsFile(), beyondFile()].map(statKey).join('|') + '|' + list.join(',') + '|' + Math.floor(d.now / 3600_000);
    if (!memo || memo.key !== key) {
      const src = loadSources();
      const byProject = new Map<string, ReleasesProject>();
      for (const project of list) {
        const local = localMarks(project, src);
        const c = ours[project];
        const cut = d.now - KEEP_DAYS * DAY;
        byProject.set(project, {
          project, label: labelOf(project),
          prod: mergeMarks([...(c?.prod ?? []), ...local.prod]).filter((m) => m.at >= cut),
          staging: mergeMarks([...(c?.staging ?? []), ...local.staging].map((m) => ({ ...m, mrs: null }))).filter((m) => m.at >= cut).map(stripStaging),
        });
      }
      memo = { key, byProject };
    }
    const out = list.map((p) => memo!.byProject.get(p)!);
    const at = out.flatMap((p) => [...p.prod, ...p.staging].map((m) => m.at)).filter((t) => t <= d.now + DAY);
    return { projects: out, daysRecorded: distinctDays(at) };
  } catch {
    return { projects: [], daysRecorded: 0 };
  }
}

// ---- renderer ------------------------------------------------------------------------------------------------------------

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WD3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEK_HEAD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const dom = (ms: number): number => new Date(ms).getDate();
const shortDate = (ms: number): string => String(dom(ms)).padStart(2, '0') + ' ' + MON[new Date(ms).getMonth()];
const longDate = (ms: number): string => WD3[new Date(ms).getDay()] + ' ' + shortDate(ms) + ' ' + hhmm(ms);
/** "v1.236.0" -> "1.236", "v1.107.2" -> "1.107.2": a cell has little room. */
export function shortVersion(v: string): string {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? m[1] + '.' + m[2] + (m[3] === '0' ? '' : '.' + m[3]) : v;
}

type Part = [code: string | null, text: string];
const plainOf = (ps: Part[]): string => ps.map((p) => p[1]).join('');
const paintOf = (ps: Part[], c: Paint): string => ps.map(([k, t]) => (k ? c(k, t) : t)).join('');
/** The first candidate that fits r cells (the richest one first). */
const fit = (cands: Part[][], r: number): Part[] => cands.find((p) => strWidth(plainOf(p)) <= r) ?? [];

const byDay = <T extends { at: number }>(xs: T[]): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const x of xs) { const k = dayKey(x.at); const g = m.get(k); if (g) g.push(x); else m.set(k, [x]); }
  return m;
};

const LEAD = 8; // " 23 Nov " before the seven columns
const PRE = 4; // marker, day number, space

function prodParts(rs: ReleaseMark[]): Part[][] {
  if (!rs.length) return [];
  const known = rs.filter((r) => r.mrs !== null);
  const sum = known.reduce((a, r) => a + (r.mrs ?? 0), 0);
  if (rs.length === 1) {
    const r = rs[0];
    const v: Part[] = [['1;32', '▲'], ['1', shortVersion(r.version)]];
    return r.mrs === null ? [v, [['1;32', '▲']]] : [[...v, ['90', ' ×' + r.mrs]], v, [['1;32', '▲']]];
  }
  const n: Part[] = [['1;32', '▲'], ['1', String(rs.length)]];
  return known.length ? [[...n, ['90', ' ×' + sum + (known.length < rs.length ? '+' : '')]], n, [['1;32', '▲']]] : [n, [['1;32', '▲']]];
}
function stagingParts(n: number): Part[][] {
  const g: Part = ['32', '△'];
  return [[g, ['90', String(n)], ['90', ' staging']], [g, ['90', String(n)]], [g]];
}

function cell(ms: number, cw: number, today: number, prod: ReleaseMark[], stg: number, c: Paint): [string, string] {
  if (ms > today) return [' '.repeat(cw), ' '.repeat(cw)];
  const r = cw - 1 - PRE;
  const isToday = ms === today;
  const pre = (isToday ? c('36', '▸') : ' ') + (isToday ? c('1', String(dom(ms)).padStart(2)) : c('90', String(dom(ms)).padStart(2))) + ' ';
  const l1 = pre + paintOf(fit(prodParts(prod), r), c);
  const second = stg > 0 ? paintOf(fit(stagingParts(stg), r), c) : prod.length ? '' : c('90', '·');
  const l2 = ' '.repeat(PRE) + second;
  const pad = (s: string): string => padW(s, cw);
  return [pad(l1), pad(l2)];
}

export function gridLines(p: ReleasesProject, bw: number, o: ViewOpts, weeks: number, first: number): string[] {
  const today = dayStart(o.now);
  const cw = Math.max(6, Math.min(16, Math.floor((bw - LEAD) / 7)));
  const prodBy = byDay(p.prod);
  const stgBy = byDay(p.staging);
  const out: string[] = [' '.repeat(LEAD) + WEEK_HEAD.map((n) => o.c('90', padW(' ' + n, cw))).join('')];
  for (let w = 0; w < weeks; w++) {
    const monday = addDays(first, w * 7);
    let a = ' ' + o.c('90', padW(shortDate(monday), 6)) + ' ';
    let b = ' '.repeat(LEAD);
    for (let i = 0; i < 7; i++) {
      const ms = addDays(monday, i);
      const k = dayKey(ms);
      const [l1, l2] = cell(ms, cw, today, prodBy.get(k) ?? [], stgBy.get(k)?.length ?? 0, o.c);
      a += l1;
      b += l2;
    }
    out.push(a, b);
  }
  return out;
}

/** The page scrolls: the list only stops where nobody would read on. */
const LIST_MAX = 60;
export function listLines(p: ReleasesProject, bw: number, o: ViewOpts, first: number): string[] {
  const rows = p.prod.filter((m) => m.at >= first);
  if (!rows.length) return [' ' + o.c('90', 'no production release in this window')];
  const heads: Array<[number, string]> = [[18, 'released'], [11, 'version'], [9, 'MRs'], [13, 'staging'], [14, 'since previous']];
  let hd = ' ';
  for (const [w, t] of heads) { if (hd.length + w > bw) break; hd += padW(t, w); }
  const out: string[] = [o.c('90', hd)];
  for (const m of rows.slice(0, LIST_MAX)) {
    const i = p.prod.indexOf(m);
    const prev = p.prod[i + 1] ?? null;
    const stg = prev ? p.staging.filter((s) => s.at > prev.at && s.at <= m.at).length : null;
    const fields: Array<{ w: number; s: string }> = [
      { w: 18, s: padW(longDate(m.at) + (m.approx ? '~' : ''), 18) },
      { w: 11, s: o.c('1;32', '▲') + ' ' + padW(m.version, 9) },
      { w: 9, s: padW(m.mrs === null ? o.c('90', '·') : '×' + m.mrs + (m.mrs === 1 ? ' MR' : ' MRs'), 9) },
      { w: 13, s: padW(stg === null ? o.c('90', '·') : o.c('32', '△') + o.c('90', String(stg)) + (stg === 1 ? ' deploy' : ' deploys'), 13) },
      { w: 14, s: prev ? '+' + fmtSpan(m.at - prev.at) : o.c('90', '·') },
    ];
    let line = ' ';
    let used = 1;
    for (const f of fields) { if (used + f.w > bw) break; line += f.s; used += f.w; }
    out.push(line);
  }
  if (rows.length > LIST_MAX) out.push(' ' + o.c('90', '… ' + (rows.length - LIST_MAX) + ' older in this window'));
  return out;
}

function block(p: ReleasesProject, bw: number, o: ViewOpts, weeks: number, first: number): string[] {
  const np = p.prod.filter((m) => m.at >= first).length;
  const ns = p.staging.filter((m) => m.at >= first).length;
  const lines = [
    heading(p.label + '  ' + np + ' production · ' + ns + ' staging', bw, o.c),
    ...gridLines(p, bw, o, weeks, first),
    '',
    ...listLines(p, bw, o, first),
  ];
  return lines.map((l) => truncateVisible(l, bw));
}

const LEGEND = '▲1.236 ×7 production release + MRs that rode along (▲2: several)  △3 staging deploys  · none  ▸ today  ~ tag date';

/** Pure: the calendar of each project, side by side from 200 columns. */
export function releasesView(d: ReleasesData, o: ViewOpts): ViewOut {
  const weeks = weeksFor(o.days);
  const first = calendarStart(o.now, weeks);
  const any = d.projects.some((p) => p.prod.length || p.staging.length);
  const msg = (what: string): string => ' ' + o.c('90', clipW(notEnough(d.daysRecorded, what), o.w - 1));
  if (!any) return { lines: [msg('releases')], legend: LEGEND };
  const inWindow = d.projects.some((p) => p.prod.some((m) => m.at >= first) || p.staging.some((m) => m.at >= first));
  const lines: string[] = [];
  if (!inWindow) lines.push(msg('the last ' + weeks + ' weeks of releases'), '');
  const per = o.w >= 200 ? 2 : 1;
  const bw = per === 2 ? Math.floor((o.w - 3) / 2) : o.w;
  for (let i = 0; i < d.projects.length; i += per) {
    if (i > 0) lines.push('');
    const blocks = d.projects.slice(i, i + per).map((p) => block(p, bw, o, weeks, first));
    const h = Math.max(...blocks.map((b) => b.length));
    for (let r = 0; r < h; r++) {
      lines.push(blocks.map((b, j) => (j < blocks.length - 1 ? padW(b[r] ?? '', bw) + ' ' + o.c('90', '│') + ' ' : (b[r] ?? ''))).join('').replace(/\s+$/, ''));
    }
  }
  return { lines, legend: LEGEND };
}

// ---- refresher -----------------------------------------------------------------------------------------------------------

const enc = encodeURIComponent;
const deployPath = (project: string, env: string): string =>
  'projects/' + enc(project) + '/deployments?environment=' + enc(env) + '&status=success&order_by=created_at&sort=desc&per_page=100';

/** The commit that opens a release's span: the previous production release known, else the next lower tag. */
function spanStart(m: ReleaseMark, prod: ReleaseMark[], tags: TagLite[]): string | null {
  const prior = prod.find((x) => x.at < m.at && x.sha !== m.sha && FULL_SHA.test(x.sha));
  if (prior) return prior.sha;
  if (!semver(m.version)) return null;
  return tags.filter((t) => semver(t.name) && semverCmp(t.name, m.version) < 0).sort((a, b) => semverCmp(b.name, a.name))[0]?.sha ?? null;
}

/**
 * Hourly reads, GET only, at most c.maxReads: per pinned release project one tags read and one deployments read per environment
 * (a gitops project has none: its tags are its staging deploys), then the compare behind the MR count of up to 3 new production
 * releases, newest first. Events, lot 3's deployments and the lane's positions are folded in too (no read): events.jsonl rolls over, the cache
 * does not. A failed read keeps what the cache has. Returns the reads spent.
 */
export async function refreshReleases(c: RefreshCtx): Promise<number> {
  const deps: GlabDeps = { ...c.glab, now: () => c.now };
  const weeks = weeksFor(c.days);
  const since = calendarStart(c.now, weeks);
  const projects = c.pinned.filter((p) => releaseProfile(p) !== null);
  if (!projects.length) return 0;
  let reads = 0;
  let stopped = false;
  let ok = false;
  const get = async (path: string): Promise<ApiResult | null> => {
    if (stopped || reads >= c.maxReads) return null;
    reads++;
    const r = await glabRest(path, deps);
    if (r.status === 'auth' || r.status === 'rate-limited') stopped = true;
    if (r.status !== 'ok') return null;
    ok = true;
    return r;
  };

  const prev = readOurCache();
  const src = loadSources();
  const prodOf = new Map<string, Mark[]>();
  const stagingOf = new Map<string, Mark[]>();
  const tagsOf = new Map<string, TagLite[]>();

  for (const project of projects) {
    const profile = releaseProfile(project)!;
    const local = localMarks(project, src);
    const fresh: { prod: Mark[]; staging: Mark[] } = { prod: [], staging: [] };
    const tagsR = await get('projects/' + enc(project) + '/repository/tags?per_page=50');
    const tags = (tagsR ? parseTags(tagsR.body) : src.state.lanes[project]?.tags ?? []).filter((t) => isTag(t.name));
    tagsOf.set(project, tags);
    const tagOf = (sha: string): TagLite | undefined => tags.find((t) => t.sha === sha);
    if (tagsR && profile.staging.kind === 'gitops') {
      for (const t of tags) if (finite(t.at) && t.at >= since) fresh.staging.push({ at: t.at, version: t.name, sha: t.sha, mrs: null, approx: true });
    }
    for (const side of ['production', 'staging'] as const) {
      const t = profile[side];
      if (t.kind !== 'deployments') continue;
      const r = await get(deployPath(project, t.environment));
      if (!r) continue;
      for (const dep of parseDeployments(r.body)) {
        if (dep.status !== 'success' || !FULL_SHA.test(dep.sha) || !finite(dep.createdAt) || dep.createdAt < since) continue;
        if (side === 'production') fresh.prod.push({ at: dep.createdAt, version: isTag(dep.ref) ? dep.ref : tagOf(dep.sha)?.name ?? sha8(dep.sha), sha: dep.sha, mrs: null });
        else fresh.staging.push({ at: dep.createdAt, version: tagOf(dep.sha)?.name ?? 'master ' + sha8(dep.sha), sha: dep.sha, mrs: null });
      }
    }
    const old = prev[project];
    prodOf.set(project, mergeMarks([...(old?.prod ?? []), ...local.prod, ...fresh.prod]));
    stagingOf.set(project, mergeMarks([...(old?.staging ?? []), ...local.staging, ...fresh.staging].map((m) => ({ ...m, mrs: null }))));
  }

  // the MR count of the newest releases that have none yet, with what the budget has left
  const todo = projects.flatMap((project) => (prodOf.get(project) ?? []).filter((m) => m.at >= since && m.mrs === null && (m.tries ?? 0) < TRIES_MAX).map((m) => ({ project, m })))
    .sort((a, b) => b.m.at - a.m.at).slice(0, COMPARES_PER_REFRESH);
  for (const { project, m } of todo) {
    const from = spanStart(m, prodOf.get(project) ?? [], tagsOf.get(project) ?? []);
    if (!from) continue;
    if (stopped || reads >= c.maxReads) break;
    reads++;
    const f = await fetchCompare(project, from, m.sha, deps);
    if (f.result.status === 'auth' || f.result.status === 'rate-limited') stopped = true;
    if (f.result.status === 'ok' && f.value) {
      ok = true;
      m.mrs = new Set(f.value.map((cm) => { const iid = mrIidOf(cm); return iid !== null ? '!' + iid : cm.sha; })).size;
    } else m.tries = (m.tries ?? 0) + 1;
  }

  // one file, every project: a project whose reads all failed keeps its previous entry untouched
  const cut = c.now - KEEP_DAYS * DAY;
  const next: Record<string, unknown> = { v: 1 };
  for (const [k, v] of Object.entries(prev)) next[k] = v;
  for (const project of projects) {
    // nothing known and nothing cached: no empty entry
    if (!prodOf.get(project)?.length && !stagingOf.get(project)?.length && !prev[project]) continue;
    next[project] = {
      fetchedAt: ok ? c.now : prev[project]?.fetchedAt ?? 0,
      prod: (prodOf.get(project) ?? []).filter((m) => m.at >= cut).slice(0, PROD_CAP),
      staging: (stagingOf.get(project) ?? []).filter((m) => m.at >= cut).slice(0, STAGING_CAP).map(stripStaging),
    };
  }
  const before = JSON.stringify(Object.fromEntries(Object.entries(prev).map(([k, v]) => [k, { ...v, fetchedAt: 0 }])));
  const after = JSON.stringify(Object.fromEntries(Object.entries(next).filter(([k]) => k !== 'v').map(([k, v]) => [k, { ...(v as object), fetchedAt: 0 }])));
  if (ok || before !== after) writeCache(CACHE, next);
  return reads;
}
