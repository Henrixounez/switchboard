/**
 * The dashboard's side of the update check: the header chip ("⬆ 3", or "⟳ updated · U" once the installed copy was replaced under this
 * process) and the overlay U opens (the incoming commit subjects, the verdict, the keys). Pure: the runner reads update.json and the
 * version stamp and hands the result in as an UpdateView.
 */
import type { UpdateConfig } from '../config.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { agoText, describeUpdate, plural, type UpdateState } from '../update/state.ts';
import { clipW } from './text.ts';

export interface UpdateView {
  mode: UpdateConfig['mode'];
  /** The cache (update.json); null before the first check. */
  state: UpdateState | null;
  /** A check or an apply started from this dashboard is running. */
  busy: boolean;
  /** The installed copy's version stamp changed since this dashboard started: its code in memory is old. */
  reload: boolean;
}

type Paint = (code: string, s: string) => string;

/** Pure: the header chip, or null. A reload always shows; "⬆ n" only while checks are on and commits wait. */
export function updateChip(v: UpdateView | undefined): { text: string; reload: boolean; warn: boolean } | null {
  if (!v) return null;
  if (v.reload) return { text: '⟳ updated · U', reload: true, warn: false };
  if (v.mode === 'off' || !v.state || v.state.behind <= 0) return null;
  return { text: '⬆ ' + v.state.behind, reload: false, warn: !!v.state.blocked && v.mode === 'auto' };
}

/** How many lines the overlay keeps for itself (title, status, blanks, verdict, last apply, keys). */
const FIXED = 8;

/** Whether U / y may apply now, and if not why. */
export function applyRefusal(v: UpdateView | undefined): string | null {
  if (!v?.state || v.state.behind <= 0) return 'nothing to update (c checks now)';
  if (v.busy) return 'an update is already running';
  if (v.state.blocked) return "can't update: " + v.state.blocked;
  return null;
}

export function updatePane(at: number, v: UpdateView | undefined, w: number, h: number, c: Paint, now: number): { lines: string[]; entries: [] } {
  const tw = Math.max(10, w - 2);
  const s = v?.state ?? null;
  const d = describeUpdate(s, v?.mode ?? 'notify', now);
  const lines: string[] = [' ' + c('1', 'update') + c('90', '  origin/main → this checkout → the installed copy')];
  if (v?.reload) lines.push(' ' + c('1;32', clipW('⟳ the installed copy was updated under this dashboard: U reloads it (same arguments, the terminal is restored first)', tw)));
  else if (v?.busy) lines.push(' ' + c('35', clipW('working: pull, tests, copy (the tests take a while) …', tw)));
  else lines.push(' ' + c(d.level === 'warn' ? '33' : '32', clipW(d.text, tw)));
  lines.push('');
  const subjects = (s?.subjects ?? []).map((x) => sanitize(x).replace(/\s+/g, ' '));
  const room = Math.max(1, h - FIXED);
  if (subjects.length) {
    lines.push(' ' + c('1', plural(s!.behind, 'incoming commit')) + (s!.behind > subjects.length ? c('90', ' (newest ' + subjects.length + ' shown)') : ''));
    const start = Math.max(0, Math.min(at, Math.max(0, subjects.length - room)));
    for (const x of subjects.slice(start, start + room)) lines.push('  ' + c('36', '•') + ' ' + clipW(x, tw - 4));
    if (start + room < subjects.length) lines.push('  ' + c('90', '↓ ' + (subjects.length - start - room) + ' more'));
  } else lines.push(' ' + c('90', s ? 'no incoming commits' : 'nothing checked yet'));
  lines.push('');
  const refusal = s && s.behind > 0 ? applyRefusal({ ...v!, busy: false }) : null;
  if (s && s.behind > 0) lines.push(' ' + (refusal ? c('33', clipW(refusal, tw)) : c('32', clipW('safe: fast-forward pull, the test suite, then the copy (a red suite leaves the installed copy alone)', tw))));
  if (s?.lastApply) lines.push(' ' + c('90', clipW('last update ' + agoText(s.lastApply.at, now) + ' (' + s.lastApply.by + '): ' + s.lastApply.message, tw)));
  const keys = v?.reload ? 'U reload · esc close' : s && s.behind > 0 && !refusal ? 'U / y update now · c check now · ↑↓ scroll · esc close' : 'c check now · ↑↓ scroll · esc close';
  while (lines.length < h - 1) lines.push('');
  lines.push(' ' + c('90', clipW(keys, tw)));
  return { lines: lines.slice(0, h), entries: [] };
}
