/**
 * The GitLab tab's list rows, aligned in fixed columns (owner readability pass 2026-11-27):
 *   cursor · glyph · ref (!iid or the branch, REF_W wide) · title or state phrase · progress / pipeline strip · age
 * Only status glyphs carry colour (✗ bold red); titles stay the default colour; secondary facts (strips, ages, rules) are dim.
 * Project headings are a bold name on a dim rule, a blank line between projects. Pure.
 */
import { strWidth, clipW, padW, truncateVisible } from './text.ts';

export type Paint = (code: string, s: string) => string;

/** The ref column: "!9709", "master" (a wider one pushes the title right, never clips). */
export const REF_W = 6;

/** The colour of each status glyph; anything else is drawn as is. */
export const GLYPH_CODE: Record<string, string> = {
  '✓': '32', '⏸': '32', '‖': '32', '✗': '1;31', '●': '33', '▶': '33', '⇡': '33', '▸': '33', '…': '90', '○': '90', '⊘': '90', '·': '90', '?': '90',
};

/** Colours the status glyphs of s (and only them; the text between them in `rest` when given); stale data draws them all grey. */
export function paintGlyphs(s: string, c: Paint, stale = false, rest = ''): string {
  const r = (t: string) => (t && rest ? c(rest, t) : t);
  let out = '';
  let run = '';
  for (const ch of s) {
    const code = GLYPH_CODE[ch];
    if (code === undefined) { run += ch; continue; }
    out += r(run) + c(stale ? '90' : code, ch);
    run = '';
  }
  return out + r(run);
}

/** A conventional-commit subject split in its type and the rest: "fix(api): x" → { type: "fix", rest: "x" }; none → type "". */
export function ccSplit(title: string): { type: string; rest: string } {
  const m = /^([a-z]+)(\([^)]*\))?!?:\s+(\S.*)$/i.exec(title.trim());
  return m ? { type: m[1].toLowerCase(), rest: m[3] } : { type: '', rest: title.trim() };
}

/** "━" rules compete with the rail's ━▶: a project heading is a bold name on a thin dim rule, "pinned" dim at its end. */
export function headingLine(label: string, pinned: boolean, width: number, c: Paint): string {
  const tail = pinned ? ' pinned' : '';
  const name = clipW(label, Math.max(4, width - 4 - strWidth(tail)));
  const rule = Math.max(2, width - 2 - strWidth(name) - strWidth(tail));
  return padW(truncateVisible(' ' + c('1', name) + ' ' + c('90', '─'.repeat(rule) + tail), width), width);
}

/**
 * One aligned row: " " dot cursor glyph " " ref(REF_W) "  " middle … "  " strip "  " age(5). The middle is clipped to what
 * is left; the strip gives its room back when the middle would fall under minMid columns.
 */
export function alignedRow(o: { dot: string; cursor: string; glyph: string; ref: string; mid: string; midPaint?: (s: string) => string; strip: string; stripPaint?: (s: string) => string; age: string; width: number; c: Paint; minMid?: number }): string {
  const { c } = o;
  const refW = Math.max(REF_W, strWidth(o.ref));
  const room = Math.max(4, o.width - ROW_FIXED - refW);
  const withStrip = !!o.strip && room - strWidth(o.strip) - 2 >= (o.minMid ?? 16);
  const midW = withStrip ? room - strWidth(o.strip) - 2 : room;
  const mid = padW(clipW(o.mid, midW), midW);
  const strip = withStrip ? '  ' + (o.stripPaint ? o.stripPaint(o.strip) : c('90', o.strip)) : '';
  const age = c('90', padW(o.age, 5, true));
  return padW(truncateVisible(' ' + o.dot + o.cursor + o.glyph + ' ' + padW(o.ref, refW) + '  ' + (o.midPaint ? o.midPaint(mid) : mid) + strip + '  ' + age, o.width), o.width);
}
/** The columns of a row that are not its ref, middle or strip: margin, dot, cursor, glyph, the spaces, the age (5). */
export const ROW_FIXED = 14;
