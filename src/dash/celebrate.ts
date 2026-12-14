/**
 * Little celebrations on the dashboard: confetti when a merge request merges (or a release reaches production), a train crossing the
 * screen when a car joins the merge train. Pure: a frame of lines in, the same frame with the animation painted over it out, for a
 * given time. The runner redraws a few times a second while one lasts. Lines carry SGR colours and some wide emoji, so the painter works
 * on display cells and puts the colour state back after every glyph it draws.
 */
import { rng } from '../slack/packs.ts';
import { strWidth } from './text.ts';

export type CelebrationKind = 'confetti' | 'train';
export interface Celebration { kind: CelebrationKind; start: number; seed: string }

export const CELEBRATION_MS: Record<CelebrationKind, number> = { confetti: 2800, train: 3400 };

/** Pure: which celebration a notification kind starts, if any. */
export function celebrationFor(kind: string): CelebrationKind | null {
  if (kind === 'merged' || kind === 'release-production') return 'confetti';
  if (kind === 'train-joined') return 'train';
  return null;
}

export function celebrationActive(c: Celebration | null, now: number): c is Celebration {
  return !!c && now >= c.start && now < c.start + CELEBRATION_MS[c.kind];
}

interface Cell { pre: string; text: string; state: string; cont: boolean; painted: string | null }

const SGR_SPLIT = /(\x1b\[[0-9;]*m)/;
const isReset = (s: string) => s === '\x1b[0m' || s === '\x1b[m';

/** One cell per display column: a wide glyph is its cell plus a continuation. */
function toCells(line: string): { cells: Cell[]; tail: string } {
  const cells: Cell[] = [];
  let pre = '';
  let state = '';
  for (const tok of line.split(SGR_SPLIT)) {
    if (tok === '') continue;
    if (SGR_SPLIT.test(tok)) { pre += tok; state = isReset(tok) ? '' : state + tok; continue; }
    const chars = [...tok];
    for (let i = 0; i < chars.length; i++) {
      let cluster = chars[i];
      while (i + 1 < chars.length && /[\p{M}\u{FE00}-\u{FE0F}\u{200B}-\u{200F}]/u.test(chars[i + 1])) cluster += chars[++i];
      const w = strWidth(cluster);
      if (w === 0) { if (cells.length) cells[cells.length - 1].text += cluster; continue; }
      cells.push({ pre, text: cluster, state, cont: false, painted: null });
      pre = '';
      for (let k = 1; k < w; k++) cells.push({ pre: '', text: '', state, cont: true, painted: null });
    }
  }
  return { cells, tail: pre };
}

function fromCells(cells: Cell[], tail: string): string {
  let out = '';
  let dirty = false;
  for (const c of cells) {
    if (c.painted !== null) {
      if (!c.cont) out += '\x1b[0m' + c.painted + c.text + '\x1b[0m';
      dirty = true;
      continue;
    }
    if (c.cont) continue;
    out += dirty ? '\x1b[0m' + c.state + c.text : c.pre + c.text;
    dirty = false;
  }
  return out + (dirty ? '\x1b[0m' : tail);
}

const blank = (like: Cell): Cell => ({ pre: like.pre, text: ' ', state: like.state, cont: false, painted: null });

/** Draws `text` (`w` cells wide) at column x; a wide glyph it half covers becomes a space. */
function paint(cells: Cell[], x: number, text: string, w: number, sgr: string): void {
  if (x < 0 || x + w > cells.length) return;
  for (let j = x; j < x + w; j++) {
    const c = cells[j];
    if (c.cont && c.painted === null && j - 1 < x) cells[j - 1] = blank(cells[j - 1]);
    if (!c.cont && c.painted === null && j + 1 >= x + w && cells[j + 1]?.cont && cells[j + 1].painted === null) cells[j + 1] = blank(c);
  }
  cells[x] = { pre: '', text, state: '', cont: false, painted: sgr };
  for (let j = 1; j < w; j++) cells[x + j] = { pre: '', text: '', state: '', cont: true, painted: sgr };
}

/** Pure: `text` (`w` cells wide) drawn at column x of a line, the line's own colours put back right after it; the line is returned as it was when x is off its end. */
export function paintAt(line: string, x: number, text: string, w: number, sgr: string): string {
  const { cells, tail } = toCells(line);
  paint(cells, x, text, w, sgr);
  return fromCells(cells, tail);
}

const COLORS = ['31', '32', '33', '34', '35', '36', '91', '92', '93', '94', '95', '96'];
const BITS = ['*', '·', '✦', '•', '+', 'o', '~', '°'];

/** Pure: the frame with the celebration at time `now` painted over it. Lines are padded to `cols` only where something is drawn. */
export function paintCelebration(lines: string[], c: Celebration, now: number, cols: number): string[] {
  if (!celebrationActive(c, now) || cols < 10 || lines.length < 4) return lines;
  const t = (now - c.start) / 1000;
  const rows = lines.length;
  const parsed = new Map<number, { cells: Cell[]; tail: string }>();
  const row = (y: number) => {
    let p = parsed.get(y);
    if (!p) {
      p = toCells(lines[y]);
      while (p.cells.length < cols) p.cells.push({ pre: '', text: ' ', state: '', cont: false, painted: null });
      parsed.set(y, p);
    }
    return p;
  };
  const total = CELEBRATION_MS[c.kind] / 1000;
  if (c.kind === 'confetti') {
    const n = Math.max(30, Math.min(110, Math.floor(cols * 0.6)));
    const fade = Math.max(0, (t - (total - 0.8)) / 0.8);
    for (let i = 0; i < n; i++) {
      const r = rng(c.seed + ':' + i);
      if (r() < fade) continue;
      const x0 = r() * cols, speed = 6 + r() * 9, y0 = -r() * 10, drift = (r() - 0.5) * 5, phase = r() * 6.28;
      const y = Math.floor(y0 + speed * t);
      const x = Math.floor(x0 + drift * t + Math.sin(t * 3 + phase) * 1.5);
      if (y < 0 || y >= rows || x < 0 || x >= cols) continue;
      const bit = BITS[Math.floor(r() * BITS.length)];
      paint(row(y).cells, x, bit, 1, (r() < 0.3 ? '\x1b[1;' : '\x1b[') + COLORS[Math.floor(r() * COLORS.length)] + 'm');
    }
  } else {
    // the train runs right to left along a track a little below the middle: smoke behind it, rails under it for the whole crossing
    const y = Math.min(rows - 3, Math.max(2, Math.floor(rows * 0.55)));
    const rail = row(y + 1);
    // only in the gaps (three blank cells or more, so the spaces between words stay): a row of the screen is never overwritten by the track
    const gap = (x: number) => rail.cells[x].text === ' ' && !rail.cells[x].cont && rail.cells[x].painted === null;
    for (let x = 0; x < cols;) {
      let e = x;
      while (e < cols && gap(e)) e++;
      if (e - x >= 3) for (let k = x; k < e; k++) paint(rail.cells, k, '─', 1, '\x1b[90m');
      x = Math.max(e, x + 1);
    }
    const train = ['🚂', '🚃', '🚃', '🚃'];
    const len = train.length * 2;
    const head = Math.round(cols + 2 - (t / total) * (cols + len + 6));
    const p = row(y);
    train.forEach((g, k) => paint(p.cells, head + k * 2, g, 2, ''));
    for (let k = 0; k < 4; k++) paint(p.cells, head + len + 1 + k * 2, k < 2 ? 'o' : '°', 1, '\x1b[90m');
    if (y > 0) paint(row(y - 1).cells, head + len + 3 + Math.floor(t * 4) % 3, '°', 1, '\x1b[37m');
  }
  const out = [...lines];
  for (const [y, p] of parsed) out[y] = fromCells(p.cells, p.tail);
  return out;
}
