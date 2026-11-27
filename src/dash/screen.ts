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
    out += '\x1b[' + (i + 1) + ';1H' + (b ?? '') + '\x1b[0m\x1b[K';
  }
  return out;
}

export const ENTER_ALT = '\x1b[?1049h\x1b[?25l';
export const LEAVE_ALT = '\x1b[?1049l\x1b[?25h';
