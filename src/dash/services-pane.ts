/**
 * The dashboard's services page (S): the selected session's checkout, each configured service with its state, port, pid and age, and the
 * tail of the selected service's log underneath. Pure: the runner reads the files, ps and lsof and hands the result in as a ServicesView.
 */
import { sanitize } from '../gitlab/sanitize.ts';
import type { SvcRow } from '../services/status.ts';
import { clipW, padW } from './text.ts';

export interface ServicesView {
  root: string;
  label: string;
  /** The project has services configured. */
  configured: boolean;
  rows: SvcRow[];
  /** The log lines of the selected service (the last few). */
  tail: string[];
  tailName: string | null;
}

type Paint = (code: string, s: string) => string;

const GLYPH: Record<SvcRow['state'], { g: string; code: string }> = { up: { g: '●', code: '32' }, starting: { g: '◐', code: '33' }, off: { g: '○', code: '90' }, exited: { g: '✗', code: '31' }, busy: { g: '⚠', code: '33' } };

export function agoShort(t: number | null, now: number): string {
  if (t === null) return '';
  const m = Math.floor((now - t) / 60_000);
  return m < 1 ? '<1m' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
}

export function servicesPane(st: { at: number }, v: ServicesView | undefined, w: number, h: number, c: Paint, now: number): { lines: string[]; entries: Array<{ y: number; value: string }> } {
  const tw = Math.max(10, w - 2);
  const lines: string[] = [' ' + c('1', 'services') + c('90', clipW('  ' + (v ? v.label + ' · ' + v.root : 'reading …'), Math.max(4, tw - 10)))];
  const entries: Array<{ y: number; value: string }> = [];
  const keys = '↑↓ choose · enter start / stop · r restart · A start all · X stop all · esc';
  if (!v) lines.push(' ' + c('90', 'reading …'));
  else if (!v.configured) {
    lines.push('');
    lines.push(' ' + c('33', clipW('no services configured for this checkout', tw)));
    lines.push(' ' + c('90', clipW('in ~/.config/switchboard/config.json, under projects."<main checkout path>":', tw)));
    lines.push(' ' + c('36', clipW('"services": { "api": { "command": "yarn dev:api", "port": "api" } }', tw)));
    lines.push(' ' + c('90', clipW('port = a name of that project\'s devStack.ports: the service is up once something listens there', tw)));
  } else {
    const nameW = Math.min(16, Math.max(...v.rows.map((r) => r.name.length)));
    const at = Math.max(0, Math.min(st.at, v.rows.length - 1));
    v.rows.forEach((r, i) => {
      const g = GLYPH[r.state];
      entries.push({ y: lines.length, value: String(i) });
      const sel = i === at;
      const left = ' ' + (sel ? c('1;36', '▸ ') : '  ') + c(g.code, g.g) + ' ' + (sel ? c('1', padW(r.name, nameW)) : padW(r.name, nameW)) + ' ' + c(g.code, padW(r.state, 8)) + ' ' + c('36', padW(r.port !== null ? ':' + r.port : '', 6)) + c('90', padW(r.pid !== null ? 'pid ' + r.pid : '', 10) + padW(r.state === 'up' || r.state === 'starting' ? agoShort(r.startedAt, now) : '', 5));
      const tail = r.state === 'busy' ? c('33', 'port held by pid ' + r.busyPid) : c('90', r.command);
      lines.push(left + ' ' + tail);
    });
    lines.push('');
    lines.push(' ' + c('90', clipW('log' + (v.tailName ? ': ' + v.tailName : ''), tw)));
    const room = Math.max(1, h - lines.length - 1);
    const shown = v.tail.slice(-room);
    if (!shown.length) lines.push(' ' + c('90', 'no output yet'));
    for (const l of shown) lines.push(' ' + clipW(sanitize(l), tw));
  }
  while (lines.length < h - 1) lines.push('');
  lines.push(' ' + c('90', clipW(keys, tw)));
  return { lines: lines.slice(0, h), entries: entries.filter((e) => e.y < h) };
}
