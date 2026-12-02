/**
 * The GitLab detail as stage columns, for panes wide enough (GRAPH_MIN_W): one column per stage ("build 8" on top), one cell per
 * job (status · name · duration, or progress while it runs), shards folded into one cell ("test:e2e ●●○○ 2/4", → expands), each
 * child pipeline as its own block under "↳ child". With the cursor on a job, its ancestors and descendants stay bright and the
 * rest of its pipeline dims, from the needs the watcher cached for that pipeline: without them nothing dims (never guessed).
 * No edge lines. Pure; narrow panes keep the vertical tree of gltab.ts.
 */
import { dependencyClosure, jobProgress } from '../gitlab/graph.ts';
import type { JobRun } from '../gitlab/parse.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { fmtDuration, type CiTone } from '../gitlab/session.ts';
import type { Job, Pipeline, PipelineNeeds, Stage } from '../gitlab/types.ts';
import { markSuperseded } from '../gitlab/rules.ts';
import { childStages, collapseShards, DONE, DOT, jobGlyph, jobSeconds, jobTone, shardOf, type GlMr, type GlTabData } from './gltab.ts';
import { clipW, padW, strWidth, truncateVisible } from './text.ts';
import { isTestJob } from './shardcounts.ts';
import { testProgressText, type TestProgress } from './testprogress.ts';

/** A column is never narrower than this (room for "▸✓ test:unit:api…  ▰▰▱▱ 45%") nor wider than COL_MAX. */
export const COL_MIN = 26;
export const COL_MAX = 40;
export const COL_GAP = 2;
export const GRAPH_MIN_COLS = 3;
/** The detail width from which the job tree turns into stage columns: three columns of COL_MIN, two gaps, two margins (84; about 150 terminal columns with the list beside it). */
export const GRAPH_MIN_W = 2 + GRAPH_MIN_COLS * COL_MIN + (GRAPH_MIN_COLS - 1) * COL_GAP;

export type CellTone = CiTone | 'amber';
export interface GCell {
  /** The job-tree key: "job:<name>[@<child pipeline id>]", "shard:<base>[@…]", the same keys the tree and the reducer use. */
  key: string;
  glyph: string;
  name: string;
  /** Duration, progress, "2/4" for a shard. */
  right: string;
  rightTone?: CellTone;
  tone: CiTone;
  /** The real job names behind the cell (a shard: every member), what the dependency closure is computed on. */
  names: string[];
  /** A shard's dots ("●●▸○"), dropped first when the column is narrow. */
  dots?: string;
  /** A member of an expanded shard, drawn indented under it. */
  member?: boolean;
}
export interface GColumn { stage: string; count: number; failed: boolean; cells: GCell[] }
export interface GBlock {
  /** A child pipeline's heading; its key is selectable only when its jobs were not fetched (then it is the whole block). */
  title: { key: string | null; text: string; tone: CiTone } | null;
  columns: GColumn[];
  /** That pipeline's cached needs (needs/<pipeline id>.json); null = no dimming. */
  needs: PipelineNeeds | null;
}

/** 4 cells, ▰ per quarter done. */
export function progressBar(pct: number): string {
  const f = Math.max(0, Math.min(4, Math.round(pct / 25)));
  return '▰'.repeat(f) + '▱'.repeat(4 - f);
}

/**
 * The right part of a running job's cell: "▰▰▱▱ 45%" against the median of its own green runs; "+3m" (amber) once past that
 * median; elapsed only ("3m") with fewer than PROGRESS_MIN_SAMPLES runs. Null when the job is not running. `tp`, the test count read
 * from the job's log, wins over all of that: "▰▰▱▱ 94/231" (" ✘2" when some failed, tone bad).
 */
export function progressCell(j: Pick<Job, 'name' | 'status' | 'startedAt'>, runs: JobRun[] | null | undefined, now: number, tp?: TestProgress | null): { text: string; tone: CellTone } | null {
  if (j.status !== 'running') return null;
  if (tp) return { text: progressBar(Math.round((tp.done / tp.total) * 100)) + ' ' + testProgressText(tp), tone: tp.failed ? 'bad' : 'wait' };
  const p = jobProgress(j, runs, now);
  if (p.elapsed === null) return null;
  if (p.overrun && p.median !== null) return { text: '+' + fmtDuration(p.elapsed - p.median), tone: 'amber' };
  if (p.pct !== null) return { text: progressBar(p.pct) + ' ' + p.pct + '%', tone: 'wait' };
  return { text: fmtDuration(p.elapsed), tone: 'wait' };
}

const clean = (s: string) => sanitize(s).replace(/\s+/g, ' ').trim();

/** The earlier attempts of each job name, oldest first (the jobs a retry superseded, flagged retried). */
function priorAttempts(jobs: Job[]): Map<string, Job[]> {
  const out = new Map<string, Job[]>();
  for (const j of jobs) if (j.retried) out.set(j.name, [...(out.get(j.name) ?? []), j]);
  for (const l of out.values()) l.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  return out;
}

/** "✗→✗→●": the glyph of every attempt, oldest first, the last one the live job (only the last 4 when there are more). */
export function attemptChain(prior: Job[], live: Job): string {
  const g = [...prior, live].map(jobGlyph);
  return g.length > 4 ? '…→' + g.slice(-4).join('→') : g.join('→');
}

function jobCell(j: Job, key: string, runs: JobRun[] | null, now: number, tp?: GlTabData['testProgress'], prior: Job[] = []): GCell {
  const count = j.status === 'running' && typeof j.id === 'number' ? tp?.(j.id) ?? null : null;
  let prog = progressCell(j, runs, now, count);
  // a running test job whose count is not read yet: the time-based % is only a stand-in, drawn grey until the count arrives
  if (prog && tp && !count && prog.tone === 'wait' && isTestJob(j.name)) prog = { ...prog, tone: 'none' };
  const secs = jobSeconds(j, now);
  const right = prog ? prog.text : j.status === 'manual' ? 'manual' : j.status === 'skipped' ? 'skipped' : secs !== null ? fmtDuration(secs) : j.status;
  return { key, glyph: jobGlyph(j), name: clean(j.name), right: right + (prior.length ? ' ↻' + prior.length : ''), rightTone: prog?.tone, tone: jobTone(j), names: [j.name] };
}

/** One pipeline's stages as columns (retried attempts left out, empty stages skipped). */
function columns(stages: Stage[], sfx: string, mrKey: string, open: readonly string[], runs: JobRun[] | null, now: number, tp?: GlTabData['testProgress']): GColumn[] {
  const out: GColumn[] = [];
  for (const s of stages) {
    const jobs = s.jobs.filter((j) => !j.retried);
    if (!jobs.length) continue;
    const prior = priorAttempts(s.jobs);
    const cells: GCell[] = [];
    for (const x of collapseShards(jobs)) {
      if (!('base' in x)) { cells.push(jobCell(x, 'job:' + x.name + sfx, runs, now, tp, prior.get(x.name))); continue; }
      const key = 'shard:' + x.base + sfx;
      const bad = x.jobs.some((j) => j.status === 'failed' && !j.allowFailure);
      const glyph = bad ? '✗' : x.jobs.every((j) => j.status === 'success') ? '✓' : x.jobs.some((j) => j.status === 'running') ? '●' : '○';
      const fin = x.jobs.filter((j) => DONE.has(j.status)).length;
      const dots = x.jobs.map((j) => DOT[j.status] ?? '○').join('') + '○'.repeat(Math.max(0, x.n - x.jobs.length));
      const retries = x.jobs.reduce((a, j) => a + (prior.get(j.name)?.length ?? 0), 0);
      cells.push({ key, glyph, name: clean(x.base), right: fin + '/' + x.n + (retries ? ' ↻' + retries : ''), dots, tone: bad ? 'bad' : glyph === '✓' ? 'ok' : 'wait', names: x.jobs.map((j) => j.name) });
      if (open.includes(mrKey + ' ' + key)) {
        for (const j of x.jobs) {
          const p = prior.get(j.name) ?? [];
          cells.push({ ...jobCell(j, 'job:' + j.name + sfx, runs, now, tp), name: (shardOf(j.name)?.i ?? '?') + '/' + x.n + (p.length ? ' ' + attemptChain(p, j) : ''), member: true });
        }
      }
    }
    out.push({ stage: clean(s.name), count: jobs.length, failed: jobs.some((j) => j.status === 'failed' && !j.allowFailure), cells });
  }
  return out;
}

/**
 * What the stage columns draw: one pipeline, whoever owns it. An MR's head pipeline (mrGraphInput) or a default-branch / tag
 * pipeline of a release lane (lanegraph.ts). `key` is the owner's key, the prefix of the expanded-shard keys in UiState.glOpen
 * (an MR's key, "lane:<project>").
 */
export interface GraphInput {
  key: string;
  projectPath: string;
  pipeline: Pick<Pipeline, 'id' | 'stages' | 'downstream'> | null;
  /** needs/<pipeline id>.json when the watcher read it; null = not read, no dimming. */
  needs?: PipelineNeeds | null;
  /** REST jobs of the downstream (child) pipelines the watcher read, by pipeline id. */
  childJobs?: Record<number, Job[]>;
  childNeeds?: Record<number, PipelineNeeds>;
  /** Appended to every cell key ("#235" for a merge-train car), so two pipelines drawn under one owner never share a key. Default "". */
  sfx?: string;
}

/** An MR's head pipeline as the graph's input. */
export const mrGraphInput = (m: GlMr): GraphInput => ({ key: m.mr.key, projectPath: m.mr.projectPath, pipeline: m.mr.pipeline, needs: m.needs, childJobs: m.childJobs, childNeeds: m.childNeeds });

/** The MR's head pipeline, then one block per child pipeline (its jobs when the watcher read them, else its heading alone). */
export function graphBlocks(m: GlMr, d: Pick<GlTabData, 'history' | 'testProgress'>, open: readonly string[], now: number): GBlock[] {
  return graphBlocksFor(mrGraphInput(m), d, open, now);
}

/** One pipeline, then one block per child pipeline (its jobs when the watcher read them, else its heading alone). */
export function graphBlocksFor(m: GraphInput, d: Pick<GlTabData, 'history' | 'testProgress'>, open: readonly string[], now: number): GBlock[] {
  const p = m.pipeline;
  if (!p) return [];
  const runs = d.history.jobs[m.projectPath] ?? null;
  const sfx = m.sfx ?? '';
  const blocks: GBlock[] = [{ title: null, columns: columns(p.stages, sfx, m.key, open, runs, now, d.testProgress), needs: m.needs && m.needs.pipelineId === p.id ? m.needs : null }];
  p.downstream.forEach((c, i) => {
    const jobs = typeof c.id === 'number' ? m.childJobs?.[c.id] ?? null : null;
    const text = clean('↳ child ' + (c.projectPath.split('/').pop() || c.projectPath) + (c.iid ? ' #' + c.iid : '') + ': ' + c.status + (jobs ? '' : ' (jobs not fetched)'));
    const tone: CiTone = c.status === 'failed' ? 'bad' : c.status === 'success' ? 'ok' : 'wait';
    const needs = typeof c.id === 'number' ? m.childNeeds?.[c.id] ?? null : null;
    blocks.push({ title: { key: jobs ? null : 'child:' + i + sfx, text, tone }, columns: jobs ? columns(childStages(jobs, true), sfx + '@' + c.id, m.key, open, d.history.jobs[c.projectPath] ?? runs, now, d.testProgress) : [], needs: needs && needs.pipelineId === c.id ? needs : null });
  });
  return blocks;
}

/** What the reducer needs of drawn blocks: every cell key in order, the shard cells, and each member's shard while expanded. */
export function graphKeys(blocks: GBlock[]): { keys: string[]; shards: string[]; parent: Record<string, string> } {
  const keys: string[] = [];
  const shards: string[] = [];
  const parent: Record<string, string> = {};
  for (const b of blocks) {
    if (b.title?.key) keys.push(b.title.key);
    for (const col of b.columns) {
      let shard: string | null = null;
      for (const cell of col.cells) {
        keys.push(cell.key);
        if (cell.key.startsWith('shard:')) { shards.push(cell.key); shard = cell.key; }
        else if (cell.member && shard) parent[cell.key] = shard;
        else shard = null;
      }
    }
  }
  return { keys, shards, parent };
}

/** The cursor's grid: blocks → columns → cell keys, top to bottom. A child with no jobs fetched is one cell (its heading). */
export function graphGrid(blocks: GBlock[]): string[][][] {
  return blocks
    .map((b) => (b.columns.length ? b.columns.map((c) => c.cells.map((x) => x.key)) : b.title?.key ? [[b.title.key]] : []))
    .filter((b) => b.length > 0);
}

/**
 * One cursor step in the grid. ↑↓ walk a column and carry on into the block above or below (same column, clamped); ←→ go to the
 * neighbouring column at the same row (clamped). Null at an edge. A cursor not in the grid lands on its first cell.
 */
export function gridMove(grid: string[][][], cur: string | null, dir: 'up' | 'down' | 'left' | 'right'): string | null {
  let at: [number, number, number] | null = null;
  grid.forEach((b, bi) => b.forEach((col, ci) => { const r = cur ? col.indexOf(cur) : -1; if (r >= 0 && !at) at = [bi, ci, r]; }));
  if (!at) return grid[0]?.[0]?.[0] ?? null;
  const [bi, ci, r] = at as [number, number, number];
  const col = grid[bi][ci];
  const pick = (b: number, c: number, row: 'first' | 'last' | number) => {
    const cc = grid[b][Math.min(c, grid[b].length - 1)];
    return cc[row === 'first' ? 0 : row === 'last' ? cc.length - 1 : Math.min(row, cc.length - 1)];
  };
  switch (dir) {
    case 'up': return r > 0 ? col[r - 1] : bi > 0 ? pick(bi - 1, ci, 'last') : null;
    case 'down': return r < col.length - 1 ? col[r + 1] : bi < grid.length - 1 ? pick(bi + 1, ci, 'first') : null;
    case 'left': return ci > 0 ? pick(bi, ci - 1, r) : null;
    case 'right': return ci < grid[bi].length - 1 ? pick(bi, ci + 1, r) : null;
  }
}

/**
 * What stays bright with the cursor on `cur`: the job (every member of a shard), its ancestors and its descendants, in the
 * cursor's block only. Null (nothing dims) when the cursor is on no job, or that pipeline's needs are not cached.
 */
export function brightNames(blocks: GBlock[], cur: string | null): { block: number; names: Set<string> } | null {
  if (!cur) return null;
  for (let bi = 0; bi < blocks.length; bi++) {
    const cell = blocks[bi].columns.flatMap((c) => c.cells).find((x) => x.key === cur);
    if (!cell) continue;
    const needs = blocks[bi].needs;
    if (!needs || !needs.jobs.length) return null;
    const names = new Set(cell.names);
    for (const n of cell.names) {
      const { ancestors, descendants } = dependencyClosure(needs.jobs, n, needs.stages);
      for (const a of ancestors) names.add(a);
      for (const x of descendants) names.add(x);
    }
    return { block: bi, names };
  }
  return null;
}

/** The first column shown so the cursor's column is visible: 0 while it fits, else the cursor's column is the last one shown. */
export function colStart(total: number, fit: number, cursorCol: number): number {
  if (cursorCol < fit || total <= fit) return 0;
  return Math.min(cursorCol - fit + 1, total - fit);
}

/** How many columns of what width a block of `total` stages gets in `w` cells (one margin cell each side). */
export function colFit(w: number, total: number): { n: number; colW: number } {
  const fit = Math.max(1, Math.floor((w - 2 + COL_GAP) / (COL_MIN + COL_GAP)));
  const n = Math.max(1, Math.min(fit, total));
  return { n, colW: Math.max(8, Math.min(COL_MAX, Math.floor((w - 2 - COL_GAP * (n - 1)) / n))) };
}

type Paint = (code: string, s: string) => string;
const TONE: Record<CellTone, string> = { ok: '32', bad: '31', wait: '33', none: '90', amber: '38;5;208' };

/** One cell, exactly `w` cells wide: cursor mark, glyph, name (ellipsized), the right part right-aligned. Dimmed: SGR 2 on every piece. */
export function cellText(cell: GCell, w: number, c: Paint, o: { cursor?: boolean; dim?: boolean; stale?: boolean } = {}): string {
  const indent = cell.member ? '  ' : '';
  const fixed = 1 + strWidth(indent) + 2;
  let right = cell.dots ? cell.dots + ' ' + cell.right : cell.right;
  if (cell.dots && w - fixed - strWidth(right) - 1 < 8) right = cell.right;
  if (w - fixed - strWidth(right) - 1 < 4) right = '';
  const nameW = Math.max(1, w - fixed - (right ? strWidth(right) + 1 : 0));
  const d = o.dim ? '2;' : '';
  const code = (t: CellTone | undefined) => (o.stale ? '90' : t ? TONE[t] : '');
  const paint = (k: string, s: string) => (d + k ? c((d + k).replace(/;$/, ''), s) : s);
  const mark = o.cursor ? c('1;36', '▸') : ' ';
  const name = padW(clipW(cell.name, nameW), nameW);
  const text = mark + indent + paint(code(cell.tone), cell.glyph) + ' ' + paint(o.cursor ? '1' : '', name) + (right ? ' ' + paint(code(cell.rightTone ?? (cell.tone === 'none' ? 'none' : undefined)), right) : '');
  return padW(truncateVisible(text, w), w);
}

export interface GraphView {
  lines: string[];
  /** Each drawn cell: its row in `lines`, its column span [x0, x1) from the left of the lines, its key (for the mouse). */
  cells: Array<{ y: number; x0: number; x1: number; key: string }>;
}

/**
 * The blocks as text, at most `h` rows of `w` cells. Each block: its child heading (if any), the stage headings, then the cells
 * row by row. A block wider than the pane scrolls sideways to keep the cursor's column in view ("‹" / "›" mark what is hidden).
 * Taller than `h`: the rows scroll to keep the cursor a third down, "↑ n more" on the first row.
 */
export function graphView(blocks: GBlock[], o: { w: number; h: number; cursor: string | null; c: Paint; stale?: boolean; /** With no cursor: the cell whose column a block wider than the pane scrolls into view (not drawn as the cursor). */ scrollTo?: string | null }): GraphView {
  const { c, w } = o;
  const bright = brightNames(blocks, o.cursor);
  const rows: Array<{ text: string; cells: GraphView['cells'] }> = [];
  let curRow = -1;
  blocks.forEach((b, bi) => {
    if (bi > 0) rows.push({ text: '', cells: [] });
    if (b.title) {
      const isCur = !!b.title.key && b.title.key === o.cursor;
      if (isCur) curRow = rows.length;
      const t = (isCur ? c('1;36', '▸') : ' ') + c(o.stale ? '90' : TONE[b.title.tone], clipW(b.title.text, w - 1));
      rows.push({ text: t, cells: b.title.key ? [{ y: 0, x0: 0, x1: w, key: b.title.key }] : [] });
    }
    if (!b.columns.length) return;
    const { n, colW } = colFit(w, b.columns.length);
    const colOf = (key: string | null | undefined) => (key ? b.columns.findIndex((col) => col.cells.some((x) => x.key === key)) : -1);
    const cursorCol = colOf(o.cursor) >= 0 ? colOf(o.cursor) : colOf(o.scrollTo);
    const start = colStart(b.columns.length, n, cursorCol);
    const vis = b.columns.slice(start, start + n);
    const gap = ' '.repeat(COL_GAP);
    const more = b.columns.length - start - vis.length;
    // the margins say a block has more stages than shown: ‹ on the left, › in the cell colFit keeps free on the right
    const used = 1 + vis.length * colW + (vis.length - 1) * COL_GAP;
    rows.push({ text: (start > 0 ? c('90', '‹') : ' ') + vis.map((col) => c(o.stale ? '90' : col.failed ? '1;31' : '1', padW(clipW(col.stage + ' ' + col.count, colW), colW))).join(gap) + (more > 0 ? ' '.repeat(Math.max(0, w - 1 - used)) + c('90', '›') : ''), cells: [] });
    const depth = Math.max(...vis.map((col) => col.cells.length));
    for (let r = 0; r < depth; r++) {
      const cells: GraphView['cells'] = [];
      const parts = vis.map((col, k) => {
        const cell = col.cells[r];
        if (!cell) return ' '.repeat(colW);
        const isCur = cell.key === o.cursor;
        if (isCur) curRow = rows.length;
        const dim = !!bright && bright.block === bi && !isCur && !cell.names.some((x) => bright.names.has(x));
        const x0 = 1 + k * (colW + COL_GAP);
        cells.push({ y: 0, x0, x1: x0 + colW, key: cell.key });
        return cellText(cell, colW, c, { cursor: isCur, dim, stale: o.stale });
      });
      rows.push({ text: ' ' + parts.join(gap), cells });
    }
  });
  const h = Math.max(1, o.h);
  let start = 0;
  if (rows.length > h) {
    start = curRow < 0 ? 0 : Math.max(0, Math.min(curRow - Math.floor((h - 1) / 3), rows.length - (h - 1)));
    if (start > 0) start = Math.min(start, rows.length - (h - 1));
  }
  const shown = start > 0 ? [{ text: c('90', ' ↑ ' + start + ' more'), cells: [] as GraphView['cells'] }, ...rows.slice(start, start + h - 1)] : rows.slice(0, h);
  const lines: string[] = [];
  const cells: GraphView['cells'] = [];
  shown.forEach((r, y) => {
    lines.push(padW(truncateVisible(r.text, w), w));
    for (const x of r.cells) if (x.x0 < w) cells.push({ ...x, y, x1: Math.min(x.x1, w) });
  });
  return { lines, cells };
}
