/**
 * The Desk: the tools (keep awake, Slack status, services, inbox, Claude usage, this dashboard, settings) as a short list, and the
 * one under the cursor filling the rest of the screen with everything it has. Dense on purpose: no margin, one line per thing.
 * Every write is an existing Action the shell runs. Pure: the facts come in through the model, the time is m.now.
 */
import { CAFF_DURATIONS, leftText, type CaffeinateState } from '../../caffeinate/state.ts';
import { projectConfigFor, updateConfig } from '../../config.ts';
import { settingDefs, settingValues, type SettingDef } from '../../dash/config-edit.ts';
import type { Action, Key } from '../../dash/keys.ts';
import { fmtUsd } from '../../dash/layout.ts';
import { inlineMd } from '../../dash/markdown.ts';
import type { ServicesView } from '../../dash/services-pane.ts';
import type { SlackView } from '../../dash/status-pane.ts';
import { strWidth, wrapText } from '../../dash/text.ts';
import { applyRefusal, type UpdateView } from '../../dash/update-pane.ts';
import { sanitize } from '../../gitlab/sanitize.ts';
import type { Projection } from '../../cost/quota.ts';
import type { SvcRow } from '../../services/status.ts';
import { STATUS_DURATIONS, endsAt, hhmm } from '../../slack/actions.ts';
import { FRESH_PACK, STATUS_MAX, glyphFor, packIds, packLabel, searchLibrary, suggest, type StatusItem } from '../../slack/packs.ts';
import { agoText, describeUpdate, plural } from '../../update/state.ts';
import { Canvas } from '../canvas.ts';
import { divide, drawRows, quiet, row, split, type Row, type Seg, type Split } from '../list.ts';
import { CORD, INK, gaugeColor } from '../theme.ts';
import type { Command, Drawn, Hit, Source, Step, View } from '../view.ts';
import { drawSettings, initSettings, settingAct, settingLabel, settingsClick, settingsKey, settingValue, type SettingsModel, type SettingsState } from './settings-page.ts';

export type ToolId = 'keep' | 'slack' | 'services' | 'inbox' | 'usage' | 'dash' | 'settings';
const TOOLS: ReadonlyArray<[ToolId, string]> = [['keep', 'Keep awake'], ['slack', 'Slack status'], ['services', 'Services'], ['inbox', 'Inbox'], ['usage', 'Claude usage'], ['dash', 'This dashboard'], ['settings', 'Settings']];

export interface Checkout { root: string; label: string; configured: boolean }
export interface Note { id: string; at: number; title: string; /** The title as a tile can hold it. */ short: string; body: string; session: string | null; url: string | null; read: boolean }
export interface Spent { id: string; title: string; usd: number; live: boolean }

export interface DeskModel {
  now: number;
  caff: { state: CaffeinateState | null; whileWorking: boolean };
  slack: SlackView | null;
  services: { checkouts: Checkout[]; read: ServicesView | null };
  inbox: Note[];
  quiet: boolean;
  /** todayUsd null: nothing read yet. openOnly: the recap was not there, so ended lines are not counted. */
  usage: { five: Projection | null; seven: Projection | null; todayUsd: number | null; openOnly: boolean; spent: Spent[] };
  update: UpdateView;
  testsFirst: boolean;
  lines: Array<{ id: string; number: number; title: string; state: string; finished: boolean }>;
  settings: SettingsModel;
}

export interface Cursor { id: string; at: number }

export interface DeskState {
  tool: ToolId;
  /** The arrows act in the detail; else in the list of tools. */
  inside: boolean;
  /** A small window folds the inbox's read ones behind one row (set by draw), and whether that row is open. */
  small: boolean;
  history: boolean;
  reading: string | null;
  /** The cursor inside each tool. */
  sel: Record<string, Cursor>;
  /** "Keep the screen on too", for the next run. */
  screen: boolean;
  /** The Slack suggestions: pack (an index of packIds), duration (of STATUS_DURATIONS), "show me others" count, library search. */
  pack: number;
  dur: number;
  roll: number;
  query: string;
  /** The checkout picked for the services, and the service last under the cursor. */
  root: string | null;
  svc: string | null;
  settings: SettingsState;
}

const init = (): DeskState => ({ tool: 'keep', inside: false, small: false, history: false, reading: null, sel: {}, screen: false, pack: 0, dur: 0, roll: 0, query: '', root: null, svc: null, settings: initSettings() });

/* ---------- model ---------- */

const oneLine = (s: string): string => sanitize(s).replace(/\s+/g, ' ').trim();
/** A notification quotes what a session wrote: its words, without the markdown around them. */
const said = (s: string): string => inlineMd(oneLine(s), (_code, t) => t).replaceAll('**', '');
const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p;

const EMOJI_LEAD = /^(?:[\p{Extended_Pictographic}\u{200D}\u{FE0F}]+\s*)+/u;
const SESSION_KINDS = new Set(['done', 'needs-you', 'failed', 'escalation']);
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A notification's title for a narrow line: what happened first, the session after it, so that the cut falls on the name. The
 * session's phase emoji and its "Feat - " kind word repeat on every line and are left out.
 */
export function shortNote(kind: string, title: string): string {
  const plain = title.replace(EMOJI_LEAD, '').replace(/\s*✅$/u, '');
  const name = (n: string): string => n.replace(/^(?:feat|fix|investigate|chore|refactor|docs|tests?|spike|bug|perf|review)\s+-\s+/i, '');
  // "<session> · !12 merged": the note's own title is the part about the merge request
  const own = /^(.*?) · (!\d+.*)$/u.exec(plain);
  if (own) return own[2] + ' · ' + name(own[1]);
  const state = SESSION_KINDS.has(kind) ? /^(.*?) (needs you|still needs you \(.*\)|is done|failed)$/u.exec(plain) : null;
  return state ? sentence(state[2].replace(/^is /, '')) + ' · ' + name(state[1]) : plain;
}

function model(src: Source): DeskModel {
  const col = src.col;
  const checkouts = new Map<string, Checkout>();
  for (const r of col.rows) {
    const root = r.info?.repoRoot;
    if (!root || checkouts.has(root)) continue;
    const services = projectConfigFor(src.cfg, { repoRoot: root, mainRoot: root.split('/.claude/worktrees/')[0] })?.services;
    checkouts.set(root, { root, label: r.info?.worktree ?? baseName(root), configured: !!services && Object.keys(services).length > 0 });
  }
  const recap = src.recap();
  const live = new Set(col.rows.map((r) => r.s.id));
  const openCosts = col.rows.filter((r) => r.costToday !== null && r.costToday !== undefined);
  const fromRecap = recap?.costUsd !== null && recap?.costUsd !== undefined;
  const spent: Spent[] = (fromRecap
    ? recap!.sessions.map((s) => ({ id: s.id, title: oneLine(s.title), usd: s.costUsd ?? 0, live: live.has(s.id) }))
    : openCosts.map((r) => ({ id: r.s.id, title: oneLine(r.s.title), usd: r.costToday!, live: true }))
  ).filter((s) => s.usd > 0).sort((a, b) => b.usd - a.usd);
  const defs: SettingDef[] = col.defs.length ? col.defs : settingDefs(col.known);
  const update = src.ctx.update ?? { mode: updateConfig(src.cfg).mode, state: col.update, busy: col.updateBusy, reload: col.codeChanged };
  const values = settingValues(src.cfg, defs);
  return {
    now: src.now,
    caff: { state: src.ctx.caffeinate ? src.ctx.caffeinate.state : col.caffeinate, whileWorking: values['caffeinate.whileWorking'] === true },
    slack: src.ctx.slack ?? null,
    services: { checkouts: [...checkouts.values()], read: src.ctx.services ?? col.services },
    inbox: (src.ctx.inbox ?? col.inbox).map((e) => ({ id: e.id, at: e.at, title: oneLine(e.title), short: shortNote(e.kind, oneLine(e.title)), body: said(e.body), session: e.session ?? null, url: e.url ?? null, read: e.read })),
    quiet: col.quiet,
    usage: {
      five: col.quota.five, seven: col.quota.seven,
      todayUsd: fromRecap ? recap!.costUsd : openCosts.length ? openCosts.reduce((a, r) => a + r.costToday!, 0) : null,
      openOnly: !fromRecap, spent,
    },
    update,
    testsFirst: values['update.runTests'] === true,
    lines: col.rows.map((r) => ({ id: r.s.id, number: r.s.number, title: oneLine(r.s.title), state: r.s.state, finished: r.s.state === 'done' || r.s.state === 'ended' || !!r.info?.merged })),
    settings: { defs, values },
  };
}

/** The checkout whose services the Desk shows: the shell reads that one. The picked one, else the one last read, else one with services set up. */
export function servicesRoot(m: DeskModel, s: DeskState): string | null {
  const list = m.services.checkouts;
  const known = (root: string | null | undefined): boolean => !!root && list.some((c) => c.root === root);
  if (known(s.root)) return s.root;
  const configured = list.filter((c) => c.configured);
  if (configured.some((c) => c.root === m.services.read?.root)) return m.services.read!.root;
  return (configured[0] ?? list.find((c) => c.root === m.services.read?.root) ?? list[0])?.root ?? null;
}

const readFor = (m: DeskModel, s: DeskState): ServicesView | null => {
  const root = servicesRoot(m, s);
  return m.services.read && m.services.read.root === root ? m.services.read : null;
};

/** The service whose log the shell reads (the `at` of Collector.readServices). */
export function servicesAt(m: DeskModel, s: DeskState): number {
  const i = readFor(m, s)?.rows.findIndex((r) => r.name === s.svc) ?? -1;
  return Math.max(0, i);
}

/* ---------- what a tool holds ---------- */

/** What enter does on a row. `deep`: it only opens something, so → does it too. */
interface Item { does: string; deep?: boolean; go: () => Step<DeskState> }
interface Pane {
  /** The answer, in words. */
  title: Seg;
  /** Beside the title when it fits, else under it. */
  sub?: Seg;
  rows: Row[];
  items: Record<string, Item>;
  /** The row the cursor starts on. */
  start?: string;
  /** Rows whose text is shown whole, on more lines, while selected. */
  full?: Record<string, string>;
  log?: { title: string; lines: string[] };
}

/** Prose is wrapped here: a longer line is hard to read back. */
const PROSE = 140;

const seg = (text: string, color: string = INK.ink, w?: number): Seg => ({ text, color, w });

/** A list of rows and what each one does, built together. Values sit in one column beside the names, not at the far edge. */
function sheet(width: number) {
  const rows: Row[] = [];
  const items: Record<string, Item> = {};
  const col = Math.max(16, Math.min(38, width - 12));
  return {
    rows, items,
    gap: (): void => { if (rows.length && (rows[rows.length - 1].segs.length || rows[rows.length - 1].key)) rows.push(row()); },
    note: (t: string, color: string = INK.mut, indent = 0): void => { rows.push({ key: null, segs: [seg('', color, indent), seg(t, color)] }); },
    add: (key: string, item: Item, segs: string | Seg[], value?: string | Seg, tall?: Seg[]): void => {
      items[key] = item;
      const name = typeof segs === 'string' ? [seg(segs, INK.ink, value === undefined ? undefined : col)] : segs;
      rows.push({ key, segs: value === undefined ? name : [...name, typeof value === 'string' ? seg(value, INK.mut) : value], tall, indent: 2 });
    },
  };
}
type Sheet = ReturnType<typeof sheet>;

/** The width of a column that holds these texts and two spaces, within `max`. */
const column = (texts: string[], max: number): number => Math.max(8, Math.min(max, Math.max(0, ...texts.map(strWidth)) + 2));

/** A bar `n` cells wide, filled to `share`. */
const bar = (share: number, n: number, color: string): Seg[] => {
  const full = Math.round(Math.max(0, Math.min(1, share)) * n);
  return [seg('━'.repeat(full), color), seg('━'.repeat(n - full), INK.line)];
};

const stay = (state: DeskState): Step<DeskState> => ({ state });
const run = (state: DeskState, action: NonNullable<Action>): Step<DeskState> => ({ state, act: { t: 'do', action } });
const say = (state: DeskState, msg: string): Step<DeskState> => ({ state, act: { t: 'flash', text: msg } });
/** Goes into a tool, on its first step. */
const into = (s: DeskState, tool: ToolId): DeskState => ({ ...s, tool, inside: true, history: false, reading: null, query: '' });
const leave = (s: DeskState): DeskState => ({ ...into(s, s.tool), inside: false });

/** A setting shown in a tool behaves as it does on the settings page, confirmation included. */
function settingStep(m: DeskModel, s: DeskState, id: string): Step<DeskState> {
  const d = m.settings.defs.find((x) => x.id === id);
  return d ? { state: s, act: settingAct(d, m.settings.values[id] ?? d.def) } : stay(s);
}

function toggle(m: DeskModel, s: DeskState, p: Sheet, id: string, label: string): void {
  const v = m.settings.values[id];
  p.add('set:' + id, { does: 'switch', go: () => settingStep(m, s, id) }, label, v === undefined ? 'not read' : settingValue(v));
}

/* keep awake */

const DURATIONS: Array<number | null> = [...CAFF_DURATIONS.filter((x) => x !== null), null];
const durationLabel = (secs: number | null): string => (secs === null ? 'Until I stop it' : secs === 3600 ? '1 hour' : secs / 3600 + ' hours');
const screenOn = (m: DeskModel, s: DeskState): boolean => (m.caff.state ? m.caff.state.flags === '-dims' : s.screen);

function toggleScreen(m: DeskModel, s: DeskState): Step<DeskState> {
  const c = m.caff.state;
  // the screen of an automatic run is the setting's, not this dashboard's choice
  if (c?.by === 'auto') return settingStep(m, s, 'caffeinate.display');
  const display = !screenOn(m, s);
  const state = { ...s, screen: display };
  if (!c) return stay(state);
  // a run cannot change its flags: it starts again for what is left of it
  return run(state, { t: 'caffeinate', op: 'start', display, seconds: c.until === null ? null : Math.max(60, Math.round((c.until - m.now) / 1000)) });
}

function keepPane(m: DeskModel, s: DeskState, width: number): Pane {
  const c = m.caff.state;
  const ran = c?.by === 'manual' ? (c.until === null ? null : Math.round((c.until - c.startedAt) / 1000)) : undefined;
  const title = !c ? 'Off: the Mac may go to sleep' : c.by === 'auto' ? 'On by itself: a line is working' : c.until === null ? 'Awake until you stop it' : 'Awake until ' + hhmm(c.until) + ', ' + leftText(c.until - m.now) + ' left';
  const p = sheet(width);
  if (c?.until) p.rows.push({ key: null, segs: bar((c.until - m.now) / Math.max(1, c.until - c.startedAt), Math.min(60, width), CORD.lime) });
  p.note('Keep awake for');
  for (const secs of DURATIONS) {
    p.add('d:' + secs, { does: 'start', go: () => run(s, { t: 'caffeinate', op: 'start', display: screenOn(m, s), seconds: secs }) },
      durationLabel(secs), ran === secs ? '✓ running' : undefined);
  }
  p.gap();
  p.add('screen', { does: 'switch', go: () => toggleScreen(m, s) }, 'Keep the screen on too', screenOn(m, s) ? 'on' : 'off');
  toggle(m, s, p, 'caffeinate.whileWorking', 'On by itself while a line works');
  if (c) {
    p.add('stop', { does: 'stop', go: () => run(s, { t: 'caffeinate', op: 'stop' }) }, 'Stop now');
  }
  return { title: seg(title), rows: p.rows, items: p.items, start: ran === undefined ? 'd:3600' : 'd:' + ran };
}

/* Slack status */

const packAt = (m: DeskModel, s: DeskState): { ids: string[]; i: number } => {
  const ids = packIds(m.now);
  return { ids, i: ((s.pack % ids.length) + ids.length) % ids.length };
};
const rollOf = (m: DeskModel, s: DeskState): number => Math.max(s.roll, m.slack?.roll ?? 0);

function suggestions(m: DeskModel, s: DeskState): StatusItem[] {
  const lang = m.slack?.language ?? 'en';
  if (s.query) return searchLibrary(s.query, lang, m.slack?.fresh);
  const { ids, i } = packAt(m, s);
  return suggest(ids[i], m.now, rollOf(m, s), m.slack?.fresh, lang);
}

const slackRefusal = (m: DeskModel): string | null => (!m.slack ? 'Slack is not read yet' : !m.slack.enabled ? 'Slack is off: turn it on first (E)' : m.slack.token === 'no' ? 'No Slack token yet: paste it first (p)' : null);

function setStatus(m: DeskModel, s: DeskState, it: StatusItem): Step<DeskState> {
  const no = slackRefusal(m);
  if (no) return say(s, no);
  return run(s, { t: 'slack', op: 'set', code: it.code, text: it.text, until: endsAt(STATUS_DURATIONS[s.dur].minutes, it.minutes, m.now) });
}

/** The typed line, as the old page read it: ":rocket: text" picks the emoji, plain words get the speech balloon. */
function ownStatus(m: DeskModel, s: DeskState, value: string): Step<DeskState> {
  const no = slackRefusal(m);
  if (no) return say(s, no);
  const ask = (label: string, start: string): Step<DeskState> => ({
    state: s,
    act: {
      t: 'ask', label, value: start,
      then: (typed) => {
        const match = /^:([a-z0-9_+'-]+):\s*(.*)$/i.exec(typed.trim());
        const words = (match ? match[2] : typed).trim();
        if (!words) return { t: 'flash', text: 'Nothing set' };
        if (words.length > STATUS_MAX) return ask('Slack keeps ' + STATUS_MAX + ' characters at most: that is ' + words.length, typed).act!;
        return { t: 'do', action: { t: 'slack', op: 'say', code: match ? match[1].toLowerCase() : 'speech_balloon', text: words, dur: s.dur } };
      },
    },
  });
  return ask('Slack status, lasts ' + STATUS_DURATIONS[s.dur].label + ' (:emoji_code: text)', value);
}

const askToken = (s: DeskState): Step<DeskState> => ({
  state: s,
  act: {
    t: 'ask', label: 'Slack user token (xoxp-…)', secret: true,
    then: (typed) => {
      if (!typed) return { t: 'flash', text: 'Nothing stored' };
      // the typed value is never shown back, not even in the refusal
      if (!typed.startsWith('xoxp-')) return { t: 'flash', text: 'Not stored: a user token starts with xoxp- (OAuth & Permissions)' };
      return { t: 'do', action: { t: 'slack', op: 'token', token: typed } };
    },
  },
});

const searchStatus = (s: DeskState): Step<DeskState> => ({ state: s, act: { t: 'ask', label: 'Search every status line', value: s.query, empty: true, then: (q) => ({ t: 'go', view: 'desk', open: 'slack:q:' + q }) } });

const clearStatus = (s: DeskState): Step<DeskState> => run(s, { t: 'slack', op: 'clear' });
const reroll = (m: DeskModel, s: DeskState): Step<DeskState> => run({ ...s, roll: rollOf(m, s) + 1 }, { t: 'slack', op: 'roll', roll: rollOf(m, s) + 1 });
const nextPack = (m: DeskModel, s: DeskState, n: number): DeskState => ({ ...s, pack: (packAt(m, s).i + n + packAt(m, s).ids.length) % packAt(m, s).ids.length, query: '' });
const longer = (s: DeskState, n: number): DeskState => ({ ...s, dur: (s.dur + n + STATUS_DURATIONS.length) % STATUS_DURATIONS.length });
const otherLanguage = (m: DeskModel, s: DeskState): Step<DeskState> => run(s, { t: 'setting', id: 'slack.language', value: m.slack?.language === 'fr' ? 'en' : 'fr' });

/** The one model call of the Desk, only ever on request; the new lines land in the "fresh" pack, which the page turns to. */
function freshLines(m: DeskModel, s: DeskState): Step<DeskState> {
  const { ids, i } = packAt(m, s);
  return run({ ...s, pack: ids.indexOf(FRESH_PACK), query: '' }, { t: 'slack', op: 'fresh', pack: ids[i] });
}

/** What Slack says about me first; under it everything that changes it, the suggestions in grey. */
function slackPane(m: DeskModel, s: DeskState, width: number): Pane {
  const v = m.slack;
  const p = sheet(width);
  if (!v) return { title: seg('Not read yet', INK.mut), rows: [], items: {} };
  const cur = v.current;
  const now = cur ? glyphFor(cur.code) + ' ' + oneLine(cur.text) : 'Nothing set from here';
  const about = [cur ? (cur.until ? 'until ' + hhmm(cur.until) : 'with no end') : '', v.dnd && v.dnd > m.now ? 'notifications paused until ' + hhmm(v.dnd) : ''].filter(Boolean).join(', ');
  const items = suggestions(m, s);
  const { ids, i } = packAt(m, s);
  const pick = (title: string, options: Array<[label: string, open: string]>): Step<DeskState> => ({
    state: s, act: { t: 'pick', title, options: options.map(([label, open]) => ({ label, act: { t: 'go', view: 'desk', open } })) },
  });

  if (!v.enabled) p.add('on', { does: 'turn Slack on', go: () => settingStep(m, s, 'slack.enabled') }, [seg('✗ Slack is off', CORD.sun, 18)], 'turn on');
  if (v.token === 'no') p.add('token', { does: 'paste the token', go: () => askToken(s) }, [seg('✗ No token yet', CORD.sun, 18)], 'paste');
  p.add('clear', { does: 'clear the status', go: () => clearStatus(s) }, 'Clear', 'c');
  p.gap();
  if (s.query) p.add('unsearch', { does: 'back to the packs', go: () => stay({ ...s, query: '' }) }, 'Search: ' + oneLine(s.query) + ' (' + plural(items.length, 'line') + ')', 'clear');
  else p.add('pack', { does: 'choose a pack', deep: true, go: () => pick('Which pack?', ids.map((id) => [packLabel(id) + (id === ids[i] ? ' (now)' : ''), 'slack:pack:' + id])) }, 'Pack', packLabel(ids[i]) + '  →');
  p.add('dur', { does: 'choose how long', deep: true, go: () => pick('Lasts how long?', STATUS_DURATIONS.map((d, n) => [d.label + (n === s.dur ? ' (now)' : ''), 'slack:dur:' + n])) }, 'Lasts', STATUS_DURATIONS[s.dur].label + '  →');

  const full: Record<string, string> = {};
  const lines = items.map((it) => it.glyph + ' ' + oneLine(it.text));
  const col = column(lines, width - 8);
  items.forEach((it, k) => {
    const key = 's:' + k + ':' + it.text;
    full[key] = lines[k];
    const after = [it.minutes ? (it.minutes >= 60 ? it.minutes / 60 + 'h' : it.minutes + 'm') : '', s.query ? packLabel(it.pack) : ''].filter(Boolean).join('  ');
    p.add(key, { does: 'set this status', go: () => setStatus(m, s, it) }, [seg(lines[k], INK.mut, col), seg(after, INK.dim)]);
  });
  if (!items.length) p.note(s.query ? 'No line matches "' + oneLine(s.query) + '"' : ids[i] === FRESH_PACK ? 'Nothing here yet: fresh lines asks Haiku for a batch' : 'Nothing in this pack');

  p.gap();
  p.add('roll', { does: 'show other lines', go: () => reroll(m, s) }, 'Other lines', 'r');
  p.add('write', { does: 'write a status', go: () => ownStatus(m, s, '') }, 'Write my own', 'w');
  p.add('fresh', { does: 'ask Haiku (one model call)', go: () => freshLines(m, s) }, 'Fresh lines from Haiku', 'f');
  p.add('search', { does: 'search', go: () => searchStatus(s) }, 'Search every line', '/');
  p.gap();
  toggle(m, s, p, 'slack.dnd', 'Pause notifications with quiet mode');
  p.add('lang', { does: 'switch', go: () => otherLanguage(m, s) }, 'Language', v.language ?? 'en');
  if (v.enabled) toggle(m, s, p, 'slack.enabled', 'Slack status and pauses from here');
  if (v.token !== 'no') p.add('token', { does: 'paste a token', go: () => askToken(s) }, 'Token', v.token === 'yes' ? '✓ stored' : 'not checked');
  p.add('verify', { does: 'check', go: () => run(s, { t: 'slack', op: 'verify' }) }, 'Check the connection');
  return {
    title: seg(now, cur ? INK.ink : INK.mut), sub: about ? seg(about, INK.mut) : undefined, rows: p.rows, items: p.items, full,
    start: !v.enabled ? 'on' : v.token === 'no' ? 'token' : items.length ? 's:0:' + items[0].text : 'pack',
  };
}

/* dev services */

const SVC: Record<SvcRow['state'], { g: string; fg: string; word: string }> = {
  up: { g: '●', fg: INK.mut, word: 'up' }, starting: { g: '◐', fg: CORD.sky, word: 'starting' }, off: { g: '○', fg: INK.dim, word: 'stopped' },
  exited: { g: '✗', fg: CORD.red, word: 'exited' }, busy: { g: '✗', fg: CORD.sun, word: 'port taken' },
};
const running = (r: SvcRow): boolean => r.state === 'up' || r.state === 'starting';
const service = (s: DeskState, root: string, op: 'start' | 'stop' | 'restart' | 'start-all' | 'stop-all', name?: string): Step<DeskState> =>
  run(s, { t: 'service', op, root, ...(name ? { name } : {}) });

function uptime(t: number | null, now: number): string {
  if (t === null) return '';
  const min = Math.floor((now - t) / 60_000);
  return min < 1 ? 'under 1m' : min < 60 ? min + 'm' : Math.floor(min / 60) + 'h' + String(min % 60).padStart(2, '0');
}

/** Stopping everything takes a yes: a stack is slow to bring back. */
const stopAll = (root: string, label: string): NonNullable<Step<DeskState>['act']> => ({ t: 'confirm', text: 'Stop all services of ' + oneLine(label) + '?', action: { t: 'service', op: 'stop-all', root } });

function servicesPane(m: DeskModel, s: DeskState, width: number): Pane {
  const root = servicesRoot(m, s);
  const view = readFor(m, s);
  const rows = view?.rows ?? [];
  const list = m.services.checkouts;
  const here = list.find((c) => c.root === root);
  const p = sheet(width);
  if (here && list.length > 1) {
    p.add('checkout', {
      does: 'choose a checkout', deep: true,
      go: () => ({ state: s, act: { t: 'pick', title: 'Which checkout?', options: list.map((c) => ({ label: c.label, note: c.configured ? 'services set up' : 'no services set up', act: { t: 'go', view: 'desk', open: 'services:root:' + c.root } })) } }),
    }, 'Change checkout', (list.indexOf(here) + 1) + ' of ' + list.length + '  →');
  }

  const nameW = Math.min(24, Math.max(0, ...rows.map((r) => strWidth(r.name))));
  const roomy = width >= 70;
  for (const r of rows) {
    const g = SVC[r.state];
    // who holds a taken port is what one needs to free it: on the line where it fits, under it where it does not
    const holder = r.state === 'busy' ? 'held by pid ' + r.busyPid : '';
    const detail = holder || (running(r) ? [r.pid !== null ? 'pid ' + r.pid : '', uptime(r.startedAt, m.now), oneLine(r.command)].filter(Boolean).join('  ') : oneLine(r.command));
    p.add('svc:' + r.name, { does: running(r) ? 'stop' : 'start', go: () => service({ ...s, svc: r.name }, root!, running(r) ? 'stop' : 'start', r.name) },
      [seg(g.g, g.fg, 2), seg(oneLine(r.name), INK.ink, nameW + 2), seg(g.word + (r.port !== null ? ' :' + r.port : ''), g.fg, 20), seg(roomy ? detail : '', holder ? CORD.sun : INK.dim)],
      undefined, holder && !roomy ? [seg(holder, CORD.sun)] : undefined);
  }
  const picked = rows[servicesAt(m, s)];
  if (root && picked) {
    p.gap();
    p.add('start-all', { does: 'start every service', go: () => service(s, root, 'start-all') }, 'Start all', 'A');
    p.add('stop-all', { does: 'stop all, after a yes', go: () => ({ state: s, act: stopAll(root, view!.label) }) }, 'Stop all', 'X');
    p.add('restart', { does: 'restart it', go: () => service(s, root, 'restart', picked.name) }, 'Restart ' + oneLine(picked.name), 'r');
  }
  if (view && !view.configured) {
    const hint = 'In config.json, under projects."<main checkout path>": "services": { "api": { "command": "yarn dev:api", "port": "api" } }. The port is a name of that project\'s devStack.ports.';
    for (const l of wrapText(hint, Math.min(PROSE, width))) p.note(l);
  }

  const title = !here ? 'No line works in a git checkout' : oneLine(here.label);
  // what runs and what broke is said by the rows themselves
  const sub = !here ? undefined : !view ? seg('Not read yet', INK.mut) : !view.configured ? seg('No services set up for this checkout', INK.mut) : undefined;
  // only the selected service's own log, and only when it says something
  const tail = picked && view!.tailName === picked.name ? view!.tail.map((l) => sanitize(l).replace(/\t/g, '  ')) : [];
  return {
    title: seg(title, here ? INK.ink : INK.mut), sub, rows: p.rows, items: p.items, start: rows.length ? 'svc:' + rows[0].name : 'checkout',
    log: tail.some((l) => l.trim()) ? { title: 'Log of ' + oneLine(picked!.name), lines: tail } : undefined,
  };
}

/* inbox */

const dayOf = (t: number): string => new Date(t).toDateString();
const when = (t: number, now: number): string => (dayOf(t) === dayOf(now) ? hhmm(t) : new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }));

const openNote = (s: DeskState, e: Note): Step<DeskState> => run(s, { t: 'inbox-open', id: e.id, session: e.session, url: e.url });
const readAll = (m: DeskModel, s: DeskState): Step<DeskState> => (m.inbox.some((e) => !e.read) ? run(s, { t: 'inbox-read-all' }) : say(s, 'Nothing unread'));

/** What is unseen, then the read ones in grey as far as the screen goes; a line says what it can of the body. */
function inboxPane(m: DeskModel, s: DeskState, width: number): Pane {
  const unread = m.inbox.filter((e) => !e.read);
  const read = m.inbox.filter((e) => e.read);
  const p = sheet(width);
  p.add('quiet', { does: 'switch', go: () => run(s, { t: 'quiet' }) }, 'Quiet mode', m.quiet ? 'on' : 'off');

  const col = column(m.inbox.map((e) => e.short), Math.min(64, width - 8));
  const note = (e: Note): void => {
    const whole = s.reading === e.id;
    const where = e.session ? 'go to its line' : e.url ? 'open its page' : 'mark read';
    const body = !whole && width - 8 - col >= 24 ? e.body : '';
    p.add('n:' + e.id, { does: whole ? where : 'show it all', deep: !whole, go: () => (whole ? openNote(s, e) : stay({ ...s, reading: e.id })) },
      [seg(when(e.at, m.now), INK.dim, 8), seg(e.short, e.read ? INK.mut : INK.ink, body ? col : undefined), seg(body, INK.dim)]);
    if (!whole) return;
    // the title again only when the line above does not hold all of it
    const title = e.title === e.short && strWidth(e.short) <= width - 10 ? '' : e.title;
    for (const text of [title, e.body]) if (text) for (const l of wrapText(text, Math.max(20, Math.min(PROSE, width - 8)))) p.note(l, INK.mut, 8);
  };
  unread.forEach(note);
  if (unread.length) p.add('read-all', { does: 'mark all read', go: () => readAll(m, s) }, 'Mark all as read', 'a');
  if (!m.inbox.length) p.note('No notification yet');
  if (read.length) {
    p.gap();
    if (s.small) p.add('read', { does: s.history ? 'fold them' : 'show them', deep: !s.history, go: () => stay({ ...s, history: !s.history }) }, 'Read ones, ' + read.length, s.history ? '↓' : '→');
    else p.note('Read, ' + read.length);
    if (!s.small || s.history) read.forEach(note);
  }
  const start = unread.length ? 'n:' + unread[0].id : !read.length ? 'quiet' : s.small ? 'read' : 'n:' + read[0].id;
  return { title: seg(unread.length ? 'Unread' : 'Nothing unread', unread.length ? INK.ink : INK.mut), rows: p.rows, items: p.items, start };
}

/* Claude usage */

const resetText = (t: number, long: boolean): string => new Date(t).toLocaleDateString('en-GB', { weekday: long ? 'long' : 'short' }) + ' ' + hhmm(t);

/** A limit as the statusline last reported it; a reading whose window is over says nothing about the new one. */
function limit(p: Sheet, name: string, q: Projection | null, now: number, weekly: boolean, width: number): void {
  if (!q) { p.note(name + ': not read yet'); return; }
  if (q.resetsAt * 1000 <= now) { p.note(name + ': has reset since it was read'); return; }
  const back = weekly ? 'resets ' + resetText(q.resetsAt * 1000, width >= 70) : 'back at ' + hhmm(q.resetsAt * 1000);
  const said = Math.round(q.pct) + '% used, ' + back;
  const ahead = q.endPct === null ? '' : 'about ' + Math.round(q.endPct) + '% by then, at this pace';
  // the projection goes on the same line where there is room, under it where there is not
  const one = ahead && width >= 9 + 30 + 2 + 36 + 3 + strWidth(ahead);
  const n = Math.max(0, Math.min(60, width - 12 - strWidth(said) - (one ? strWidth(ahead) + 3 : 0)));
  p.rows.push({ key: null, segs: [seg(name, INK.ink, 9), ...bar(q.pct / 100, n, gaugeColor(q.pct)), seg('', INK.ink, 2), seg(said, quiet(gaugeColor(q.pct)), one ? 39 : undefined), seg(one ? ahead : '', INK.dim)] });
  if (ahead && !one) p.note(ahead, INK.dim, 9);
}

/** Will I hit a limit, and what each session cost today. */
function usagePane(m: DeskModel, s: DeskState, width: number): Pane {
  const u = m.usage;
  const live = (q: Projection | null): Projection | null => (q && q.resetsAt * 1000 > m.now ? q : null);
  const five = live(u.five);
  const seven = live(u.seven);
  const hit = [five?.hitAt ? '5h limit hit at ' + hhmm(five.hitAt) : '', seven?.hitAt ? 'week limit hit ' + resetText(seven.hitAt, false) : ''].filter(Boolean);
  const title = hit.length ? seg('At this pace: ' + hit.join(', '), CORD.sun)
    : five?.endPct != null || seven?.endPct != null ? seg('No limit hit at this pace')
    : seg(u.five || u.seven ? 'Not enough readings to project yet' : 'Limits not read yet', INK.mut);
  const p = sheet(width);
  // with neither read, the title has said it all
  if (u.five || u.seven) {
    limit(p, '5 hours', u.five, m.now, false, width);
    limit(p, 'Week', u.seven, m.now, true, width);
    p.gap();
  }
  p.note(u.todayUsd === null ? "Today's cost is not read yet" : fmtUsd(u.todayUsd) + ' today at list prices' + (u.openOnly ? ' (open lines only)' : ''), INK.ink);
  if (u.todayUsd !== null && !u.spent.length) p.note('Nothing spent today');
  const col = column(u.spent.map((x) => x.title), width - 18);
  for (const x of u.spent) {
    p.add('c:' + x.id, { does: x.live ? 'go to its tab' : 'ended', go: () => (x.live ? run(s, { t: 'focus', id: x.id }) : say(s, 'That line has ended')) },
      [seg(fmtUsd(x.usd).padStart(7), INK.mut, 9), seg(x.title, x.live ? INK.ink : INK.mut, x.live ? undefined : col), seg(x.live ? '' : 'ended', INK.dim)]);
  }
  return { title, rows: p.rows, items: p.items, start: u.spent.length ? 'c:' + u.spent[0].id : undefined };
}

/* this dashboard */

const checkUpdate = (m: DeskModel, s: DeskState): Step<DeskState> => (m.update.busy ? say(s, 'An update is already running') : run(s, { t: 'update-check' }));

function installAct(m: DeskModel): NonNullable<Step<DeskState>['act']> {
  if (m.update.reload) return { t: 'do', action: { t: 'update-reload' } };
  const why = applyRefusal(m.update);
  if (why) return { t: 'flash', text: why };
  const n = m.update.state!.behind;
  return { t: 'confirm', text: 'Install ' + plural(n, 'new commit') + '? It pulls origin/main' + (m.testsFirst ? ', runs the tests' : '') + ' and copies it to the installed copy.', action: { t: 'update-apply' } };
}

/** Finished lines first, and a working one is never the one already chosen: enter repeats easily. */
function teardownPick(m: DeskModel): NonNullable<Step<DeskState>['act']> {
  if (!m.lines.length) return { t: 'flash', text: 'No line to tear down' };
  const rank = (l: DeskModel['lines'][number]): number => (l.finished ? 0 : l.state === 'working' ? 2 : 1);
  const options = [...m.lines].sort((a, b) => rank(a) - rank(b)).map((l): { label: string; note?: string; act: NonNullable<Step<DeskState>['act']> } => ({ label: l.number + ' ' + l.title, note: l.finished ? 'finished' : l.state, act: { t: 'do', action: { t: 'teardown-plan', id: l.id } } }));
  const none = !m.lines.some((l) => l.finished);
  if (none) options.unshift({ label: 'None: no line is finished', act: { t: 'flash', text: 'Nothing torn down' } });
  return { t: 'pick', title: none ? 'No line is finished. Tear one down anyway?' : 'Tear down which line? It lists what it stops, then asks', options };
}

/** The two ways of cleaning up, behind one row. */
const cleanUp = (m: DeskModel): NonNullable<Step<DeskState>['act']> => ({
  t: 'pick', title: 'Clean up what?',
  options: [
    { label: 'Close idle Terminal tabs', note: 'lists them, then asks', act: { t: 'do', action: { t: 'tidy-scan' } } },
    { label: 'Tear down a finished worktree', note: 'choose a line', act: teardownPick(m) },
  ],
});

function updateWord(u: UpdateView): string {
  if (u.reload) return 'reload to update';
  if (u.busy) return 'working';
  if (u.mode === 'off') return 'checks off';
  if (!u.state) return 'not checked';
  if (u.state.behind > 0) return 'update ready';
  return u.state.error ? 'check failed' : 'up to date';
}

/** Does it need me? The update state, then what one does with the dashboard. */
function dashPane(m: DeskModel, s: DeskState, width: number): Pane {
  const u = m.update;
  const behind = u.state?.behind ?? 0;
  const d = describeUpdate(u.state, u.mode, m.now);
  // an update that waits is said in words and the row below counts it; anything else is the check's own sentence
  const waits = behind > 0 && !u.state?.error && u.mode !== 'off';
  const title = u.reload ? 'Updated under this window: reload it' : u.busy ? 'Working: pull and copy …' : waits ? 'An update is ready' : sentence(oneLine(d.text));
  const why = waits && u.state!.blocked ? "can't install by itself: " + oneLine(u.state!.blocked) + ', ' : '';
  const about = waits && !u.reload && !u.busy ? seg(sentence(why + 'checked ' + agoText(u.state!.checkedAt, m.now)), why ? CORD.sun : INK.mut) : undefined;
  const p = sheet(width);
  const reload: Item = { does: 'reload', go: () => run(s, { t: 'update-reload' }) };
  if (u.reload) p.add('reload', reload, [seg('Reload to run the new copy', CORD.sun)]);
  else if (behind > 0) p.add('install', { does: 'install, after a yes', go: () => ({ state: s, act: installAct(m) }) }, 'Install ' + plural(behind, 'new commit'), u.state?.blocked ? seg('blocked', CORD.sun) : undefined);
  p.add('check', { does: 'check now', go: () => checkUpdate(m, s) }, 'Check for updates', u.busy ? 'working' : 'c');
  if (!u.reload) p.add('reload', reload, 'Reload the dashboard');
  p.add('clean', { does: 'idle tabs, worktrees', deep: true, go: () => ({ state: s, act: cleanUp(m) }) }, 'Clean up', '→');
  p.gap();
  toggle(m, s, p, 'dashboard.tabTint', 'Tint Terminal tabs by line');
  toggle(m, s, p, 'dashboard.celebrate', 'Celebrate a merge');
  toggle(m, s, p, 'gitlab.writeActions', 'GitLab changes from here');

  const subjects = (u.state?.subjects ?? []).map(oneLine);
  if (subjects.length) {
    p.gap();
    p.note('Incoming' + (behind > subjects.length ? ', newest ' + subjects.length + ' of ' + behind : ''));
    for (const c of subjects) p.note(c, INK.mut, 2);
  }
  const last = u.state?.lastApply;
  if (last) { p.gap(); for (const l of wrapText('Last update: ' + oneLine(last.message), Math.min(PROSE, width))) p.note(l, INK.dim); }
  const loud = !u.busy && (u.reload || d.level === 'warn');
  return { title: seg(title, loud ? CORD.sun : INK.ink), sub: about, rows: p.rows, items: p.items, start: u.reload ? 'reload' : behind > 0 ? 'install' : 'check' };
}

/** `width`: only what is wrapped or left out depends on it, never which rows can be chosen. */
function paneOf(m: DeskModel, s: DeskState, width: number): Pane {
  switch (s.tool) {
    case 'keep': return keepPane(m, s, width);
    case 'slack': return slackPane(m, s, width);
    case 'services': return servicesPane(m, s, width);
    case 'inbox': return inboxPane(m, s, width);
    case 'usage': return usagePane(m, s, width);
    case 'dash': return dashPane(m, s, width);
    // drawn and driven by the settings page itself
    case 'settings': return { title: seg('All settings'), rows: [], items: {} };
  }
}

/* ---------- the list of tools ---------- */

/** The state of each tool in a few words; colour only when it asks something of the user. */
function stateOf(m: DeskModel, s: DeskState, tool: ToolId): Seg {
  switch (tool) {
    case 'keep': {
      const c = m.caff.state;
      return seg(!c ? 'off' : c.by === 'auto' ? 'on, automatic' : c.until === null ? 'until stopped' : leftText(c.until - m.now) + ' left', INK.mut);
    }
    case 'slack': {
      const v = m.slack;
      if (!v) return seg('not read', INK.dim);
      if (v.enabled && v.token === 'no') return seg('no token', CORD.sun);
      return seg(!v.enabled ? 'off' : !v.current ? 'none' : v.current.until ? 'set until ' + hhmm(v.current.until) : 'set', INK.mut);
    }
    case 'services': {
      const view = readFor(m, s);
      if (!servicesRoot(m, s)) return seg('no checkout', INK.dim);
      if (!view) return seg('not read', INK.dim);
      if (!view.configured) return seg('none set up', INK.dim);
      const rows = view.rows;
      const color = rows.some((r) => r.state === 'exited') ? CORD.red : rows.some((r) => r.state === 'busy') ? CORD.sun : INK.mut;
      return seg(rows.filter((r) => r.state === 'up').length + ' of ' + rows.length + ' running', color);
    }
    case 'inbox': {
      const n = m.inbox.filter((e) => !e.read).length;
      return n ? seg(n + ' new', CORD.coral) : seg('nothing new', INK.mut);
    }
    case 'usage': {
      const [five, seven] = [m.usage.five, m.usage.seven].map((q) => (q && q.resetsAt * 1000 > m.now ? q : null));
      // the 5-hour window, unless the week is the one getting tight
      const week = seven && seven.pct >= 70 && seven.pct > (five?.pct ?? 0);
      const q = week ? seven : five;
      return q ? seg((week ? 'week ' : '5h ') + Math.round(q.pct) + '%', quiet(gaugeColor(q.pct))) : seg('not read', INK.dim);
    }
    case 'dash': {
      const word = updateWord(m.update);
      return seg(word, word === 'update ready' || word === 'reload to update' || word === 'check failed' ? CORD.sun : INK.mut);
    }
    case 'settings': return seg('', INK.mut);
  }
}

/* ---------- the cursor ---------- */

const keysOf = (p: Pane): string[] => p.rows.flatMap((r) => (r.key ? [r.key] : []));

/** Where the cursor is: on the same thing as before, else on what took its place. */
function cursorOf(s: DeskState, p: Pane): Cursor | null {
  const keys = keysOf(p);
  if (!keys.length) return null;
  const cur = s.sel[s.tool];
  let at = keys.indexOf(cur?.id ?? p.start ?? '');
  if (at < 0) at = Math.max(0, Math.min(cur?.at ?? 0, keys.length - 1));
  return { id: keys[at], at };
}

/** Puts the cursor there; the service under it is the one whose log is read. */
function place(s: DeskState, cur: Cursor): DeskState {
  const svc = cur.id.startsWith('svc:') ? cur.id.slice(4) : s.svc;
  const was = s.sel[s.tool];
  if (was?.id === cur.id && was.at === cur.at && svc === s.svc) return s;
  return { ...s, svc, sel: { ...s.sel, [s.tool]: cur } };
}

/* ---------- drawing ---------- */

/** The selected line shown whole, when it does not fit on one. */
function unfold(rows: Row[], p: Pane, sel: string | null, width: number): Row[] {
  const text = sel ? p.full?.[sel] : undefined;
  if (text === undefined) return rows;
  return rows.flatMap((r): Row[] => {
    if (r.key !== sel) return [r];
    const right = (r.right ?? []).reduce((n, c) => n + strWidth(c.text), 0);
    const [first, second, ...more] = wrapText(text, Math.max(10, width - (right ? right + 2 : 0)));
    return second === undefined ? [r] : [{ ...r, segs: [seg(first)], tall: [seg(second)] }, ...more.map((t): Row => ({ key: null, segs: [seg(t)] }))];
  });
}

function drawPane(cv: Canvas, p: Pane, box: { x: number; w: number }, sel: string | null): Hit[] {
  let y = 0;
  const title = wrapText(p.title.text, Math.min(PROSE, box.w)).slice(0, 3);
  for (const l of title) cv.text(box.x, y++, l, p.title.color, { bold: true, max: box.w });
  if (p.sub) {
    const after = title.length === 1 ? box.x + strWidth(title[0]) + 3 : 0;
    if (after && after + strWidth(p.sub.text) <= box.x + box.w) cv.text(after, 0, p.sub.text, p.sub.color);
    else cv.text(box.x, y++, p.sub.text, p.sub.color, { max: box.w });
  }
  const rows = unfold(p.rows, p, sel, box.w);
  const room = cv.h - y;
  const need = rows.reduce((n, r) => n + (r.tall ? 2 : 1), 0);
  // the log takes all that the rows leave, and at least half the height when they are many
  const rowsH = p.log ? Math.min(need, Math.max(room - p.log.lines.length - 2, Math.ceil(room / 2))) : room;
  const hits = drawRows(cv, rows, { x: box.x, y, w: box.w, h: rowsH }, sel, true).map((h) => ({ ...h, id: 'i:' + h.id }));
  if (p.log) {
    const top = y + rowsH + 1;
    const lines = cv.h - top - 1;
    if (lines > 0) {
      cv.text(box.x, top, p.log.title, INK.mut, { max: box.w });
      p.log.lines.slice(-lines).forEach((l, i) => cv.text(box.x, top + 1 + i, l, INK.dim, { max: box.w }));
    }
  }
  return hits;
}

/* ---------- hints ---------- */

/** The letters worth showing: on the list, and on the chosen row inside. The rows themselves name the rest. */
function lettersFor(s: DeskState, at: string | null): Array<[string, string]> {
  switch (s.tool) {
    case 'keep': return [['K', 'on / off']];
    case 'slack': return !s.inside ? [['c', 'clear']] : at?.startsWith('s:') ? [['e', 'edit line'], ['r', 'other lines']] : [['c', 'clear'], ['w', 'write my own']];
    case 'services': return s.inside ? [['r', 'restart'], ['X', 'stop all']] : [['A', 'start all'], ['X', 'stop all']];
    case 'inbox': return [['a', 'all read']];
    case 'dash': return [['c', 'check']];
    default: return [];
  }
}

function hintsFor(s: DeskState, item: Item | null, at: string | null = null): Array<[string, string]> {
  if (!s.inside) return [['↑↓', 'move'], ['→', 'go in'], ...lettersFor(s, null)];
  const out: Array<[string, string]> = [['↑↓', 'move']];
  if (item) out.push([item.deep ? '→' : 'enter', item.does]);
  out.push(s.query ? ['esc', 'clear search'] : ['←', 'back'], ...lettersFor(s, at));
  return out.slice(0, 5);
}

/** The list of tools is short: it takes no more than it needs, and the tool gets the rest. */
function columns(w: number): Split {
  const base = split(w);
  if (!base.two) return base;
  const listW = Math.max(34, Math.min(44, Math.floor(w * 0.32)));
  const rule = listW + 3;
  return { two: true, list: { x: 2, w: listW }, rule, detail: { x: rule + 3, w: w - rule - 4 } };
}

/** Under this height the inbox folds its read ones. */
const SMALL = 20;

function draw(m: DeskModel, s0: DeskState, w: number, h: number): Drawn<DeskState> {
  const cv = new Canvas(w, h);
  const sp = columns(w);
  const { two, list, detail } = sp;
  const hits: Hit[] = [];
  let s = s0.small === (h < SMALL) ? s0 : { ...s0, small: h < SMALL };

  if (two || !s.inside) {
    const rows = TOOLS.map(([id, name]): Row => ({ key: id, segs: [seg(name)], right: [stateOf(m, s, id)] }));
    hits.push(...drawRows(cv, rows, { ...list, y: 0, h }, s.tool, !s.inside).map((x) => ({ ...x, id: 't:' + x.id })));
  }

  let hints: Array<[string, string]> | null = null;
  if (two || s.inside) {
    divide(cv, sp, 0, h);
    if (s.tool === 'settings') {
      const x = detail.x - 2;
      const sub = new Canvas(Math.min(w - x, detail.w + 3), h);
      const d = drawSettings(sub, m.settings, s.settings, s.inside);
      cv.blit(x, 0, sub);
      hits.push(...d.hits.map((z) => ({ ...z, x: z.x + x })));
      s = { ...s, settings: d.state };
      if (s.inside) hints = d.hints;
    } else {
      const p = paneOf(m, s, detail.w);
      const cur = s.inside ? cursorOf(s, p) : null;
      if (cur) s = place(s, cur);
      hits.push(...drawPane(cv, p, detail, cur?.id ?? null));
      if (s.inside) {
        hints = hintsFor(s, cur ? p.items[cur.id] : null, cur?.id ?? null);
        // a narrow screen hides the list: the title is the way back
        if (!two) hits.push({ x: 0, y: 0, w, h: 1, id: 'back' });
      }
    }
  }
  return { cv, state: s, hits, hints: hints ?? hintsFor(s, null) };
}

/* ---------- keys ---------- */

/** Opening Slack looks once for a stored token (the Keychain is not asked at every refresh), as the old page did. */
function checked(m: DeskModel, step: Step<DeskState> | null): Step<DeskState> | null {
  const s = step?.state;
  if (!step || !s || step.act || m.slack?.token !== 'unknown' || s.tool !== 'slack') return step;
  return run(s, { t: 'slack', op: 'check' });
}

const VIM: Record<string, Key> = { j: { t: 'down' }, k: { t: 'up' }, h: { t: 'left' }, l: { t: 'right' } };

/** The letters of the old screens, where they still act; null when the Desk has no use for one. */
function letter(m: DeskModel, s: DeskState, ch: string, at: string | null): Step<DeskState> | null {
  if (s.tool === 'slack') {
    if (ch === 'c') return clearStatus(s);
    if (ch === 'r') return reroll(m, s);
    if (ch === 'f') return freshLines(m, s);
    if (ch === 't' || ch === '+' || ch === '=') return stay(longer(s, 1));
    if (ch === '-' || ch === '_') return stay(longer(s, -1));
    if (ch === 'L') return otherLanguage(m, s);
    if (ch === 'w') return ownStatus(m, s, '');
    if (ch === 'e') {
      const it = s.inside ? suggestions(m, s).find((x, i) => at === 's:' + i + ':' + x.text) : undefined;
      return it ? ownStatus(m, s, ':' + it.code + ': ' + it.text) : say(s, 'Choose a line to edit first');
    }
    if (ch === 'E') return settingStep(m, s, 'slack.enabled');
    if (ch === 'p') return askToken(s);
    if (ch === 'v') return run(s, { t: 'slack', op: 'verify' });
    if (ch === '/') return searchStatus(s);
  }
  if (s.tool === 'services' && (ch === 'r' || ch === 'A' || ch === 'X')) {
    const root = servicesRoot(m, s);
    const rows = readFor(m, s)?.rows ?? [];
    if (!root || !rows.length) return say(s, 'No service to act on here');
    if (ch === 'X') return { state: s, act: stopAll(root, readFor(m, s)!.label) };
    return ch === 'r' ? service(s, root, 'restart', rows[servicesAt(m, s)].name) : service(s, root, 'start-all');
  }
  if (s.tool === 'inbox' && ch === 'a') return readAll(m, s);
  if (s.tool === 'dash') {
    if (ch === 'c') return checkUpdate(m, s);
    if (s.inside && (ch === 'U' || ch === 'y')) return { state: s, act: installAct(m) };
  }
  if (ch === 'K') {
    if (s.tool !== 'keep') return stay(into(s, 'keep'));
    return run(s, m.caff.state ? { t: 'caffeinate', op: 'stop' } : { t: 'caffeinate', op: 'start', display: s.screen, seconds: null });
  }
  if (ch === 'Y') return stay(into(s, 'slack'));
  if (ch === 'S') return stay(into(s, 'services'));
  if (ch === 'N') return stay(into(s, 'inbox'));
  if (ch === 'U') return m.update.reload ? run(s, { t: 'update-reload' }) : stay(into(s, 'dash'));
  if (ch === ',') return stay(into(s, 'settings'));
  return null;
}

/** The arrows on the list of tools. */
function listKey(m: DeskModel, s: DeskState, k: Key): Step<DeskState> | null {
  const at = TOOLS.findIndex(([id]) => id === s.tool);
  const to = (n: number): Step<DeskState> => checked(m, stay({ ...s, tool: TOOLS[Math.max(0, Math.min(n, TOOLS.length - 1))][0] }))!;
  switch (k.t) {
    case 'up': return to(at - 1);
    case 'down': return to(at + 1);
    case 'pgup': case 'home': return to(0);
    case 'pgdn': case 'end': return to(TOOLS.length - 1);
    case 'right': case 'enter': return checked(m, stay(into(s, s.tool)));
    default: return null;
  }
}

/** One step back: the text shown whole, then the search, then the list. */
function back(s: DeskState, k: Key['t']): DeskState {
  if (s.reading) return { ...s, reading: null };
  if (s.query && k === 'esc') return { ...s, query: '' };
  return leave(s);
}

function key(m: DeskModel, s: DeskState, k: Key): Step<DeskState> | null {
  if (k.t === 'char' && VIM[k.ch]) return key(m, s, VIM[k.ch]);
  if (s.inside && s.tool === 'settings') {
    const r = settingsKey(m.settings, s.settings, k);
    if (r) return { state: { ...(r.close ? leave(s) : s), settings: r.state }, act: r.act ?? null };
    return k.t === 'char' ? letter(m, s, k.ch, null) : null;
  }
  const p = s.inside ? paneOf(m, s, 110) : null;
  const cur = p && cursorOf(s, p);
  if (k.t === 'char') return checked(m, letter(m, s, k.ch, cur?.id ?? null));
  if (!p) return listKey(m, s, k);
  if (k.t === 'left' || k.t === 'esc') return stay(back(s, k.t));
  if (!cur) return null;
  const keys = keysOf(p);
  const to = (n: number): Step<DeskState> => {
    const at = Math.max(0, Math.min(n, keys.length - 1));
    // a text shown whole folds again once the cursor leaves it
    return stay(place(at === cur.at ? s : { ...s, reading: null }, { id: keys[at], at }));
  };
  const item = p.items[cur.id];
  switch (k.t) {
    case 'up': return to(cur.at - 1);
    case 'down': return to(cur.at + 1);
    case 'pgup': return to(cur.at - 8);
    case 'pgdn': return to(cur.at + 8);
    case 'home': return to(0);
    case 'end': return to(keys.length - 1);
    // → only goes deeper: it never stops, starts or sets anything
    case 'right': return item.deep ? checked(m, place(s, cur) && item.go()) : null;
    case 'enter': {
      const picked = place(s, cur);
      return checked(m, paneOf(m, picked, 110).items[cur.id].go());
    }
    default: return null;
  }
}

function click(m: DeskModel, s: DeskState, id: string): Step<DeskState> | null {
  if (id === 'back') return stay(back(s, 'left'));
  if (id.startsWith('t:')) {
    const tool = id.slice(2) as ToolId;
    return checked(m, stay(tool === s.tool && !s.inside ? into(s, tool) : { ...leave(s), tool }));
  }
  if (id.startsWith('s:')) {
    const r = settingsClick(m.settings, s.settings, id);
    if (!r) return null;
    // the first click from the list only goes in
    return { state: { ...(s.inside ? s : into(s, 'settings')), settings: r.state }, act: s.inside ? r.act ?? null : null };
  }
  if (!id.startsWith('i:')) return null;
  const want = id.slice(2);
  const here = s.inside ? s : into(s, s.tool);
  const p = paneOf(m, here, 110);
  const at = keysOf(p).indexOf(want);
  if (at < 0) return null;
  const was = s.inside ? cursorOf(s, p)?.id : null;
  const picked = place(here, { id: want, at });
  return checked(m, was === want ? paneOf(m, picked, 110).items[want].go() : stay(picked));
}

function open(m: DeskModel, s: DeskState, id: string): DeskState {
  if (id === 'keep' || id === 'caffeinate') return into(s, 'keep');
  if (id === 'slack' || id === 'slackstatus') return into(s, 'slack');
  if (id.startsWith('slack:q:')) {
    // without a remembered cursor the list starts on its first match
    const { slack: _gone, ...sel } = s.sel;
    return { ...into(s, 'slack'), query: id.slice(8).trim(), sel };
  }
  if (id.startsWith('slack:pack:')) return { ...into(s, 'slack'), pack: Math.max(0, packIds(m.now).indexOf(id.slice(11))), query: '' };
  if (id.startsWith('slack:dur:')) return { ...into(s, 'slack'), dur: Math.max(0, Math.min(STATUS_DURATIONS.length - 1, Number(id.slice(10)) || 0)) };
  if (id === 'services' || id === 'inbox' || id === 'usage' || id === 'settings') return into(s, id);
  if (id === 'dash' || id === 'update') return into(s, 'dash');
  if (id.startsWith('services:root:')) return { ...into(s, 'services'), root: id.slice(14), svc: null };
  if (id.startsWith('settings:filter:')) {
    const filter = id.slice(16).trim();
    // a filter that is a setting's own id lands on that setting
    return { ...into(s, 'settings'), settings: { ...s.settings, filter, at: filter, row: 0, off: 0 } };
  }
  return s;
}

/* ---------- commands ---------- */

/** The tool a command belongs to, so that the finder leads with what the cursor is on. */
const TOOL_OF: Partial<Record<Command['cmd'], ToolId>> = {
  caffeinate: 'keep', slackstatus: 'slack', services: 'services', inbox: 'inbox', quiet: 'inbox', update: 'dash', tidy: 'dash', teardown: 'dash', settings: 'settings',
};
const toolOf = (c: Command): ToolId => (c.act.t === 'go' && c.act.open === 'usage' ? 'usage' : TOOL_OF[c.cmd]!);

/** A few of the selected tool's commands, then the main one of every other tool, then the rest: the finder shows the first eight. */
function nearest(list: Command[], tool: ToolId): Command[] {
  const own = list.filter((c) => toolOf(c) === tool).slice(0, 3);
  const mains = [...new Set(list.map(toolOf))].filter((t) => t !== tool).map((t) => list.find((c) => toolOf(c) === t)!);
  const lead = [...own, ...mains];
  return [...lead, ...list.filter((c) => !lead.includes(c))];
}

/** What people type to find a setting that neither its name nor its id says, by the start of the id. */
const SETTING_WORDS: Array<[prefix: string, words: string]> = [
  ['notifications.volume', 'son sound bruit'], ['notifications.speak', 'son voix voice parler'], ['notifications.bell', 'son sonnerie cloche'],
  ['notifications', 'notifications banniere alerte'], ['dashboard.look', 'theme apparence classic'], ['dashboard.tabTint', 'theme couleur onglets'],
  ['dashboard', 'tableau affichage'], ['slack.language', 'langue francais anglais'], ['slack', 'statut'], ['caffeinate', 'veille dormir ecran'],
  ['update', 'mise a jour version'], ['gitlab', 'merge request pipeline'], ['phases', 'emoji'], ['autoName', 'nommer renommer nom'],
  ['channel', 'autoriser refuser permission'], ['pin:', 'projet epingler pin'],
];

/** One command per setting, listed once something is typed; it opens the settings on that one. */
const settingCommands = (m: DeskModel): Command[] => m.settings.defs.map((d): Command => ({
  cmd: 'settings', label: 'Setting: ' + oneLine(settingLabel(d)), quiet: true,
  words: [d.id, SETTING_WORDS.find(([prefix]) => d.id.startsWith(prefix))?.[1] ?? '', 'reglage'].filter(Boolean).join(' '),
  act: { t: 'go', view: 'desk', open: 'settings:filter:' + d.id },
}));

function commands(m: DeskModel, s: DeskState): Command[] {
  const go = (id: string): Command['act'] => ({ t: 'go', view: 'desk', open: id });
  const act = (action: NonNullable<Action>): Command['act'] => ({ t: 'do', action });
  const out: Command[] = [{ cmd: 'caffeinate', label: 'Keep the Mac awake: durations and screen', key: 'K', words: 'veille dormir cafe', act: go('keep') }];
  for (const secs of DURATIONS) {
    const h = secs === null ? '' : secs / 3600 + (secs === 3600 ? ' hour' : ' hours');
    out.push({ cmd: 'caffeinate', label: secs === null ? 'Keep the Mac awake until I stop it' : 'Keep the Mac awake for ' + h, words: 'veille dormir', act: act({ t: 'caffeinate', op: 'start', display: screenOn(m, s), seconds: secs }) });
  }
  out.push({ cmd: 'caffeinate', label: 'Keep the Mac and the screen awake until I stop it', words: 'veille ecran', act: act({ t: 'caffeinate', op: 'start', display: true, seconds: null }) });
  if (m.caff.state) out.push({ cmd: 'caffeinate', label: 'Stop keeping the Mac awake', words: 'veille arreter', act: act({ t: 'caffeinate', op: 'stop' }) });

  out.push({ cmd: 'slackstatus', label: 'Set my Slack status', key: 'Y', words: 'statut changer', act: go('slack') });
  out.push({ cmd: 'slackstatus', label: 'Write my own Slack status', words: 'statut ecrire', act: ownStatus(m, s, '').act! });
  out.push({ cmd: 'slackstatus', label: 'Clear my Slack status', words: 'statut effacer enlever', act: act({ t: 'slack', op: 'clear' }) });

  out.push({ cmd: 'services', label: 'Start or stop dev services', key: 'S', words: 'serveur demarrer arreter', act: go('services') });
  const view = readFor(m, s);
  if (view?.rows.length) {
    out.push({ cmd: 'services', label: 'Start all services of ' + oneLine(view.label), words: 'demarrer tout', act: act({ t: 'service', op: 'start-all', root: view.root }) });
    out.push({ cmd: 'services', label: 'Stop all services of ' + oneLine(view.label), words: 'arreter tout', act: stopAll(view.root, view.label) });
  }

  const unread = m.inbox.filter((e) => !e.read).length;
  out.push({ cmd: 'inbox', label: unread ? 'Inbox, ' + unread + ' new' : 'Inbox', key: 'N', words: 'boite reception messages', act: go('inbox') });
  if (unread) out.push({ cmd: 'inbox', label: 'Mark every notification as read', words: 'tout lu', act: act({ t: 'inbox-read-all' }) });
  out.push({ cmd: 'quiet', label: m.quiet ? 'Turn quiet mode off' : 'Turn quiet mode on (only what needs you)', words: 'silence son mode calme', act: act({ t: 'quiet' }) });

  // usage has no command of its own among the old ones: it borrows one the Desk covers anyway, and its label carries the words
  out.push({ cmd: 'settings', label: 'Claude usage: 5-hour and weekly limits', words: 'quota limite consommation semaine', act: go('usage') });

  out.push({ cmd: 'update', label: 'Updates of this dashboard', key: 'U', words: 'mise a jour', act: go('update') });
  out.push({ cmd: 'update', label: 'Check for a switchboard update', words: 'mise a jour verifier', act: m.update.busy ? { t: 'flash', text: 'An update is already running' } : act({ t: 'update-check' }) });
  if (!m.update.reload && (m.update.state?.behind ?? 0) > 0) out.push({ cmd: 'update', label: 'Install the switchboard update', words: 'mise a jour installer', act: installAct(m) });
  out.push({ cmd: 'update', label: 'Reload the dashboard', words: 'recharger relancer', act: act({ t: 'update-reload' }) });

  out.push({ cmd: 'tidy', label: 'Close idle Terminal tabs', words: 'onglets fermer nettoyer menage', act: act({ t: 'tidy-scan' }) });
  out.push({ cmd: 'teardown', label: 'Tear down a finished worktree', words: 'supprimer nettoyer menage', act: teardownPick(m) });
  out.push({ cmd: 'settings', label: 'All settings', key: ',', words: 'reglages preferences options config', act: go('settings') });
  return [...nearest(out, s.tool), ...settingCommands(m)];
}

export const desk: View<DeskModel, DeskState> = { id: 'desk', title: 'Desk', init, model, draw, key, click, open, commands };
