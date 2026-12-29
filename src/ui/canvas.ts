import { clipW, strWidth } from '../dash/text.ts';
import { INK } from './theme.ts';

/** `true`: 24-bit colour; `256`: the fixed xterm palette (Terminal.app before macOS 26); `16`: the terminal's own. */
export type Depth = 'true' | '256' | '16';

/** What the terminal says it can show. */
export function depthOf(env: { COLORTERM?: string; TERM?: string }): Depth {
  if (/truecolor|24bit/i.test(env.COLORTERM ?? '')) return 'true';
  return /256color/i.test(env.TERM ?? '') ? '256' : '16';
}

interface Cell { c: string; f: string; b: string; bold: boolean }

const SEG = new Intl.Segmenter('en', { granularity: 'grapheme' });
const graphemes = (s: string): string[] => (/^[\x20-\x7e]*$/.test(s) ? s.split('') : [...SEG.segment(s)].map((x) => x.segment));

const rgbOf = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

const ANSI16: Array<[number, number, number]> = [[0, 0, 0], [205, 49, 49], [13, 188, 121], [229, 229, 16], [36, 114, 200], [188, 63, 188], [17, 168, 205], [229, 229, 229], [102, 102, 102], [241, 76, 76], [35, 209, 139], [245, 245, 67], [59, 142, 234], [214, 112, 214], [41, 184, 219], [255, 255, 255]];
const hexOf = (p: readonly number[]): string => '#' + p.map((x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0')).join('');

function nearest16(hex: string): number {
  const p = rgbOf(hex);
  let best = 0;
  let d = Infinity;
  ANSI16.forEach((q, i) => {
    const e = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    if (e < d) { d = e; best = i; }
  });
  return best;
}

const CUBE = [0, 95, 135, 175, 215, 255];

/** The nearest of the colour cube (16 to 231) and the grey ramp (232 to 255); 0 to 15 change with the terminal's theme. */
function nearest256(hex: string): number {
  const p = rgbOf(hex);
  const off = (q: number[]): number => q.reduce((sum, x, i) => sum + (p[i] - x) ** 2, 0);
  const at = p.map((x) => CUBE.reduce((best, v, i) => (Math.abs(x - v) < Math.abs(x - CUBE[best]) ? i : best), 0));
  const step = Math.max(0, Math.min(23, Math.round(((p[0] + p[1] + p[2]) / 3 - 8) / 10)));
  const grey = 8 + 10 * step;
  return off([grey, grey, grey]) < off(at.map((i) => CUBE[i])) ? 232 + step : 16 + 36 * at[0] + 6 * at[1] + at[2];
}

/** `through`: the ground is not painted, so the terminal's own background (and its opacity) shows. */
function sgr(cell: Cell, depth: Depth, through: boolean): string {
  const head = '\x1b[0' + (cell.bold ? ';1' : '');
  const code = colours(cell, depth);
  return head + ';' + code[0] + (through && cell.b === INK.bg ? '' : ';' + code[1]) + 'm';
}

function colours(cell: Cell, depth: Depth): [string, string] {
  if (depth === 'true') return ['38;2;' + rgbOf(cell.f).join(';'), '48;2;' + rgbOf(cell.b).join(';')];
  if (depth === '256') return ['38;5;' + nearest256(cell.f), '48;5;' + nearest256(cell.b)];
  const f = nearest16(cell.f);
  const b = nearest16(cell.b);
  return [String(f < 8 ? 30 + f : 82 + f), String(b < 8 ? 40 + b : 92 + b)];
}

/** Pixel digits for the one big number of a screen: 3 by 5, doubled sideways, two pixel rows per line. */
const DIGITS = ['XXX X.X X.X X.X XXX', '.X. XX. .X. .X. XXX', 'XXX ..X XXX X.. XXX', 'XXX ..X XXX ..X XXX', 'X.X X.X XXX ..X ..X', 'XXX X.. XXX ..X XXX', 'XXX X.. XXX X.X XXX', 'XXX ..X ..X ..X ..X', 'XXX X.X XXX X.X XXX', 'XXX X.X XXX ..X XXX'];

/**
 * A grid of cells the views draw on. Drawing outside it is cut, never thrown: a view that does not fit loses its edge, not the
 * screen. A wide character that would be cut in half is left out.
 */
export class Canvas {
  readonly w: number;
  readonly h: number;
  private cells: Cell[][];

  constructor(w: number, h: number, bg: string = INK.bg) {
    this.w = Math.max(0, w);
    this.h = Math.max(0, h);
    this.cells = Array.from({ length: this.h }, () => Array.from({ length: this.w }, () => ({ c: ' ', f: INK.ink, b: bg, bold: false })));
  }

  /** A filled rectangle; what was drawn there is erased. */
  fill(x: number, y: number, w: number, h: number, bg: string): void {
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) this.put(i, j, ' ', INK.ink, bg, false);
    }
  }

  /** Text from `x` on, over the background already there (or `bg`). `max`: cut to that many cells with an ellipsis. Returns the cell after the last one. */
  text(x: number, y: number, s: string, fg: string = INK.ink, o: { bold?: boolean; bg?: string; max?: number } = {}): number {
    const str = o.max === undefined ? s : clipW(s, o.max);
    for (const g of graphemes(str)) {
      const n = strWidth(g);
      if (n === 0) continue;
      if (x >= 0 && x + n <= this.w && y >= 0 && y < this.h) {
        this.put(x, y, g, fg, o.bg ?? this.cells[y][x].b, !!o.bold);
        for (let k = 1; k < n; k++) this.cells[y][x + k] = { c: '', f: fg, b: o.bg ?? this.cells[y][x + k].b, bold: false };
      }
      x += n;
    }
    return x;
  }

  /** Text that ends just before column `x`. */
  right(x: number, y: number, s: string, fg: string = INK.ink, o: { bold?: boolean; bg?: string; max?: number } = {}): void {
    const str = o.max === undefined ? s : clipW(s, o.max);
    this.text(x - strWidth(str), y, str, fg, { bold: o.bold, bg: o.bg });
  }

  /** The number `n` in block digits, three lines high, 8 cells a digit. */
  big(x: number, y: number, n: number, fg: string): void {
    for (const ch of String(Math.max(0, Math.round(n)))) {
      const px = [...DIGITS[Number(ch)].split(' '), '...'];
      for (let r = 0; r < 3; r++) {
        for (let i = 0; i < 3; i++) {
          const a = px[r * 2][i] === 'X';
          const b = px[r * 2 + 1][i] === 'X';
          if (a || b) this.text(x + i * 2, y + r, (a && b ? '█' : a ? '▀' : '▄').repeat(2), fg);
        }
      }
      x += 8;
    }
  }

  /** A horizontal bar `w` cells wide, filled to `share` (0..1). */
  meter(x: number, y: number, w: number, share: number, fg: string): void {
    const n = Math.round(Math.max(0, Math.min(1, share)) * w);
    this.text(x, y, '━'.repeat(n), fg);
    this.text(x + n, y, '━'.repeat(Math.max(0, w - n)), INK.line);
  }

  /** A line that already carries SGR codes (the existing Insights renderers): 16-colour, 256 and 24-bit foregrounds, bold, dim, reverse. */
  ansi(x: number, y: number, line: string, base: string = INK.ink): void {
    let f = base;
    let b: string | undefined;
    let bold = false;
    let dim = false;
    let rev = false;
    const under = this.cells[y]?.[Math.max(0, Math.min(this.w - 1, x))]?.b ?? INK.bg;
    for (const m of line.matchAll(/\x1b\[([0-9;]*)m|([^\x1b]+)/g)) {
      if (m[2] !== undefined) {
        const fg = dim && f === base ? INK.dim : f;
        x = rev ? this.text(x, y, m[2], b ?? under, { bold, bg: fg }) : this.text(x, y, m[2], fg, { bold, bg: b });
        continue;
      }
      const p = m[1].split(';').map(Number);
      for (let i = 0; i < p.length; i++) {
        const n = p[i];
        if (n === 0) { f = base; b = undefined; bold = false; dim = false; rev = false; }
        else if (n === 1) bold = true;
        else if (n === 2) dim = true;
        else if (n === 22) { bold = false; dim = false; }
        else if (n === 7) rev = true;
        else if (n === 27) rev = false;
        else if (n === 39) f = base;
        else if (n === 49) b = undefined;
        else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) f = PAINT[n >= 90 ? n - 82 : n - 30];
        else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) b = PAINT[n >= 100 ? n - 92 : n - 40];
        else if (n === 38 || n === 48) {
          const hex = p[i + 1] === 2 ? hexOf(p.slice(i + 2, i + 5)) : p[i + 1] === 5 ? hex256(p[i + 2]) : base;
          i += p[i + 1] === 2 ? 4 : 2;
          if (n === 38) f = hex; else b = hex;
        }
      }
    }
  }

  /** Copies another canvas onto this one. */
  blit(x: number, y: number, src: Canvas): void {
    for (let j = 0; j < src.h; j++) {
      if (y + j < 0 || y + j >= this.h) continue;
      for (let i = 0; i < src.w; i++) if (x + i >= 0 && x + i < this.w) this.cells[y + j][x + i] = { ...src.cells[j][i] };
    }
  }

  /** Everything drawn so far goes faint: what sits under an overlay. */
  fade(): void {
    for (const row of this.cells) for (const c of row) { c.f = INK.line; c.b = INK.bg; c.bold = false; }
  }

  /** The screen as plain text, for tests. */
  plain(): string[] {
    return this.cells.map((r) => r.map((c) => c.c).join('').trimEnd());
  }

  /** One string per line, ready for diffFrame. */
  lines(depth: Depth = 'true', through = false): string[] {
    return this.cells.map((row) => {
      let out = '';
      let last: Cell | null = null;
      for (const c of row) {
        if (c.c === '') continue;
        if (!last || last.f !== c.f || last.b !== c.b || last.bold !== c.bold) out += sgr(c, depth, through);
        out += c.c;
        last = c;
      }
      return out + '\x1b[0m';
    });
  }

  private put(x: number, y: number, c: string, f: string, b: string, bold: boolean): void {
    const row = this.cells[y];
    // half of a wide character overwritten: the other half must not stay behind
    if (row[x].c === '' && x > 0) row[x - 1] = { ...row[x - 1], c: ' ' };
    if (row[x + 1]?.c === '' && strWidth(c) === 1) row[x + 1] = { ...row[x + 1], c: ' ' };
    row[x] = { c, f, b, bold };
  }
}

/** The old screens' 16 colours in Patchbay's palette. */
const PAINT = ['#35524A', '#FF5C5C', '#B5DB5A', '#FFCF56', '#6CC7F5', '#F59CC8', '#6CC7F5', '#A9BDB2', '#7C9489', '#FF5C5C', '#B5DB5A', '#FFCF56', '#6CC7F5', '#B9A3FF', '#6CC7F5', '#F5EDDC'];

function hex256(n: number): string {
  if (n < 16) return PAINT[n] ?? INK.ink;
  if (n >= 232) return hexOf([0, 0, 0].map(() => 8 + (n - 232) * 10));
  const v = [Math.floor((n - 16) / 36), Math.floor((n - 16) / 6) % 6, (n - 16) % 6];
  return hexOf(v.map((x) => (x ? 55 + x * 40 : 0)));
}
