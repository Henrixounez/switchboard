/**
 * The page pattern of the new look: a short list on the left and the detail of the selected row beside it. Moving in the list
 * changes the detail, → goes into it, ← comes back. A narrow screen shows one or the other. Pure drawing, no state.
 */
import { strWidth } from '../dash/text.ts';
import type { Canvas } from './canvas.ts';
import { CORD, INK } from './theme.ts';
import type { Hit } from './view.ts';

/** `w`: the piece takes at least that many columns, so that the next ones line up. */
export interface Seg { text: string; color: string; w?: number }

/** Text pieces from the left, one group from the right. No key: the row is only read. */
export interface Row {
  key: string | null;
  segs: Seg[];
  right?: Seg[];
  /** A second line under the first, from column `indent`: only for what needs something from the user. */
  tall?: Seg[];
  indent?: number;
  /** A heading: bold whether or not it is selected. */
  bold?: boolean;
}

/** A row that is only read; without text, a blank line. */
export const row = (text = '', color: string = INK.mut): Row => ({ key: null, segs: text ? [{ text, color }] : [] });

/** A title and a thin rule to the end of its `w` columns: where one block of rows starts. */
export const heading = (name: string, w: number): Row => ({ key: null, bold: true, segs: [{ text: name + ' ', color: INK.ink }, { text: '─'.repeat(Math.max(0, w - strWidth(name) - 1)), color: INK.line }] });

/** Colour is for what asks something of the user; the rest is said in grey. */
export const quiet = (color: string): string => (color === CORD.red || color === CORD.sun || color === CORD.coral ? color : INK.mut);

export interface Split { two: boolean; list: { x: number; w: number }; detail: { x: number; w: number }; /** The column of the thin line between the two. */ rule: number }

/** Side by side from 100 columns, a thin line between the two and no margin beyond what the selection mark needs. The detail takes all that is left. */
export function split(w: number, atLeast = 0): Split {
  const two = w >= 100;
  const listW = two ? Math.max(44, atLeast, Math.min(84, Math.floor(w * 0.34))) : w - 3;
  const rule = two ? listW + 3 : -1;
  const x = two ? rule + 3 : 2;
  return { two, list: { x: 2, w: listW }, detail: { x, w: w - x - 1 }, rule };
}

/** The thin line between the list and the detail. */
export function divide(cv: Canvas, s: Split, y: number, h: number): void {
  if (s.rule >= 0) for (let i = 0; i < h; i++) cv.text(s.rule, y + i, '│', INK.line);
}

const height = (r: Row): number => (r.tall ? 2 : 1);

/**
 * Rows in a box, scrolled so that `sel` stays in sight; the last line says how much is out of it. `live`: the arrows act here (the
 * other side keeps a dimmer mark). Returns a hit per row that has a key.
 */
export function drawRows(cv: Canvas, rows: Row[], box: { x: number; y: number; w: number; h: number }, sel: string | null, live: boolean): Hit[] {
  const { x, y, w, h } = box;
  if (h < 1 || w < 4) return [];
  const tops: number[] = [];
  let total = 0;
  for (const r of rows) { tops.push(total); total += height(r); }
  const at = rows.findIndex((r) => r.key !== null && r.key === sel);
  const cut = total > h;
  const view = cut ? h - 1 : h;
  const off = cut && at >= 0 ? Math.max(0, Math.min(tops[at] - Math.floor(view / 2), total - view)) : 0;
  const hits: Hit[] = [];
  rows.forEach((r, i) => {
    const ry = y + tops[i] - off;
    const rh = height(r);
    if (ry < y || ry + rh > y + view) return;
    const on = i === at;
    if (on) {
      cv.fill(x - 2, ry, w + 3, rh, live ? INK.hi : INK.up);
      for (let k = 0; k < rh; k++) cv.text(x - 2, ry + k, '▌', live ? INK.ink : INK.mut);
    }
    const right = r.right?.filter((c) => c.text) ?? [];
    const rightW = right.reduce((n, c) => n + strWidth(c.text), 0);
    let rx = x + w - rightW;
    for (const c of right) rx = cv.text(rx, ry, c.text, c.color);
    let cx = x;
    const end = x + w - (rightW ? rightW + 2 : 0);
    for (const c of r.segs) {
      if (cx >= end) break;
      cx = Math.max(cv.text(cx, ry, c.text, c.color, { bold: on || r.bold, max: end - cx }), cx + (c.w ?? 0));
    }
    let tx = x + (r.indent ?? 0);
    for (const c of r.tall ?? []) tx = cv.text(tx, ry + 1, c.text, c.color, { max: Math.max(0, x + w - tx) });
    if (r.key) hits.push({ x: x - 2, y: ry, w: w + 3, h: rh, id: r.key });
  });
  if (cut) {
    const above = rows.filter((r, i) => r.key && tops[i] < off).length;
    const below = rows.filter((r, i) => r.key && tops[i] + height(r) > off + view).length;
    cv.right(x + w, y + h - 1, [above ? '↑ ' + above : '', below ? '↓ ' + below : ''].filter(Boolean).join('  ') || (off + view < total ? '↓ more' : ''), INK.dim);
  }
  return hits;
}
