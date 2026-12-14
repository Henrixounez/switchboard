/**
 * The ACTIONS panel: the free space under the left list lists every action valid for the selection, with its key, grouped
 * (Go · Session · MR / CI · View), then the global keys. Its entries ARE the ? menu's (menuEntries, through boardAs on the Board):
 * the two can never diverge. A click on an entry runs it exactly as the menu's enter would; a global key as if it were pressed.
 */
import { boardAs } from './board-keys.ts';
import { menuEntries, reduceDash, type Cmd, type DashCtx, type Reduced, type UiState } from './keys.ts';
import { INSIGHTS_DEFAULT } from '../insights/types.ts';

export type PanelGroup = 'Go' | 'Session' | 'MR / CI' | 'View' | 'Keys';
/** value: "cmd:<Cmd>" (a menu entry), "key:<ch>" (a key as if pressed) or "tab". disabled: why it would refuse (shown dim). */
export interface PanelEntry { group: PanelGroup; key: string; label: string; value: string; disabled?: string; /** A few words for the boxed panel (the ? menu keeps the explanations). */ short: string }

/** The fewest free rows (borders included) for the boxed panel to show (else the footer alone says what the keys are). */
export const PANEL_MIN_ROWS = 6;
/** The boxed panel's tallest, borders included. */
export const PANEL_MAX_ROWS = 12;

const GROUP: Record<Cmd, Exclude<PanelGroup, 'Keys'>> = {
  focus: 'Go', jump: 'Go', resume: 'Go', 'resume-all': 'Go', dismiss: 'Session', 'show-dismissed': 'View', open: 'Go', 'copy-url': 'Go', log: 'Go', 'log:auto': 'Go',
  phase: 'Session', rename: 'Session', suggest: 'Session', pin: 'Session', archive: 'Session', 'link-mr': 'Session', 'unlink-mr': 'Session',
  'ci:brief': 'MR / CI', 'ci:comments': 'MR / CI', 'ci:classifier': 'MR / CI', 'ci:retry': 'MR / CI', 'ci:merge': 'MR / CI', 'retry-job': 'MR / CI',
  'snooze:time': 'MR / CI', 'snooze:change': 'MR / CI', 'write:draft': 'MR / CI', 'write:reviewer': 'MR / CI', 'write:label-add': 'MR / CI',
  'write:label-remove': 'MR / CI', 'write:resolve': 'MR / CI', 'pin-project': 'MR / CI',
  'job-grid': 'View', train: 'Go', 'insights:go': 'View', 'insights:view': 'View', 'insights:period': 'View', 'insights:mode': 'View', 'copy-recap': 'Go', 'show-archived': 'View', group: 'View', quiet: 'View', settings: 'View', inbox: 'View', update: 'View', caffeinate: 'View', tidy: 'View', services: 'Session', teardown: 'Session', slackstatus: 'View',
};
const ORDER: Array<Exclude<PanelGroup, 'Keys'>> = ['Go', 'Session', 'MR / CI', 'View'];
const OFF = /\s*\(gitlab\.writeActions off\)\s*$/;

/** Every entry of the panel for this selection: the ? menu's entries grouped, then the global keys. */
export function panelEntries(ui: UiState, ctx: DashCtx): PanelEntry[] {
  const menu = menuEntries(ui.tab === 'board' ? boardAs(ui, ctx) : ui, ctx);
  const out: PanelEntry[] = [];
  for (const g of ORDER) {
    for (const e of menu) {
      if (GROUP[e.cmd] !== g) continue;
      const off = OFF.test(e.label);
      const label = e.label.replace(OFF, '');
      out.push({ group: g, key: e.key ?? '', label, short: shortLabel(e.cmd, label), value: 'cmd:' + e.cmd, ...(off ? { disabled: 'writeActions off' } : {}) });
    }
  }
  if (ui.tab === 'day') {
    out.push({ group: 'Keys', key: '+/−', label: 'zoom the timeline in (day → 4h → 1h); − zooms out', short: 'zoom', value: 'key:+' });
    out.push({ group: 'Keys', key: '←→', label: 'move a zoomed window', short: 'move', value: 'key:h' });
    out.push({ group: 'Keys', key: '↑↓', label: 'scroll the Day tab (timeline, then the recap)', short: 'scroll', value: 'key:j' });
  }
  if (ui.tab === 'insights') out.push({ group: 'Keys', key: '↑↓', label: (ui.insights ?? INSIGHTS_DEFAULT).view === 'swimlane' ? 'pick a session' : (ui.insights ?? INSIGHTS_DEFAULT).view === 'burn' ? 'pick a 5h window' : 'scroll the page', short: ['swimlane', 'burn'].includes((ui.insights ?? INSIGHTS_DEFAULT).view) ? 'pick' : 'scroll', value: 'key:j' });
  out.push({ group: 'Keys', key: 'T', label: ui.tab === 'day' ? 'back to the tab you came from' : 'the Day tab: timeline of today + end-of-day recap', short: ui.tab === 'day' ? 'back' : 'day', value: 'key:T' });
  out.push({ group: 'Keys', key: 'space', label: 'next thing that needs you', short: 'next', value: 'key: ' });
  out.push({ group: 'Keys', key: 'tab', label: 'switch tab (shift+tab: back)', short: 'switch', value: 'tab' });
  out.push({ group: 'Keys', key: '?', label: 'all actions & keys (type to filter)', short: 'all', value: 'key:?' });
  return out;
}

/** A few words for a menu entry: no parenthetical, no "+ go to …" tail (the ? menu keeps them). */
export function shortLabel(cmd: Cmd, label: string): string {
  const bang = label.match(/![0-9]+/)?.[0] ?? '';
  switch (cmd) {
    case 'focus': return / in the list/.test(label) ? 'go to its MR in the list' : /^open/.test(label) ? 'open in browser' : /agent/.test(label) ? 'go to its agent' : 'go to its tab';
    case 'jump': return /session/.test(label) ? 'jump to its session' : 'jump to ' + (/pick one/.test(label) ? 'an MR' : bang || 'its MR');
    case 'phase': return 'set phase';
    case 'rename': return 'rename';
    case 'suggest': return 'suggest name (haiku)';
    case 'ci:brief': return 'copy failure brief';
    case 'ci:comments': return 'copy review comments';
    case 'ci:classifier': return 'copy ci-failures cmd';
    case 'ci:merge': return 'copy merge cmd';
    case 'ci:retry': return 'copy retry cmd';
    case 'snooze:change': return 'snooze till it changes';
    case 'open': return 'open in browser';
    case 'copy-url': return 'copy url';
    case 'log': return /close/.test(label) ? 'close log pane' : /give/.test(label) ? 'log pane keys' : 'view job log';
    case 'log:auto': return 'auto-log ' + (/off, turn on/.test(label) ? 'on' : 'off');
    case 'write:reviewer': return 'add reviewer';
    case 'write:resolve': return 'resolve thread';
    case 'retry-job': return 'retry ' + (label.match(/^retry (\S+)/)?.[1] ?? 'job');
    case 'pin-project': return 'pin project';
    case 'train': return 'open its merge train';
    case 'job-grid': return /close/.test(label) ? 'close job grid' : 'job history grid';
    case 'settings': return 'settings';
    case 'update': return /^reload/.test(label) ? 'reload (updated)' : 'update' + (label.match(/\((\d+) commit/)?.[1] ? ' (' + label.match(/\((\d+) commit/)![1] + ')' : '');
    case 'caffeinate': return 'keep awake';
    case 'tidy': return 'close idle tabs';
    case 'services': return 'services';
    case 'slackstatus': return 'slack status';
    case 'teardown': return 'tear down';
    case 'insights:view': return 'next view';
    case 'insights:period': return 'period 7 · 14 · 30';
    case 'insights:mode': return 'working ↔ waiting';
    case 'insights:go': return /back/.test(label) ? 'back' : 'insights tab';
    case 'copy-recap': return 'copy recap (markdown)';
    case 'resume': return 'reopen (claude --resume)';
    case 'resume-all': return 'reopen all unfinished' + (label.match(/\(\d+\)/)?.[0] ? ' ' + label.match(/\(\d+\)/)![0] : '');
    case 'dismiss': return /undismiss/.test(label) ? 'undismiss' : 'dismiss';
    case 'show-dismissed': return /hide/.test(label) ? 'hide dismissed' : 'show dismissed';
    default: return label.replace(/\s*\(.*$/, '').replace(/\s*\+ go to .*$/, '').replace(/…$/, '');
  }
}

/** A click on a panel entry: a menu entry runs as the menu's enter runs it (same command, same refusals); a key as if pressed. */
export function runPanelEntry(ui: UiState, value: string, ctx: DashCtx, now: number): Reduced {
  if (value.startsWith('cmd:')) return reduceDash({ ...ui, menu: { q: '', cmd: value.slice(4) as Cmd } }, { t: 'enter' }, ctx, now);
  if (value === 'tab') return reduceDash(ui, { t: 'tab' }, ctx, now);
  return reduceDash(ui, { t: 'char', ch: value.slice(4) }, ctx, now);
}
