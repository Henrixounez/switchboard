/**
 * View 2, the MR lead-time flow: one bar per recent merge request of mine, each stretch a distinct glyph, from the session's start to
 * the MR opened, its first green pipeline, approved, merged, on staging and on production. A bar is as long as the MR's whole
 * lead time relative to the longest one on the page (so the proportions, not the calendar, show where the time goes). Stretches are
 * named by the milestone that ends them; a milestone nobody recorded is skipped and its time joins the next one. The footer gives
 * the median per stretch: "most time lost in: review 1d4h".
 * Data: the link ledger (which session owns which MR), events.jsonl (session starts), the watcher's events (opened, green pipeline,
 * approvals, merged, releases), merged.json, deployments, and insights/mrs.json (refreshLeadtime: the few notes / pipeline reads
 * GitLab events do not carry, once an hour).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { glabRest } from '../gitlab/glab.ts';
import { stateDir } from '../paths.ts';
import type { ForgeCache } from '../project/forge.ts';
import { readJson } from '../state/store.ts';
import { readFleetCache, readFleetEvents } from '../gitlab/cache.ts';
import { foldLinks, linkKey, readLinks, type LinkIndex } from '../gitlab/links.ts';
import { readBeyond, readMerged, type MergedEntry } from '../gitlab/lot3-cache.ts';
import type { FleetEvent, Mr } from '../gitlab/types.ts';
import type { ReportEvent } from '../cost/report.ts';
import { clipW, padW, strWidth } from '../dash/text.ts';
import { DAY_MS, addDays, dayStart, fmtSpan, heading, hhmm, median, notEnough } from './charts.ts';
import { readEventsCached, recordedDays } from './events.ts';
import { readCache, writeCache } from './store.ts';
import type { ReadDeps, RefreshCtx, ViewLink, ViewOpts, ViewOut } from './types.ts';

/** The milestones in order. */
export type Ms = 'start' | 'opened' | 'green' | 'review' | 'merged' | 'staging' | 'prod';
export const MS_ORDER: Ms[] = ['start', 'opened', 'green', 'review', 'merged', 'staging', 'prod'];
/** A stretch is named by the milestone that ends it. */
export const SEG_NAME: Record<Exclude<Ms, 'start'>, string> = { opened: 'to open', green: 'to green CI', review: 'to review', merged: 'to merge', staging: 'to staging', prod: 'to prod' };
/** Below this many merge requests a median says nothing. */
export const MEDIAN_MIN = 3;
const SEG_GLYPH: Record<Exclude<Ms, 'start'>, { g: string; code: string }> = {
  opened: { g: '░', code: '36' },
  green: { g: '▒', code: '34' },
  review: { g: '▓', code: '35' },
  merged: { g: '█', code: '38;5;214' },
  staging: { g: '▞', code: '32' }, // a green checker: on its way (not yet the real thing)
  prod: { g: '▉', code: '1;92' }, // solid bright green: shipped (the checker above is staging)
};

export interface LtMr {
  key: string;
  project: string;
  iid: number;
  title: string;
  session: string | null;
  at: Record<Ms, number | null>;
  open: boolean;
  /** The fleet says approvals are still missing: an open MR past its CI is then waiting in review, else in the merge queue. */
  needsReview: boolean;
  /** The first staging / production deploy after the merge: when, which version (null: nobody recorded one), which commit. */
  rel?: { staging: Rel | null; prod: Rel | null };
  /** The merge request's page and its project's page, when a GitLab address is known (the fleet, merged.json). */
  url?: string | null;
  projectUrl?: string | null;
}
export interface Rel { at: number; version: string | null; sha: string | null }
export interface LeadtimeData { mrs: LtMr[]; recorded: number; now: number; /** Left out: no longer among the open ones, and nobody recorded how they ended. */ unknown?: number }

/** What refreshLeadtime keeps per MR (insights/mrs.json). */
export interface MrFacts { fetchedAt: number; openedAt: number | null; mergedAt: number | null; firstGreenAt: number | null; reviewAt: number | null; approvedAt: number | null; state: string; complete: boolean; /** Absent in what was cached before titles were kept. */ title?: string }
interface MrCache { v: 1; mrs: Record<string, MrFacts> }

export interface Deploy { project: string; env: 'staging' | 'production'; at: number; sha: string | null; version?: string | null }

const envOf = (s: string): 'staging' | 'production' | null => (/prod/i.test(s) ? 'production' : /stag/i.test(s) ? 'staging' : null);

/** Pure: the MRs worth a bar and their milestones. */
export function leadtimeData(i: {
  now: number;
  days: number;
  events: ReportEvent[];
  links: LinkIndex;
  fleet: Mr[];
  merged: Record<string, MergedEntry>;
  fleetEvents: FleetEvent[];
  facts: Record<string, MrFacts>;
  deploys: Deploy[];
  /** When the open merge requests were last read (absent: never). One opened before that and not among them has ended. */
  fleetAt?: number | null;
  /** Merge times other caches know, by link key. */
  ended?: Map<string, number>;
}): LeadtimeData {
  const since = i.now - i.days * DAY_MS;
  const keys = new Map<string, { project: string; iid: number; title: string }>();
  const add = (project: string, iid: number, title: string) => { const k = linkKey(project, iid); if (!keys.has(k) || !keys.get(k)!.title) keys.set(k, { project, iid, title }); };
  for (const m of i.fleet) add(m.projectPath, m.iid, m.title);
  for (const m of Object.values(i.merged)) add(m.projectPath, m.iid, m.title);
  // a merged entry is dropped once settled and the fleet only holds open MRs: the opened / left / merged events still carry the title (newest first)
  for (const e of [...i.fleetEvents].sort((a, b) => b.at - a.at)) {
    const iid = Number(e.iid), project = typeof e.projectPath === 'string' ? e.projectPath : '';
    if (typeof e.title === 'string' && e.title && project && iid) add(project, iid, e.title);
  }
  for (const l of i.links.owner.values()) add(l.project, l.iid, i.facts[l.key]?.title ?? '');
  const evBy = new Map<string, FleetEvent[]>();
  for (const e of i.fleetEvents) if (e.mr) evBy.set(e.mr.toLowerCase(), [...(evBy.get(e.mr.toLowerCase()) ?? []), e]);
  const merged = new Map(Object.values(i.merged).map((m) => [linkKey(m.projectPath, m.iid), m] as const));
  const openKeys = new Set(i.fleet.map((m) => linkKey(m.projectPath, m.iid)));
  const fleetBy = new Map(i.fleet.map((m) => [linkKey(m.projectPath, m.iid), m] as const));
  const firstEvent = new Map<string, number>();
  for (const e of i.events) if (!firstEvent.has(e.session) || e.t < firstEvent.get(e.session)!) firstEvent.set(e.session, e.t);
  // a deploy that names no version borrows the one another source recorded for the same commit
  const versionOf = new Map<string, string>();
  for (const dp of i.deploys) if (dp.version && dp.sha) versionOf.set(dp.project.toLowerCase() + '|' + dp.sha, dp.version);
  // the GitLab address, from any URL the caches already hold
  const origin = (u: unknown): string | null => { try { return typeof u === 'string' && u ? new URL(u).origin : null; } catch { return null; } };
  const host = [...i.fleet.map((m) => origin(m.webUrl)), ...Object.values(i.merged).map((m) => origin(m.url))].find((h) => h) ?? null;
  const out: LtMr[] = [];
  let unknown = 0;
  for (const [key, k] of keys) {
    const evs = (evBy.get(key) ?? []).sort((a, b) => a.at - b.at);
    const f = i.facts[key];
    // closed without merging (a throwaway draft): there is no lead time to draw, and it would sit as "pending" for ever
    if (f?.state === 'closed' && f.mergedAt === null && !merged.has(key)) continue;
    const owner = i.links.owner.get(key) ?? null;
    const createdLink = owner && owner.source === 'created' ? owner.at : null;
    const opened = minOf([createdLink, evs.find((e) => e.type === 'mr-opened')?.at ?? null, f?.openedAt ?? null]);
    const mergedAt = minOf([merged.get(key)?.mergedAt ?? null, ...evs.filter((e) => e.type === 'mr-merged').map((e) => Number(e.mergedAt) || null), f?.mergedAt ?? null, i.ended?.get(key) ?? null]);
    if (opened === null && mergedAt === null) continue;
    const base = opened ?? mergedAt!;
    // still "open" only if GitLab lists it, or it is newer than that list, or it was read on its own since
    const listed = !i.fleetAt || openKeys.has(key) || base >= i.fleetAt || (f?.state === 'opened' && f.fetchedAt >= i.fleetAt - 2 * 3600_000);
    if (mergedAt === null && !listed) { if (base >= since) unknown++; continue; }
    const green = minOf([...evs.filter((e) => e.type === 'pipeline-succeeded' && e.at >= base - 60_000).map((e) => e.at), f?.firstGreenAt ?? null].filter((t) => t === null || t >= base));
    const approvedEv = evs.find((e) => e.type === 'approval-changed' && e.approved === true)?.at ?? null;
    const review = minOf([f?.approvedAt ?? null, approvedEv, f?.reviewAt ?? null]);
    // session start: its first event, or the MR the same session opened just before this one
    let start: number | null = null;
    if (owner) {
      const first = firstEvent.get(owner.session) ?? null;
      const prev = (i.links.bySession.get(owner.session) ?? []).filter((l) => l.key !== key && l.source === 'created' && base > l.at).map((l) => l.at);
      start = first === null ? null : Math.max(first, ...prev.filter((t) => t >= first));
      // a session that began after the MR was opened (it picked the MR up later) says nothing about when the work began: the MR's own opening does
      const firstKnown = minOf([opened, mergedAt]);
      if (start !== null && firstKnown !== null && start > firstKnown) start = null;
    }
    const proj = k.project.toLowerCase();
    const after = (env: 'staging' | 'production'): Rel | null => {
      let best: Deploy | null = null;
      for (const dp of i.deploys) if (dp.project.toLowerCase() === proj && dp.env === env && mergedAt !== null && dp.at >= mergedAt && (!best || dp.at < best.at)) best = dp;
      return best ? { at: best.at, sha: best.sha, version: best.version ?? (best.sha ? versionOf.get(proj + '|' + best.sha) ?? null : null) } : null;
    };
    const stgRel = mergedAt === null ? null : after('staging');
    const prdRel = mergedAt === null ? null : after('production');
    const stg = stgRel?.at ?? null;
    const prd = prdRel?.at ?? null;
    const at: Record<Ms, number | null> = { start, opened, green, review, merged: mergedAt, staging: stg, prod: prd };
    const last = Math.max(...MS_ORDER.map((m) => at[m] ?? 0));
    if (last < since && !openKeys.has(key)) continue;
    if (last <= 0) continue;
    out.push({ key, project: k.project, iid: k.iid, title: k.title || merged.get(key)?.title || f?.title || '', session: owner?.session ?? null, at, rel: { staging: stgRel, prod: prdRel }, url: fleetBy.get(key)?.webUrl || merged.get(key)?.url || (host ? host + '/' + k.project + '/-/merge_requests/' + k.iid : null), projectUrl: host ? host + '/' + k.project : null, open: mergedAt === null, needsReview: fleetBy.get(key)?.approved === false && (fleetBy.get(key)?.approvalsRequired ?? 0) > 0 });
  }
  out.sort((a, b) => (b.at.opened ?? b.at.merged ?? 0) - (a.at.opened ?? a.at.merged ?? 0));
  return { mrs: out, recorded: recordedDays(i.events), now: i.now, unknown };
}

const minOf = (xs: Array<number | null>): number | null => {
  const r = xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return r.length ? Math.min(...r) : null;
};

export interface Seg { ms: Exclude<Ms, 'start'>; from: number; to: number; pending: boolean }

/** Pure: the stretches of one MR in order, between the milestones it reached (a missing one is skipped); an unfinished MR ends in a pending stretch toward the next milestone expected. */
export function segments(m: LtMr, now: number): Seg[] {
  const reached = MS_ORDER.filter((k) => m.at[k] !== null);
  const segs: Seg[] = [];
  let prev: { k: Ms; t: number } | null = null;
  for (const k of reached) {
    // time never runs backwards: a milestone recorded before the one it follows is clamped onto it
    const t = Math.max(m.at[k]!, prev?.t ?? 0);
    if (prev && k !== 'start' && t >= prev.t) segs.push({ ms: k, from: prev.t, to: t, pending: false });
    prev = { k, t };
  }
  if (prev && prev.k !== 'prod' && now > prev.t) {
    // the stretch an unfinished MR is stuck in: the one that ends at the next milestone it should reach
    const waiting: Record<Ms, Exclude<Ms, 'start'>> = { start: 'opened', opened: 'green', green: m.needsReview ? 'review' : 'merged', review: 'merged', merged: 'staging', staging: 'prod', prod: 'prod' };
    segs.push({ ms: waiting[prev.k], from: prev.t, to: now, pending: true });
  }
  return segs;
}

export const total = (segs: Seg[]): number => segs.reduce((a, s) => a + (s.to - s.from), 0);

/** Pure: the median of each stretch over the MRs that have it. */
export function segmentMedians(mrs: LtMr[], now: number): Array<{ ms: Exclude<Ms, 'start'>; median: number; n: number }> {
  const by = new Map<Exclude<Ms, 'start'>, number[]>();
  for (const m of mrs) for (const s of segments(m, now)) if (!s.pending) by.set(s.ms, [...(by.get(s.ms) ?? []), s.to - s.from]);
  return (Object.keys(SEG_NAME) as Array<Exclude<Ms, 'start'>>).flatMap((ms) => (by.has(ms) ? [{ ms, median: median(by.get(ms)!)!, n: by.get(ms)!.length }] : []));
}

/** Start (the session's first event, else the MR's opening) to merge, or to now while open. */
export const toMerge = (m: LtMr, now: number): number => Math.max(0, (m.at.merged ?? now) - (m.at.start ?? m.at.opened ?? m.at.merged ?? now));

export interface LeadProject {
  project: string;
  /** Merged ones, and their median from start to merge (null under MEDIAN_MIN). */
  merged: number;
  median: number | null;
  stages: Array<{ ms: Exclude<Ms, 'start'>; median: number; n: number }>;
}

/** Per project, the one with the most merged first: what the finding, the drawing and the report's footer all read. */
export function leadSummary(mrs: LtMr[], now: number): LeadProject[] {
  return [...new Set(mrs.map((m) => m.project))].map((project) => {
    const mine = mrs.filter((m) => m.project === project);
    const spans = mine.filter((m) => m.at.merged !== null && toMerge(m, now) > 0).map((m) => toMerge(m, now));
    return { project, merged: spans.length, median: spans.length >= MEDIAN_MIN ? median(spans) : null, stages: segmentMedians(mine, now) };
  }).sort((a, b) => b.merged - a.merged);
}

/* ---------- reader ---------- */

const safe = <T>(f: () => T, d: T): T => { try { return f(); } catch { return d; } };

export function readDeploys(): Deploy[] {
  const out: Deploy[] = [];
  for (const e of safe(() => readFleetEvents(), [])) {
    if (e.type !== 'release-deployed') continue;
    const env = envOf(String(e.env ?? ''));
    if (env && typeof e.projectPath === 'string') out.push({ project: e.projectPath, env, at: e.at, sha: typeof e.sha === 'string' ? e.sha : null, version: typeof e.version === 'string' && e.version ? e.version : null });
  }
  for (const [p, b] of Object.entries(safe(() => readBeyond(), {}))) {
    for (const d of b.deploys?.list ?? []) {
      const env = envOf(d.environment);
      if (env && d.status === 'success' && d.createdAt !== null) out.push({ project: p, env, at: d.createdAt, sha: d.sha });
    }
  }
  // the release calendar's own reads (releases.ts keeps production and staging deploys by project)
  const rc = safe(() => readCache<Record<string, any>>('releases'), null);
  for (const [p, v] of Object.entries(rc ?? {})) {
    if (!v || typeof v !== 'object') continue;
    for (const x of Array.isArray(v.prod) ? v.prod : []) if (typeof x?.at === 'number') out.push({ project: p, env: 'production', at: x.at, sha: typeof x.sha === 'string' ? x.sha : null, version: typeof x.version === 'string' && x.version ? x.version : null });
    for (const x of Array.isArray(v.staging) ? v.staging : []) if (typeof x?.at === 'number') out.push({ project: p, env: 'staging', at: x.at, sha: typeof x.sha === 'string' ? x.sha : null, version: typeof x.version === 'string' && x.version ? x.version : null });
  }
  return out;
}

/** The merge times the per-branch cache recorded (state/forge), by link key. */
export function readEnded(): Map<string, number> {
  const out = new Map<string, number>();
  const dir = join(stateDir(), 'forge');
  for (const f of safe(() => readdirSync(dir), [])) {
    const m = readJson<ForgeCache>(join(dir, f))?.merged;
    const at = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)/.exec(m?.url ?? '');
    if (at && typeof m?.mergedAt === 'number') out.set(linkKey(at[1], Number(at[2])), m.mergedAt);
  }
  return out;
}

export function readLeadtime(d: ReadDeps): LeadtimeData {
  const fleet = safe(() => readFleetCache(), null);
  const cache = safe(() => readCache<MrCache>('mrs'), null);
  return leadtimeData({
    now: d.now,
    days: d.days,
    events: readEventsCached(),
    links: d.links,
    fleet: fleet?.fleet?.mrs ?? [],
    fleetAt: fleet?.fleet ? fleet.fetchedAt : null,
    ended: safe(() => readEnded(), new Map()),
    merged: safe(() => readMerged(), {}),
    fleetEvents: safe(() => readFleetEvents(), []),
    facts: cache && cache.v === 1 ? cache.mrs : {},
    deploys: readDeploys(),
  });
}

/* ---------- renderer ---------- */

/** What enter / o (the merge request) and r (the release) open for a row. A release is its tag's page, else its commit's. */
export function linkOf(m: LtMr): ViewLink {
  const r = m.rel?.prod ?? m.rel?.staging ?? null;
  const rel = r && m.projectUrl ? { url: m.projectUrl + (r.version ? '/-/tags/' + encodeURIComponent(r.version) : r.sha ? '/-/commit/' + r.sha : ''), label: r.version ?? (r.sha ? r.sha.slice(0, 8) : 'release') } : null;
  return { mr: m.url ? { url: m.url, label: '!' + m.iid } : null, release: rel && (r!.version || r!.sha) ? rel : null };
}

/**
 * The picked row: its id and title reversed with a ▸ in the margin, and one dim line under it with the whole title, when it opened / merged,
 * the release it rode and the keys. Rows are collected in drawing order (`draw[k](on)` redraws the k-th one, `at[k]` is its line).
 */
function pickRow(lines: string[], draw: Array<(on: boolean) => string>, at: number[], order: LtMr[], o: ViewOpts): Pick<ViewOut, 'count' | 'selLine' | 'links'> {
  if (!order.length) return {};
  // nobody is picked: the rows stand alone
  if (o.sel < 0) return { count: order.length, links: order.map(linkOf) };
  const sel = Math.max(0, Math.min(order.length - 1, o.sel));
  const m = order[sel];
  lines[at[sel]] = draw[sel](true);
  const r = m.rel?.prod ?? m.rel?.staging ?? null;
  const lk = linkOf(m);
  const bits = [
    m.at.opened !== null ? 'opened ' + fmtWhen(m.at.opened, true) : null,
    m.at.merged !== null ? 'merged ' + fmtWhen(m.at.merged, true) : m.open ? 'still open' : null,
    r ? (m.rel?.prod ? '▲' : '△') + (r.version ?? (r.sha ? r.sha.slice(0, 8) : '')) + ' ' + fmtWhen(r.at, true) : null,
  ].filter(Boolean);
  const keys = [lk.mr ? 'enter / o MR' : null, lk.release ? 'r release' : null].filter(Boolean).join(' · ');
  const tail = keys ? '  ·  ' + keys : '';
  // the dates and keys keep their room; it is the title that gives way
  const facts = '  ·  ' + bits.join(' · ') + tail;
  lines.splice(at[sel] + 1, 0, o.c('90', '       ↳ ' + clipW(m.title || '(no title known)', Math.max(12, o.w - 9 - strWidth(facts))) + facts));
  return { count: order.length, selLine: at[sel], links: order.map(linkOf) };
}

/** The id and title cell of a row: reversed when it is the picked one. */
const idCell = (m: LtMr, idW: number, titleW: number, on: boolean, o: ViewOpts): string => {
  const text = padW('!' + m.iid, idW) + padW(clipW(m.title, titleW), titleW);
  return on ? o.c('1;36', '▸') + o.c('1;7', text) : ' ' + text;
};

const ROWS_MAX = 60;

/** The proportional view (m): every bar from 0, as long as its MR's whole lead time, grouped by project and release. */
export function leadtimeFlow(d: LeadtimeData, o: ViewOpts): ViewOut {
  const legend = (Object.keys(SEG_NAME) as Array<Exclude<Ms, 'start'>>).map((k) => o.c(SEG_GLYPH[k].code, SEG_GLYPH[k].g.repeat(2)) + ' ' + SEG_NAME[k]).join('  ') + o.c('90', '  · dim = still pending');
  if (!d.mrs.length) return { lines: [' ' + o.c('90', notEnough(d.recorded, 'a lead-time flow') + ' · no merge request of mine in the last ' + o.days + ' days')], legend };
  // the page scrolls to follow the picked row, so it is not cut to the screen: the newest ROWS_MAX
  const rows = d.mrs.slice(0, ROWS_MAX);
  const segsOf = new Map(rows.map((m) => [m, segments(m, d.now)] as const));
  const maxTotal = Math.max(1, ...[...segsOf.values()].map(total));
  const idW = Math.max(6, ...d.mrs.map((m) => String(m.iid).length + 2));
  const titleW = Math.max(14, Math.min(44, Math.floor(o.w * 0.24)));
  const note = o.w >= 150;
  const durW = note ? Math.min(70, Math.floor(o.w * 0.32)) : 0;
  // 1 margin, id, title, 2 gap, the bar, 7 for the total, then the per-stretch note
  const barW = Math.max(16, o.w - 1 - idW - titleW - 2 - 7 - (note ? 2 + durW : 0) - 1);
  const lines: string[] = [heading('last ' + o.days + ' days · ' + d.mrs.length + ' merge request' + (d.mrs.length === 1 ? '' : 's'), o.w - 1, o.c)];
  const row = (m: LtMr, on = false): string => {
    const segs = segsOf.get(m)!;
    const cells = allocate(segs, maxTotal, barW);
    const bar = segs.map((s, k) => { const g = SEG_GLYPH[s.ms]; return cells[k] ? o.c(s.pending ? '90' : g.code, g.g.repeat(cells[k])) : ''; }).join('');
    const detail = note ? segs.map((s) => (s.pending ? '…' : '') + SEG_NAME[s.ms] + ' ' + fmtSpan(s.to - s.from)).join(' · ') : '';
    const tail = padW(o.c(m.open ? '33' : '90', fmtSpan(total(segs))), 7, true) + (detail ? '  ' + o.c('90', clipW(detail, durW)) : '');
    return idCell(m, idW, titleW, on, o) + '  ' + padW(bar, barW) + tail;
  };
  const order: LtMr[] = [];
  const draw: Array<(on: boolean) => string> = [];
  const atLine: number[] = [];
  const add = (m: LtMr) => { order.push(m); draw.push((on) => row(m, on)); atLine.push(lines.length); lines.push(row(m)); };
  const projects = [...new Set(rows.map((m) => m.project))];
  for (const p of projects) {
    const mine = rows.filter((m) => m.project === p);
    lines.push('');
    lines.push(' ' + o.c('1', shortProject(p)) + o.c('90', '  ' + mine.length + ' merge request' + (mine.length === 1 ? '' : 's')));
    // the way out, oldest stage first: not on staging yet, then one block per staging release, then one per production release (newest first)
    const out = (sel: (m: LtMr) => Rel | null, label: string, glyph: string, code: string, list: LtMr[]) => {
      const by = new Map<string, LtMr[]>();
      for (const m of list) { const r = sel(m)!; const k = r.sha ?? r.version ?? String(r.at); by.set(k, [...(by.get(k) ?? []), m]); }
      const first = (g: LtMr[]) => Math.min(...g.map((m) => sel(m)!.at));
      for (const g of [...by.values()].sort((x, y) => first(y) - first(x))) {
        const r = sel(g[0])!;
        const name = g.map((m) => sel(m)!.version).find((v) => v) ?? (r.sha ? r.sha.slice(0, 8) : 'release');
        lines.push('   ' + o.c(code, glyph) + ' ' + o.c('1', name) + o.c('90', '  ' + label + ' ' + fmtWhen(first(g)) + ' · ' + g.length + ' MR' + (g.length === 1 ? '' : 's')));
        for (const m of g) add(m);
      }
    };
    const noStg = mine.filter((m) => !m.rel?.staging && !m.rel?.prod);
    if (noStg.length) { lines.push('   ' + o.c('90', '○ not on staging yet · ' + noStg.length)); for (const m of noStg) add(m); }
    out((m) => m.rel?.staging ?? null, 'on staging', '△', SEG_GLYPH.staging.code, mine.filter((m) => !m.rel?.prod && m.rel?.staging));
    out((m) => m.rel?.prod ?? null, 'in production', '▲', SEG_GLYPH.prod.code, mine.filter((m) => m.rel?.prod));
  }
  if (d.mrs.length > rows.length) lines.push(o.c('90', '   … ' + (d.mrs.length - rows.length) + ' older'));
  lines.push('');
  lines.push(...medianLines(d, projects.length > 1, o));
  return { lines, legend, ...pickRow(lines, draw, atLine, order, o) };
}

/** The footer: per project the median of each stretch and where the time is lost (the project named when there are several). */
function medianLines(d: LeadtimeData, multi: boolean, o: ViewOpts): string[] {
  const out: string[] = [];
  for (const p of [...new Set(d.mrs.map((m) => m.project))]) {
    const med = segmentMedians(d.mrs.filter((m) => m.project === p), d.now).filter((x) => x.n >= MEDIAN_MIN);
    if (!med.length) continue;
    const who = multi ? o.c('1', shortProject(p)) + '  ' : '';
    out.push(' median  ' + who + med.map((x) => o.c(SEG_GLYPH[x.ms].code, SEG_GLYPH[x.ms].g) + ' ' + SEG_NAME[x.ms] + ' ' + fmtSpan(x.median)).join('   '));
    const lost = [...med].filter((x) => x.ms !== 'opened').sort((a, b) => b.median - a.median)[0];
    if (lost) out.push(' most time lost in: ' + o.c('1', SEG_NAME[lost.ms]) + ' ' + fmtSpan(lost.median) + o.c('90', '  (median over ' + lost.n + ' merge request' + (lost.n === 1 ? '' : 's') + (multi ? ', ' + shortProject(p) : '') + ')'));
  }
  return out;
}

/**
 * The calendar view (default): the x-axis is real time, from `days` ago on the left to now on the right, so a row shows WHEN an MR
 * lived and rows line up with each other. Each stretch keeps at least one cell (on a week a 20-minute CI is under a cell: the bar
 * then drifts a few cells right of the clock rather than lose a stage). A project's lane of ▲ marks its production releases at the
 * moment they went out, a dotted guide from each runs down the rows below it, and the column after the bar names the release the MR rode.
 */
export function leadtimeCalendar(d: LeadtimeData, o: ViewOpts): ViewOut {
  const legend = (Object.keys(SEG_NAME) as Array<Exclude<Ms, 'start'>>).map((k) => o.c(SEG_GLYPH[k].code, SEG_GLYPH[k].g.repeat(2)) + ' ' + SEG_NAME[k]).join('  ') + o.c('90', '  · dim = pending · ▲ release · m view');
  if (!d.mrs.length) return { lines: [' ' + o.c('90', notEnough(d.recorded, 'a lead-time flow') + ' · no merge request of mine in the last ' + o.days + ' days')], legend };
  // the page scrolls to follow the picked row, so it is not cut to the screen: the newest ROWS_MAX
  const rows = d.mrs.slice(0, ROWS_MAX);
  const idW = Math.max(6, ...d.mrs.map((m) => String(m.iid).length + 2));
  const titleW = Math.max(14, Math.min(36, Math.floor(o.w * 0.22)));
  const relW = 11;
  const barW = Math.max(20, o.w - 1 - idW - titleW - 2 - relW - 7 - 1);
  const t0 = d.now - o.days * DAY_MS;
  const x = (t: number) => Math.max(0, Math.min(barW - 1, Math.floor(((t - t0) / (d.now - t0)) * barW)));
  const indent = ' '.repeat(1 + idW + titleW + 2);
  const lines: string[] = [heading('last ' + o.days + ' days · ' + d.mrs.length + ' merge request' + (d.mrs.length === 1 ? '' : 's'), o.w - 1, o.c)];

  // ruler: a label under each day (each Monday when a day is under 7 cells), ticks at midnights, "now" at the right edge
  const labels: string[] = new Array(barW).fill(' ');
  const ticks: string[] = new Array(barW).fill('─');
  const perDay = barW / o.days;
  const put = (at: number, text: string) => { if (at + text.length <= barW && labels.slice(at, at + text.length + 1).every((ch) => ch === ' ')) text.split('').forEach((ch, k) => { labels[at + k] = ch; }); };
  for (let day = dayStart(t0); day <= d.now; day = addDays(day, 1)) {
    if (day < t0) continue;
    ticks[x(day)] = '┬';
    const wd = new Date(day).toLocaleDateString('en-GB', { weekday: 'short' });
    if (perDay >= 7) put(x(day), wd);
    else if (wd === 'Mon') put(x(day), wd + ' ' + new Date(day).getDate());
  }
  const nowAt = barW - 3;
  if (labels.slice(nowAt - 1).every((ch) => ch === ' ')) 'now'.split('').forEach((ch, k) => { labels[nowAt + k] = ch; });
  lines.push(indent + o.c('90', labels.join('')));
  lines.push(indent + o.c('90', ticks.join('')));

  const paint = (cells: Array<{ ch: string; code: string }>): string => {
    let out = '';
    for (let k = 0; k < cells.length;) { let e = k; while (e < cells.length && cells[e].code === cells[k].code) e++; out += cells[k].code ? o.c(cells[k].code, cells.slice(k, e).map((c) => c.ch).join('')) : cells.slice(k, e).map((c) => c.ch).join(''); k = e; }
    return out;
  };
  const order: LtMr[] = [];
  const draw: Array<(on: boolean) => string> = [];
  const atLine: number[] = [];
  const projects = [...new Set(rows.map((m) => m.project))];
  for (const p of projects) {
    const mine = rows.filter((m) => m.project === p);
    // this project's production releases (all of its merge requests, not just the rows shown), one per commit
    const rels = new Map<string, Rel>();
    for (const m of d.mrs) if (m.project === p && m.rel?.prod) { const r = m.rel.prod; rels.set(r.sha ?? r.version ?? String(r.at), r); }
    const releases = [...rels.values()].filter((r) => r.at >= t0).sort((a, b) => a.at - b.at);
    lines.push('');
    lines.push(' ' + o.c('1', shortProject(p)) + o.c('90', '  ' + mine.length + ' merge request' + (mine.length === 1 ? '' : 's') + (releases.length ? ' · ' + releases.length + ' release' + (releases.length === 1 ? '' : 's') : '')));
    const lane: Array<{ ch: string; code: string }> = Array.from({ length: barW }, () => ({ ch: ' ', code: '' }));
    for (const r of releases) lane[x(r.at)] = { ch: '▲', code: SEG_GLYPH.prod.code };
    // a name goes right of its mark, else left of it (the newest release sits at the right edge), else only the mark shows; never over another mark or name
    const free = (from: number, to: number) => from >= 0 && to <= barW && lane.slice(from, to).every((cell) => cell.ch === ' ');
    for (const r of [...releases].reverse()) {
      const name = r.version ?? (r.sha ? r.sha.slice(0, 8) : '');
      const at = x(r.at);
      if (!name) continue;
      const start = free(at + 1, at + 2 + name.length) ? at + 1 : free(at - name.length - 1, at) ? at - name.length : -1;
      if (start >= 0) name.split('').forEach((ch, j) => { lane[start + j] = { ch, code: '90' }; });
    }
    lines.push(indent + paint(lane));
    const guides = new Set(releases.map((r) => x(r.at)));
    const calRow = (m: LtMr, on: boolean): string => {
      const cells: Array<{ ch: string; code: string }> = Array.from({ length: barW }, (_, k) => (guides.has(k) ? { ch: '┊', code: '90' } : { ch: ' ', code: '' }));
      const segs = segments(m, d.now);
      let cur = segs.length ? x(segs[0].from) : 0;
      for (const sg of segs) {
        const end = Math.min(barW, Math.max(cur + 1, x(sg.to) + (sg.pending ? 1 : 0)));
        const g = SEG_GLYPH[sg.ms];
        for (let k = cur; k < end; k++) cells[k] = { ch: g.g, code: sg.pending ? '90' : g.code };
        cur = end;
      }
      if (segs.length && segs[0].from < t0) cells[0] = { ch: '‹', code: '90' };
      const r = m.rel?.prod ?? m.rel?.staging ?? null;
      const rel = r ? (m.rel?.prod ? '▲' : '△') + (r.version ?? (r.sha ? r.sha.slice(0, 8) : '')) : '';
      const relCell = padW(rel ? o.c(m.rel?.prod ? SEG_GLYPH.prod.code : SEG_GLYPH.staging.code, clipW(rel, relW - 1)) : '', relW);
      return idCell(m, idW, titleW, on, o) + '  ' + paint(cells) + ' ' + relCell + padW(o.c(m.open ? '33' : '90', fmtSpan(total(segs))), 6, true);
    };
    for (const m of mine) { order.push(m); draw.push((on) => calRow(m, on)); atLine.push(lines.length); lines.push(calRow(m, false)); }
  }
  if (d.mrs.length > rows.length) lines.push(o.c('90', '   … ' + (d.mrs.length - rows.length) + ' older'));
  lines.push('');
  lines.push(...medianLines(d, projects.length > 1, o));
  return { lines, legend, ...pickRow(lines, draw, atLine, order, o) };
}

/** 'working' (the default) is the calendar, 'waiting' (m) the proportional view. */
export const leadtimeView = (d: LeadtimeData, o: ViewOpts): ViewOut => (o.mode === 'waiting' ? leadtimeFlow(d, o) : leadtimeCalendar(d, o));

/** "Tue 01 Dec 14:20", local time. */
const fmtWhen = (t: number, noWeekday = false): string => new Date(t).toLocaleDateString('en-GB', noWeekday ? { day: 'numeric', month: 'short' } : { weekday: 'short', day: '2-digit', month: 'short' }) + ' ' + hhmm(t);

const shortProject = (p: string) => p.split('/').pop() ?? p;

/** Whole cells per stretch, scaled so the longest MR fills the bar: a stretch of any length keeps one cell. */
export function allocate(segs: Seg[], maxTotal: number, barW: number): number[] {
  const sum = total(segs);
  const target = Math.max(segs.length ? 1 : 0, Math.round((sum / maxTotal) * barW));
  if (!segs.length) return [];
  const raw = segs.map((s) => ((s.to - s.from) / Math.max(1, sum)) * target);
  const cells = raw.map((x) => Math.max(1, Math.floor(x)));
  let diff = target - cells.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; diff > 0 && order.length; k = (k + 1) % order.length, diff--) cells[order[k].i]++;
  for (let k = 0; diff < 0 && k < 1000; k++, diff++) { const big = cells.indexOf(Math.max(...cells)); if (cells[big] > 1) cells[big]--; }
  return cells;
}

/* ---------- the hourly reads ---------- */

const enc = (p: string) => encodeURIComponent(p);
const ts = (v: unknown): number | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

/** First "approved" and first review request among a MR's system notes (oldest first). */
export function notesFacts(body: unknown): { approvedAt: number | null; reviewAt: number | null } {
  let approvedAt: number | null = null;
  let reviewAt: number | null = null;
  for (const n of Array.isArray(body) ? body : []) {
    if (!n || n.system !== true || typeof n.body !== 'string') continue;
    const at = ts(n.created_at);
    if (at === null) continue;
    if (approvedAt === null && /^approved this merge request/i.test(n.body)) approvedAt = at;
    if (reviewAt === null && /^(requested review from|assigned to .* as reviewer)/i.test(n.body)) reviewAt = at;
  }
  return { approvedAt, reviewAt };
}

/**
 * The few things the watcher's events do not carry, for my recent MRs (newest first, those without complete facts): the MR itself
 * (opened / merged times), its system notes (approval, review request) and its earliest green pipeline. GET only; at most
 * c.maxReads in all; a failed read keeps what was cached.
 */
export async function refreshLeadtime(c: RefreshCtx): Promise<number> {
  const cache = readCache<MrCache>('mrs');
  const facts: Record<string, MrFacts> = cache && cache.v === 1 ? { ...cache.mrs } : {};
  const links = foldLinks(safe(() => readLinks(), []));
  const merged = safe(() => readMerged(), {});
  const since = c.now - Math.max(c.days, 14) * DAY_MS;
  const cand = new Map<string, { project: string; iid: number; at: number }>();
  for (const l of links.owner.values()) if (l.at >= since) cand.set(l.key, { project: l.project, iid: l.iid, at: l.at });
  for (const m of Object.values(merged)) if ((m.mergedAt ?? m.seenAt) >= since) cand.set(linkKey(m.projectPath, m.iid), { project: m.projectPath, iid: m.iid, at: m.mergedAt ?? m.seenAt });
  const todo = [...cand.entries()].filter(([k]) => !facts[k]?.complete || facts[k].title === undefined).sort((a, b) => b[1].at - a[1].at);
  let reads = 0;
  const left = () => c.maxReads - reads;
  const seen = new Set<string>();
  // first, one read for every MR nobody has looked at: its state alone settles the ones that never merged (a closed throwaway draft is not a lead time),
  // and the merge time fixes one the watcher never saw merge; the notes and pipelines (two reads each) come after, newest first
  for (const [key, m] of todo) {
    if (facts[key]?.title !== undefined || left() < 1) continue;
    const mr = await glabRest('projects/' + enc(m.project) + '/merge_requests/' + m.iid, c.glab);
    reads++;
    if (mr.status !== 'ok' || !mr.body || typeof mr.body !== 'object') { if (mr.status === 'auth' || mr.status === 'rate-limited') break; continue; }
    const b = mr.body as Record<string, unknown>;
    const state = String(b.state ?? 'opened');
    const title = String(b.title ?? '');
    // cached before titles were kept: the title and the state are all it lacks
    if (facts[key]?.complete) { facts[key] = { ...facts[key], title }; continue; }
    const was = facts[key];
    facts[key] = { firstGreenAt: was?.firstGreenAt ?? null, reviewAt: was?.reviewAt ?? null, approvedAt: was?.approvedAt ?? null, fetchedAt: c.now, openedAt: ts(b.created_at), mergedAt: ts(b.merged_at), state, complete: state === 'closed', title };
    seen.add(key);
  }
  for (const [key, m] of todo) {
    if (left() < 1) break;
    if (facts[key]?.complete) continue;
    const base = '/projects/'.slice(1) + enc(m.project) + '/merge_requests/' + m.iid;
    let f: MrFacts;
    if (seen.has(key)) f = facts[key]; // the first pass just read the MR itself
    else {
      const mr = await glabRest(base, c.glab);
      reads++;
      if (mr.status !== 'ok' || !mr.body || typeof mr.body !== 'object') { if (mr.status === 'auth' || mr.status === 'rate-limited') break; continue; }
      const b = mr.body as Record<string, unknown>;
      f = { ...(facts[key] ?? { fetchedAt: c.now, openedAt: null, mergedAt: null, firstGreenAt: null, reviewAt: null, approvedAt: null, state: 'opened', complete: false }), fetchedAt: c.now, openedAt: ts(b.created_at), mergedAt: ts(b.merged_at), state: String(b.state ?? 'opened'), title: String(b.title ?? '') };
    }
    let notesOk = false;
    let pipesOk = false;
    if (left() >= 1) {
      const n = await glabRest(base + '/notes?sort=asc&order_by=created_at&per_page=100', c.glab);
      reads++;
      if (n.status === 'ok') { Object.assign(f, notesFacts(n.body)); notesOk = true; }
    }
    if (left() >= 1) {
      const p = await glabRest(base + '/pipelines?per_page=50', c.glab);
      reads++;
      if (p.status === 'ok' && Array.isArray(p.body)) {
        const green = (p.body as any[]).filter((x) => x?.status === 'success').map((x) => ts(x.updated_at) ?? ts(x.created_at)).filter((x): x is number => x !== null);
        f.firstGreenAt = green.length ? Math.min(...green) : null;
        pipesOk = true;
      }
    }
    f.complete = f.state !== 'opened' && notesOk && pipesOk;
    facts[key] = f;
  }
  if (reads > 0) writeCache('mrs', { v: 1, mrs: facts } satisfies MrCache);
  return reads;
}
