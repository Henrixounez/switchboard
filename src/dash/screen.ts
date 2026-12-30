import { strWidth } from './text.ts';
/**
 * Terminal.app paints a text character + VS16 ("☁️", "⚔️") two cells wide, as it is measured, but moves the cursor by one: a space
 * after it keeps the rest of the row in its columns. Other terminals move by two and need none. Only here, on the way out.
 */
export const fitTerminal = (line: string): string => (process.env.TERM_PROGRAM !== 'Apple_Terminal' || !line.includes('\u{FE0F}') ? line
  : line.replace(/(?<!\u{200D})([^\u{200D}])\u{FE0F}(?![\u{200D}\u{20E3}])/gu, (m, base: string) => (strWidth(base) === 1 ? m + ' ' : m)));

/**
 * Diffed redraw: only the rows whose text changed are rewritten. `prev` null (first frame, resize) clears the screen first.
 * Pure: returns the escape string to write.
 */
export function diffFrame(prev: string[] | null, next: string[]): string {
  let out = '';
  if (prev === null) out += '\x1b[H\x1b[2J';
  const n = Math.max(prev?.length ?? 0, next.length);
  for (let i = 0; i < n; i++) {
    const a = prev === null ? undefined : prev[i];
    const b = next[i];
    if (a === b) continue;
    out += '\x1b[' + (i + 1) + ';1H' + fitTerminal(b ?? '') + '\x1b[0m\x1b[K';
  }
  return out;
}

export const ENTER_ALT = '\x1b[?1049h\x1b[?25l';
export const LEAVE_ALT = '\x1b[?1049l\x1b[?25h';
/** SGR mouse reporting: button presses and the wheel (1000) as "ESC [ < b ; x ; y M|m" (1006). Always paired with MOUSE_OFF. */
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';
/** Everything the dashboard turns on, turned off, in the reverse order: mouse reporting first, then the alternate screen. */
export const LEAVE_ALL = MOUSE_OFF + LEAVE_ALT;
export const ENTER_ALL = ENTER_ALT + MOUSE_ON;
