/**
 * Cost & usage view: daily cost bars split by project, per-project rows, and the subscription quota meters.
 * Reader: transcripts through the shared CostIndex (saved here after each pass, so a new process reads only the bytes a live session
 * appended since; the background indexer, burn-index.ts, runs the pass off the screen), the daily aggregates cached on disk
 * (insights/cost-days.json: a file whose size and mtime match is never parsed again), the quota history memoised by mtime/size.
 * Renderer: pure. No GitLab, no refresher.
 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { CostIndex, listAllTranscripts, type TranscriptGroup } from '../cost/index.ts';
import { costOfKey, PRICES_AS_OF } from '../cost/prices.ts';
import { lastQuota, project, quotaFile, readQuotaHistory, type Projection, type QuotaSnap } from '../cost/quota.ts';
import { readGitFs } from '../project/gitfs.ts';
import { clipW, padW, truncateVisible, visibleWidth } from '../dash/text.ts';
import { addDays, dayKey, dayLabel, dayStart, fmtSpan, hbar, heading, hhmm, lastDays, notEnough, paceText, spark, usd, weekday } from './charts.ts';
import { readCache, writeCache } from './store.ts';
import type { ReadDeps, ViewOpts, ViewOut } from './types.ts';

/** The disk cache always covers the longest period, so toggling 7 / 14 / 30 never re-parses anything. */
const HORIZON_DAYS = 30;
/**
 * A reader runs on the dashboard's thread: parse for this long at most per call, between two sessions (one session is never cut), the
 * next call carries on (the cache keeps the progress). The first build over a big history is the indexer child's (burn-index.ts).
 */
const BUDGET_MS = 400;
/** The indexer child's budget for the same pass. */
export const INDEX_COST_BUDGET_MS = 4 * 60_000;
const TOP = 5;

export interface CostProject {
  label: string;
  total: number;
  /** USD per day of the period, oldest first. */
  byDay: number[];
  /** The "other" bucket: every project beyond the top five. */
  other?: boolean;
}
export interface CostQuota {
  /** Epoch ms of the reading. */
  t: number;
  /** resetsAt is epoch SECONDS, as in quota.jsonl. */
  five?: { pct: number; resetsAt: number };
  seven?: { pct: number; resetsAt: number };
  /** Where each window is heading at its current pace (null: no pace yet, or the window is over). */
  proj: { five: Projection | null; seven: Projection | null };
  /** The 7d meter's peak per local day over the last 7 days (null: no reading that day), oldest first. */
  sevenDays: Array<number | null>;
}
export interface CostData {
  now: number;
  /** Days of the period that carry any cost. */
  daysRecorded: number;
  dayMs: number[];
  perDay: number[];
  /** Top projects by cost, then "other". */
  projects: CostProject[];
  today: number;
  /** Since Monday. */
  week: number;
  total: number;
  quota: CostQuota | null;
  /** Transcript files still waiting to be indexed (the first run over a big history takes several ticks). */
  pending: number;
}

/** Everything the reader touches, injectable so tests never reach the real transcripts, git or quota file. */
export interface CostDeps {
  groups?: () => TranscriptGroup[];
  gitRoot?: (cwd: string) => string | null;
  index?: CostIndex;
  quota?: (now: number) => { last: QuotaSnap | null; history: QuotaSnap[] };
  budgetMs?: number;
}

interface FileEntry { size: number; mtimeMs: number; project: string; byDay: Record<string, number> }
interface DiskCache { v: 1; prices: string; files: Record<string, FileEntry> }
const CACHE = 'cost-days';

let sharedIdx: CostIndex | null = null;
let memo: { key: string; data: CostData } | null = null;
let quotaMemo: { key: string; history: QuotaSnap[] } | null = null;
/** The index that counts a message once, however many transcripts copy it (a resumed session holds the one before it): what a day's total is read with. */
export const sharedCostIndex = (): CostIndex => (sharedIdx ??= CostIndex.load());
/** Forget the in-memory state (tests). */
export function resetCostMemo(): void { sharedIdx = null; memo = null; quotaMemo = null; }

/** The main-checkout root of a transcript's cwd: a ".claude/worktrees/<x>" suffix is dropped, then git says where the main checkout is. */
export function projectRoot(cwd: string | null, gitRoot: (cwd: string) => string | null = (c) => readGitFs(c)?.mainRoot ?? null): string {
  if (!cwd) return '';
  const base = cwd.replace(/\/\.claude\/worktrees\/[^/]+(\/.*)?$/, '') || cwd;
  let root: string | null = null;
  try { root = gitRoot(base); } catch { root = null; }
  return root ?? base;
}

/** Short names: the last path segment, widened to the last two where two projects share it. */
export function projectLabels(roots: string[]): Map<string, string> {
  const last = (r: string) => basename(r) || r || '(unknown)';
  const count = new Map<string, number>();
  for (const r of roots) count.set(last(r), (count.get(last(r)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const r of roots) {
    const l = last(r);
    out.set(r, (count.get(l) ?? 0) > 1 ? r.split('/').filter(Boolean).slice(-2).join('/') : l);
  }
  return out;
}

function quotaOf(now: number, deps: CostDeps): { last: QuotaSnap | null; history: QuotaSnap[] } {
  if (deps.quota) return deps.quota(now);
  let st = '';
  try { const s = statSync(quotaFile()); st = s.size + ':' + s.mtimeMs; } catch { /* no file */ }
  const key = st + '|' + dayKey(now);
  // readQuotaHistory keeps the parsed file per process (only the appended bytes are read); the 8-day slice is rebuilt once per change, not per tick
  if (!quotaMemo || quotaMemo.key !== key) quotaMemo = { key, history: st ? readQuotaHistory(addDays(now, -8)) : [] };
  return { last: st ? lastQuota() : null, history: quotaMemo.history };
}

/**
 * The readings of the window still open (the latest reset ahead): a session that sat idle reports the limits as it last saw
 * them, with the reset of a window long over. Five hour use never goes down inside its window, as in the burn report.
 */
export function openReadings(snaps: QuotaSnap[], which: 'five' | 'seven', now: number): QuotaSnap[] {
  let reset = 0;
  for (const s of snaps) { const r = s[which]?.resetsAt; if (r && r * 1000 > now && r > reset) reset = r; }
  let top = 0;
  return snaps.filter((s) => s[which] && Math.abs(s[which]!.resetsAt - reset) < 120).sort((a, b) => a.t - b.t)
    .map((s) => (which === 'seven' ? s : { ...s, five: { ...s.five!, pct: (top = Math.max(top, s.five!.pct)) } }));
}

function buildQuota(now: number, q: { last: QuotaSnap | null; history: QuotaSnap[] }): CostQuota | null {
  const last = q.last ?? q.history[q.history.length - 1] ?? null;
  if (!last || (!last.five && !last.seven)) return null;
  const keys = lastDays(now, 7).map(dayKey);
  const peaks: Array<number | null> = keys.map(() => null);
  for (const s of q.history) {
    if (!s.seven || typeof s.seven.pct !== 'number') continue;
    const i = keys.indexOf(dayKey(s.t));
    if (i >= 0) peaks[i] = Math.max(peaks[i] ?? 0, s.seven.pct);
  }
  const all = [...q.history, last];
  const five = openReadings(all, 'five', now);
  const seven = openReadings(all, 'seven', now);
  // nothing open: the last reading stands, and reads as reset
  return { t: five.at(-1)?.t ?? last.t, five: five.at(-1)?.five ?? last.five, seven: seven.at(-1)?.seven ?? last.seven, proj: { five: project(five, 'five', now), seven: project(seven, 'seven', now) }, sevenDays: peaks };
}

export function readCost(d: ReadDeps, deps: CostDeps = {}): CostData {
  const injected = Object.keys(deps).length > 0;
  const key = Math.floor(d.now / 60_000) + ':' + d.days;
  if (!injected && memo && memo.key === key && memo.data.pending === 0) return memo.data;
  let data: CostData;
  try { data = compute(d, deps); } catch { data = empty(d, deps); }
  if (!injected) memo = { key, data };
  return data;
}

function empty(d: ReadDeps, deps: CostDeps): CostData {
  const dayMs = lastDays(d.now, d.days);
  let quota: CostQuota | null = null;
  try { quota = buildQuota(d.now, quotaOf(d.now, deps)); } catch { /* none */ }
  return { now: d.now, daysRecorded: 0, dayMs, perDay: dayMs.map(() => 0), projects: [], today: 0, week: 0, total: 0, quota, pending: 0 };
}

/** Per-file daily USD, from the disk cache where size and mtime still match, else built through the shared index (which dedupes copied history). */
function indexFiles(now: number, deps: CostDeps): { files: Record<string, FileEntry>; pending: number } {
  const t0 = Date.now();
  const budget = deps.budgetMs ?? BUDGET_MS;
  const idx = deps.index ?? sharedCostIndex();
  const gitRoot = deps.gitRoot ?? ((c: string) => readGitFs(c)?.mainRoot ?? null);
  const winStart = addDays(now, -(HORIZON_DAYS - 1));
  const startKey = dayKey(winStart);
  const disk = readCache<DiskCache>(CACHE);
  const cache: Record<string, FileEntry> = disk && disk.v === 1 && disk.prices === PRICES_AS_OF && disk.files ? disk.files : {};
  const next: Record<string, FileEntry> = {};
  let dirty = !disk || disk.v !== 1 || disk.prices !== PRICES_AS_OF;
  let pending = 0;

  interface Info { p: string; size: number; mtimeMs: number; birth: number }
  const groups: Array<{ g: TranscriptGroup; infos: Info[] }> = [];
  for (const g of (deps.groups ?? listAllTranscripts)()) {
    const infos: Info[] = [];
    for (const p of [...(g.main ? [g.main] : []), ...g.subs]) {
      try {
        const s = statSync(p);
        // a file untouched since before the window cannot hold usage inside it
        if (s.mtimeMs >= winStart) infos.push({ p, size: s.size, mtimeMs: s.mtimeMs, birth: s.birthtimeMs });
      } catch { /* vanished */ }
    }
    if (infos.length) groups.push({ g, infos });
  }
  // oldest first: an original session claims its messages before the resumed copies of its history do
  groups.sort((a, b) => a.infos[0].birth - b.infos[0].birth);

  const deferred: string[] = [];
  let spent = false;
  for (const { g, infos } of groups) {
    const hit = (i: Info) => { const e = cache[i.p]; return !!e && e.size === i.size && e.mtimeMs === i.mtimeMs; };
    if (infos.every(hit)) {
      for (const i of infos) next[i.p] = cache[i.p];
      // a later build must still see these files' message ids, or a resumed copy of their history would be counted twice
      for (const i of infos) if (!idx.files.has(i.p)) deferred.push(i.p);
      continue;
    }
    if (!spent && Date.now() - t0 > budget) spent = true;
    if (spent) {
      for (const i of infos) { if (cache[i.p]) next[i.p] = cache[i.p]; if (!hit(i)) pending++; }
      continue;
    }
    for (const p of deferred.splice(0)) if (!idx.files.has(p)) idx.refresh(p);
    const states = new Map<string, ReturnType<CostIndex['refresh']>>();
    // stat taken before the parse: a file that grows meanwhile mismatches next time and is read incrementally
    for (const i of infos) states.set(i.p, idx.refresh(i.p));
    const known = infos.map((i) => cache[i.p]).find((e) => e)?.project;
    const cwd = (g.main ? (states.get(g.main) ?? idx.files.get(g.main))?.cwd : null) ?? infos.map((i) => states.get(i.p)?.cwd).find((c) => c) ?? null;
    const project = cwd ? projectRoot(cwd, gitRoot) : (known ?? '');
    for (const i of infos) {
      const st = states.get(i.p);
      const byDay: Record<string, number> = {};
      if (st) {
        for (const [day, keys] of Object.entries(st.days)) {
          if (day < startKey) continue;
          for (const [k, tok] of Object.entries(keys)) byDay[day] = (byDay[day] ?? 0) + costOfKey(k, tok);
        }
      }
      next[i.p] = { size: i.size, mtimeMs: i.mtimeMs, project, byDay };
    }
    dirty = true;
  }
  if (!dirty && Object.keys(cache).length !== Object.keys(next).length) dirty = true;
  if (dirty) { try { writeCache(CACHE, { v: 1, prices: PRICES_AS_OF, files: next } satisfies DiskCache); } catch { /* read-only state: next call rebuilds */ } }
  // the file states persist: a live session that grew is read from where it stopped, not from byte 0 (a 20 MB session with its
  // sub-agents took 24 s to parse again in every new process, on the dashboard's thread). An injected index belongs to its caller.
  if (!deps.index) { try { idx.save(); } catch { /* read-only state: the next process parses again */ } }
  return { files: next, pending };
}

function compute(d: ReadDeps, deps: CostDeps): CostData {
  const { files, pending } = indexFiles(d.now, deps);
  const dayMs = lastDays(d.now, d.days);
  const keys = dayMs.map(dayKey);
  const byRoot = new Map<string, number[]>();
  for (const e of Object.values(files)) {
    for (const [day, usdv] of Object.entries(e.byDay)) {
      const i = keys.indexOf(day);
      if (i < 0) continue;
      let row = byRoot.get(e.project);
      if (!row) byRoot.set(e.project, (row = keys.map(() => 0)));
      row[i] += usdv;
    }
  }
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const ranked = [...byRoot.entries()].map(([root, byDay]) => ({ root, byDay, total: sum(byDay) })).filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total || (a.root < b.root ? -1 : 1));
  const labels = projectLabels(ranked.map((r) => r.root));
  const projects: CostProject[] = ranked.slice(0, TOP).map((r) => ({ label: labels.get(r.root) as string, total: r.total, byDay: r.byDay }));
  const rest = ranked.slice(TOP);
  if (rest.length) {
    const byDay = keys.map((_, i) => sum(rest.map((r) => r.byDay[i])));
    projects.push({ label: 'other', total: sum(byDay), byDay, other: true });
  }
  const perDay = keys.map((_, i) => sum(projects.map((p) => p.byDay[i])));
  const monday = addDays(d.now, -((new Date(d.now).getDay() + 6) % 7));
  const week = sum(perDay.filter((_, i) => dayMs[i] >= monday));
  let quota: CostQuota | null = null;
  try { quota = buildQuota(d.now, quotaOf(d.now, deps)); } catch { /* none */ }
  return { now: d.now, daysRecorded: perDay.filter((v) => v > 0).length, dayMs, perDay, projects, today: perDay[perDay.length - 1] ?? 0, week, total: sum(perDay), quota, pending };
}

/* ---------------------------------------------------------------- renderer */

const PALETTE = [
  { code: '32', glyph: '█' },
  { code: '36', glyph: '▓' },
  { code: '35', glyph: '▒' },
  { code: '38;5;214', glyph: '░' },
  { code: '34', glyph: '▚' },
];
const OTHER = { code: '90', glyph: '▞' };
const look = (p: CostProject, i: number) => (p.other ? OTHER : PALETTE[i % PALETTE.length]);

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const share = (v: number, total: number) => (total > 0 ? v / total : 0);
const pctText = (f: number) => (f > 0 && f < 0.01 ? '<1%' : Math.round(f * 100) + '%');

/** n cells split over the values by largest remainder (the cells always add up to n). */
export function allocate(vals: number[], n: number): number[] {
  const total = vals.reduce((a, b) => a + b, 0);
  if (!(total > 0) || n <= 0) return vals.map(() => 0);
  const exact = vals.map((v) => (v / total) * n);
  const out = exact.map(Math.floor);
  let left = n - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, f: e - Math.floor(e) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (const o of order) { if (left <= 0) break; out[o.i]++; left--; }
  return out;
}

type C = ViewOpts['c'];

function barsBlock(d: CostData, width: number, c: C): string[] {
  const B = clamp(width - 15, 8, 140);
  const max = Math.max(...d.perDay, 0);
  const out = [heading('Daily cost by project (bar = busiest day)', width, c)];
  const today = dayStart(d.now);
  d.dayMs.forEach((ms, i) => {
    const total = d.perDay[i];
    const wk = new Date(ms).getDay();
    const label = padW(dayLabel(ms), 5);
    const lab = ms === today ? c('1', label) : wk === 0 || wk === 6 ? c('90', label) : label;
    let bar = '';
    if (total > 0 && max > 0) {
      const n = Math.max(1, Math.round((total / max) * B));
      const cells = allocate(d.projects.map((p) => p.byDay[i]), n);
      d.projects.forEach((p, k) => { if (cells[k] > 0) { const l = look(p, k); bar += c(l.code, l.glyph.repeat(cells[k])); } });
    }
    out.push(' ' + lab + ' ' + bar + (total > 0 ? ' ' + usd(total) : c('90', '–')));
  });
  return out;
}

function projectsBlock(d: CostData, width: number, c: C): string[] {
  const n = d.dayMs.length;
  let nameW = clamp(Math.max(5, ...d.projects.map((p) => visibleWidth(p.label))), 8, 18);
  // " ▒ name spark $total  42%" then the share bar in what is left; the name gives way before the spark does
  const fixed = (nw: number) => 1 + 1 + 1 + nw + 1 + n + 1 + 7 + 1 + 4;
  while (fixed(nameW) > width && nameW > 6) nameW--;
  const barW = clamp(width - fixed(nameW) - 2, 0, 28);
  const maxShare = Math.max(...d.projects.map((p) => share(p.total, d.total)), 0);
  const out = [heading('By project (1 cell = 1 day, oldest left)', width, c)];
  const row = (glyph: string, name: string, sp: string, total: number, f: number, bar: string) =>
    ' ' + glyph + ' ' + padW(clipW(name, nameW), nameW) + ' ' + sp + ' ' + padW(usd(total), 7, true) + ' ' + padW(pctText(f), 4, true) + (bar ? ' ' + bar : '');
  d.projects.forEach((p, k) => {
    const l = look(p, k);
    const f = share(p.total, d.total);
    out.push(row(c(l.code, l.glyph), p.label, c(l.code, spark(p.byDay)), p.total, f, barW >= 6 && maxShare > 0 ? c(l.code, hbar(f / maxShare, barW)) : ''));
  });
  out.push(row(' ', 'total', c('90', spark(d.perDay)), d.total, 1, ''));
  return out;
}

const meterColor = (pct: number) => (pct >= 85 ? '31' : pct >= 60 ? '38;5;214' : '32');

function meter(pct: number, w: number, c: C): string {
  const bar = hbar(clamp(pct, 0, 100) / 100, w);
  const fill = visibleWidth(bar);
  return (bar ? c(meterColor(pct), bar) : '') + c('90', '░'.repeat(Math.max(0, w - fill)));
}

function resetText(win: 'five' | 'seven', resetsAt: number, now: number): string {
  const at = resetsAt * 1000;
  if (at <= now) return 'window reset, waiting for a new reading';
  const clock = win === 'five' ? hhmm(at) : weekday(at) + ' ' + hhmm(at);
  return 'resets in ' + fmtSpan(at - now) + ' (' + clock + ')';
}

export function quotaBlock(d: CostData, width: number, now: number, c: C): string[] {
  const out = [heading('Subscription quota', width, c)];
  const q = d.quota;
  if (!q) return [...out, ' ' + c('90', 'no quota reading yet (the statusline records it while a session runs)')];
  const M = clamp(width - 40, 8, 40);
  const rowOf = (name: string, win: 'five' | 'seven') => {
    const w = q[win];
    if (!w) return ' ' + name + '  ' + c('90', 'no reading');
    const stale = w.resetsAt * 1000 <= now;
    const pct = stale ? 0 : w.pct;
    return ' ' + name + '  ' + meter(pct, M, c) + ' ' + padW(Math.round(pct) + '%', 4, true) + '  ' + c('90', resetText(win, w.resetsAt, now));
  };
  const paceOf = (win: 'five' | 'seven') => {
    const p = paceText(q.proj[win], win, now);
    return p ? [' '.repeat(5) + c(p.hot ? '31' : p.warm ? '38;5;214' : '32', clipW('↳ ' + p.text, Math.max(10, width - 6)))] : [];
  };
  out.push(rowOf('5h', 'five'), ...paceOf('five'), rowOf('7d', 'seven'), ...paceOf('seven'));
  const sp = spark(q.sevenDays, { lo: 0, hi: 100 });
  const peak = q.sevenDays.filter((v): v is number => v !== null);
  out.push(' ' + c('36', sp) + '  ' + c('90', 'the 7d meter, peak per day' + (peak.length ? ' (' + Math.round(Math.max(...peak)) + '% at most)' : '')));
  return out;
}

function sideBySide(left: string[], lw: number, right: string[], gap: number): string[] {
  const n = Math.max(left.length, right.length);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = right[i];
    out.push(r === undefined ? (left[i] ?? '') : padW(left[i] ?? '', lw) + ' '.repeat(gap) + r);
  }
  return out;
}

function legendOf(d: CostData, w: number): string {
  if (!d.projects.length) return 'daily cost per project from the transcripts, estimated at list prices (not a bill)';
  const names = d.projects.map((p, i) => look(p, i).glyph + ' ' + p.label).join('  ');
  return clipW(names + '  ·  bar = busiest day  ·  estimated at list prices, not a bill', Math.max(20, w - 2));
}

export function costView(d: CostData, o: ViewOpts): ViewOut {
  const { c } = o;
  const W = Math.max(20, o.w - 1);
  const legend = legendOf(d, o.w);
  let lines: string[];
  if (d.daysRecorded < 1) {
    lines = [' ' + c('90', notEnough(d.daysRecorded))];
    if (d.pending > 0) lines.push(' ' + c('90', 'indexing transcripts: ' + d.pending + ' file' + (d.pending === 1 ? '' : 's') + ' left, the figures grow on each refresh'));
    if (d.quota) lines.push('', ...quotaBlock(d, W, o.now, c));
  } else {
    const avg = d.total / d.daysRecorded;
    const b = (s: string) => c('1', s);
    lines = [' Today ' + b(usd(d.today)) + '   This week ' + b(usd(d.week)) + '   Last ' + d.dayMs.length + ' days ' + b(usd(d.total)) + c('90', '   avg ' + usd(avg) + ' per day with cost')];
    if (d.pending > 0) lines.push(' ' + c('90', 'indexing transcripts: ' + d.pending + ' file' + (d.pending === 1 ? '' : 's') + ' left, the figures grow on each refresh'));
    lines.push('');
    // the project rows need about 30 cells plus one per day of the period
    const minR = d.dayMs.length + 34;
    if (o.w >= 150 && o.w - 4 - minR >= 70) {
      const gap = 3;
      const L = Math.min(Math.floor((W - gap) * 0.58), W - gap - minR);
      const R = W - gap - L;
      lines.push(...sideBySide(barsBlock(d, L, c), L, [...projectsBlock(d, R, c), '', ...quotaBlock(d, R, o.now, c)], gap));
    } else {
      lines.push(...quotaBlock(d, W, o.now, c), '', ...barsBlock(d, W, c), '', ...projectsBlock(d, W, c));
    }
  }
  return { lines: lines.map((l) => truncateVisible(l, o.w)), legend };
}
