/**
 * View 7, token burn: one 5-hour quota window at a time (↑↓ pick the current one, an earlier one, or the last 24 hours), as
 *  (a) the 5h quota percentage filling over the window, from the statusline samples in quota.jsonl, the reset time marked;
 *  (b) under it, stacked burn per 5-10 minute cell by session (sub-agents folded into their parent), so a burst stands out, with the
 *      top burst annotated ("11:00-11:10 · 2.1M tok · mostly Switchboard upgrades (9 sub-agents)");
 *  (c) a table of the hungriest sessions of the window: tokens, cost, share, sub-agents spawned, peak 10-minute burn.
 * Tokens here are the fresh ones (input + output + cache writes): cache reads are a hundred times more numerous and say little about
 * a quota; cost counts every kind at list prices. Per-message timestamps come from the transcripts (src/cost/transcript.ts parses
 * the usage), read incrementally from a byte offset and kept per file in insights/burn.json as 5-minute buckets over 48 hours.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { listAllTranscripts, type TranscriptGroup } from '../cost/index.ts';
import { costOfKey, PRICES_AS_OF, requestKey } from '../cost/prices.ts';
import { project, quotaFile, readQuotaHistory, type QuotaSnap } from '../cost/quota.ts';
import { tokensOfUsage } from '../cost/transcript.ts';
import { clipW, padW } from '../dash/text.ts';
import { HOUR_MS, SPARK, dayKey, dayLabel, fmtSpan, heading, hhmm, notEnough, paceText, usd } from './charts.ts';
import { readCache, writeCache } from './store.ts';
import type { ReadDeps, ViewOpts, ViewOut } from './types.ts';

export const BUCKET_MS = 5 * 60_000;
export const FIVE_H = 5 * HOUR_MS;
/** What the disk cache keeps. */
const HORIZON_MS = 48 * HOUR_MS;
/** One pass of the background indexer (sb insights --index); its first run over a big history takes a few of them. */
export const INDEX_BUDGET_MS = 5 * 60_000;
/** The indexer saves its progress at least this often, so a pass cut short loses little. */
const SAVE_EVERY_MS = 4000;
/** The view only reads the index; a file this far behind it (bytes unread) is reported as "indexing". Live sessions are always a little behind. */
const BEHIND_NOTE = 1024 * 1024;
const BLOCK = 8 * 1024 * 1024;

export interface BurnBucket { tok: number; usd: number }
/** One transcript file's burn: 5-minute buckets (epoch ms of the bucket start) and where reading stopped. */
export interface BurnFile {
  session: string;
  sub: boolean;
  cwd: string | null;
  title: string | null;
  size: number;
  mtimeMs: number;
  /** Bytes consumed (always at the start of a line). */
  offset: number;
  tail: string[];
  buckets: Record<string, BurnBucket>;
}
export interface BurnWindow { label: string; start: number; end: number; kind: 'quota' | '24h' | 'last5h' }
export interface BurnData {
  now: number;
  windows: BurnWindow[];
  files: BurnFile[];
  quota: QuotaSnap[];
  titles: Record<string, string>;
  /** Transcript files still to be read (a first run over a big history takes several ticks). */
  pending: number;
  daysRecorded: number;
}

export interface BurnDeps {
  groups?: () => TranscriptGroup[];
  quota?: (since: number) => QuotaSnap[];
  /** Read transcripts for this long and save the index (the tests). Absent: the view's read-only look at the index, nothing is parsed or written. */
  budgetMs?: number;
  /** The background indexer: reads for INDEX_BUDGET_MS, saving as it goes. */
  index?: boolean;
}

/* ---------- reading transcripts ---------- */

const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/;

export const bucketOf = (t: number): number => Math.floor(t / BUCKET_MS) * BUCKET_MS;

/** Pure: fold one transcript line into a file's buckets. Counts a message once (every content block repeats its usage). */
export function ingestBurnLine(f: BurnFile, line: string, seen: Set<string>, horizonStart: number): void {
  if (f.cwd === null) {
    const m = CWD_RE.exec(line);
    if (m) { try { f.cwd = JSON.parse('"' + m[1] + '"'); } catch { /* next line */ } }
  }
  if (line.includes('"custom-title"') || line.includes('"ai-title"')) {
    try {
      const j = JSON.parse(line);
      if (j.type === 'custom-title' && typeof j.customTitle === 'string') f.title = j.customTitle;
      else if (j.type === 'ai-title' && typeof j.aiTitle === 'string' && !f.title) f.title = j.aiTitle;
    } catch { /* partial line */ }
    return;
  }
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let j: any;
  try { j = JSON.parse(line); } catch { return; }
  if (j?.type !== 'assistant') return;
  const m = j.message;
  const model = m?.model;
  if (!m?.usage || typeof model !== 'string' || model === '<synthetic>') return;
  const id: string = typeof m.id === 'string' ? m.id : String(j.uuid ?? '');
  if (id && seen.has(id)) return;
  if (id) seen.add(id);
  const at = Date.parse(j.timestamp);
  if (!Number.isFinite(at) || at < horizonStart) return;
  const t = tokensOfUsage(m.usage);
  const key = requestKey(model, t, m.usage.speed === 'fast');
  const b = (f.buckets[String(bucketOf(at))] ??= { tok: 0, usd: 0 });
  b.tok += t.input + t.output + t.cacheWrite5m + t.cacheWrite1h;
  b.usd += costOfKey(key, t);
}

/** Reads what was appended to a file since `prev` (all of it for a new one), stopping at the deadline; null when it cannot be opened. */
export function advanceBurn(path: string, prev: BurnFile | null, fresh: () => BurnFile, horizonStart: number, deadline: number): BurnFile | null {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const f = prev && prev.offset <= size ? prev : fresh();
    if (f.offset === size) { f.size = size; return f; }
    const seen = new Set(f.tail);
    const block = Buffer.allocUnsafe(BLOCK);
    let pos = f.offset;
    let carry: Buffer = Buffer.alloc(0);
    while (pos < size && Date.now() < deadline) {
      const n = readSync(fd, block, 0, Math.min(BLOCK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, block.subarray(0, n)]) : block.subarray(0, n);
      const nl = buf.lastIndexOf(10);
      if (nl < 0) { carry = Buffer.from(buf); continue; }
      for (const line of buf.subarray(0, nl).toString('utf8').split('\n')) if (line) ingestBurnLine(f, line, seen, horizonStart);
      carry = Buffer.from(buf.subarray(nl + 1));
      f.offset = pos - carry.length;
    }
    f.size = size;
    f.tail = [...seen].slice(-64);
    return f;
  } finally { closeSync(fd); }
}

interface DiskCache { v: 1; prices: string; files: Record<string, BurnFile> }
const CACHE = 'burn';
let memo: { key: string; data: BurnData } | null = null;
export function resetBurnMemo(): void { memo = null; }

/* ---------- windows ---------- */

/** Pure: the 5-hour windows the quota samples name (newest first), the current one first (a synthetic "last 5h" when none is known), then the last 24 hours. */
export function burnWindows(quota: QuotaSnap[], now: number): BurnWindow[] {
  const ends = new Set<number>();
  for (const s of quota) if (s.five && typeof s.five.resetsAt === 'number') ends.add(Math.round(s.five.resetsAt / 60) * 60 * 1000);
  const list = [...ends].filter((e) => e > now - HORIZON_MS && e - FIVE_H < now).sort((a, b) => b - a);
  const out: BurnWindow[] = list.map((end) => ({ label: windowLabel(end - FIVE_H, end, now), start: end - FIVE_H, end, kind: 'quota' }));
  if (!out.length || out[0].end <= now) out.unshift({ label: 'last 5h', start: now - FIVE_H, end: now, kind: 'last5h' });
  out.push({ label: 'last 24h', start: now - 24 * HOUR_MS, end: now, kind: '24h' });
  return out;
}
function windowLabel(start: number, end: number, now: number): string {
  const day = dayKey(start) === dayKey(now) ? '' : dayLabel(start) + ' ';
  return day + hhmm(start) + '–' + hhmm(end) + (end > now && start <= now ? ' (current)' : '');
}

/**
 * The readings that speak for one window. A session that sat idle reports the limit as it last saw it, with that window's reset:
 * only the readings naming this reset count, and use never goes down inside a window. The other windows keep every reading.
 */
export function windowQuota(quota: QuotaSnap[], win: BurnWindow): QuotaSnap[] {
  if (win.kind !== 'quota') return quota;
  let top = 0;
  return quota.filter((s) => s.five && Math.round(s.five.resetsAt / 60) * 60_000 === win.end).sort((a, b) => a.t - b.t)
    .map((s) => ({ ...s, five: { ...s.five!, pct: (top = Math.max(top, s.five!.pct)) } }));
}

/* ---------- the reader ---------- */

export function readBurn(d: ReadDeps, deps: BurnDeps = {}): BurnData {
  const injected = Object.keys(deps).length > 0;
  const key = Math.floor(d.now / 60_000) + ':' + d.sessions.length;
  if (!injected && memo && memo.key === key && memo.data.pending === 0) return memo.data;
  const data = compute(d, deps);
  if (!injected) memo = { key, data };
  return data;
}

/** The background indexer's pass: reads whatever the transcripts gained since the last one and saves the index. Used by `sb insights --index`. */
export function indexBurn(now: number, deps: BurnDeps = {}): BurnData {
  return compute({ now, sessions: [] }, { ...deps, index: true });
}

function compute(d: Pick<ReadDeps, 'now' | 'sessions'>, deps: BurnDeps): BurnData {
  const persist = !!deps.index || deps.budgetMs !== undefined;
  const t0 = Date.now();
  const deadline = t0 + (deps.budgetMs ?? (deps.index ? INDEX_BUDGET_MS : 0));
  let savedAt = t0;
  const horizonStart = bucketOf(d.now - HORIZON_MS);
  let quota: QuotaSnap[] = [];
  try {
    if (deps.quota) quota = deps.quota(d.now - HORIZON_MS - FIVE_H);
    else { statSync(quotaFile()); quota = readQuotaHistory(d.now - HORIZON_MS - FIVE_H); }
  } catch { quota = []; }
  const disk = readCache<DiskCache>(CACHE);
  const cache: Record<string, BurnFile> = disk && disk.v === 1 && disk.prices === PRICES_AS_OF && disk.files ? disk.files : {};
  const next: Record<string, BurnFile> = {};
  let dirty = persist && (!disk || disk.v !== 1 || disk.prices !== PRICES_AS_OF);
  const save = (files: Record<string, BurnFile>): void => { try { writeCache(CACHE, { v: 1, prices: PRICES_AS_OF, files } satisfies DiskCache); } catch { /* unwritable */ } };
  let pending = 0;
  const groups = (() => { try { return (deps.groups ?? listAllTranscripts)(); } catch { return []; } })();
  for (const g of groups) {
    for (const p of [...(g.main ? [g.main] : []), ...g.subs]) {
      let st: { size: number; mtimeMs: number };
      try { st = statSync(p); } catch { continue; }
      // a file untouched for 48 hours cannot hold a message inside the horizon
      if (st.mtimeMs < horizonStart) continue;
      const prev = cache[p] ?? null;
      const sub = p !== g.main;
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.offset === st.size) { next[p] = prev; continue; }
      if (!persist) {
        // the view: what the indexer has not reached yet is shown as it was, and counted as pending when it is a lot
        if (prev) next[p] = prev;
        if (st.size - (prev?.offset ?? 0) > BEHIND_NOTE) pending++;
        continue;
      }
      if (Date.now() >= deadline) { pending++; if (prev) next[p] = prev; continue; }
      const fresh = (): BurnFile => ({ session: g.id, sub, cwd: null, title: null, size: 0, mtimeMs: 0, offset: 0, tail: [], buckets: {} });
      let f: BurnFile | null = prev;
      // a huge transcript is read in slices of a few seconds so the index is saved in between
      do {
        f = advanceBurn(p, f, fresh, horizonStart, deps.index ? Math.min(deadline, Date.now() + SAVE_EVERY_MS) : deadline);
        if (!f) break;
        f.mtimeMs = st.mtimeMs;
        // old buckets fall out of the horizon
        for (const k of Object.keys(f.buckets)) if (Number(k) < horizonStart) delete f.buckets[k];
        next[p] = f;
        dirty = true;
        if (deps.index && Date.now() - savedAt >= SAVE_EVERY_MS) { save({ ...cache, ...next }); savedAt = Date.now(); }
      } while (deps.index && f.offset < f.size && Date.now() < deadline);
      if (!f) continue;
      if (f.offset < f.size) pending++;
    }
  }
  if (persist) for (const k of Object.keys(cache)) if (!(k in next)) dirty = true;
  if (dirty) save(next);
  const files = Object.values(next).filter((f) => Object.keys(f.buckets).length > 0);
  const days = new Set<string>();
  for (const f of files) for (const k of Object.keys(f.buckets)) days.add(dayKey(Number(k)));
  return {
    now: d.now,
    windows: burnWindows(quota, d.now),
    files,
    quota,
    titles: Object.fromEntries(d.sessions.map((s) => [s.id, s.title])),
    pending,
    daysRecorded: days.size,
  };
}

/* ---------- pure aggregation ---------- */

export interface SessionBurn { id: string; title: string; tokens: number; usd: number; share: number; subs: number; peak: number }
export interface BurnCells {
  n: number;
  cellMs: number;
  /** Per cell, the value per session id (tokens or USD). */
  cells: Array<Map<string, number>>;
  sessions: SessionBurn[];
  totalTok: number;
  totalUsd: number;
  /** The busiest 10 minutes (two buckets in a row) by tokens. */
  burst: { from: number; tok: number; session: string | null; subs: number; share: number } | null;
}

const dirName = (cwd: string | null, id: string) => (cwd ? basename(cwd.split('/.claude/worktrees/')[0]) : '') || id.slice(0, 8);

/** Pure: a window's cells and its sessions from the files' buckets. */
export function burnCells(d: Pick<BurnData, 'files' | 'titles'>, win: { start: number; end: number }, n: number, byUsd: boolean): BurnCells {
  const len = win.end - win.start;
  const cellMs = Math.max(BUCKET_MS, Math.ceil(len / Math.max(1, n) / BUCKET_MS) * BUCKET_MS);
  const count = Math.max(1, Math.ceil(len / cellMs));
  const cells: Array<Map<string, number>> = Array.from({ length: count }, () => new Map());
  interface Acc { tok: number; usd: number; titles: string[]; cwd: string | null; subFiles: Set<number>; buckets: Map<number, number> }
  const per = new Map<string, Acc>();
  let totalTok = 0;
  let totalUsd = 0;
  d.files.forEach((f, fi) => {
    for (const [k, b] of Object.entries(f.buckets)) {
      const t = Number(k);
      if (t + BUCKET_MS <= win.start || t >= win.end) continue;
      const ci = Math.min(count - 1, Math.max(0, Math.floor((t + BUCKET_MS / 2 - win.start) / cellMs)));
      cells[ci].set(f.session, (cells[ci].get(f.session) ?? 0) + (byUsd ? b.usd : b.tok));
      const s: Acc = per.get(f.session) ?? { tok: 0, usd: 0, titles: [], cwd: null, subFiles: new Set<number>(), buckets: new Map<number, number>() };
      s.tok += b.tok;
      s.usd += b.usd;
      s.buckets.set(t, (s.buckets.get(t) ?? 0) + b.tok);
      if (f.sub) s.subFiles.add(fi);
      if (!f.sub && f.title && !s.titles.length) s.titles.push(f.title);
      if (!f.sub && f.cwd) s.cwd = f.cwd;
      per.set(f.session, s);
      totalTok += b.tok;
      totalUsd += b.usd;
    }
  });
  const peakOf = (m: Map<number, number>): number => { let best = 0; for (const [t, v] of m) best = Math.max(best, v + (m.get(t + BUCKET_MS) ?? 0)); return best; };
  const sessions: SessionBurn[] = [...per.entries()].map(([id, s]) => ({
    id, title: d.titles[id] ?? s.titles[0] ?? dirName(s.cwd, id) + ' ' + id.slice(0, 4), tokens: s.tok, usd: s.usd,
    share: totalUsd > 0 ? s.usd / totalUsd : 0, subs: s.subFiles.size, peak: peakOf(s.buckets),
  })).sort((a, b) => b.tokens - a.tokens);
  // the busiest 10 minutes of the whole window, over every session
  const all = new Map<number, number>();
  for (const f of d.files) for (const [k, b] of Object.entries(f.buckets)) { const t = Number(k); if (t + BUCKET_MS > win.start && t < win.end) all.set(t, (all.get(t) ?? 0) + b.tok); }
  let burst: BurnCells['burst'] = null;
  for (const [t, v] of all) {
    const tok = v + (all.get(t + BUCKET_MS) ?? 0);
    if (tok > (burst?.tok ?? 0)) burst = { from: t, tok, session: null, subs: 0, share: 0 };
  }
  if (burst) {
    const lo = burst.from;
    const hi = lo + 2 * BUCKET_MS;
    const by = new Map<string, number>();
    for (const f of d.files) for (const [k, b] of Object.entries(f.buckets)) { const t = Number(k); if (t >= lo && t < hi) by.set(f.session, (by.get(f.session) ?? 0) + b.tok); }
    const top = [...by.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) {
      burst.session = top[0];
      burst.share = top[1] / Math.max(1, burst.tok);
      burst.subs = new Set(d.files.flatMap((f, i) => (f.sub && f.session === top[0] && Object.keys(f.buckets).some((k) => Number(k) >= lo && Number(k) < hi) ? [i] : []))).size;
    }
  }
  return { n: count, cellMs, cells, sessions, totalTok, totalUsd, burst };
}

/** Pure: the 5h percentage at the end of each cell (the latest sample at or before it, inside the window); null where none was read yet or the cell is in the future. */
export function quotaCells(quota: QuotaSnap[], win: BurnWindow, n: number, cellMs: number, now: number): Array<number | null> {
  const snaps = quota.filter((s) => s.five && s.t >= win.start && s.t <= win.end).sort((a, b) => a.t - b.t);
  const out: Array<number | null> = [];
  let k = 0;
  let cur: number | null = null;
  for (let i = 0; i < n; i++) {
    const end = win.start + (i + 1) * cellMs;
    if (win.start + i * cellMs > now) { out.push(null); continue; }
    while (k < snaps.length && snaps[k].t <= end) cur = snaps[k++].five!.pct;
    out.push(cur);
  }
  return out;
}

/* ---------- the renderer ---------- */

const PALETTE = ['36', '33', '35', '32', '34'];
const OTHER = '90';
const fmtTok = (n: number): string => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'G' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n)));

/** One stacked column of `rows` cells, bottom first: each row's glyph is the segment that owns most of it, partial blocks on top. */
export function stackColumn(segs: Array<{ v: number; code: string }>, max: number, rows: number): Array<{ g: string; code: string } | null> {
  const total = segs.reduce((a, s) => a + s.v, 0);
  const eighths = max > 0 ? Math.round((total / max) * rows * 8) : 0;
  const out: Array<{ g: string; code: string } | null> = [];
  const bounds: Array<{ upTo: number; code: string }> = [];
  let acc = 0;
  for (const s of segs) { acc += s.v; bounds.push({ upTo: total > 0 ? (acc / total) * eighths : 0, code: s.code }); }
  for (let r = 0; r < rows; r++) {
    const cover = Math.max(0, Math.min(8, eighths - r * 8));
    if (cover <= 0 && !(total > 0 && r === 0)) { out.push(null); continue; }
    const mid = r * 8 + Math.max(1, cover) / 2;
    const own = bounds.find((b) => mid <= b.upTo) ?? bounds[bounds.length - 1];
    out.push({ g: cover >= 8 ? '█' : SPARK[Math.max(0, cover - 1)], code: own.code });
  }
  return out;
}

/** The colour of a session in the burn chart: the four hungriest have their own. */
export const burnCode = (bc: BurnCells, id: string): string => { const i = bc.sessions.findIndex((s) => s.id === id); return i >= 0 && i < 4 ? PALETTE[i] : OTHER; };

/** (a) the quota filling over the window, (b) the burn per cell stacked by session with its ruler and top burst. `cw`: columns a cell. */
export function burnCharts(d: BurnData, win: BurnWindow, bc: BurnCells, o: ViewOpts, size: { qrows: number; brows: number; cw: number }): string[] {
  const { qrows, brows, cw } = size;
  const byUsd = o.mode === 'waiting';
  const labelW = 6;
  const lines: string[] = [];
  const mine = windowQuota(d.quota, win);
  const qc = quotaCells(mine, win, bc.n, bc.cellMs, o.now);
  const colQ = (pct: number | null) => (pct === null ? null : stackColumn([{ v: pct, code: pct >= 85 ? '31' : pct >= 60 ? '38;5;214' : '32' }], 100, qrows));
  const qcols = qc.map(colQ);
  for (let r = qrows - 1; r >= 0; r--) {
    const label = r === qrows - 1 ? '100%' : r === 0 ? '  0%' : '';
    lines.push(' ' + o.c('90', padW(label, labelW)) + qcols.map((c) => { const x = c?.[r]; return x ? o.c(x.code, x.g.repeat(cw)) : ' '.repeat(cw); }).join('') + (r === qrows - 1 && win.end > o.now && win.kind === 'quota' && 1 + labelW + bc.n * cw + 13 <= o.w ? o.c('90', '┤ reset ' + hhmm(win.end)) : ''));
  }
  // (b) the burn
  lines.push('');
  const top = bc.sessions.slice(0, 4).map((s) => s.id);
  const code = (id: string) => { const i = top.indexOf(id); return i >= 0 ? PALETTE[i] : OTHER; };
  const totals = bc.cells.map((m) => [...m.values()].reduce((a, b) => a + b, 0));
  const max = Math.max(...totals, 0.0000001);
  const cols = bc.cells.map((m) => {
    const segs = [...top.map((id) => ({ v: m.get(id) ?? 0, code: code(id) })), { v: [...m.entries()].filter(([id]) => !top.includes(id)).reduce((a, [, v]) => a + v, 0), code: OTHER }].filter((s) => s.v > 0);
    return segs.length ? stackColumn(segs, max, brows) : null;
  });
  for (let r = brows - 1; r >= 0; r--) {
    const label = r === brows - 1 ? padW(byUsd ? usd(max) : fmtTok(max), labelW) : ' '.repeat(labelW);
    lines.push(' ' + o.c('90', label) + cols.map((c) => { const x = c?.[r]; return x ? o.c(x.code, x.g.repeat(cw)) : r === 0 ? o.c('90', '·'.repeat(cw)) : ' '.repeat(cw); }).join(''));
  }
  // the ruler, now and the top burst
  let ruler = '';
  const step = 12;
  for (let i = 0; i < bc.n; i += step) ruler += padW(hhmm(win.start + i * bc.cellMs), Math.min(step, bc.n - i) * cw);
  lines.push(' ' + ' '.repeat(labelW) + o.c('90', ruler));
  if (bc.burst) {
    const bi = Math.min(bc.n - 1, Math.max(0, Math.floor((bc.burst.from - win.start) / bc.cellMs)));
    const sess = bc.burst.session ? bc.sessions.find((s) => s.id === bc.burst!.session) : null;
    lines.push(' ' + ' '.repeat(labelW + bi * cw) + o.c('1;31', '▲'));
    lines.push(' ' + o.c('1', 'top burst') + ' ' + hhmm(bc.burst.from) + '–' + hhmm(bc.burst.from + 2 * BUCKET_MS) + ' · ' + fmtTok(bc.burst.tok) + ' tok' + (sess ? ' · mostly ' + clipW(sess.title, Math.max(12, o.w - 70)) + (bc.burst.subs ? ' (' + bc.burst.subs + ' sub-agent' + (bc.burst.subs === 1 ? '' : 's') + ')' : '') + (bc.burst.share < 0.6 ? o.c('90', ' ' + Math.round(bc.burst.share * 100) + '%') : '') : ''));
  }
  return lines;
}

export function burnView(d: BurnData, o: ViewOpts): ViewOut {
  const byUsd = o.mode === 'waiting';
  const legend = '5h quota %, then burn per cell by session (' + (byUsd ? 'cost at list prices' : 'fresh tokens, no cache reads') + ') · ↑↓ pick a window · m: ' + (byUsd ? 'tokens' : 'cost');
  const sel = Math.max(0, Math.min(d.windows.length - 1, o.sel));
  const win = d.windows[sel];
  const count = d.windows.length;
  const lines: string[] = [];
  const labelW = 6;
  const n = Math.max(20, Math.min(150, o.w - labelW - 4));
  const bc = burnCells(d, win, n, byUsd);
  if (bc.totalTok === 0) {
    const pend = d.pending ? ' · indexing transcripts: ' + d.pending + ' file' + (d.pending === 1 ? '' : 's') + ' left' : '';
    return { lines: [' ' + o.c('90', notEnough(d.daysRecorded, 'a burn chart') + ' · nothing burned in ' + win.label + pend)], legend, count };
  }
  // the window picker
  const pick = d.windows.slice(0, 7).map((w, i) => (i === sel ? o.c('1;7', ' ' + w.label + ' ') : o.c('90', w.label))).join('  ');
  lines.push(' ' + pick + (count > 7 ? o.c('90', '  … ' + (count - 7) + ' more (↓)') : ''));
  const inWin = (s: QuotaSnap) => s.five && s.t >= win.start && s.t <= win.end;
  const mine = windowQuota(d.quota, win);
  const first = mine.filter(inWin).sort((a, b) => a.t - b.t);
  const nowPct = first.length ? first[first.length - 1].five!.pct : null;
  lines.push(' ' + [
    win.kind === 'quota' ? '5h window ' + hhmm(win.start) + '–' + hhmm(win.end) + (win.end > o.now ? ' · resets in ' + fmtSpan(win.end - o.now) : ' · over') : win.label,
    nowPct !== null ? 'quota ' + nowPct + '%' + (first.length > 1 ? ' (from ' + first[0].five!.pct + '%)' : '') : 'no quota sample',
    fmtTok(bc.totalTok) + ' tok · ' + usd(bc.totalUsd),
    'cells of ' + fmtSpan(bc.cellMs),
  ].join(o.c('90', '  ·  ')));
  if (win.kind === 'quota' && win.end > o.now) {
    for (const [name, which] of [['5h', 'five'], ['7d', 'seven']] as const) {
      const p = paceText(project(which === 'five' ? mine : d.quota, which, o.now), which, o.now);
      if (p) lines.push(' ' + name + ' ' + o.c(p.hot ? '31' : p.warm ? '38;5;214' : '32', clipW(p.text, Math.max(10, o.w - 6))));
    }
  }
  lines.push('');
  // a cell is drawn 1-3 columns wide so the chart uses the width (a 5h window has only 60 five-minute cells)
  const cw = Math.max(1, Math.min(3, Math.floor((o.w - labelW - 18) / bc.n)));
  lines.push(...burnCharts(d, win, bc, o, { qrows: 4, brows: Math.max(4, Math.min(8, Math.floor(o.h / 4))), cw }));
  // (c) the table
  lines.push('');
  lines.push(heading('hungriest sessions · ' + win.label, o.w - 1, o.c));
  const titleW = Math.max(16, Math.min(60, o.w - 66));
  lines.push(o.c('90', ' ' + padW('', 4) + padW('session', titleW) + padW('tokens', 9, true) + padW('cost', 9, true) + padW('of cost', 8, true) + padW('sub-agents', 12, true) + padW('peak 10m', 11, true)));
  const rowsMax = Math.max(4, Math.min(10, o.h - lines.length - 1));
  bc.sessions.slice(0, rowsMax).forEach((s, i) => {
    const mark = i < 4 ? o.c(PALETTE[i], '██') : o.c(OTHER, '██');
    lines.push(' ' + mark + '  ' + padW(clipW(s.title, titleW), titleW) + padW(fmtTok(s.tokens), 9, true) + padW(usd(s.usd), 9, true) + padW(Math.round(s.share * 100) + '%', 8, true) + padW(s.subs ? String(s.subs) : o.c('90', '–'), 12, true) + padW(fmtTok(s.peak), 11, true));
  });
  if (bc.sessions.length > rowsMax) lines.push(o.c('90', '    … ' + (bc.sessions.length - rowsMax) + ' more'));
  if (d.pending) lines.push(o.c('90', ' indexing transcripts: ' + d.pending + ' file' + (d.pending === 1 ? '' : 's') + ' left (the figures grow as they are read)'));
  return { lines, legend, count };
}
