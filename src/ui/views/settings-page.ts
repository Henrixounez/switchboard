/**
 * The settings page of the Desk: every curated setting and every project pin, grouped under plain names. How a value cycles, is
 * typed, is confirmed or is reset is the existing settings screen's (dash/config-edit.ts); only the drawing and the keys are here.
 */
import { fmtSetting, nextValue, parseSetting, type SettingDef } from '../../dash/config-edit.ts';
import type { Key } from '../../dash/keys.ts';
import { strWidth, wrapText } from '../../dash/text.ts';
import type { Canvas } from '../canvas.ts';
import { fold, windowed } from '../finder.ts';
import { INK } from '../theme.ts';
import type { Act, Hit } from '../view.ts';

export interface SettingsModel { defs: SettingDef[]; values: Record<string, unknown> }
export interface SettingsState { at: string | null; row: number; off: number; filter: string }
export const initSettings = (): SettingsState => ({ at: null, row: 0, off: 0, filter: '' });

/** The group of a setting is what comes before the first dot of its id; these are its names, in the order of the page. */
const GROUPS: Record<string, string> = {
  names: 'Names', dashboard: 'Dashboard', phases: 'Phases', gitlab: 'GitLab', update: 'Updates', caffeinate: 'Keep awake',
  slack: 'Slack', channel: 'Channel', notifications: 'Notifications', pin: 'Pinned projects',
};

export const LABELS: Record<string, string> = {
  autoName: 'Name unnamed lines', autoNameHaiku: 'Let Haiku name lines on master',
  'dashboard.grouping': 'Group lines by', 'dashboard.tabTint': 'Tint Terminal tabs by state', 'dashboard.refreshMs': 'Refresh every (ms)',
  'dashboard.contextWarnTokens': 'Context warning (tokens)', 'dashboard.contextRedTokens': 'Context red (tokens)',
  'dashboard.coldCacheMinutes': 'Cache cold after (minutes)', 'dashboard.look': 'Look of the dashboard', 'dashboard.seeThrough': 'See-through background', 'dashboard.landingTab': 'Open on tab (classic)', 'dashboard.shippingState': 'Show shipping lines',
  'dashboard.actionsPanel': 'Actions panel (classic)', 'dashboard.celebrate': 'Celebrate a merge',
  'phases.enabled': 'Phase emoji', 'phases.parkedHours': 'Parked after (hours)',
  'gitlab.todos': 'GitLab todos shown', 'gitlab.snoozeMinutes': 'Snooze length (minutes)', 'gitlab.writeActions': 'GitLab changes from here',
  'gitlab.train.slowFactor': 'Slow train car, times median', 'gitlab.train.jamCount': 'Train jam after (drops)',
  'update.mode': 'Look for updates', 'update.everyHours': 'Check every (hours)', 'update.runTests': 'Test before installing',
  'caffeinate.whileWorking': 'Awake while a line works', 'caffeinate.display': 'Screen on too, when automatic',
  'slack.enabled': 'Slack', 'slack.dnd': 'Pause notifications when quiet', 'slack.language': 'Status language', 'slack.dndMinutes': 'Pause length (minutes)',
  'channel.enabled': 'Allow and deny from here',
  'notifications.backend': 'Banners posted by', 'notifications.volume': 'Sound volume', 'notifications.speak': 'Say it out loud',
  'notifications.burstSeconds': 'Fold alerts within (seconds)', 'notifications.escalate': 'Post unanswered alerts again',
  'notifications.smartQuiet': 'Quiet during Focus or sharing', 'notifications.icons': 'Banner pictures', 'notifications.bell': 'Ring the Terminal bell',
  'notifications.toastSeconds': 'Notice stays (seconds)', 'notifications.reviewNudgeHours': 'Review nudge after (hours)',
  'notifications.reviewNudgeWorkingHours': 'Weekends do not count',
};

const groupKey = (id: string): string => (id.startsWith('pin:') ? 'pin' : id.includes('.') ? id.split('.')[0] : 'names');
export const groupName = (id: string): string => GROUPS[groupKey(id)] ?? groupKey(id);
export const settingLabel = (d: SettingDef): string => d.label ?? LABELS[d.id] ?? d.id;
export const settingValue = (v: unknown): string => (v === true ? 'on' : v === false ? 'off' : fmtSetting(v));

const current = (m: SettingsModel, d: SettingDef): unknown => m.values[d.id] ?? d.def;

/** What enter does to a setting: a number is asked for, a switch or a choice moves on, and what has side effects asks first. */
export function settingAct(d: SettingDef, cur: unknown): Act {
  if (d.kind === 'int' || d.kind === 'number') {
    const ask = (label: string, value: string): Act => ({
      t: 'ask', label, value,
      then: (text) => {
        const v = parseSetting(d, text);
        // a refused value asks again and says why, as the old screen kept its prompt open
        return v.ok ? { t: 'do', action: { t: 'setting', id: d.id, value: v.value } } : ask(settingLabel(d) + ': ' + v.error, text);
      },
    });
    return ask(settingLabel(d), fmtSetting(cur));
  }
  const value = nextValue(d, cur);
  const action = { t: 'setting', id: d.id, value } as const;
  return d.confirmOn !== undefined && value === d.confirmOn ? { t: 'confirm', text: d.confirm ?? 'Change ' + settingLabel(d) + '?', action } : { t: 'do', action };
}

const resetAct = (d: SettingDef): Act => ({ t: 'do', action: { t: 'setting', id: d.id, value: d.def, reset: true } });

/** The settings the filter keeps, in page order: every word of the query in the name, the group, the id or the explanation. */
export function filtered(defs: SettingDef[], filter: string): SettingDef[] {
  const terms = fold(filter).split(/\s+/).filter(Boolean);
  const order = Object.keys(GROUPS);
  const rank = (d: SettingDef): number => { const i = order.indexOf(groupKey(d.id)); return i < 0 ? order.length : i; };
  return defs
    .filter((d) => { const hay = fold([settingLabel(d), groupName(d.id), d.id, d.desc].join(' ')); return terms.every((t) => hay.includes(t)); })
    .sort((a, b) => rank(a) - rank(b));
}

/** The selected setting: the same one as before, else the one that took its place. */
function selected(list: SettingDef[], st: SettingsState): number {
  const i = list.findIndex((d) => d.id === st.at);
  return i >= 0 ? i : Math.max(0, Math.min(st.row, list.length - 1));
}

/**
 * Draws into the canvas it is given (the Desk's detail side, its text from column 2). One line per setting with what it does beside
 * it. `live`: the arrows act here; else it is a preview, without a cursor or the line under the list.
 */
export function drawSettings(cv: Canvas, m: SettingsModel, st: SettingsState, live: boolean = true): { state: SettingsState; hits: Hit[]; hints: Array<[string, string]> } {
  const w = cv.w;
  const h = cv.h;
  const list = filtered(m.defs, st.filter);
  const at = selected(list, st);
  const d = list[at];
  const hits: Hit[] = [{ x: 0, y: 0, w, h: 1, id: 'back' }];
  const count = st.filter ? list.length + ' of ' + m.defs.length : String(m.defs.length);
  const head = cv.text(2, 0, 'All settings', INK.ink, { bold: true, max: Math.max(1, w - 3) });
  const after = cv.text(head + 3, 0, count, INK.dim);
  if (st.filter) cv.text(after + 3, 0, 'Filter: ' + st.filter, INK.ink, { max: Math.max(1, w - after - 4) });

  const labelW = Math.max(10, Math.min(42, w - 18));
  const valueX = 4 + labelW + 2;
  const descX = valueX + 14;
  const descW = w - descX - 1;
  // under the list only what the line of the setting does not already say
  const said = d && (descW < 24 || strWidth(d.desc) > descW) ? d.desc + (d.note ? '. ' + d.note : '') : d?.note ?? '';
  const about = d && live && said ? wrapText(said, Math.max(10, Math.min(140, w - 4))).slice(0, h >= 30 ? 3 : 2) : [];
  const detail = d && live ? about.length + 1 : 0;
  const top = 1;
  const room = Math.max(1, h - top - detail);

  type Line = { head: string } | { d: SettingDef; i: number };
  const rows: Line[] = [];
  list.forEach((x, i) => {
    if (!i || groupKey(x.id) !== groupKey(list[i - 1].id)) rows.push({ head: groupName(x.id) });
    rows.push({ d: x, i });
  });
  const selRow = rows.findIndex((r) => 'i' in r && r.i === at);
  // the heading of the selected setting stays with it when it is the first of its group
  const win = windowed(rows.length, selRow, Math.min(st.off, selRow > 0 && 'head' in rows[selRow - 1] ? selRow - 1 : selRow), room);

  if (!list.length) cv.text(2, top, st.filter ? 'No setting matches "' + st.filter + '"' : 'Settings not read yet', INK.mut, { max: Math.max(1, w - 3) });
  let y = top;
  if (win.above) cv.text(2, y++, '↑ ' + win.above + ' above', INK.dim);
  for (const r of rows.slice(win.from, win.to)) {
    if ('head' in r) cv.text(2, y, r.head, INK.mut, { bold: true, max: Math.max(1, w - 3) });
    else {
      const sel = live && r.i === at;
      if (sel) { cv.fill(0, y, w, 1, INK.hi); cv.text(0, y, '▌', INK.ink); }
      cv.text(4, y, settingLabel(r.d), INK.ink, { bold: sel, max: labelW });
      cv.text(valueX, y, settingValue(current(m, r.d)), sel ? INK.ink : INK.mut, { max: Math.max(1, Math.min(12, w - valueX - 1)) });
      if (descW >= 24) cv.text(descX, y, r.d.desc, sel ? INK.mut : INK.dim, { max: descW });
      hits.push({ x: 0, y, w, h: 1, id: 's:' + r.d.id });
    }
    y++;
  }
  if (win.below) cv.text(2, y, '↓ ' + win.below + ' below', INK.dim);

  if (d && live) {
    const dy = h - detail;
    about.forEach((l, i) => cv.text(2, dy + i, l, INK.mut));
    const id = d.id.startsWith('pin:') ? 'project pin' : d.id;
    cv.text(2, h - 1, 'default ' + settingValue(d.def) + ' · r resets it · ' + id, INK.dim, { max: Math.max(1, w - 3) });
  }

  const does = !d ? '' : d.kind === 'int' || d.kind === 'number' ? 'type a value' : d.kind === 'bool' ? 'switch' : 'next choice';
  const leave: [string, string] = st.filter ? ['esc', 'clear filter'] : ['←', 'back'];
  const hints: Array<[string, string]> = d ? [['↑↓', 'move'], ['enter', does], ['r', 'reset'], ['/', 'filter'], leave] : [['/', 'filter'], leave];
  return { state: { at: d?.id ?? st.at, row: at, off: win.from, filter: st.filter }, hits, hints };
}

export interface SettingsStep { state: SettingsState; act?: Act | null; close?: boolean }

export function settingsKey(m: SettingsModel, st: SettingsState, k: Key): SettingsStep | null {
  const list = filtered(m.defs, st.filter);
  const at = selected(list, st);
  const d = list[at];
  const to = (n: number): SettingsStep => {
    const i = Math.max(0, Math.min(n, list.length - 1));
    return { state: { ...st, at: list[i]?.id ?? st.at, row: i } };
  };
  const activate = (): SettingsStep => ({ state: to(at).state, act: d ? settingAct(d, current(m, d)) : null });
  const back = (): SettingsStep => (st.filter ? { state: { ...st, filter: '', off: 0 } } : { state: st, close: true });
  switch (k.t) {
    case 'up': return to(at - 1);
    case 'down': return to(at + 1);
    case 'pgup': return to(at - 10);
    case 'pgdn': return to(at + 10);
    // only enter changes a value: → is how one goes into things, and pressing it once too often must not flip a setting
    case 'enter': return activate();
    case 'left': return { state: st, close: true };
    case 'esc': return back();
    case 'char':
      if (k.ch === 'r') return d ? { state: to(at).state, act: resetAct(d) } : null;
      if (k.ch === ',') return { state: st, close: true };
      // typed in the shell's prompt, which takes every character: digits, q and space are the shell's own keys out here
      if (k.ch === '/') return { state: st, act: { t: 'ask', label: 'Filter settings', value: st.filter, empty: true, then: (text) => ({ t: 'go', view: 'desk', open: 'settings:filter:' + text }) } };
      return null;
    default: return null;
  }
}

export function settingsClick(m: SettingsModel, st: SettingsState, id: string): SettingsStep | null {
  if (id === 'back') return { state: st, close: true };
  const list = filtered(m.defs, st.filter);
  const i = list.findIndex((d) => 's:' + d.id === id);
  if (i < 0) return null;
  const d = list[i];
  const state = { ...st, at: d.id, row: i };
  return i === selected(list, st) ? { state, act: settingAct(d, current(m, d)) } : { state };
}
