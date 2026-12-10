/**
 * The dashboard's side of keep-awake (src/caffeinate/state.ts): the header chip ("☕ 1h12") and the overlay K opens (the status, the
 * choices, the duration). Pure: the runner reads caffeinate.json and hands the result in as a CaffView.
 */
import { CAFF_DURATIONS, caffChip, caffFlags, describeCaffeinate, durationWords, type CaffeinateState } from '../caffeinate/state.ts';
import { clipW, padW } from './text.ts';

export interface CaffView {
  /** The run in progress; null while off. */
  state: CaffeinateState | null;
}

type Paint = (code: string, s: string) => string;

/** The overlay's rows: keep awake, keep awake and the screen, stop. */
export const CAFF_ROWS = 3;

/** Pure: the header chip, or null while off. */
export function caffeinateChip(v: CaffView | undefined, now: number): string | null {
  return caffChip(v?.state ?? null, now);
}

export function caffeinatePane(st: { at: number; dur: number }, v: CaffView | undefined, w: number, h: number, c: Paint, now: number): { lines: string[]; entries: Array<{ y: number; value: string }> } {
  const tw = Math.max(10, w - 2);
  const s = v?.state ?? null;
  const lines: string[] = [' ' + c('1', 'keep awake') + c('90', clipW('  macOS caffeinate, in the background: it keeps running when this dashboard closes', Math.max(4, tw - 12)))];
  lines.push(' ' + (s ? c('1;32', clipW('☕ ' + describeCaffeinate(s, now), tw - 1)) : c('90', '○ off')));
  lines.push('');
  const rows: Array<{ label: string; flags: string; note: string }> = [
    { label: 'keep the Mac awake', flags: caffFlags(false), note: 'no idle, disk or system sleep; the screen may still turn off (-s only counts on AC power)' },
    { label: 'keep the Mac and the screen awake', flags: caffFlags(true), note: 'the display stays on too' },
    { label: s ? 'stop' : 'stop (nothing is running)', flags: '', note: s ? 'ends the caffeinate that is running' : 'nothing to stop' },
  ];
  const labelW = Math.max(...rows.map((r) => r.label.length));
  const entries: Array<{ y: number; value: string }> = [];
  rows.forEach((r, i) => {
    const sel = i === st.at;
    const live = !!s && ((i === 0 && s.flags === '-ims') || (i === 1 && s.flags === '-dims'));
    entries.push({ y: lines.length, value: String(i) });
    const head = ' ' + (sel ? c('1;36', '▸ ') : '  ') + (i === 2 && !s ? c('90', padW(r.label, labelW)) : sel ? c('1', padW(r.label, labelW)) : padW(r.label, labelW));
    const rest = r.flags ? '  ' + c('36', padW(r.flags, 5)) + (live ? c('32', ' ● running') : '') : '';
    lines.push(head + rest);
  });
  lines.push(' ' + c('90', clipW(rows[Math.max(0, Math.min(st.at, rows.length - 1))].note, tw)));
  lines.push('');
  const dur = CAFF_DURATIONS[st.dur] ?? null;
  lines.push(' ' + c('90', 'for ') + CAFF_DURATIONS.map((x, i) => (i === st.dur ? c('1;36', '[' + (x === null ? '∞' : x / 3600 + 'h') + ']') : c('90', ' ' + (x === null ? '∞' : x / 3600 + 'h') + ' '))).join('') + c('90', '  ' + durationWords(dur)));
  while (lines.length < h - 1) lines.push('');
  lines.push(' ' + c('90', clipW('↑↓ choose · enter go · t / − duration · K on / off · esc', tw)));
  return { lines: lines.slice(0, h), entries: entries.filter((e) => e.y < h) };
}
