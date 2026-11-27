/**
 * A small markdown-to-ANSI renderer for the "Last from agent" preview: headings and **bold** are bold, `code` is cyan, lists get
 * bullets with a hanging indent, quotes and fenced code are dim behind a "│ ", tables keep their rows. Zero dependencies, pure.
 * Wrapping is ANSI-aware (wrapAnsi): the widths ignore colour codes and a style open at a break is reopened on the next line.
 */
import { stripSgr, strWidth, truncateVisible, visibleWidth, wrapAnsi } from './text.ts';

export type Paint = (code: string, s: string) => string;

const DIM = '90';
const CODE = '36';
const join = (a: string, b: string): string => (a ? a + ';' + b : b);

/** Longest line (chars) the inline regexes see: beyond it the text is shown unstyled, in linear time. */
export const MAX_INLINE = 2000;

// code span | image or link | **bold** | __bold__ | *italic* | _italic_ (an underscore inside a word is not emphasis)
const INLINE = new RegExp(
  [
    '`([^`\\n]+)`',
    '!?\\[([^\\]\\n]*)\\]\\(([^)\\s]*)(?:\\s+"[^"]*")?\\)',
    '\\*\\*(?=\\S)(.+?)(?<=\\S)\\*\\*',
    '__(?=\\S)(.+?)(?<=\\S)__',
    '(?<![\\w*])\\*(?=[^\\s*])(.+?)(?<=[^\\s*])\\*(?![\\w*])',
    '(?<![\\w])_(?=[^\\s_])(.+?)(?<=[^\\s_])_(?![\\w])',
  ].join('|'),
  'g',
);

/** Inline markup to colour codes; `code` is the style every run starts from (a heading's bold, a quote's dim). */
export function inlineMd(text: string, c: Paint, code = ''): string {
  const run = (s: string): string => (s ? (code ? c(code, s) : s) : '');
  if (text.length > MAX_INLINE) return run(text); // the lazy spans below are quadratic on a long unclosed run: past this a line is plain
  let out = '';
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    out += run(text.slice(last, m.index));
    if (m[1] !== undefined) out += c(join(code, CODE), m[1]);
    else if (m[2] !== undefined) out += inlineMd(m[2] || m[3], c, code);
    else if (m[4] !== undefined || m[5] !== undefined) out += inlineMd((m[4] ?? m[5]) as string, c, join(code, '1'));
    else out += inlineMd((m[6] ?? m[7]) as string, c, code);
    last = (m.index as number) + m[0].length;
  }
  return out + run(text.slice(last));
}

/** Cut a coloured line to `w` cells, with an ellipsis when something was cut. */
function clipAnsi(s: string, w: number): string {
  if (visibleWidth(s) <= w) return s;
  return truncateVisible(s, Math.max(0, w - 1)) + '…';
}

const clipPlain = (s: string, w: number): string => (strWidth(s) <= w ? s : stripSgr(truncateVisible(s, Math.max(0, w - 1))) + '…');

/** A heading's text: the optional closing #-run goes only when whitespace precedes it ("# Learn C#" keeps its #). No backtracking regex. */
function headingText(s: string): string {
  const t = s.trimEnd();
  let e = t.length;
  while (e > 0 && t[e - 1] === '#') e--;
  return e < t.length && (e === 0 || /\s/.test(t[e - 1])) ? t.slice(0, e).trimEnd() : t;
}

/**
 * Markdown text to terminal lines no wider than `w`. `base` is a style every run carries (the user lines are cyan).
 * Blank runs collapse to one line and leading or trailing blanks are dropped.
 */
export function renderMarkdown(text: string, w: number, c: Paint, base = ''): string[] {
  const width = Math.max(8, w);
  const out: string[] = [];
  const blank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };
  const wrapped = (md: string, avail: number, first: string, rest: string, code = base) => {
    const lines = wrapAnsi(inlineMd(md, c, code), Math.max(4, avail));
    lines.forEach((l, i) => out.push((i === 0 ? first : rest) + l));
  };
  let fence: string | null = null;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const fm = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence !== null) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && fm[2].trim() === '') fence = null;
      else out.push(c(DIM, '│ ' + clipPlain(raw.replace(/\t/g, '  ').trimEnd(), width - 2)));
      continue;
    }
    if (fm) { fence = fm[1]; continue; }
    if (raw.trim() === '') { blank(); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^\s{0,3}#{1,6}\s+([\s\S]*)$/.exec(raw))) wrapped(headingText(m[1]), width, '', '', join(base, '1'));
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) out.push(c(DIM, '─'.repeat(Math.min(width, 24))));
    else if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(raw))) {
      const ind = Math.min(m[1].replace(/\t/g, '  ').length, Math.max(0, width - 12));
      const item = m[2].replace(/^\[ \]\s+/, '☐ ').replace(/^\[[xX]\]\s+/, '☑ ');
      wrapped(item, width - ind - 2, ' '.repeat(ind) + '• ', ' '.repeat(ind + 2));
    } else if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(raw))) {
      const ind = Math.min(m[1].replace(/\t/g, '  ').length, Math.max(0, width - 12));
      const mark = m[2] + '. ';
      wrapped(m[3], width - ind - mark.length, ' '.repeat(ind) + mark, ' '.repeat(ind + mark.length));
    } else if ((m = /^\s{0,3}(?:>\s?)+(.*)$/.exec(raw))) {
      const bar = c(DIM, '│ ');
      const lines = wrapAnsi(inlineMd(m[1], c, DIM), width - 2);
      for (const l of lines) out.push(bar + l);
    } else if (raw.trim().startsWith('|')) {
      if (/^[\s:|-]+$/.test(raw) && raw.includes('-')) continue; // the |---|---| separator
      out.push(clipAnsi(inlineMd(raw.trim().replace(/\s{2,}/g, ' '), c, base), width));
    } else wrapped(raw.trim(), width, '', '');
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}
