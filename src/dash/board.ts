/**
 * The Board tab: one flight strip per unit of work (DESIGN-cockpit.md, the owner's mock of 2026-11-27). A row is a session with
 * its most urgent MR still on its way out, an MR of the fleet no listed session owns, or a review asked of you. Each row: #, the
 * state glyph, the session, what it does now, the MR, a six-station track (mr ci tr ma st pr) and one "where it stands" phrase.
 * The pinned projects' release lines close it. Pure: built from the frame's rows (links, ship track) and the GitLab tab's data
 * (fleet, review todos, release lanes); no read of its own and no GitLab call.
 */
import { cloudMark, formatAge } from '../render.ts';
import { linkKey, rowLinks, type RowLink } from '../gitlab/links.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import type { CiTone } from '../gitlab/session.ts';
import type { SectionLine } from '../gitlab/lot3.ts';
import { releaseLine, type LaneView } from './lane.ts';
import { shipOf, type Ship } from './ship.ts';
import type { GlTabData } from './gltab.ts';
import { clipW, padW, strWidth } from './text.ts';
import { ccSplit } from './glrow.ts';
import { rowGlyph, rowState, type DashRow } from './view.ts';
import { groupByDay, type ResumeEntry } from '../history/resume.ts';
import { BOARD_RES, BOARD_RESFOLD, resumeLine, RESUME_LABEL } from './resume-view.ts';

export type Paint = (code: string, s: string) => string;
export interface Station { g: string; tone: CiTone | 'none' }

export interface BoardRow {
  /** "b:<session id>", "b:mr:<mr key>", "b:todo:<todo id>". */
  key: string;
  kind: 'session' | 'mr' | 'review';
  sessionId: string | null;
  /** The MR the row shows (linkKey form, lowercased), when it has one. */
  mrKey: string | null;
  /** The session number, null without a session. */
  number: number | null;
  /** The state glyph (✋ ● ✓ ! ○); "·" without a session. */
  glyph: string;
  state: string;
  name: string;
  now: string;
  /** "!231", "!231+1", "—". */
  mr: string;
  /** mr · ci · tr · ma · st · pr. */
  track: Station[];
  where: string;
  /** Epoch ms the row's age counts from; null: no age. */
  since: number | null;
  url: string | null;
}

export interface BoardRelease { key: string; project: string; text: string; tone?: CiTone }
export interface BoardView {
  rows: BoardRow[];
  releases: BoardRelease[];
  keys: string[];
  /** The TO RESUME group on top (folded to one line when the rows in flight need the room). */
  resume?: { entries: ResumeEntry[]; collapsed: boolean } | null;
  /** One line on the pinned projects' merge trains, pointing at the GitLab tab's TRAINS section; null with no pinned project. */
  trains?: { text: string; busy: boolean } | null;
}

/** The Board cursor id of a pinned project's release line. */
export const BOARD_REL = 'b:rel:';
export const BOARD_LABEL = 'mr ci tr ma st pr';
/** Six stations, one cell each, two connector cells between them. */
export const BOARD_TRACK_W = 16;

const ORDER: Record<string, number> = { 'needs-you': 0, failed: 1, stuck: 1, working: 2, shipping: 3, done: 4, idle: 5 };
const S = (g: string, tone: Station['tone']): Station => ({ g, tone });
const NONE = S('○', 'none');
const UNKNOWN = S('·', 'none');
const one = (s: string | null | undefined) => sanitize(s ?? '').replace(/\s+/g, ' ').trim();

/** The production station from a ship's line (ship.ts says it in words: "production ✓", "◐ releasing", "⏸ release waiting"). */
function prodStation(s: Ship): Station {
  if (s.onProduction === true) return S('✓', 'ok');
  const m = / production (\S+)/.exec(' ' + s.text.split(' ▸ ').pop());
  const g = m?.[1];
  return g === '◐' ? S('◐', 'wait') : g === '⏸' ? S('‖', 'wait') : g === '?' ? UNKNOWN : NONE;
}

/** Pure: the six stations of an MR's way out. ⏸ (a manual gate) draws as ‖; an open MR that needs action (conflicts, threads) shows ! on the train station. */
export function stationsOf(link: RowLink | null, ship: Ship | null): Station[] {
  if (!link) return [NONE, NONE, NONE, NONE, NONE, NONE];
  const gate = (x: Station) => (x.g === '⏸' ? S('‖', x.tone) : x);
  const t = ship ? ship.track.map(gate) : [UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN];
  if (link.open && link.urgency === 'action') t[1] = S('!', 'bad');
  return [S('●', 'ok'), ...t, ship ? prodStation(ship) : UNKNOWN];
}

/** Pure: where an MR stands, as one phrase: the CI line of an open MR, the furthest station of a merged one. */
export function wherePhrase(link: RowLink | null, ship: Ship | null, ciLine: string | null): string {
  if (!link) return 'no MR yet';
  if (link.open) return one(ciLine) || link.state;
  if (link.urgency === 'merged' && ship) {
    const seg = ship.text.split(' ▸ ');
    return seg.slice(Math.max(2, seg.length - 2)).join(' · ') || link.state;
  }
  return link.state;
}

/** What a session does now: what it asks, its error, its activity, else its state. */
export function nowPhrase(r: DashRow): string {
  const s = r.s;
  const why = one(s.reason?.detail);
  if (r.shipping) return 'shipping: ' + r.shipping.label.replace(/^⇡ /, '');
  if (s.state === 'needs-you') return s.reason?.kind === 'permission' ? 'allow? ' + why : s.reason?.kind === 'question' ? 'asks: ' + why : why || 'needs you';
  if (s.state === 'failed' || s.state === 'stuck') return why || s.state;
  if (s.state === 'working') return one(s.reason?.kind === 'background' ? s.reason.detail : s.summary ?? s.lastMessage) || 'working';
  return s.state;
}

/** A review todo line of the GitLab section ("todo: !9741 LokkiApp fix: hub pricing — review requested by @paul"). */
function reviewOf(l: SectionLine): { iid: string; project: string; title: string; who: string } | null {
  const m = /^todo: !(\S+) (\S+) (.*?)(?: — (.*))?$/.exec(l.text);
  return m ? { iid: m[1], project: m[2], title: m[3], who: m[4] ?? 'review requested' } : null;
}

/**
 * Pure: the board. Sessions (archived ones are already out of `rows`) that work, wait, failed, or own an MR still on its way out
 * (ship.ts keeps a merged MR until a day after production); idle and done sessions with nothing in flight stay on the Agents tab.
 * Then the fleet's open MRs no listed session owns, then the review todos, then the pinned projects' release lines.
 */
export function boardView(rows: DashRow[], gl: GlTabData | null | undefined, now: number, resume: BoardView['resume'] = null): BoardView {
  const out: BoardRow[] = [];
  const owned = new Set<string>();
  for (const r of rows) {
    if (r.s.state === 'ended') continue;
    for (const l of r.links ?? []) owned.add(l.key);
    const ship = r.ship?.[0] ?? null;
    const link = ship ? r.links?.find((l) => l.key === ship.key) ?? null : r.links?.find((l) => l.open) ?? null;
    const inFlight = !!link && (link.open || !!ship);
    if (!inFlight && (r.s.state === 'idle' || r.s.state === 'done')) continue;
    const more = (r.links ?? []).filter((l) => l.open || r.ship?.some((s) => s.key === l.key)).length - (link ? 1 : 0);
    const ci = link && r.ci && linkKey(r.ci.mr.projectPath, r.ci.mr.iid) === link.key ? r.ci.view.line : null;
    out.push({
      key: 'b:' + r.s.id, kind: 'session', sessionId: r.s.id, mrKey: link?.key ?? null, number: r.s.number, glyph: rowGlyph(r), state: rowState(r),
      name: cloudMark(r.s) + one(r.s.title), now: nowPhrase(r), mr: link ? '!' + link.iid + (more > 0 ? '+' + more : '') : '—', track: stationsOf(link, ship), where: wherePhrase(link, ship, ci),
      since: r.s.since, url: link?.url ?? null,
    });
  }
  out.sort((a, b) => (ORDER[a.state] ?? 5) - (ORDER[b.state] ?? 5) || (a.number ?? 0) - (b.number ?? 0));
  for (const m of gl?.mrs ?? []) {
    const key = linkKey(m.mr.projectPath, m.mr.iid);
    if (m.agent || owned.has(key)) continue;
    const link = rowLinks([{ session: '', project: m.mr.projectPath, iid: m.mr.iid, key, source: 'branch', at: now }], [m.mr], {})[0];
    const ship = shipOf({ link, mr: m.mr, merged: null, lane: null, masterPipes: null, now });
    out.push({
      key: 'b:mr:' + key, kind: 'mr', sessionId: null, mrKey: key, number: null, glyph: '·', state: 'mr', name: '(no session)', now: ccSplit(one(m.mr.title)).rest,
      mr: '!' + m.mr.iid, track: stationsOf(link, ship), where: wherePhrase(link, ship, m.ci?.view.line ?? null) + ' · ' + (m.mr.projectPath.split('/').pop() ?? ''),
      since: m.mr.updatedAt ?? null, url: m.mr.webUrl,
    });
  }
  for (const l of gl?.lines ?? []) {
    if (l.ref?.kind !== 'todo') continue;
    const v = reviewOf(l);
    if (!v) continue;
    out.push({
      key: 'b:todo:' + l.ref.id, kind: 'review', sessionId: null, mrKey: null, number: null, glyph: '·', state: 'review', name: '(no session)', now: v.who.replace(/ by @/, ' by '),
      mr: '!' + v.iid, track: [S('●', 'ok'), UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN], where: v.title + ' · ' + v.project, since: null, url: l.url ?? null,
    });
  }
  const lanes = gl?.lanes ?? {};
  const releases = (gl?.pinned ?? Object.keys(lanes)).filter((p) => lanes[p]).map((p): BoardRelease => {
    const rl = releaseLine(lanes[p] as LaneView, now);
    return { key: BOARD_REL + p, project: p, text: rl.text, tone: rl.tone };
  });
  const res = resume?.entries.length ? resume : null;
  const resKeys = !res ? [] : res.collapsed ? [BOARD_RESFOLD] : groupByDay(res.entries, now).flatMap((d) => d.entries.map((e) => BOARD_RES + e.id));
  return { rows: out, releases, keys: [...resKeys, ...out.map((r) => r.key), ...releases.map((r) => r.key)], resume: res, trains: trainsHint(gl) };
}

/** The Board's train hint: each pinned project's car count (and the user's own car's place), or "empty"; the diagram is the GitLab tab's. */
export function trainsHint(gl: GlTabData | null | undefined): BoardView['trains'] {
  const pins = gl?.pinned ?? [];
  if (!pins.length) return null;
  const parts: string[] = [];
  for (const p of pins) {
    const cars = Object.entries(gl?.trains ?? {}).find(([k]) => k.toLowerCase() === p.toLowerCase())?.[1] ?? [];
    if (!cars.length) continue;
    const mine = new Set((gl?.mrs ?? []).filter((m) => m.mr.projectPath.toLowerCase() === p.toLowerCase()).map((m) => m.mr.iid));
    const sorted = [...cars].sort((a, b) => a.carId - b.carId);
    const at = sorted.findIndex((c) => mine.has(c.iid));
    parts.push((p.split('/').pop() || p) + ' ' + cars.length + ' car' + (cars.length === 1 ? '' : 's') + (at >= 0 ? ' (yours: !' + sorted[at].iid + ', #' + (at + 1) + ')' : ''));
  }
  return parts.length ? { text: '⇡ merge train: ' + parts.join(' · ') + ' — the diagram: GitLab tab → TRAINS', busy: true } : { text: 'merge trains: empty — GitLab tab → TRAINS shows them when cars ride', busy: false };
}

/** The cursor's row: the one chosen, else the first (a row that left the board hands the cursor to the top). */
export function boardCursor(sel: string | null | undefined, b: BoardView | null | undefined): string | null {
  if (!b || b.keys.length === 0) return null;
  return sel && b.keys.includes(sel) ? sel : b.keys[0];
}

// ---------- drawing ----------

/** Glyphs whose measured width is not one cell fall back to ASCII, so the track's columns never drift. */
const ASCII: Record<string, string> = { '●': '*', '○': 'o', '·': '.', '✓': 'v', '✗': 'x', '◐': '~', '‖': '|', '!': '!', '━': '=', '┄': '-', '↷': '>' };
export function cell1(g: string, ascii = false): string {
  if (!ascii && strWidth(g) === 1) return g;
  return ASCII[g] ?? (strWidth(g) === 1 ? g : '?');
}

const TONE: Record<string, string> = { ok: '32', bad: '31', wait: '33', none: '90' };
const passed = (x: Station) => x.tone === 'ok' && (x.g === '✓' || x.g === '●');

/** Pure: "●━━◐┄┄○┄┄○┄┄○┄┄○": a solid link where the station before is passed and the next one is reached. */
export function trackText(t: Station[], c: Paint, o: { stale?: boolean; ascii?: boolean } = {}): string {
  let s = '';
  t.forEach((x, i) => {
    s += c(o.stale || x.tone === 'none' ? '90' : TONE[x.tone], cell1(x.g, o.ascii));
    if (i === t.length - 1) return;
    const next = t[i + 1];
    const solid = passed(x) && next.tone !== 'none' && next.tone !== 'bad';
    s += solid ? cell1('━', o.ascii).repeat(2) : c('90', cell1('┄', o.ascii).repeat(2));
  });
  return s;
}

const GLYPH_CODE: Record<string, string> = { 'needs-you': '33', working: '32', shipping: '36', failed: '31', stuck: '31', done: '90', idle: '90' };

export interface BoardCols { name: number; now: number; where: number }
/** Column widths for a width: the name and "now" share what the fixed columns leave; "now" goes first when narrow. */
export function boardCols(w: number): BoardCols {
  // lead, cursor, number, glyph, MR, track and age with a space after each, and a margin
  const fixed = 1 + 2 + 1 + 3 + 1 + 2 + 1 + 7 + 1 + BOARD_TRACK_W + 2 + 4 + 3;
  const avail = Math.max(0, w - fixed);
  let name = Math.max(10, Math.min(24, Math.floor(avail * 0.24)));
  let now = Math.max(14, Math.min(34, Math.floor(avail * 0.32)));
  let where = avail - name - now - 2;
  if (where < 18) { now = 0; where = avail - name - 1; }
  if (where < 12) { name = Math.max(6, avail - 13); where = Math.max(0, avail - name - 1); }
  return { name, now, where };
}

/** Pure: the Board's lines, the cursor's line index and each line's key (null: header or blank). */
export function boardLines(b: BoardView, sel: string | null, w: number, c: Paint, o: { now: number; stale?: boolean; ascii?: boolean }): { lines: string[]; keys: Array<string | null>; sel: number } {
  const k = boardCols(w);
  const lines: string[] = [];
  const keys: Array<string | null> = [];
  const cur = boardCursor(sel, b);
  let at = 0;
  const head = (cols: string[]) => c('90', ' ' + cols.join(' '));
  const col = (s: string, n: number) => (n > 0 ? [padW(clipW(s, n), n)] : []);
  const res = b.resume;
  if (res?.entries.length) {
    if (res.collapsed) {
      const on = cur === BOARD_RESFOLD;
      if (on) at = lines.length;
      lines.push(' ' + (on ? c('36', '▸') : ' ') + ' ' + c('1', RESUME_LABEL + ' (' + res.entries.length + ')') + c('90', '  → expand'));
      keys.push(BOARD_RESFOLD);
    } else {
      lines.push(c('1', ' ' + RESUME_LABEL + ' (' + res.entries.length + ')') + c('90', '  R reopen · x dismiss · ← fold'));
      keys.push(null);
      for (const d of groupByDay(res.entries, o.now)) {
        lines.push(c('1;90', '   ' + d.label + ' (' + d.entries.length + ')'));
        keys.push(null);
        for (const e of d.entries) {
          const on = cur === BOARD_RES + e.id;
          if (on) at = lines.length;
          lines.push(resumeLine(e, on, w, c, o.now));
          keys.push(BOARD_RES + e.id);
        }
      }
    }
    lines.push('');
    keys.push(null);
  }
  lines.push(c('1', ' WORK IN FLIGHT'));
  keys.push(null);
  lines.push(head([' ', padW('#', 3, true), '  ', ...col('session', k.name), ...col('now', k.now), padW('MR', 7), padW(BOARD_LABEL, BOARD_TRACK_W + 1), ...col('where it stands', k.where), padW('age', 4, true)]));
  keys.push(null);
  if (b.rows.length === 0) { lines.push(c('90', '   nothing in flight')); keys.push(null); }
  for (const r of b.rows) {
    const on = r.key === cur;
    if (on) at = lines.length;
    const g = r.glyph === '✋' || strWidth(r.glyph) === 1 ? r.glyph : '?';
    const glyph = c(GLYPH_CODE[r.state] ?? '90', padW(g, 2));
    const age = r.since === null ? '' : formatAge(Math.max(0, o.now - r.since));
    const text = [
      on ? c('36', '▸') : ' ',
      padW(r.number === null ? '·' : String(r.number), 3, true),
      glyph,
      ...col(r.name, k.name),
      ...col(r.now, k.now),
      padW(r.mr, 7),
      trackText(r.track, c, o) + ' ',
      ...col(r.where, k.where),
      padW(age, 4, true),
    ].join(' ');
    lines.push(' ' + (on ? c('1', text) : text));
    keys.push(r.key);
  }
  if (b.releases.length) {
    lines.push('');
    keys.push(null);
    lines.push(c('1', ' RELEASE LINES'));
    keys.push(null);
    for (const r of b.releases) {
      const on = r.key === cur;
      if (on) at = lines.length;
      lines.push(' ' + (on ? c('36', '▸') + ' ' : '  ') + c(r.tone === 'bad' ? '31' : r.tone === 'wait' ? '33' : '0', clipW(r.text, Math.max(1, w - 4))));
      keys.push(r.key);
    }
  }
  if (b.trains) {
    lines.push('');
    keys.push(null);
    lines.push(' ' + c(b.trains.busy ? '33' : '90', clipW(b.trains.text, Math.max(1, w - 2))));
    keys.push(null);
  }
  return { lines, keys, sel: at };
}
