import type { Session } from './state/model.ts';
import { formatRow, formatSummary } from './render.ts';

export type Key =
  | { t: 'up' } | { t: 'down' } | { t: 'enter' } | { t: 'cancel' } | { t: 'backspace' } | { t: 'clear' }
  | { t: 'char'; ch: string };

export interface PickerState { filter: string; cursor: number }

export type PickerResult =
  | { kind: 'continue'; state: PickerState }
  | { kind: 'select'; session: Session }
  | { kind: 'cancel' };

export function matches(s: Session, q: string): boolean {
  if (!q) return true;
  const hay = (s.title + ' ' + s.project + ' ' + s.state + ' ' + (s.reason?.detail ?? '') + ' ' + (s.lastMessage ?? '')).toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

export function visible(items: Session[], filter: string): Session[] {
  return items.filter((s) => matches(s, filter));
}

/**
 * Pure picker logic. Arrows move, Enter picks the highlighted row, a digit picks that row number at once
 * while the filter is empty (and is typed into the filter afterwards), any other character filters.
 */
export function reduce(items: Session[], st: PickerState, key: Key): PickerResult {
  const vis = visible(items, st.filter);
  const clamp = (n: number, len: number) => Math.max(0, Math.min(n, Math.max(0, len - 1)));
  switch (key.t) {
    case 'cancel': return { kind: 'cancel' };
    case 'up': return { kind: 'continue', state: { ...st, cursor: clamp(st.cursor - 1, vis.length) } };
    case 'down': return { kind: 'continue', state: { ...st, cursor: clamp(st.cursor + 1, vis.length) } };
    case 'enter': return vis[st.cursor] ? { kind: 'select', session: vis[st.cursor] } : { kind: 'continue', state: st };
    case 'backspace': {
      const filter = st.filter.slice(0, -1);
      return { kind: 'continue', state: { filter, cursor: 0 } };
    }
    case 'clear': return { kind: 'continue', state: { filter: '', cursor: 0 } };
    case 'char': {
      if (st.filter === '' && /^[1-9]$/.test(key.ch)) {
        const hit = items.find((s) => s.number === Number(key.ch));
        return hit ? { kind: 'select', session: hit } : { kind: 'continue', state: st };
      }
      const filter = st.filter + key.ch;
      return { kind: 'continue', state: { filter, cursor: 0 } };
    }
  }
}

/** Split one raw stdin chunk into keys. */
export function parseKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (ch === '\x1b') {
      if (chunk[i + 1] === '[' && (chunk[i + 2] === 'A' || chunk[i + 2] === 'B')) { keys.push({ t: chunk[i + 2] === 'A' ? 'up' : 'down' }); i += 2; continue; }
      if (chunk[i + 1] === '[') { i += 2; while (i < chunk.length && !/[A-Za-z~]/.test(chunk[i])) i++; continue; }
      keys.push({ t: 'cancel' });
    } else if (ch === '\r' || ch === '\n') keys.push({ t: 'enter' });
    else if (ch === '\x03' || ch === '\x04') keys.push({ t: 'cancel' });
    else if (ch === '\x7f' || ch === '\b') keys.push({ t: 'backspace' });
    else if (ch === '\x15') keys.push({ t: 'clear' });
    else if (ch >= ' ') keys.push({ t: 'char', ch });
  }
  return keys;
}

export function renderPicker(items: Session[], st: PickerState): string {
  const vis = visible(items, st.filter);
  const lines = ['switchboard  ' + formatSummary(items), ''];
  vis.forEach((s, i) => lines.push((i === st.cursor ? '▸' : ' ') + formatRow(s)));
  if (vis.length === 0) lines.push('  no match');
  lines.push('', 'filter: ' + st.filter + '█', '↑↓ move · enter focus · 1-9 jump · type to filter · esc quit');
  return lines.join('\n');
}

/** Interactive loop on a TTY. Resolves with the chosen session or null. */
export function runPicker(items: Session[]): Promise<Session | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let st: PickerState = { filter: '', cursor: 0 };
    const draw = () => process.stdout.write('\x1b[H\x1b[2J' + renderPicker(items, st));
    const finish = (r: Session | null) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\x1b[?1049l\x1b[?25h');
      resolve(r);
    };
    const onData = (buf: Buffer) => {
      for (const k of parseKeys(buf.toString('utf8'))) {
        const r = reduce(items, st, k);
        if (r.kind === 'select') return finish(r.session);
        if (r.kind === 'cancel') return finish(null);
        st = r.state;
      }
      draw();
    };
    stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write('\x1b[?1049h\x1b[?25l');
    stdin.on('data', onData);
    draw();
  });
}
