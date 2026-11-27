import type { QuotaView } from './data.ts';
import type { Projection } from '../cost/quota.ts';
import { detailOf, detailWithCi, displayTitle, formatAge, formatSummary, stateGlyph } from '../render.ts';
import type { Session } from '../state/model.ts';
import type { UiState } from './keys.ts';
import type { PeekItem } from './peek.ts';
import type { GlPeek } from './glpeek.ts';
import { glTargets, refKey, SECTION_MAX_LINES, SECTION_MIN_ROWS } from './gltarget.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import type { SectionLine } from '../gitlab/lot3.ts';
import { clipW, padW, truncateVisible, visibleWidth, wrapText } from './text.ts';
import { selectableRows, type DashRow, type Item, type Tone } from './view.ts';

export interface LayoutInput {
  items: Item[];
  quota: QuotaView;
  /** One-line warning under the header (notifications blocked), or null. */
  warning: string | null;
  quiet: boolean;
  now: number;
  peek: PeekItem[];
  /** Archived rows not shown, for the header. */
  hiddenArchived: number;
  /** Last lines of the selected row's red job log (GitLab module), shown in the peek. */
  ciLog?: string[];
  /** GitLab module: what happens beyond the sessions (default-branch health, reviews, todos); empty or absent = no section. */
  gitlab?: SectionLine[];
  /** Details of the GitLab line the cursor is on (built from the watcher's caches), shown in the peek panel instead of a transcript. */
  glPeek?: GlPeek | null;
}

export interface Size { cols: number; rows: number }

type Paint = (code: string, s: string) => string;
const painter = (on: boolean): Paint => (code, s) => (on ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);

const ORANGE = '38;5;208';
const TONE_CODE: Record<Tone, string> = { ok: '32', bad: '31', wait: '33', none: '90' };

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

export function fmtUsd(n: number): string {
  if (n >= 1000) return '$' + (n / 1000).toFixed(1) + 'k';
  if (n >= 100) return '$' + Math.round(n);
  return '$' + n.toFixed(2);
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function quotaText(q: QuotaView, c: Paint): string {
  const part = (label: string, p: Projection | null): string | null => {
    if (!p) return null;
    const pct = Math.round(p.pct);
    const col = pct >= 80 ? '31' : pct >= 50 ? '33' : '32';
    let t = label + ' ' + c(col, pct + '%');
    if (p.hitAt !== null) t += c('31', ' → limit ~' + hhmm(p.hitAt));
    return t;
  };
  return [part('5h', q.five), part('7d', q.seven)].filter((x): x is string => !!x).join(' · ');
}

function cell(text: string, width: number, right = false): string {
  return padW(text, width, right);
}

function glyphCell(s: Session): string {
  return padW(stateGlyph(s), 2);
}

export function rowLine(r: DashRow, selected: boolean, cols: number, c: Paint): string {
  const s = r.s;
  const showCtx = cols >= 84;
  const showCost = cols >= 92;
  const showCold = cols >= 96;
  const showPr = cols >= 104;
  const showProject = cols >= 118;
  const ageRaw = formatAge(s.ageMs).padStart(5);
  const age = s.ageing === 'stale' ? c('31', ageRaw) : s.ageing === 'aging' ? c('33', ageRaw) : ageRaw;
  const right: string[] = [age];
  if (showProject) right.push(c('90', cell(clipW(s.project, 16), 16)));
  if (showCtx) {
    let t = '';
    if (r.ctxLevel !== 'ok' && r.ctxTokens !== null) t = c(r.ctxLevel === 'red' ? '1;31' : ORANGE, padW(fmtTokens(r.ctxTokens) + ' ctx', 8, true));
    else if (r.ctxPct !== null) t = padW(r.ctxPct + '% ctx', 8, true);
    else if (r.ctxTokens !== null) t = padW(fmtTokens(r.ctxTokens) + ' ctx', 8, true);
    else t = ' '.repeat(8);
    right.push(t);
  }
  if (showCold) {
    const m = r.coldMin;
    right.push(m === null ? ' '.repeat(5) : c('36', cell('❄ ' + (m >= 60 ? Math.floor(m / 60) + 'h' : m + 'm'), 5)));
  }
  if (showCost) right.push(r.costUsd === null ? c('90', padW('…', 7, true)) : padW(fmtUsd(r.costUsd), 7, true));
  if (showPr) right.push(r.pr ? c(TONE_CODE[r.pr.tone], cell(r.pr.label + ' ●', 8)) : ' '.repeat(8));
  const rightStr = right.join('  ');
  const leftFixed = 7;
  const avail = Math.max(10, cols - leftFixed - visibleWidth(rightStr) - 2);
  const titleW = Math.max(8, Math.min(30, Math.floor(avail * 0.38)));
  const detailW = Math.max(0, avail - titleW - 2);
  const marker = selected ? c('1;36', '▸') : ' ';
  const titleText = (r.pinned ? '★ ' : '') + displayTitle(s);
  const title = cell(clipW(titleText, titleW), titleW);
  const detailPlain = clipW(rowDetail(r), detailW);
  const ciTone = r.ci && s.state !== 'needs-you' ? r.ci.view.tone : null;
  const dc = s.state === 'needs-you' ? '33' : s.state === 'failed' || s.state === 'stuck' || ciTone === 'bad' ? '31' : ciTone === 'wait' ? '33' : s.state === 'working' ? '' : '90';
  const detail = cell(dc ? c(dc, detailPlain) : detailPlain, detailW);
  const num = String(s.number).padStart(2);
  const body = marker + num + ' ' + glyphCell(s) + ' ' + (selected ? c('1', title) : r.archived ? c('90', title) : title) + '  ' + detail + '  ' + rightStr;
  return truncateVisible(body, cols);
}

/** The row's detail text: what the session waits on first, then its merge request's CI line (or the other way round when nothing waits). */
export function rowDetail(r: DashRow): string {
  return detailWithCi(r.s, r.ci?.view.line);
}

function infoLines(r: DashRow): string[] {
  const i = r.info;
  if (!i) return [];
  const out: string[] = [];
  const where = [i.branch ? 'branch ' + i.branch : null, i.worktree ? 'worktree ' + i.worktree : null].filter(Boolean).join(' · ');
  if (where) out.push(where);
  if (i.devStack) {
    const ports = Object.entries(i.devStack.ports).map(([k, v]) => k + ' :' + v).join(', ');
    const by = i.devStack.startedBy === 'this-session' ? 'started by this session' : i.devStack.startedBy === 'other-session' ? 'started by another session' : 'starter unknown';
    out.push('dev stack: ' + (ports || 'no ports') + ' (' + (i.devStack.running ? 'running' : 'stopped') + ', ' + by + ')');
  }
  if (i.merged) out.push('merged !' + i.merged.number + '  ' + i.merged.url);
  if (i.review && !r.ci) {
    const rv = i.review;
    out.push((rv.kind === 'mr' ? '!' : '#') + rv.number + '  pipeline ' + rv.pipeline + ' · review ' + rv.review + (rv.conflicts ? ' · conflicts' : '') + '  ' + rv.url);
  }
  if (i.handoff) out.push('handoff: ' + (i.handoff.nextStep ?? 'no next step') + ' (' + formatAge(i.handoff.ageMs) + ' old' + (i.handoff.stale ? ', stale' : '') + ')');
  if (i.collision && i.collision.otherSessionIds.length) out.push('⚠ same tree as ' + i.collision.otherSessionIds.length + ' other session(s)' + (i.collision.sharedFiles.length ? ': ' + i.collision.sharedFiles.slice(0, 3).join(', ') : ''));
  return out;
}

/** The peek panel: waiting reason, project info when there is any, then the transcript tail (about 15 lines). */
const CI_TONE: Record<string, string> = { ok: '32', bad: '31', wait: '33' };

export function peekPanel(r: DashRow | null, items: PeekItem[], cols: number, maxLines: number, c: Paint, ciLog: string[] = []): string[] {
  if (!r || maxLines < 3) return [];
  const s = r.s;
  const head = '─ peek: ' + clipW(displayTitle(s), Math.max(10, cols - 14)) + ' ';
  const out: string[] = [c('90', head + '─'.repeat(Math.max(0, cols - visibleWidth(head))))];
  const why = s.state === 'needs-you' ? 'waiting: ' + (s.reason ? s.reason.kind + ' — ' + s.reason.detail : 'for you') : detailOf(s);
  out.push('  ' + stateGlyph(s) + ' ' + s.state + ' · ' + formatAge(s.ageMs) + (why ? ' · ' + clipW(why, Math.max(10, cols - 24)) : ''));
  for (const l of infoLines(r)) out.push('  ' + c('90', clipW(l, cols - 4)));
  if (r.ci) {
    for (const l of r.ci.view.details.slice(0, 14)) out.push('  ' + c(l.dim ? '90' : (l.tone && CI_TONE[l.tone]) || '', clipW(l.text, cols - 4)));
    if (ciLog.length) {
      out.push('  ' + c('90', 'log tail' + (r.ci.logPath ? ' (' + r.ci.logPath + ')' : '') + ':'));
      for (const l of ciLog.slice(-6)) out.push('  ' + c('90', '│ ' + clipW(sanitize(l), cols - 6)));
    }
  }
  const budget = Math.max(0, Math.min(15, maxLines - out.length));
  const w = Math.max(20, cols - 6);
  const vis: string[] = [];
  for (const it of items) {
    const prefix = it.k === 'assistant' ? '  ' : it.k === 'user' ? '› ' : it.k === 'tool' ? '⚙ ' : '⏳ ';
    const code = it.k === 'pending' ? '33' : it.k === 'user' ? '36' : it.k === 'tool' ? '90' : '';
    const text = it.k === 'tool' ? clipW(it.text, w) : it.k === 'user' ? wrapText(it.text, w).slice(0, 2).join('\n') : it.text;
    for (const line of it.k === 'tool' ? [text] : wrapText(text, w)) vis.push('  ' + (code ? c(code, prefix + line) : prefix + line));
  }
  if (budget > 0) out.push(...vis.slice(-budget));
  else if (vis.length === 0) out.push(c('90', '  (no transcript)'));
  if (vis.length === 0 && budget > 0) out.push(c('90', '  (no transcript yet)'));
  return out;
}

/** The peek panel of a GitLab line: same frame as a session's, its lines come from the watcher's caches. */
export function glPeekPanel(p: GlPeek | null | undefined, cols: number, maxLines: number, c: Paint): string[] {
  if (!p || maxLines < 3) return [];
  const head = '─ peek: ' + clipW(p.title, Math.max(10, cols - 14)) + ' ';
  const out: string[] = [c('90', head + '─'.repeat(Math.max(0, cols - visibleWidth(head))))];
  const body: string[] = [];
  for (const l of p.lines) {
    const code = l.dim ? '90' : (l.tone && CI_TONE[l.tone]) || '';
    for (const t of l.wrap ? wrapText(l.text, Math.max(20, cols - 4)).slice(0, 4) : [clipW(l.text, Math.max(10, cols - 4))]) body.push('  ' + (code ? c(code, t) : t));
  }
  const room = maxLines - out.length;
  out.push(...(body.length > room ? [...body.slice(0, Math.max(0, room - 1)), c('90', '  …')] : body));
  return out;
}

const GL_KEYS = 'enter/o open · y copy url · space peek · ↑↓ move · 1-9 jump to a session · g group · q quiet · ? help · esc quit';
const GL_HINT = '↑↓ also reach the GitLab lines · ';
const KEYS = 'enter jump · 1-9 jump · space peek · g group · p pin · a archive · A archived · q quiet · s/m/c/r CI · M merge cmd · z/Z snooze · o/y link · d/R/l/L/t writes · ? help · esc quit';

const SECTION_CODE: Record<string, string> = { ok: '32', bad: '31', wait: '33' };

function sectionPaint(l: SectionLine, c: Paint): string {
  const code = l.dim ? '90' : SECTION_CODE[l.tone ?? ''];
  return code ? c(code, l.text) : l.text;
}
const HELP = [
  'j/k or ↑↓ move · enter focus the tab · a number focuses that row (same numbers as sb list)',
  'space peek: waiting reason, project info and the end of the transcript · g group by state / project',
  'p pin (stays on top) · a archive (a session that needs you still shows) · A show archived · q quiet mode · esc quit',
  'CI (row with a merge request): s copy a failure brief + focus its tab · m copy the unresolved review comments + focus · c copy the ci-failures command · r copy the retry command (only when the verdict allows one)',
  'GitLab lines (↓ past the last session): enter / o open it in the browser · y copy its url · space peek its details (from the watcher\'s cache) · the session keys refuse there · 1-9 still jump to a session',
  'M copy the merge command · z snooze its alerts (gitlab.snoozeMinutes) · Z snooze until it changes (either again: unsnooze) · o open it · y copy its url',
  'd toggle draft · R add reviewer · l / L add / remove a label · t resolve a thread — these write to GitLab and only work with gitlab.writeActions on',
];

/** A flash is built from CI text (job names, commands): no escape, control or newline may reach the footer. */
const oneLineSafe = (s: string): string => sanitize(s).replace(/\s+/g, ' ').trim();

export function renderDashboard(inp: LayoutInput, ui: UiState, size: Size, color = true): string[] {
  const c = painter(color);
  const { cols, rows } = size;
  const selectable = selectableRows(inp.items);
  const sessions = selectable.map((r) => r.s);

  const left = ' ' + c('1', 'switchboard') + '  ' + formatSummary(sessions) + (inp.quiet ? c('90', ' · quiet') : '') + (inp.hiddenArchived ? c('90', ' · ' + inp.hiddenArchived + ' archived') : '');
  const mid = quotaText(inp.quota, c);
  const clock = hhmm(inp.now) + ' ';
  const total = visibleWidth(left) + 4 + visibleWidth(mid) + 2 + visibleWidth(clock);
  const header = mid && total <= cols
    ? left + '    ' + mid + ' '.repeat(Math.max(1, cols - visibleWidth(left) - 4 - visibleWidth(mid) - visibleWidth(clock))) + clock
    : left + ' '.repeat(Math.max(1, cols - visibleWidth(left) - visibleWidth(clock))) + clock;

  const top: string[] = [header];
  if (inp.warning) top.push(' ' + c('33', inp.warning));

  // the cursor is on a GitLab line when its key is one of the lines the section can draw
  const glAll = (inp.gitlab ?? []).slice(0, SECTION_MAX_LINES);
  const glSelIdx = ui.glSel === null || rows < SECTION_MIN_ROWS ? -1 : glAll.findIndex((l) => l.ref && refKey(l.ref) === ui.glSel);
  const onGl = glSelIdx >= 0;
  const hasGl = glTargets(inp.gitlab, rows).length > 0;

  const footer: string[] = ui.help
    ? HELP.map((h) => ' ' + c('90', h))
    : ui.prompt
    ? [' ' + c('33', ui.prompt.label.endsWith('@') ? ui.prompt.label : ui.prompt.label + ' ') + ui.prompt.buf + c('36', '▏') + c('90', '   enter ok · esc cancel')]
    : [' ' + (ui.flash ? c('33', oneLineSafe(ui.flash) + '  ') : ui.digitBuf ? c('33', ui.digitBuf + '…  ') : '') + c('90', onGl ? GL_KEYS : (hasGl ? GL_HINT : '') + KEYS.replace('g group', 'g group:' + ui.group))];

  const sel = onGl ? null : selectable.find((r) => r.s.id === ui.selectedId) ?? null;
  const peekMax = ui.peek ? Math.max(0, Math.min(19, Math.floor(rows * 0.55))) : 0;
  const panel = !ui.peek ? [] : onGl ? glPeekPanel(inp.glPeek, cols, Math.max(peekMax, Math.min(26, Math.floor(rows * 0.6))), c) : peekPanel(sel, inp.peek, cols, sel?.ci ? Math.max(peekMax, Math.min(26, Math.floor(rows * 0.7))) : peekMax, c, inp.ciLog ?? []);

  const avail = Math.max(1, rows - top.length - footer.length - panel.length);
  const body: string[] = [];
  let selLine = 0;
  if (inp.items.length === 0) body.push(' ' + c('90', 'no Claude Code sessions found'));
  for (const it of inp.items) {
    if (it.kind === 'header') body.push(' ' + c('1;90', it.label));
    else {
      const isSel = it.row.s.id === ui.selectedId;
      if (isSel) selLine = body.length;
      body.push(rowLine(it.row, isSel && !onGl, cols, c));
    }
  }
  // The section takes room from the body, never more than half of it (and never the footer's): it shrinks, then goes, before the sessions do.
  const glLines = glAll;
  const minBody = Math.min(body.length, Math.max(4, Math.ceil(avail / 2)));
  const sectionH = glLines.length && rows >= SECTION_MIN_ROWS ? Math.min(1 + glLines.length, avail - minBody) : 0;
  // a section shorter than its lines scrolls so the cursor's line stays on screen
  const shownN = sectionH - 1;
  const first = glSelIdx >= shownN ? glSelIdx - shownN + 1 : 0;
  const section = sectionH >= 2
    ? [' ' + c('1;90', 'GitLab'), ...glLines.slice(first, first + shownN).map((l, i) => (first + i === glSelIdx ? ' ' + c('1;36', '▸') + ' ' : '   ') + sectionPaint(l, c))]
    : [];
  const bodyRoom = Math.max(1, avail - section.length);
  let shown = body;
  if (body.length > bodyRoom) {
    const start = Math.max(0, Math.min(selLine - Math.floor(bodyRoom / 2), body.length - bodyRoom));
    shown = body.slice(start, start + bodyRoom);
  }
  return [...top, ...shown, ...section, ...panel, ...footer].slice(0, rows).map((l) => truncateVisible(l, cols));
}
