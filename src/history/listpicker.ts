import { parseKeys, type Key } from '../picker.ts';

export interface ListState { cursor: number }

/** Pure: arrows move, Enter selects, Esc/q cancels, 1-9 jumps to that row. */
export function reduceList(len: number, st: ListState, key: Key): { kind: 'continue'; state: ListState } | { kind: 'select'; index: number } | { kind: 'cancel' } {
  const clamp = (n: number) => Math.max(0, Math.min(n, Math.max(0, len - 1)));
  switch (key.t) {
    case 'cancel': return { kind: 'cancel' };
    case 'up': return { kind: 'continue', state: { cursor: clamp(st.cursor - 1) } };
    case 'down': return { kind: 'continue', state: { cursor: clamp(st.cursor + 1) } };
    case 'enter': return len > 0 ? { kind: 'select', index: st.cursor } : { kind: 'continue', state: st };
    case 'char':
      if (key.ch === 'q') return { kind: 'cancel' };
      if (key.ch === 'j') return { kind: 'continue', state: { cursor: clamp(st.cursor + 1) } };
      if (key.ch === 'k') return { kind: 'continue', state: { cursor: clamp(st.cursor - 1) } };
      if (/^[1-9]$/.test(key.ch) && Number(key.ch) <= len) return { kind: 'select', index: Number(key.ch) - 1 };
      return { kind: 'continue', state: st };
    default: return { kind: 'continue', state: st };
  }
}

/** Full-screen list on a TTY; resolves with the chosen index or null. */
export function pickFromList(title: string, rows: string[], footer: string): Promise<number | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let st: ListState = { cursor: 0 };
    const draw = () => process.stdout.write('\x1b[H\x1b[2J' + [title, '', ...rows.map((r, i) => (i === st.cursor ? '▸' : ' ') + r), '', footer].join('\n'));
    const finish = (r: number | null) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\x1b[?1049l\x1b[?25h');
      resolve(r);
    };
    const onData = (buf: Buffer) => {
      for (const k of parseKeys(buf.toString('utf8'))) {
        const r = reduceList(rows.length, st, k);
        if (r.kind === 'select') return finish(r.index);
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
