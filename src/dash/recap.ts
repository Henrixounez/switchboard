/**
 * The end-of-day recap (the Day tab under the timeline, as boxes side by side, and `sb recap`): what shipped today (MRs merged, releases to staging /
 * production), MRs opened, the sessions worked and how long each was active, what waits on review (mine on others, others' on
 * me), what is left to resume tomorrow, and the day's cost. Pure: recap-read.ts folds the files already on disk (events.jsonl,
 * the link ledger, the fleet, merged.json, the watcher's own events, todos, the TO RESUME rules, the transcripts). No GitLab call.
 */
import type { ReportEvent } from '../cost/report.ts';
import type { LinkIndex } from '../gitlab/links.ts';
import type { MergedEntry } from '../gitlab/lot3-cache.ts';
import type { FleetEvent, Mr, Todo } from '../gitlab/types.ts';
import { dayLabel, type ResumeEntry } from '../history/resume.ts';
import { lastShips, type ShipRecord } from './shipping-store.ts';
import { stretches, timelineLines, type Paint, type TimelineData, type TlTotals, type Zoom } from './timeline.ts';
import { clipW, padW, truncateVisible } from './text.ts';

export interface RecapInput {
  dayStart: number;
  /** The end of the window: now for today, the next midnight for a past day. */
  until: number;
  /** Every hook event (the last one before the day carries a session's state in). */
  events: Array<Pick<ReportEvent, 't' | 'session' | 'state' | 'cwd'>>;
  /** A session's name: the live list's, else its transcript's title; null = the folder it ran in. */
  titleOf: (id: string) => string | null;
  links: LinkIndex;
  /** My open MRs (the watcher's fleet). */
  fleet: Mr[];
  merged: Record<string, MergedEntry>;
  /** The watcher's own events (gitlab/events.jsonl): its release-deployed lines say what reached staging or production. */
  fleetEvents: FleetEvent[];
  /** Review requests addressed to me (the todos the GitLab tab shows under "Reviews for me"). */
  reviewsForMe: Todo[];
  /** TO RESUME entries (history/resume.ts): sessions that ended with work left. */
  resume: ResumeEntry[];
  /** The derived shipping transitions (ships.jsonl): what each session was waiting to ship at the end of the window. Absent: none. */
  ships?: ShipRecord[];
  /** Sessions still open now: they are there tomorrow (next: their handoff's next step). */
  live: Array<{ id: string; title: string; state: string; next?: string | null }>;
  /** The day's cost (transcripts, list prices): the total and each session's share. */
  cost: { totalUsd: number | null; bySession: Record<string, number> };
}

export interface RecapMr { ref: string; key: string; title: string; at: number | null; url: string | null; session: string | null }
export interface RecapRelease { project: string; env: string; version: string; at: number }
export interface RecapSession { id: string; title: string; activeMs: number; waitedMs: number; costUsd: number | null; ended: boolean }
export interface Recap {
  dayStart: number;
  until: number;
  merged: RecapMr[];
  releases: RecapRelease[];
  opened: RecapMr[];
  sessions: RecapSession[];
  /** Working time summed over every session (a session can work while another one does). */
  activeMs: number;
  mineWaiting: Array<RecapMr & { why: string }>;
  forMe: Array<{ ref: string; title: string; author: string; url: string }>;
  resume: Array<{ title: string; why: string; live: boolean }>;
  /** Sessions whose turn is over with an MR still on its way out (CI, review, train, master) at the end of the window: "!235 CI · Tests Refactor". */
  waitingToShip: Array<{ title: string; ref: string; label: string; at: number }>;
  costUsd: number | null;
}

const short = (p: string) => p.split('/').pop() || p;
const keyOf = (p: string, iid: number) => p.toLowerCase() + '!' + iid;
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** "2h 10m", "35m", "<1m". */
export function fmtSpan(ms: number): string {
  if (ms < 60_000) return '<1m';
  const m = Math.round(ms / 60_000);
  return m >= 60 ? Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '') : m + 'm';
}

/** Pure: the recap of the day [dayStart, until). */
export function buildRecap(i: RecapInput): Recap {
  const inDay = (t: number | null | undefined): t is number => t != null && t >= i.dayStart && t < i.until;
  const fleet = new Map(i.fleet.map((m) => [keyOf(m.projectPath, m.iid), m] as const));
  const merged = new Map(Object.values(i.merged).map((m) => [keyOf(m.projectPath, m.iid), m] as const));
  const owner = (key: string) => i.links.owner.get(key)?.session ?? null;

  const mergedToday: RecapMr[] = Object.values(i.merged)
    .filter((m) => m.stateKnown !== false && inDay(m.mergedAt))
    .sort((a, b) => (a.mergedAt ?? 0) - (b.mergedAt ?? 0))
    .map((m) => ({ ref: short(m.projectPath) + '!' + m.iid, key: keyOf(m.projectPath, m.iid), title: oneLine(m.title), at: m.mergedAt, url: m.url || null, session: owner(keyOf(m.projectPath, m.iid)) }));

  const seenRel = new Set<string>();
  const releases: RecapRelease[] = [];
  for (const e of [...i.fleetEvents].sort((a, b) => a.at - b.at)) {
    if (e.type !== 'release-deployed' || !inDay(e.at)) continue;
    const r = { project: String(e.projectPath ?? ''), env: String(e.env ?? ''), version: String(e.version ?? ''), at: e.at };
    const k = r.project + '|' + r.env + '|' + r.version;
    if (seenRel.has(k)) continue;
    seenRel.add(k);
    releases.push(r);
  }

  const opened: RecapMr[] = [];
  for (const list of i.links.bySession.values()) {
    for (const l of list) {
      if (l.source !== 'created' || !inDay(l.at) || opened.some((o) => o.key === l.key)) continue;
      const f = fleet.get(l.key);
      const m = merged.get(l.key);
      opened.push({ ref: short(l.project) + '!' + l.iid, key: l.key, title: oneLine(f?.title ?? m?.title ?? ''), at: l.at, url: f?.webUrl || m?.url || null, session: l.session });
    }
  }
  opened.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

  // sessions: every one with an event inside the day; its state carried in from its last event before the day
  const sorted = [...i.events].filter((e) => e.t < i.until).sort((a, b) => a.t - b.t);
  const ids = [...new Set(sorted.filter((e) => e.t >= i.dayStart).map((e) => e.session))];
  const live = new Set(i.live.map((s) => s.id));
  const sessions: RecapSession[] = ids.map((id) => {
    const mine = sorted.filter((e) => e.session === id);
    const carry = mine.filter((e) => e.t < i.dayStart).pop();
    const evs = [...(carry ? [carry] : []), ...mine.filter((e) => e.t >= i.dayStart)];
    let activeMs = 0;
    let waitedMs = 0;
    for (const s of stretches(evs, id, i.until)) {
      const d = Math.max(0, Math.min(s.to, i.until) - Math.max(s.from, i.dayStart));
      if (s.state === 'working') activeMs += d;
      else if (s.state === 'needs-you') waitedMs += d;
    }
    const cwd = [...mine].reverse().find((e) => e.cwd)?.cwd ?? '';
    const title = oneLine(i.titleOf(id) ?? '') || (cwd.split('/').filter(Boolean).pop() ?? id.slice(0, 8)) + ' (unnamed)';
    const last = mine[mine.length - 1];
    return { id, title, activeMs, waitedMs, costUsd: i.cost.bySession[id] ?? null, ended: !live.has(id) || last?.state === 'ended' };
  }).sort((a, b) => b.activeMs - a.activeMs || (b.costUsd ?? 0) - (a.costUsd ?? 0) || a.title.localeCompare(b.title));

  // my open MRs a reviewer still has to approve (not drafts): what waits on others
  const mineWaiting = i.fleet
    .filter((m) => !m.draft && !merged.has(keyOf(m.projectPath, m.iid)) && (m.approvalsLeft ?? (m.approved ? 0 : 1)) > 0)
    .map((m) => {
      const left = m.approvalsLeft;
      const why = [left != null ? left + ' approval' + (left === 1 ? '' : 's') + ' left' : 'not approved', m.reviewers.length ? 'reviewers ' + m.reviewers.join(', ') : 'no reviewer', m.discussions.unresolved ? m.discussions.unresolved + ' open thread' + (m.discussions.unresolved === 1 ? '' : 's') : ''].filter(Boolean).join(' · ');
      return { ref: short(m.projectPath) + '!' + m.iid, key: keyOf(m.projectPath, m.iid), title: oneLine(m.title), at: m.updatedAt, url: m.webUrl || null, session: owner(keyOf(m.projectPath, m.iid)), why };
    });
  const forMe = i.reviewsForMe.map((t) => ({ ref: short(t.projectPath) + (t.targetIid !== null ? '!' + t.targetIid : ''), title: oneLine(t.title), author: t.targetAuthor || t.author, url: t.url }));

  // to resume tomorrow: sessions that ended inside the day with work left, then the ones still open
  const resume: Recap['resume'] = [];
  for (const e of i.resume) {
    if (e.dismissed || e.endedAt < i.dayStart || e.endedAt >= i.until) continue;
    const why = e.next ? 'next: ' + oneLine(e.next) : e.mr ? e.mr.text : e.signals.includes('state') ? 'ended while ' + e.lastState : 'ended with work left';
    resume.push({ title: oneLine(e.title), why, live: false });
  }
  for (const s of i.live) resume.push({ title: oneLine(s.title), why: 'still open · ' + s.state + (s.next ? ' · next: ' + oneLine(s.next) : ''), live: true });

  // waiting to ship: each session's last shipping record before the end of the window, when it says shipping and the session did not start working again since
  const lastEv = new Map<string, { t: number; state: string }>();
  for (const e of sorted) lastEv.set(e.session, e);
  const waitingToShip: Recap['waitingToShip'] = [];
  for (const r of lastShips((i.ships ?? []).filter((x) => x.at < i.until)).values()) {
    if (r.state !== 'shipping') continue;
    const ev = lastEv.get(r.session);
    if (ev && ev.t > r.at && ['working', 'needs-you', 'failed', 'stuck', 'ended'].includes(ev.state)) continue;
    const stage = (r.label || '').replace(/^⇡ /, '').replace(/ · bg watcher$/, '');
    waitingToShip.push({ title: oneLine(i.titleOf(r.session) ?? '') || r.session.slice(0, 8) + ' (unnamed)', ref: r.iid ? '!' + r.iid : '', label: stage, at: r.at });
  }
  waitingToShip.sort((a, b) => a.at - b.at);
  return { dayStart: i.dayStart, until: i.until, merged: mergedToday, releases, opened, sessions, activeMs: sessions.reduce((a, s) => a + s.activeMs, 0), mineWaiting, forMe, resume, waitingToShip, costUsd: i.cost.totalUsd };
}

const usd = (n: number) => '$' + (n >= 100 ? String(Math.round(n)) : n.toFixed(2));

/** Pure: the recap as stand-up friendly markdown (y on the Day tab, `sb recap --markdown`). */
export function recapMarkdown(r: Recap, now: number): string {
  const out: string[] = ['## Stand-up · ' + dayLabel(r.dayStart, now).replace(/^Today · /, ''), ''];
  const sec = (title: string, lines: string[], empty?: string) => {
    if (!lines.length && empty === undefined) return;
    out.push('**' + title + '**', ...(lines.length ? lines : ['- ' + empty]), '');
  };
  sec('Shipped', [
    ...r.merged.map((m) => '- merged ' + m.ref + (m.title ? ' ' + m.title : '') + (m.at !== null ? ' (' + hhmm(m.at) + ')' : '')),
    ...r.releases.map((x) => '- released to ' + x.env + ': ' + short(x.project) + ' ' + x.version + ' (' + hhmm(x.at) + ')'),
  ], 'nothing merged or released');
  sec('Opened', r.opened.map((m) => '- ' + m.ref + (m.title ? ' ' + m.title : '')));
  sec('Worked on' + (r.activeMs ? ' · ' + fmtSpan(r.activeMs) + ' active' : ''), r.sessions.filter((s) => s.activeMs > 0 || (s.costUsd ?? 0) > 0).map((s) => '- ' + s.title + ' · ' + fmtSpan(s.activeMs) + (s.costUsd != null ? ' · ' + usd(s.costUsd) : '')));
  sec('Waiting on review', [
    ...r.mineWaiting.map((m) => '- mine: ' + m.ref + (m.title ? ' ' + m.title : '') + ' · ' + m.why),
    ...r.forMe.map((t) => '- asked of me: ' + t.ref + (t.title ? ' ' + t.title : '') + (t.author ? ' (by ' + t.author + ')' : '')),
  ]);
  sec('Waiting to ship', r.waitingToShip.map((x) => '- ' + (x.ref ? x.ref + ' ' : '') + x.label + ' · ' + x.title));
  sec('To resume tomorrow', r.resume.map((x) => '- ' + x.title + ' · ' + x.why));
  if (r.costUsd !== null) out.push('**Cost**: ' + usd(r.costUsd), '');
  return out.join('\n').replace(/\n+$/, '\n');
}

/** Pure: the recap as the Day tab draws it, under the timeline; no line wider than `w`. */
export function recapLines(r: Recap, w: number, c: Paint, now: number): string[] {
  const out: string[] = [];
  const tw = Math.max(10, w - 4);
  const line = (s: string) => out.push(truncateVisible(s, w));
  const head = (title: string, n: number | null, note = '') => { out.push(''); line(' ' + c('1', title) + (n !== null ? c('90', ' (' + n + ')') : '') + (note ? c('90', '  ' + note) : '')); };
  const item = (g: string, code: string, text: string, tail = '') => line('   ' + c(code, g) + ' ' + clipW(text, Math.max(4, tw - 2 - (tail ? tail.length + 2 : 0))) + (tail ? c('90', '  ' + tail) : ''));
  line(' ' + c('1;7', ' RECAP ') + ' ' + c('1', dayLabel(r.dayStart, now)) + c('90', '  y copies it as markdown (stand-up) · also: sb recap --markdown'));
  head('SHIPPED', r.merged.length + r.releases.length);
  if (!r.merged.length && !r.releases.length) line(c('90', '   nothing merged or released'));
  for (const m of r.merged) item('◆', '32', 'merged ' + m.ref + ' ' + m.title, m.at !== null ? hhmm(m.at) : '');
  for (const x of r.releases) item('▲', x.env === 'production' ? '1;32' : '32', x.env + ': ' + short(x.project) + ' ' + x.version, hhmm(x.at));
  head('OPENED', r.opened.length);
  if (!r.opened.length) line(c('90', '   no MR opened by a session today'));
  for (const m of r.opened) item('+', '36', m.ref + ' ' + m.title, m.at !== null ? hhmm(m.at) : '');
  head('SESSIONS', r.sessions.length, r.activeMs ? fmtSpan(r.activeMs) + ' working in all' : '');
  if (!r.sessions.length) line(c('90', '   no session activity recorded (events.jsonl)'));
  const nameW = Math.min(48, Math.max(12, ...r.sessions.map((s) => s.title.length)));
  for (const s of r.sessions) {
    const bits = [fmtSpan(s.activeMs).padStart(7) + ' working', s.waitedMs >= 60_000 ? fmtSpan(s.waitedMs) + ' waiting for you' : '', s.costUsd != null ? usd(s.costUsd) : '', s.ended ? 'ended' : ''].filter(Boolean).join(' · ');
    line('   ' + c(s.ended ? '90' : '32', s.ended ? '·' : '●') + ' ' + clipW(s.title, nameW).padEnd(nameW) + '  ' + c('90', bits));
  }
  head('WAITING ON REVIEW', r.mineWaiting.length + r.forMe.length);
  if (!r.mineWaiting.length && !r.forMe.length) line(c('90', '   nothing waits on a review'));
  for (const m of r.mineWaiting) item('⧗', '33', 'mine: ' + m.ref + ' ' + m.title, m.why);
  for (const t of r.forMe) item('!', '1;33', 'asked of me: ' + t.ref + ' ' + t.title, t.author ? 'by ' + t.author : '');
  if (r.waitingToShip.length) {
    head('WAITING TO SHIP', r.waitingToShip.length);
    for (const x of r.waitingToShip) item('⇡', '36', (x.ref ? x.ref + ' ' : '') + x.label + ' · ' + x.title);
  }
  head('TO RESUME TOMORROW', r.resume.length);
  if (!r.resume.length) line(c('90', '   nothing left open'));
  for (const x of r.resume) item(x.live ? '●' : '↻', x.live ? '32' : '36', x.title, x.why);
  head('COST', null, r.costUsd === null ? 'not read yet' : '');
  if (r.costUsd !== null) line('   ' + c('1', usd(r.costUsd)) + c('90', ' today, list prices, sub-agents included (sb cost --today for the detail)'));
  return out;
}

/** One item of a recap box: a glyph, its text (clipped to the box, never the item's tail), a dim second line, a dim right-hand tail. */
interface BoxItem { g: string; code: string; text: string; sub?: string; tail?: string }
const BOX_CAP = 6;

/** A box's lines at `colW` cells: its title with the count, then its items (at most BOX_CAP; the rest as "+N more"), each cut to the box. */
function boxLines(c: Paint, colW: number, title: string, items: BoxItem[], empty: string, count: number = items.length): string[] {
  const out = [c('1', clipW(title, Math.max(4, colW - String(count).length - 3))) + c('90', ' (' + count + ')')];
  if (!items.length) out.push(c('90', clipW(empty, colW)));
  for (const it of items.slice(0, BOX_CAP)) {
    const tail = it.tail ? ' ' + it.tail : '';
    out.push(c(it.code, it.g) + ' ' + clipW(it.text, Math.max(4, colW - 2 - tail.length)) + (tail ? c('90', tail) : ''));
    if (it.sub) out.push('  ' + c('90', clipW(it.sub, Math.max(4, colW - 2))));
  }
  if (items.length > BOX_CAP) out.push(c('90', '+' + (items.length - BOX_CAP) + ' more'));
  return out;
}

/** Pure: the recap's boxes (what shipped and opened, what waits on review, what to resume) at `w` cells: 3 side by side from 160, 2 from 120, stacked below. */
export function recapBoxes(r: Recap, w: number, c: Paint): string[] {
  const cols = w >= 160 ? 3 : w >= 120 ? 2 : 1;
  const colW = Math.floor((w - 1 - 3 * (cols - 1)) / cols);
  const box = (title: string, items: BoxItem[], empty: string, count?: number) => boxLines(c, colW, title, items, empty, count);
  const shipped = box('SHIPPED', [
    ...r.merged.map((m): BoxItem => ({ g: '◆', code: '32', text: m.ref + ' ' + m.title, tail: m.at !== null ? hhmm(m.at) : '' })),
    ...r.releases.map((x): BoxItem => ({ g: '▲', code: x.env === 'production' ? '1;32' : '32', text: x.env + ' ' + short(x.project) + ' ' + x.version, tail: hhmm(x.at) })),
  ], 'nothing merged or released', r.merged.length + r.releases.length);
  const opened = box('OPENED', r.opened.map((m): BoxItem => ({ g: '+', code: '36', text: m.ref + ' ' + m.title, tail: m.at !== null ? hhmm(m.at) : '' })), 'no MR opened by a session');
  const waiting = box('WAITING ON REVIEW', [
    ...r.mineWaiting.map((m): BoxItem => ({ g: '⧗', code: '33', text: 'mine: ' + m.ref + ' ' + m.title, sub: m.why })),
    ...r.forMe.map((t): BoxItem => ({ g: '!', code: '1;33', text: 'asked of me: ' + t.ref + ' ' + t.title, sub: t.author ? 'by ' + t.author : undefined })),
  ], 'nothing', r.mineWaiting.length + r.forMe.length);
  const shipping = box('WAITING TO SHIP', r.waitingToShip.map((x): BoxItem => ({ g: '⇡', code: '36', text: (x.ref ? x.ref + ' ' : '') + x.label + ' · ' + x.title })), 'nothing in CI, review or on the train');
  const resume = box('TO RESUME TOMORROW', r.resume.map((x): BoxItem => ({ g: x.live ? '●' : '↻', code: x.live ? '32' : '36', text: x.title, sub: x.why })), 'nothing left open');
  const stack = (...bs: string[][]) => bs.flatMap((b, i) => (i ? ['', ...b] : b));
  // the box only shows when something waits to ship (the recap has enough boxes that say "nothing")
  const ship = r.waitingToShip.length ? [shipping] : [];
  const columns = cols === 3 ? [stack(shipped, opened), stack(waiting, ...ship), resume] : cols === 2 ? [stack(shipped, opened), stack(waiting, ...ship, resume)] : [stack(shipped, opened, waiting, ...ship, resume)];
  const h = Math.max(...columns.map((b) => b.length));
  const out: string[] = [];
  for (let i = 0; i < h; i++) out.push(' ' + columns.map((b) => padW(b[i] ?? '', colW)).join(c('90', ' │ ')));
  return out.map((l) => truncateVisible(l.replace(/ +$/, ''), w));
}

/** Pure: the Day tab's recap: a titled rule, the boxes, a rule, the one-line totals. No line wider than `w`. */
export function recapPanel(r: Recap, w: number, c: Paint, now: number): string[] {
  const title = ' ' + dayLabel(r.dayStart, now) + ' ';
  const out = [truncateVisible(c('90', '── ') + c('1', 'RECAP') + c('90', ' ·' + title + '─'.repeat(Math.max(2, w - 10 - title.length))), w)];
  out.push(...recapBoxes(r, w, c));
  out.push(c('90', '─'.repeat(w)));
  const bits = [
    c('1', fmtSpan(r.activeMs)) + c('90', ' working'),
    r.costUsd !== null ? c('1', usd(r.costUsd)) + c('90', ' today') : c('90', 'cost not read yet'),
    c('90', r.sessions.length + ' session' + (r.sessions.length === 1 ? '' : 's')),
    c('90', 'y copy stand-up · sb recap --markdown'),
  ];
  out.push(truncateVisible(' ' + bits.join(c('90', ' · ')), w));
  return out;
}

/** The right-hand columns of the timeline's lanes: each session's working time and cost today. */
export function laneTotals(r: Recap): Record<string, TlTotals> {
  return Object.fromEntries(r.sessions.map((s) => [s.id, { work: fmtSpan(s.activeMs), cost: s.costUsd != null ? usd(s.costUsd) : '' }]));
}

/** Pure: the Day tab: the timeline (its header holds the legend) with its totals column, then the recap's boxes. The tab scrolls as one page. */
export function dayLines(tl: TimelineData | null, recap: Recap | null, o: { w: number; now: number; zoom: Zoom; endAt: number | null; c: Paint }): string[] {
  const data = tl ?? { lanes: [], events: [], mrs: [], master: [], dayStart: o.now };
  const out = timelineLines(data, { w: o.w, h: 10_000, now: o.now, zoom: o.zoom, endAt: o.endAt, c: o.c, totals: recap ? laneTotals(recap) : null });
  out.push('');
  out.push(...(recap ? recapPanel(recap, o.w, o.c, o.now) : [o.c('90', ' recap: reading…')]));
  return out;
}