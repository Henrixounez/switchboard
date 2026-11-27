/**
 * The job history grid (owner-approved mock 2026-11-27): H on a default-branch line of the GitLab tab. One row per job (shards grouped:
 * "test:unit:api 2"), one cell per pipeline of the default branch (the newest GRID_COLS, oldest → newest: ▪ green, ✗ failed, ⊘ skipped
 * or canceled, ○ not finished, · absent), the median duration, a duration sparkline ▁▂▃▄▅▆▇, the fail count, the coverage % with its
 * delta, and a note (slower, flaky?). Rows that are all green and flat fold into "N steady jobs". A glance, no cursor: H / ← / esc close it.
 *
 * Data, no call of its own: the release watcher's master runs (release.json, pinned projects: every default-branch pipeline whose jobs
 * it read) and lot 3's job history (beyond.json jobHistory: green runs plus, since 2026-11-27, failed and canceled ones, with coverage
 * and ref), merged by pipeline id.
 */
import type { BeyondEntry } from '../gitlab/lot3-cache.ts';
import type { JobRun } from '../gitlab/parse.ts';
import type { MasterRun, ReleaseState } from '../gitlab/release-watch.ts';
import { fmtDuration } from '../gitlab/session.ts';
import type { CiStatus } from '../gitlab/types.ts';
import { clipW, padW, truncateVisible } from './text.ts';

export const GRID_COLS = 24;
const SPARK = '▁▂▃▄▅▆▇';

export interface GridInput {
  project: string;
  ref: string;
  runs: MasterRun[];
  history: JobRun[];
}

interface Cell { s: CiStatus; d: number | null; c: number | null }
export interface GridColumn { id: number; status: CiStatus; ciSecs: number | null; jobs: Map<string, Cell[]> }
export interface GridRow { name: string; cells: Array<CiStatus | null>; median: number | null; trend: string; fails: number; coverage: string; note: string; steady: boolean }

/** The grid inputs of every project with a default-branch read, from the caches the runner already loaded. */
export function gridInputs(beyond: Record<string, BeyondEntry>, rs: ReleaseState | null): Record<string, GridInput> {
  const out: Record<string, GridInput> = {};
  for (const [pp, b] of Object.entries(beyond)) {
    const runs = rs?.watch[pp]?.runs ?? [];
    const history = [...(b.jobHistory?.runs ?? []), ...(b.jobHistory?.other ?? [])];
    if (!runs.length && !history.length) continue;
    out[pp] = { project: pp, ref: b.master?.ref ?? 'master', runs, history };
  }
  return out;
}

/** "test:unit:api 2/2" -> "test:unit:api 2" (the shard group: base and count); anything else as is. */
export function groupName(name: string): string {
  const m = /^(.*\S)\s+\d+\/(\d+)$/.exec(name);
  return m ? m[1] + ' ' + m[2] : name;
}

/** Pure: the columns (oldest → newest), the watcher's runs first, then history-only pipelines of the same ref. */
export function gridColumns(i: GridInput, max = GRID_COLS): GridColumn[] {
  const cols = new Map<number, GridColumn>();
  const add = (col: GridColumn, name: string, cell: Cell) => {
    const k = groupName(name);
    const list = col.jobs.get(k) ?? [];
    list.push(cell);
    col.jobs.set(k, list);
  };
  for (const r of i.runs) {
    const col: GridColumn = { id: r.id, status: r.status, ciSecs: r.ciSecs, jobs: new Map() };
    for (const j of r.jobs) if (j.s !== 'manual' && j.s !== 'created') add(col, j.n, { s: j.s, d: j.d, c: j.c ?? null });
    cols.set(r.id, col);
  }
  for (const h of i.history) {
    if (h.pipelineId === null || h.ref !== i.ref || (cols.has(h.pipelineId) && i.runs.some((r) => r.id === h.pipelineId))) continue;
    let col = cols.get(h.pipelineId);
    if (!col) { col = { id: h.pipelineId, status: 'success', ciSecs: null, jobs: new Map() }; cols.set(h.pipelineId, col); }
    const s = h.status ?? 'success';
    if (s === 'failed') col.status = 'failed';
    else if (s === 'canceled' && col.status !== 'failed') col.status = 'canceled';
    add(col, h.name, { s, d: h.duration, c: h.coverage ?? null });
  }
  return [...cols.values()].sort((a, b) => a.id - b.id).slice(-max);
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** ▁▂▃▄▅▆▇ in n cells over the whole row (a cell is the mean of its share of the values), scaled between min and max; flat when they differ by under 10 %. */
export function sparkline(values: number[], n = 8): string {
  const k = Math.max(1, Math.ceil(values.length / n));
  const v: number[] = [];
  for (let i = 0; i < values.length; i += k) { const s = values.slice(i, i + k); v.push(s.reduce((a, b) => a + b, 0) / s.length); }
  if (!v.length) return '';
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  if (hi - lo <= 0.1 * hi) return SPARK[1].repeat(v.length);
  return v.map((x) => SPARK[Math.min(SPARK.length - 1, Math.round(((x - lo) / (hi - lo)) * (SPARK.length - 1)))]).join('');
}

const cellOf = (cells: Cell[] | undefined): CiStatus | null => {
  if (!cells?.length) return null;
  if (cells.some((c) => c.s === 'failed')) return 'failed';
  if (cells.some((c) => c.s === 'canceled')) return 'canceled';
  if (cells.every((c) => c.s === 'skipped')) return 'skipped';
  if (cells.every((c) => c.s === 'success' || c.s === 'skipped')) return 'success';
  if (cells.every((c) => c.s === 'success')) return 'success';
  return 'running';
};

/** Pure: one row per job group, in pipeline order (the newest column's jobs reversed: earliest stage first). */
export function gridRows(cols: GridColumn[]): GridRow[] {
  const order: string[] = [];
  for (const col of [...cols].reverse()) for (const k of [...col.jobs.keys()].reverse()) if (!order.includes(k)) order.push(k);
  return order.map((name) => {
    const cells = cols.map((c) => cellOf(c.jobs.get(name)));
    const durs = cols.flatMap((c) => { const l = c.jobs.get(name)?.filter((x) => x.s === 'success' && x.d !== null) ?? []; return l.length ? [Math.max(...l.map((x) => x.d!))] : []; });
    const fails = cells.filter((s) => s === 'failed').length;
    const covs = cols.flatMap((c) => { const l = (c.jobs.get(name) ?? []).map((x) => x.c).filter((x): x is number => x !== null); return l.length ? [Math.min(...l)] : []; });
    let coverage = '';
    if (covs.length) {
      const last = covs[covs.length - 1];
      const prev = [...covs].reverse().find((x) => Math.abs(x - last) >= 0.01);
      coverage = last.toFixed(2).replace(/\.?0+$/, '') + '%' + (prev !== undefined ? ' (' + (last > prev ? '+' : '−') + Math.abs(last - prev).toFixed(2).replace(/\.?0+$/, '') + ')' : '');
    }
    const notes: string[] = [];
    if (durs.length >= 6) {
      const half = durs.length >> 1;
      const a = median(durs.slice(0, half))!;
      const b = median(durs.slice(half))!;
      if (b - a >= 20 && b > a * 1.25) notes.push('slower: +' + fmtDuration(Math.round(b - a)));
      else if (a - b >= 20 && a > b * 1.25) notes.push('faster: −' + fmtDuration(Math.round(a - b)));
    }
    const present = cells.map((s, i) => ({ s, i })).filter((x) => x.s !== null);
    const isolated = present.filter((x, k) => x.s === 'failed' && present[k - 1]?.s === 'success' && present[k + 1]?.s === 'success').length;
    if (present.length && present[present.length - 1].s === 'failed') notes.push('red now');
    else if (isolated) notes.push('flaky? ' + isolated + ' isolated fail' + (isolated > 1 ? 's' : ''));
    const trend = sparkline(durs);
    const steady = fails === 0 && !cells.includes('canceled') && !coverage && !notes.length && !/[▃▄▅▆▇]/.test(trend);
    return { name, cells, median: median(durs), trend, fails, coverage, note: notes.join(' · '), steady };
  });
}

type Paint = (code: string, s: string) => string;
const CELL: Record<string, [string, string]> = { success: ['▪', '32'], failed: ['✗', '31'], canceled: ['⊘', '90'], skipped: ['⊘', '90'], running: ['○', '33'] };
const PIPE: Record<string, [string, string]> = { success: ['✓', '32'], failed: ['✗', '31'], canceled: ['⊘', '90'], skipped: ['⊘', '90'], manual: ['✓', '32'] };

/** The grid as detail lines. */
export function jobGridLines(i: GridInput, o: { w: number; h: number; c: Paint }): string[] {
  const { c } = o;
  const cols = gridColumns(i);
  const name = (i.project.split('/').pop() || i.project) + ' ' + i.ref;
  if (!cols.length) return [' ' + c('1', name + ' · job history'), ' ' + c('90', 'no pipeline of ' + i.ref + ' read yet (the watcher keeps them as it reads them)'), '', ' ' + c('90', 'H / ← / esc close')];
  const rows = gridRows(cols);
  const NW = 22;
  const out: string[] = [];
  out.push(' ' + c('1', name + ' · last ' + cols.length + ' pipeline' + (cols.length === 1 ? '' : 's') + ' (oldest → newest)'));
  out.push(' ' + padW('', NW) + ' ' + padW('', cols.length) + ' ' + c('90', padW('median', 7, true) + '  ' + padW('trend', 8) + '  fail  cov / note'));
  const pipeCells = cols.map((col) => { const [g, k] = PIPE[col.status] ?? ['○', '33']; return c(k, g); }).join('');
  const pm = median(cols.flatMap((x) => (x.ciSecs !== null ? [x.ciSecs] : [])));
  const pf = cols.filter((x) => x.status === 'failed').length;
  out.push(' ' + padW('pipeline', NW) + ' ' + pipeCells + ' ' + padW(pm !== null ? fmtDuration(Math.round(pm)) : '', 7, true) + '  ' + padW(sparkline(cols.flatMap((x) => (x.ciSecs !== null ? [x.ciSecs] : []))), 8) + '  ' + padW(pf + '/' + cols.length, 4));
  const shown = rows.filter((r) => !r.steady);
  const steady = rows.length - shown.length;
  const room = Math.max(1, o.h - out.length - 2);
  for (const r of shown.slice(0, steady ? room - 1 : room)) {
    const cells = r.cells.map((s) => { if (s === null) return c('90', '·'); const [g, k] = CELL[s] ?? ['○', '33']; return c(k, g); }).join('');
    const tail = [r.coverage, r.note].filter(Boolean).join(' · ');
    out.push(' ' + padW(clipW(r.name, NW), NW) + ' ' + cells + ' ' + padW(r.median !== null ? fmtDuration(Math.round(r.median)) : '', 7, true) + '  ' + padW(r.trend, 8) + '  ' + (r.fails ? c('31', padW(String(r.fails), 4)) : padW('0', 4)) + '  ' + (r.note.includes('red now') ? c('31', tail) : tail));
  }
  if (shown.length > room - (steady ? 1 : 0)) out.push(' ' + c('90', '… ' + (shown.length - (room - (steady ? 1 : 0))) + ' more jobs'));
  if (steady) out.push(' ' + c('90', steady + ' steady job' + (steady === 1 ? '' : 's') + ' (all green, flat)'));
  out.push('', ' ' + c('90', 'H / ← / esc close · ▪ green ✗ failed ⊘ canceled ○ not finished · absent'));
  return out.map((l) => truncateVisible(l, Math.max(10, o.w)));
}
