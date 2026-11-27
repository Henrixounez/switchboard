/**
 * The TO RESUME group (sessions left unfinished, history/resume.ts) as the Agents list and the Board draw it: the items, the
 * collapse rule, one row line, and the pseudo row the detail pane draws for an ended session. Pure.
 */
import { DEFAULT_PHASES } from '../config.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { formatAge } from '../render.ts';
import type { Session } from '../state/model.ts';
import { groupByDay, type ResumeEntry } from '../history/resume.ts';
import { clipW, padW, strWidth, truncateVisible, visibleWidth } from './text.ts';
import { projectKey, RESUME_PREFIX, type DashRow, type Item } from './view.ts';

/** Agents cursor id of a TO RESUME row (view.ts), and of the group folded to one line. */
export { RESUME_PREFIX };
export const RESUME_LABEL = 'TO RESUME';
export const RESUME_FOLD = 'fold:' + RESUME_LABEL;
/** Board cursor ids. */
export const BOARD_RES = 'b:res:';
export const BOARD_RESFOLD = 'b:resfold';

type Paint = (code: string, s: string) => string;
const TONE: Record<string, string> = { ok: '32', bad: '31', wait: '33', none: '90' };

/** Pure: the entries the view shows: dismissed ones only with "show dismissed", the "/" filter on name, folder, MR and next step. */
export function shownEntries(all: ResumeEntry[] | undefined, o: { showDismissed?: boolean; q?: string }): ResumeEntry[] {
  const q = (o.q ?? '').trim().toLowerCase();
  return (all ?? []).filter((e) => (o.showDismissed || !e.dismissed) && (!q || [e.title, e.cwd, e.mr?.text ?? '', e.next ?? ''].some((x) => x.toLowerCase().includes(q))));
}

/**
 * Pure: is the group folded to its one line? The user's choice (→ / enter expand, ← folds) wins; otherwise it folds when the
 * live list and the group together would not fit the rows the list has (the live sessions need the space).
 */
export function resumeCollapsed(open: boolean | undefined, liveLines: number, resumeLines: number, room: number | undefined): boolean {
  if (open !== undefined) return !open;
  return room !== undefined && liveLines + resumeLines > room;
}

/** The lines the expanded group takes: its heading, one heading per day, one per entry. */
export function resumeLineCount(entries: ResumeEntry[], now: number): number {
  return entries.length ? 1 + groupByDay(entries, now).length + entries.length : 0;
}

/** Pure: the group's list items: "TO RESUME (4)", then "Friday 27 Nov (3)" and its rows per day; folded: one fold line. */
export function resumeItems(entries: ResumeEntry[], now: number, collapsed: boolean): Item[] {
  if (!entries.length) return [];
  if (collapsed) return [{ kind: 'fold', label: RESUME_LABEL, count: entries.length }];
  const out: Item[] = [{ kind: 'header', label: RESUME_LABEL + ' (' + entries.length + ')', count: entries.length }];
  for (const d of groupByDay(entries, now)) {
    out.push({ kind: 'header', label: '  ' + d.label + ' (' + d.entries.length + ')', count: d.entries.length });
    for (const e of d.entries) out.push({ kind: 'resume', entry: e });
  }
  return out;
}

/** The emoji to phase id map of the default phases (a session name carries the emoji only). */
const PHASE_OF: Record<string, string> = { ...Object.fromEntries(DEFAULT_PHASES.branchTypes.map((b) => [b.emoji, 'building'])), ...Object.fromEntries(Object.entries(DEFAULT_PHASES.emoji).map(([id, em]) => [em, id])) };

/** Pure: an ended session as a dashboard row, so the Agents detail pane draws it (transcript, MRs, handoff) like a live one. */
export function resumeRow(e: ResumeEntry, now: number): DashRow {
  const project = e.cwd.split('/').filter(Boolean).pop() ?? e.cwd;
  const s: Session = {
    id: e.id, number: 0, pid: null, tty: null, cwd: e.cwd, project, name: e.title, title: e.title, state: 'ended', reason: null,
    since: e.endedAt, ageMs: Math.max(0, now - e.endedAt), ageing: 'stale', stuck: false, unseen: false, workers: 0, backgroundTasks: 0,
    lastMessage: null, lastActivityAt: e.endedAt, transcriptPath: e.transcriptPath, startedAt: e.firstAt, tab: null,
    sources: { hook: false, proc: false, agent: false }, healed: null,
    ...(e.phase ? { phase: { id: PHASE_OF[e.phase] ?? 'phase', emoji: e.phase, source: 'name', since: e.firstAt } } : {}),
  };
  const { key, label } = projectKey(s, null);
  return { s, pinned: false, archived: false, ctxTokens: null, ctxPct: null, ctxLevel: 'ok', costUsd: null, coldMin: null, pr: null, info: null, groupKey: key, groupLabel: label, links: [], ship: [] };
}

/** "ended 2d" for the row's right edge. */
export function endedAge(e: ResumeEntry, now: number): string {
  return formatAge(Math.max(0, now - e.endedAt));
}

/**
 * One TO RESUME line, exactly width columns: "▸ 👷 Reprise occasion  !226 merged · not on staging  next: run the e2e  3d".
 * The name keeps up to 55% of the room, the MR state its own text, the next step (dim) what is left.
 */
export function resumeLine(e: ResumeEntry, selected: boolean, width: number, c: Paint, now: number): string {
  const marker = selected ? c('1;36', '▸') : ' ';
  const phase = e.phase && strWidth(e.phase) <= 2 ? padW(e.phase, 2) : padW('·', 2);
  const age = endedAge(e, now);
  const right = ' ' + padW(age, 4, true) + ' ';
  const room = Math.max(4, width - 3 - 3 - visibleWidth(right));
  const name = sanitize(e.title).replace(/\s+/g, ' ');
  const nameW = Math.max(6, Math.min(strWidth(name), Math.floor(room * 0.55)));
  const mr = e.mr ? e.mr.text : e.signals.includes('state') ? 'left ' + e.lastState : '';
  const mrW = Math.min(strWidth(mr), Math.max(0, room - nameW - 2));
  const nextW = Math.max(0, room - nameW - (mrW ? mrW + 2 : 0) - 2);
  const next = e.next && nextW > 8 ? clipW('next: ' + sanitize(e.next).replace(/\s+/g, ' '), nextW) : '';
  const mrCode = e.mr ? TONE[e.mr.tone] : e.lastState === 'needs-you' ? '33' : '31';
  const title = padW(clipW(name, nameW), nameW);
  let mid = (selected ? c('1', title) : e.dismissed ? c('90', title) : title) + (mrW ? '  ' + c(mrCode, clipW(mr, mrW)) : '') + (next ? '  ' + c('90', next) : '');
  mid = padW(truncateVisible(mid, room), room);
  return padW(truncateVisible(' ' + marker + ' ' + phase + ' ' + mid + c('90', right), width), width);
}
