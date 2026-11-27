/** Terminal text helpers: display width (emoji and CJK take two cells), SGR-aware truncation, wrapping. */

const SGR = /\x1b\[[0-9;]*m/g;
const ZERO = /[\p{M}\u{200B}-\u{200F}\u{FE00}-\u{FE0F}\u{2060}]/u;
const EMOJI = /\p{Emoji_Presentation}/u;

function codeWidth(ch: string, cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  if (ZERO.test(ch)) return 0;
  if (EMOJI.test(ch)) return 2;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)) return 2;
  return 1;
}

export function stripSgr(s: string): string {
  return s.replace(SGR, '');
}

/** A character followed by the emoji variation selector (⚔️) is drawn two cells wide. */
function widthAt(chars: string[], i: number): number {
  const w = codeWidth(chars[i], chars[i].codePointAt(0) as number);
  return w === 1 && chars[i + 1] === '\u{FE0F}' ? 2 : w;
}

/** Display width of plain text. */
export function strWidth(s: string): number {
  const chars = [...s];
  let w = 0;
  for (let i = 0; i < chars.length; i++) w += widthAt(chars, i);
  return w;
}

/** Display width of text that may carry SGR colour codes. */
export function visibleWidth(s: string): number {
  return strWidth(stripSgr(s));
}

/** Cut plain text to `w` cells, ending in an ellipsis when something was cut. */
export function clipW(s: string, w: number): string {
  const t = s.replace(/\s+/g, ' ');
  if (w <= 0) return '';
  if (strWidth(t) <= w) return t;
  const chars = [...t];
  let out = '';
  let used = 0;
  for (let i = 0; i < chars.length; i++) {
    const cw = widthAt(chars, i);
    if (used + cw > w - 1) break;
    out += chars[i];
    used += cw;
  }
  return out + '…';
}

export function padW(s: string, w: number, right = false): string {
  const gap = Math.max(0, w - visibleWidth(s));
  return right ? ' '.repeat(gap) + s : s + ' '.repeat(gap);
}

/** Cut text with colour codes to `cols` cells without splitting an escape sequence; closes any open colour. */
export function truncateVisible(s: string, cols: number): string {
  if (visibleWidth(s) <= cols) return s;
  let out = '';
  let used = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i, i + 24));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    const cp = s.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    // a character followed by the emoji variation selector is two cells wide, like visibleWidth counts it
    const vs = s.codePointAt(i + ch.length) === 0xfe0f;
    const base = codeWidth(ch, cp);
    const cw = vs && base === 1 ? 2 : base;
    if (used + cw > cols) break;
    out += vs ? ch + '\u{FE0F}' : ch;
    used += cw;
    i += ch.length + (vs ? 1 : 0);
  }
  return out + '\x1b[0m';
}

/** Word-wrap plain text to `w` cells (long words are cut). */
export function wrapText(s: string, w: number): string[] {
  const lines: string[] = [];
  for (const para of s.split('\n')) {
    let cur = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const piece = strWidth(word) > w ? clipW(word, w) : word;
      if (cur === '') cur = piece;
      else if (strWidth(cur) + 1 + strWidth(piece) <= w) cur += ' ' + piece;
      else { lines.push(cur); cur = piece; }
    }
    lines.push(cur);
  }
  return lines;
}

const RESET = '\x1b[0m';

/**
 * Word-wrap text that carries SGR colour codes to `w` cells. Widths ignore the codes; a colour open at a break is closed at the
 * end of that line and reopened at the start of the next, so every returned line is self-contained. A word wider than `w` is
 * cut with an ellipsis. Spaces at a break are dropped; newlines start a new paragraph.
 */
export function wrapAnsi(s: string, w: number): string[] {
  const out: string[] = [];
  const width = Math.max(1, w);
  const apply = (state: string, str: string): string => {
    for (const m of str.matchAll(/\x1b\[[0-9;]*m/g)) state = m[0] === RESET || m[0] === '\x1b[m' ? '' : state + m[0];
    return state;
  };
  let active = '';
  for (const para of s.split('\n')) {
    let line = active;
    let lineW = 0;
    let word = '';
    let wordW = 0;
    const place = () => {
      if (!word) return;
      let wd = word;
      let ww = wordW;
      if (ww > width) {
        const cut = truncateVisible(wd, Math.max(0, width - 1));
        wd = (wd.includes('\x1b') ? cut : stripSgr(cut)) + '…';
        ww = width;
      }
      if (ww === 0) line += wd;
      else if (lineW === 0) { line += wd; lineW = ww; }
      else if (lineW + 1 + ww <= width) { line += ' ' + wd; lineW += 1 + ww; }
      else {
        out.push(line + (active ? RESET : ''));
        line = active + wd;
        lineW = ww;
      }
      active = apply(active, wd);
      word = '';
      wordW = 0;
    };
    for (const m of para.matchAll(/(\x1b\[[0-9;]*m)|(\s+)|([^\s\x1b]+|\x1b)/g)) {
      if (m[2]) place();
      else {
        word += m[0];
        if (m[3]) wordW += strWidth(m[3]);
      }
    }
    place();
    out.push(line + (active ? RESET : ''));
  }
  return out;
}
