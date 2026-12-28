import type { Key as PickerKey } from '../picker.ts';
import { DEFAULT_PHASES, type PhaseId } from '../config.ts';
import type { WriteKind } from '../gitlab/write.ts';
import { WRITES_OFF } from '../gitlab/write.ts';
import type { CiKey } from '../gitlab/actions.ts';
import { glLabel, type GlTarget } from './gltarget.ts';
import { renamePrefill } from '../rename.ts';
import { findSetting, fmtSetting, nextValue, parseSetting, pinId, SETTINGS, type SettingDef } from './config-edit.ts';
import { landOn, landOnGl, nextInQueue, type AttentionEntry, type Tab } from './cockpit.ts';
import type { TreeCtx } from './gltab.ts';
import { gridMove } from './glgraph.ts';
import { reduceLog, takeKeys, type LogKey, type LogPane } from './logpane.ts';
import { RELEASE_PREFIX, RESUME_PREFIX, type DashRow } from './view.ts';
import type { ResumeEntry } from '../history/resume.ts';
import { RESUME_FOLD } from './resume-view.ts';
import { canReply, channelRequest } from './channel.ts';
import { boardItemKeys, boardKeys, goTab, nextTab, prevTab } from './board-keys.ts';
import { INSIGHTS_DEFAULT, type InsightsUi } from '../insights/types.ts';
import { insightsKey } from './insights-keys.ts';
import type { BoardView } from './board.ts';
import type { Zoom } from './timeline.ts';
import { retryKey } from './retry-key.ts';
import type { RetryTarget } from '../gitlab/retry.ts';
import type { InboxEntry } from '../notify/inbox.ts';
import { openUpdate, updateKey } from './update-keys.ts';
import type { UpdateView } from './update-pane.ts';
import { caffeinateKey, openCaffeinate } from './caffeinate-keys.ts';
import type { CaffView } from './caffeinate-pane.ts';
import { openServices, servicesKey } from './services-keys.ts';
import { openStatus, statusKey } from './status-keys.ts';
import type { SlackView, StatusUi } from './status-pane.ts';
import { STATUS_DURATIONS } from '../slack/actions.ts';
import { STATUS_MAX } from '../slack/packs.ts';
import type { ServicesView } from './services-pane.ts';

/** A mouse report (SGR 1006): 0-based cell, `press` is the left button, `other` is any other button, motion or a modified click. */
export interface MouseKey { t: 'mouse'; kind: 'press' | 'release' | 'wheel-up' | 'wheel-down' | 'other'; x: number; y: number }

/** The dashboard's keys: the picker's, plus ← → tab, a lone Esc told apart from Ctrl-C (cancel), and the mouse. */
export type Key = PickerKey | { t: 'left' } | { t: 'right' } | { t: 'tab' } | { t: 'btab' } | { t: 'esc' } | { t: 'pgup' } | { t: 'pgdn' } | { t: 'wordback' } | { t: 'home' } | { t: 'end' } | { t: 'wordleft' } | { t: 'wordright' } | { t: 'find' } | MouseKey;

/** One SGR mouse report "ESC [ < b ; x ; y M|m" (1-based x, y; m is the release). */
const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;

/** A mouse report to a key: `b` is the button code, `x`/`y` are 0-based, `up` is a release (SGR "m"). */
function mouseKey(b: number, x: number, y: number, up: boolean): MouseKey {
  const at = { x, y };
  if (b & 64) return { t: 'mouse', kind: (b & 3) === 0 ? 'wheel-up' : (b & 3) === 1 ? 'wheel-down' : 'other', ...at };
  if (b & 32 || b & 28 || (b & 3) !== 0) return { t: 'mouse', kind: 'other', ...at };
  return { t: 'mouse', kind: up ? 'release' : 'press', ...at };
}

/** Legacy X10 report "ESC [ M b x y": three bytes, each offset by 32. Null when a byte was mangled by the utf8 decoding (above 127). */
function x10Key(s: string): MouseKey | null {
  const [b, x, y] = [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2)];
  if (![b, x, y].every((n) => n >= 32 && n < 128)) return null;
  const cb = b - 32;
  if ((cb & 67) === 3) return { t: 'mouse', kind: 'release', x: x - 33, y: y - 33 }; // button code 3: some button was let go
  return mouseKey(cb, x - 33, y - 33, false);
}

/**
 * A chunk can end inside an escape sequence (a mouse report, `ESC [`, a lone ESC, an X10 report "ESC [ M" + up to 2 bytes): hold that
 * tail back and prepend it to the next chunk, or its digits would be typed. A held lone ESC is the Esc key when nothing follows:
 * the runner flushes it after ESC_FLUSH_MS.
 */
export const ESC_FLUSH_MS = 50;
export function splitPartialMouse(chunk: string): { whole: string; rest: string } {
  const m = /\x1b(?:\[(?:<[0-9;]*|M[\s\S]{0,2})?)?$/.exec(chunk);
  return m ? { whole: chunk.slice(0, m.index), rest: m[0] } : { whole: chunk, rest: '' };
}

/** Split one raw stdin chunk into keys. Esc alone is 'esc'; Ctrl-C / Ctrl-D are 'cancel' (quit). Mouse reports never become 'char'. */
export function parseKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  const arrow: Record<string, Key> = { A: { t: 'up' }, B: { t: 'down' }, C: { t: 'right' }, D: { t: 'left' }, Z: { t: 'btab' } };
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (ch === '\x1b') {
      const n = chunk[i + 1];
      if (n === '[' && chunk[i + 2] === '<') {
        const m = SGR_MOUSE.exec(chunk.slice(i, i + 40));
        if (m) { keys.push(mouseKey(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1, m[4] === 'm')); i += m[0].length - 1; continue; }
      }
      if (n === '[' && chunk[i + 2] === 'M') {
        const k = x10Key(chunk.slice(i + 3, i + 6));
        if (k) keys.push(k);
        i += Math.min(5, chunk.length - 1 - i); // ESC [ M and the three bytes after it, decoded or not
        continue;
      }
      if ((n === '[' || n === 'O') && arrow[chunk[i + 2] ?? '']) { keys.push(arrow[chunk[i + 2]]); i += 2; continue; }
      // Page Up / Page Down: ESC [ 5 ~ and ESC [ 6 ~ (the log pane scrolls by a page)
      if (n === '[' && (chunk[i + 2] === '5' || chunk[i + 2] === '6') && chunk[i + 3] === '~') { keys.push({ t: chunk[i + 2] === '5' ? 'pgup' : 'pgdn' }); i += 3; continue; }
      // Option+Backspace (ESC DEL in Terminal.app / iTerm2): delete a word, never the Esc key that closes the input
      if (n === '\x7f' || n === '\b') { keys.push({ t: 'wordback' }); i += 1; continue; }
      // Option+← / → (ESC b / ESC f, or the modified arrows): a word at a time in a text prompt
      if (n === 'b' || n === 'f') { keys.push({ t: n === 'b' ? 'wordleft' : 'wordright' }); i += 1; continue; }
      const mod = /^\x1b\[1;[35]([CD])/.exec(chunk.slice(i, i + 6));
      if (mod) { keys.push({ t: mod[1] === 'D' ? 'wordleft' : 'wordright' }); i += mod[0].length - 1; continue; }
      if (n === '[') { i += 2; while (i < chunk.length && !/[A-Za-z~]/.test(chunk[i])) i++; continue; }
      keys.push({ t: 'esc' });
    } else if (ch === '\t') keys.push({ t: 'tab' });
    else if (ch === '\r' || ch === '\n') keys.push({ t: 'enter' });
    else if (ch === '\x03' || ch === '\x04') keys.push({ t: 'cancel' });
    else if (ch === '\x7f' || ch === '\b') keys.push({ t: 'backspace' });
    else if (ch === '\x15') keys.push({ t: 'clear' });
    else if (ch === '\x17') keys.push({ t: 'wordback' });
    else if (ch === '\x0b') keys.push({ t: 'find' });
    else if (ch === '\x01') keys.push({ t: 'home' });
    else if (ch === '\x05') keys.push({ t: 'end' });
    else if (ch >= ' ') keys.push({ t: 'char', ch });
  }
  return keys;
}

export interface UiState {
  tab: Tab;
  /** 'detail' after → : the detail pane is focused (full width under 100 columns). */
  focus: 'list' | 'detail';
  /** Agents tab cursor: a session id, "fold:IDLE" / "fold:TO RESUME" on a collapsed group, "res:<id>" on a TO RESUME row. */
  selectedId: string | null;
  /** GitLab tab cursor: the line's key. */
  glSel: string | null;
  group: 'state' | 'project';
  showArchived: boolean;
  /** The IDLE group is unfolded (it folds when it has more than IDLE_FOLD_OVER rows). */
  idleOpen: boolean;
  /** The TO RESUME group: true expanded, false folded to one line (→ / enter / ←); unset: folded only when the live list needs the room. */
  resumeOpen?: boolean;
  /** The TO RESUME group also lists dismissed sessions (? menu), so x can bring one back. */
  showDismissed?: boolean;
  /** Rows the list has on screen (set by the runner from the terminal size): the TO RESUME group's auto-fold measures against it. */
  listRoom?: number;
  /** "/" filter: editing while typing; enter keeps it, esc clears it. */
  filter: { q: string; editing: boolean } | null;
  /** The "actions & keys" menu (?): its filter text and the highlighted entry, by command (an index would slide when entries come and go). */
  menu: { q: string; cmd: Cmd | null } | null;
  digitBuf: string;
  digitAt: number;
  flash: string | null;
  /** Mirror of config gitlab.writeActions, set by the runner before each key: the reducer never opens a write prompt when false. */
  writeActions: boolean;
  /** An open one-line input (reviewer, label, thread number): while set, every key types into it. */
  prompt: Prompt | null;
  /** The phase picker (e): the session it sets, its filter text and the highlighted entry (a PhaseChoice arg). */
  picker: PhasePicker | null;
  /** The picker's entries, from the configured phase emoji; set by the runner before each key. */
  phases: PhaseChoice[];
  /** Epoch ms of the last key: the list's order stays frozen FREEZE_MS after it. */
  lastKeyAt: number;
  /** Unseen dot baseline: session id to the row signature the user last landed on (or first saw). */
  known: Record<string, string>;
  /** First list row on screen: sticky, it moves only when the selection leaves the viewport (set by the runner from the last frame). */
  listOff: number;
  /** GitLab tab: the open groups ("grp:reviews") and expanded shards ("<mr key> shard:<base>"). */
  glOpen?: string[];
  /** GitLab tab: the job-tree cursor of the selected MR (a tree line key); null = where the tree opens (the failing job). */
  glTree?: string | null;
  /** The GitLab detail was last drawn as stage columns (set by the runner from the frame, like listOff): ←→ then move between columns. */
  glGraph?: boolean;
  /** The job-log pane (v), open under the GitLab detail; its focus decides whether keys scroll the log or move the job cursor. */
  glLog?: LogPane | null;
  /** V switched the auto-show of the log pane off for this session (undefined / false: the pane opens by itself when the cursor rests on a job). */
  glAutoOff?: boolean;
  /** H: the job history grid (jobgrid.ts) of this project's default-branch line is shown in the GitLab detail. */
  glGrid?: string | null;
  /** The job key whose pane the user closed (esc, ←, h, v): auto-show leaves it shut until the cursor moves to another job. */
  glLogDismissed?: string | null;
  /** The settings screen (,): the highlighted setting. It replaces the list and the detail until esc. */
  settings?: { at: string } | null;
  /** The effective value of every curated setting, set by the runner before each key and each draw (the reducer cycles from it). */
  settingValues?: Record<string, unknown>;
  /** A yes / no question on the footer line: y runs its action, any other key drops it. */
  confirm?: { text: string; action: NonNullable<Action> } | null;
  /** The settings screen's list (curated keys, then one pin per known project), set by the runner; SETTINGS when unset. */
  settingDefs?: SettingDef[];
  /** m on a session that owns several open MRs: pick one (GitLab line keys "mr:…", most urgent first). */
  mrPick?: { id: string; keys: string[]; at: string } | null;
  /** Board tab cursor: the row's key ("b:<session id>", "b:mr:<key>", "b:todo:<id>", "b:rel:<project>"); unset = the first row. */
  boardSel?: string | null;
  /** The Day tab's timeline zoom and, zoomed in, the window's end (null = now). Kept while the user is on another tab. */
  timeline?: { zoom: Zoom; endAt: number | null } | null;
  /** The tab T (or esc) on the Day tab goes back to: the one T was pressed on. */
  dayFrom?: Tab | null;
  /** The Insights tab (I): its sub-view, period, heatmap mode and swimlane pick. Kept while the user is on another tab. */
  insights?: InsightsUi | null;
  /** The tab I (or esc) on the Insights tab goes back to. */
  insightsFrom?: Tab | null;
  /** The one-line banner on top after a notification (set by the runner from the inbox): enter goes there, esc dismisses. */
  toast?: Toast | null;
  /** The inbox (N): every notification, newest first; the cursor is an entry id (null = the first). */
  inbox?: { at: string | null } | null;
  /** The update overlay (U): the first incoming commit subject on screen. */
  update?: { at: number } | null;
  /** The keep-awake overlay (K): the row under the cursor (keep awake, keep awake + screen, stop) and the chosen duration (an index of CAFF_DURATIONS). */
  caffeinate?: { at: number; dur: number } | null;
  /** The services page (S): the service under the cursor and the checkout root it was opened for. */
  services?: { at: number; root: string } | null;
  /** The Slack status page (Y): the suggestion under the cursor, the pack, the duration and the roll (see StatusUi). */
  status?: StatusUi | null;
}

/** A notification shown as the dashboard's top line until `until`. */
export interface Toast { id: string; kind: string; title: string; body: string; session?: string; url?: string; until: number }

/** `id` of a 'setting' prompt is the setting's id. */
export interface Prompt {
  kind: Exclude<WriteKind, 'draft'> | 'rename' | 'setting' | 'reply' | 'link' | 'unlink' | 'status' | 'slacktoken'; id: string; label: string; buf: string;
  /** The rename prompt is waiting for Haiku's suggestion (buf is empty meanwhile; typing, esc or the answer ends the wait). */
  busy?: boolean;
  /** Where the cursor sits in buf (UTF-16 units); absent = at the end. ← → Option+← → Ctrl-A Ctrl-E move it, typing inserts there. */
  cur?: number;
}

export interface PhaseChoice {
  /** What `sb phase` is given: a phase name or "auto". */
  arg: string;
  /** The phase id it resolves to ("pipeline-red" for red); "auto" for the last entry. */
  id: string;
  emoji: string;
  label: string;
}
export interface PhasePicker { id: string; q: string; at: string | null }

const PHASE_ORDER: Array<[string, PhaseId]> = [['exploring', 'exploring'], ['building', 'building'], ['harden', 'harden'], ['accept', 'accept'], ['shipping', 'shipping'], ['red', 'pipeline-red'], ['conflicts', 'conflicts'], ['merged', 'merged'], ['parked', 'parked']];

/** The picker's entries: the phases in lifecycle order with their configured emoji, then "auto" (give control back). */
export function phaseChoices(emoji: Record<PhaseId, string> = DEFAULT_PHASES.emoji): PhaseChoice[] {
  return [...PHASE_ORDER.map(([arg, id]) => ({ arg, id: id as string, emoji: emoji[id], label: arg })), { arg: 'auto', id: 'auto', emoji: '↺', label: 'auto  (the detected phase again)' }];
}

export function filterPhases(list: PhaseChoice[], q: string): PhaseChoice[] {
  const t = q.trim().toLowerCase();
  return t ? list.filter((p) => p.label.toLowerCase().includes(t) || p.id.includes(t)) : list;
}

export type Action =
  /** Retry one failed job (r, then y on the confirm line): the only job write; retry.ts re-reads the job and checks the guards again. */
  | { t: 'retry-job'; target: RetryTarget }
  | { t: 'focus'; id: string }
  | { t: 'pin'; id: string }
  | { t: 'archive'; id: string }
  | { t: 'quiet' }
  | { t: 'quit' }
  | { t: 'ci'; id: string; kind: CiKey }
  | { t: 'snooze'; id: string; mode: 'time' | 'change' }
  | { t: 'link'; id: string; kind: 'open' | 'copy-url' }
  | { t: 'gl-link'; kind: 'open' | 'copy-url'; url: string; label: string }
  /** Put a text on the clipboard (a lane gate's play command): nothing runs it. */
  | { t: 'copy'; text: string; label: string }
  | { t: 'write'; id: string; kind: WriteKind; arg: string | null }
  | { t: 'phase'; id: string; arg: string }
  | { t: 'rename'; id: string; name: string }
  /** Tab in the rename prompt, or "suggest a name (haiku)" in the menu: one Haiku call for this session's name, answered later through applySuggestion. */
  | { t: 'suggest-name'; id: string }
  /** Answer the permission request the Wants block showed (its id: the channel refuses it if another one waits now). */
  | { t: 'channel-verdict'; id: string; requestId: string; behavior: 'allow' | 'deny'; tool: string }
  /** A one-line message into the session through its channel. */
  | { t: 'channel-say'; id: string; text: string }
  /** Write one curated setting to config.json (`reset`: remove the key, back to the default). */
  | { t: 'setting'; id: string; value: unknown; reset?: boolean }
  /** Link (or, off, unlink) an MR to a session by "!iid" / "group/project!iid": a manual ledger record, which wins over everything. */
  | { t: 'mr-link'; id: string; text: string; off: boolean }
  /** Reopen sessions left unfinished (R on a TO RESUME row, or "reopen all" after its y/N line): claude --resume <id> in a new Terminal tab each. */
  | { t: 'resume'; ids: string[] }
  /** Dismiss (on) a TO RESUME row, or bring it back (prefs.json). */
  | { t: 'dismiss'; id: string; on: boolean }
  /** y on the Day tab: the end-of-day recap as stand-up markdown, on the clipboard. */
  | { t: 'copy-recap' }
  /** A notification (toast or inbox entry): mark it read, then focus its session or open its page. */
  | { t: 'inbox-open'; id: string; session: string | null; url: string | null }
  /** a in the inbox: every entry read. */
  | { t: 'inbox-read-all' }
  /** The update overlay: check origin/main now, apply an update (y / U again), reload the dashboard on the replaced code. */
  | { t: 'update-check' }
  | { t: 'update-apply' }
  | { t: 'update-reload' }
  /** The keep-awake overlay: start caffeinate (-ims, or -dims with the display) for `seconds` (null = until stopped), or stop it. */
  | { t: 'caffeinate'; op: 'start'; display: boolean; seconds: number | null }
  | { t: 'caffeinate'; op: 'stop' }
  /** The menu's "close idle tabs": look for the tabs that run nothing but a shell (the runner then asks y/N), and close the ones the confirm line names. */
  /** The services page: start / stop / restart one service of the checkout at `root`, or all of them. */
  | { t: 'service'; op: 'start' | 'stop' | 'restart' | 'start-all' | 'stop-all'; root: string; name?: string }
  /** The menu's "tear down": plan what the session leaves behind (the runner then asks y/N), run the plan the confirm line named. */
  | { t: 'teardown-plan'; id: string }
  | { t: 'teardown-run'; id: string }
  | { t: 'tidy-scan' }
  /** The Slack status page: set a suggestion (until = ms epoch, null = no expiry), set the words typed at the prompt (the runner turns `dur`, an index of STATUS_DURATIONS, into the end), clear it, or remember the suggestion roll. */
  | { t: 'slack'; op: 'set'; code: string; text: string; until: number | null }
  | { t: 'slack'; op: 'say'; code: string; text: string; dur: number }
  | { t: 'slack'; op: 'clear' }
  | { t: 'slack'; op: 'roll'; roll: number }
  /** Setup from the page: look for a stored token, check the connection, store the token typed at the masked prompt (checked first; never shown, never logged). */
  /** f on the page: one Haiku call for new lines in the current pack's voice (they land in the "fresh" pack). */
  | { t: 'slack'; op: 'fresh'; pack: string }
  | { t: 'slack'; op: 'check' }
  | { t: 'slack'; op: 'verify' }
  | { t: 'slack'; op: 'token'; token: string }
  | { t: 'tidy-close'; ttys: string[] }
  | null;

export const DIGIT_WAIT_MS = 700;

/** Everything a key needs from the frame: the Agents list, the GitLab lines and the attention queue. */
export interface DashCtx {
  /** Session rows the cursor can stand on, in display order. */
  order: DashRow[];
  /** Ids the cursor can stand on in the Agents tab (rows and folds), in display order. */
  nav: string[];
  /** Every visible session row (filter and fold ignored): digits and space reach them. */
  visible: DashRow[];
  /** The GitLab tab's selectable lines. */
  gl: GlTarget[];
  queue: AttentionEntry[];
  /** The IDLE group would fold (state grouping, more than IDLE_FOLD_OVER idle rows, no filter). */
  idleFoldable?: boolean;
  /** The selected GitLab MR's job tree (its selectable lines), when the cursor is on an MR row. */
  tree?: TreeCtx | null;
  /** The open log pane's lines and how many rows it showed (set by the runner from the last draw). */
  log?: { lines: string[]; view: number } | null;
  /** The Board tab's rows and release lines (board.ts), built with the frame. */
  board?: BoardView | null;
  /** The TO RESUME rows as shown (filter and "show dismissed" applied). */
  resume?: ResumeEntry[];
  /** Every unfinished session not dismissed (filter ignored): what "reopen all" reopens. */
  resumePending?: ResumeEntry[];
  /** The inbox, newest first (the runner reads inbox.jsonl on each refresh). */
  inbox?: InboxEntry[];
  /** The update check as the runner reads it (update.json, the version stamp): the header chip and the U overlay. */
  update?: UpdateView;
  /** The keep-awake run (caffeinate.json): the header chip and the K overlay. */
  caffeinate?: CaffView;
  /** The services of the checkout the S page was opened for (read by the runner while it is open). */
  services?: ServicesView;
  /** The Slack status page's data (slack.json), re-read every refresh. */
  slack?: SlackView;
  /** Insights, lead time: what enter / o and r open for each pickable row, as drawn. */
  insightsLinks?: Array<{ mr: { url: string; label: string } | null; release: { url: string; label: string } | null }>;
}

/** One command, reached by a key or a menu entry. */
export type Cmd =
  | 'focus' | 'phase' | 'rename' | 'suggest' | 'pin' | 'archive' | 'show-archived' | 'group' | 'quiet' | 'settings'
  | 'ci:brief' | 'ci:comments' | 'ci:classifier' | 'ci:retry' | 'ci:merge'
  | 'snooze:time' | 'snooze:change' | 'open' | 'copy-url'
  | 'write:draft' | 'write:reviewer' | 'write:label-add' | 'write:label-remove' | 'write:resolve'
  | 'log' | 'log:auto'
  | 'jump' | 'pin-project' | 'link-mr' | 'unlink-mr' | 'retry-job' | 'job-grid' | 'train'
  | 'resume' | 'resume-all' | 'dismiss' | 'show-dismissed' | 'copy-recap' | 'inbox' | 'update' | 'caffeinate' | 'tidy' | 'services' | 'teardown' | 'slackstatus'
  | 'insights:go' | 'insights:view' | 'insights:period' | 'insights:mode';

/** Direct item keys. The rest of the actions live in the ? menu only. */
const DIRECT: Record<string, Cmd> = {
  s: 'ci:brief', C: 'ci:comments', c: 'ci:classifier', M: 'ci:merge', m: 'jump', P: 'pin-project',
  z: 'snooze:time', Z: 'snooze:change', o: 'open', y: 'copy-url',
  p: 'pin', g: 'group', R: 'write:reviewer', t: 'write:resolve', w: 'train', e: 'phase', n: 'rename', v: 'log', V: 'log:auto', N: 'inbox', U: 'update', K: 'caffeinate', S: 'services', Y: 'slackstatus',
};
/** Keys of the old footer whose action moved to the menu (a, d, r are kept free for allow / deny / reply). */
const MOVED: Record<string, string> = { a: 'archive', A: 'show archived', d: 'draft', r: 'retry command', L: 'remove label' };

/** Commands that act on a merge request: on the GitLab tab's MR rows they act on the MR itself (id "mr:<key>"). */
const MR_CMDS = new Set<Cmd>(['ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge', 'snooze:time', 'snooze:change', 'write:draft', 'write:reviewer', 'write:label-add', 'write:label-remove', 'write:resolve']);

/** Commands that act on a session or its merge request: a GitLab line refuses them. */
const SESSION_ONLY = new Set<Cmd>(['resume', 'dismiss', 'phase', 'rename', 'suggest', 'pin', 'archive', 'link-mr', 'unlink-mr', 'ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge', 'snooze:time', 'snooze:change', 'write:draft', 'write:reviewer', 'write:label-add', 'write:label-remove', 'write:resolve']);

const PROMPTS: Record<string, { kind: Prompt['kind']; label: string }> = {
  'write:reviewer': { kind: 'reviewer', label: 'reviewer @' },
  'write:label-add': { kind: 'label-add', label: 'label +' },
  'write:label-remove': { kind: 'label-remove', label: 'label -' },
  'write:resolve': { kind: 'resolve', label: 'thread # (1)' },
};

export function initialUi(group: 'state' | 'project' = 'state'): UiState {
  return { tab: 'agents', focus: 'list', selectedId: null, glSel: null, glOpen: [], glTree: null, group, showArchived: false, idleOpen: false, filter: null, menu: null, digitBuf: '', digitAt: 0, flash: null, writeActions: false, prompt: null, picker: null, phases: phaseChoices(), lastKeyAt: 0, known: {}, listOff: 0 };
}

/** Old callers pass the row list alone: it is then the whole Agents tab. */
export function toCtx(c: DashCtx | DashRow[], gl: GlTarget[] = []): DashCtx {
  return Array.isArray(c) ? { order: c, nav: c.map((r) => r.s.id), visible: c, gl, queue: [] } : c;
}

/**
 * Keep a selection that exists; when it vanished (archived, ended, filtered) stay at the same position (`lastIndex` in the
 * Agents nav, `lastGlIndex` in the GitLab lines). The cursor follows identity: a re-sort moves the line, not the cursor.
 */
export function ensureSelection(ui: UiState, order: DashRow[], lastIndex: number, gl: GlTarget[] = [], lastGlIndex = 0, nav?: string[]): UiState {
  let u = ui;
  const ids = nav ?? order.map((r) => r.s.id);
  if (u.glSel !== null ? !gl.some((t) => t.key === u.glSel) : gl.length > 0) {
    const want = gl.length ? gl[Math.max(0, Math.min(lastGlIndex, gl.length - 1))].key : null;
    if (want !== u.glSel) u = { ...u, glSel: want };
  }
  if (ids.length === 0) return u.selectedId === null ? u : { ...u, selectedId: null };
  if (u.selectedId && ids.includes(u.selectedId)) return u;
  return { ...u, selectedId: ids[Math.max(0, Math.min(lastIndex, ids.length - 1))] };
}

export interface Reduced { ui: UiState; action: Action }

/** The item keys the footer offers for the selection (at most 3, only those that would do something). */
export function itemKeys(ui: UiState, ctx: DashCtx): Array<{ key: string; label: string }> {
  if (ui.tab === 'board' || ui.tab === 'day' || ui.tab === 'insights') return boardItemKeys(ui, ctx);
  if (ui.tab === 'gitlab') {
    const t = ctx.gl.find((x) => x.key === ui.glSel);
    if (ui.glLog?.focus) return [{ key: 'f', label: ui.glLog.follow ? 'unfollow' : 'follow' }, { key: '/', label: 'search' }, { key: '←', label: 'close' }];
    if (ui.focus === 'detail' && ctx.tree?.lane) {
      const cur = treeCursor(ui, ctx) ?? '';
      if (ctx.tree.copies?.[cur]) return [{ key: 'o', label: 'open job' }, { key: 'y', label: 'copy play command' }];
      const keys: Array<{ key: string; label: string }> = [];
      if (ctx.tree.retry?.[cur]) keys.push({ key: 'r', label: 'retry' });
      if (ctx.tree.jobs?.[cur]) keys.push({ key: 'v', label: 'log' });
      if (ctx.tree.agents?.[cur]) keys.push({ key: 'm', label: agentLabel(ctx, ctx.tree.agents[cur]) });
      if (ctx.tree.goto?.[cur]) keys.push({ key: 'enter', label: 'MR in the list' });
      if (ctx.tree.urls[cur]) keys.push({ key: 'o', label: 'open' });
      return keys.slice(0, 3);
    }
    if (t?.mr && ui.focus === 'detail') return [...(t.mr.red ? [{ key: 's', label: t.mr.agentId ? 'brief → agent' : 'copy brief' }] : []), ...(ctx.tree?.retry?.[treeCursor(ui, ctx) ?? ''] ? [{ key: 'r', label: 'retry' }] : []), { key: 'v', label: ui.glLog ? 'log keys' : 'log' }, { key: 'o', label: ctx.tree?.jobs?.[treeCursor(ui, ctx) ?? ''] ? 'open job' : 'open' }].slice(0, 3);
    if (t?.mr) return [...(t.mr.red ? [{ key: 's', label: t.mr.agentId ? 'brief → agent' : 'copy brief' }] : []), ...(t.mr.agentId ? [{ key: 'm', label: agentLabel(ctx, t.mr.agentId) }] : []), { key: 'y', label: 'copy url' }, { key: 'o', label: 'open' }].slice(0, 3);
    if (t?.group) return [{ key: '→', label: 'open' }];
    if (t?.ref.kind === 'train') return [{ key: '→', label: 'browse the cars' }, ...(t.url ? [{ key: 'o', label: 'open' }] : [])];
    return t?.url ? [{ key: 'o', label: 'open' }, { key: 'y', label: 'copy url' }] : [];
  }
  if (ui.selectedId?.startsWith(RELEASE_PREFIX)) return [{ key: 'm', label: 'release lane' }];
  if (ui.selectedId === RESUME_FOLD) return [{ key: '→', label: 'expand' }];
  const res = resumeSel(ui, ctx);
  if (res) return [{ key: 'R', label: 'reopen' }, { key: 'n', label: 'rename' }, { key: 'x', label: res.dismissed ? 'undismiss' : 'dismiss' }, ...(ui.focus === 'detail' ? [] : [{ key: '→', label: 'detail' }])];
  const r = ctx.order.find((x) => x.s.id === ui.selectedId);
  // the focused Wants block of a session with a channel: its confirm keys, and nothing else
  if (ui.focus === 'detail' && canReply(r)) return channelRequest(r) ? [{ key: 'a', label: 'allow' }, { key: 'd', label: 'deny' }, { key: 'r', label: 'reply' }] : [{ key: 'r', label: 'reply' }];
  const links = r?.links ?? [];
  if (!r?.ci && !links.length) return [];
  const out: Array<{ key: string; label: string }> = [];
  if (r!.ci?.view.red) out.push({ key: 's', label: 'brief' });
  if (links.length) out.push({ key: 'm', label: links.length > 1 ? links.length + ' MRs' : 'MR !' + links[0].iid });
  if (r!.ci) out.push({ key: 'y', label: 'copy url' }, { key: 'o', label: 'open' });
  return out.slice(0, 3);
}

export interface MenuEntry { label: string; key: string | null; cmd: Cmd }

/** Every action for the selection, in the menu's order. Each shows its direct key when it has one. */
export function menuEntries(ui: UiState, ctx: DashCtx): MenuEntry[] {
  const out: MenuEntry[] = [];
  const e = (label: string, cmd: Cmd, key: string | null = null) => out.push({ label, key, cmd });
  if (ui.tab === 'day') e('copy the end-of-day recap as markdown (stand-up: shipped, opened, sessions, reviews, to resume, cost)', 'copy-recap', 'y');
  if (ui.tab === 'insights') {
    const v = (ui.insights ?? INSIGHTS_DEFAULT).view;
    e('next sub-view: heatmap, lead time, CI, cost, swimlanes, releases (←→ or [ ] walk them)', 'insights:view', ']');
    e('period: 7, 14 or 30 days (+ longer, − shorter)', 'insights:period', '+');
    if (v === 'heatmap') e('heatmap mode: sessions working ↔ time they waited on you', 'insights:mode', 'm');
    if (v === 'burn') e('burn mode: fresh tokens ↔ cost; ↑↓ pick the 5h window (current, earlier, last 24h)', 'insights:mode', 'm');
    e('back to the tab you came from (esc does too)', 'insights:go', 'I');
  }
  if (ui.tab === 'gitlab') {
    const t = ctx.gl.find((x) => x.key === ui.glSel);
    const rc = ui.focus === 'detail' ? treeCursor(ui, ctx) : null;
    const rt = rc ? ctx.tree?.retry?.[rc] : undefined;
    if (rt) e('retry ' + rt.target.name + ' (failed; a y / N line names the verdict first)' + (ui.writeActions ? '' : '  (gitlab.writeActions off)'), 'retry-job', 'r');
    if (t && (t.ref.kind === 'master' || t.ref.kind === 'project')) e(ui.glGrid ? 'close the job history grid' : 'job history grid: one row per job, one cell per default-branch pipeline', 'job-grid', 'H');
    if (t?.mr) {
      const bang = glLabel(t);
      const agent = !!t.mr.agentId;
      // the cursor sits on a job of the detail: o, y and enter act on that job
      const cur = ui.focus === 'detail' ? treeCursor(ui, ctx) : null;
      const onJob = !!(cur && ctx.tree?.jobs?.[cur]);
      if (onJob) e('open the job under the cursor in the browser', 'focus', 'enter');
      else e(agent ? "go to its agent's Terminal tab" : 'open ' + bang + ' in the browser (no agent on its branch)', 'focus', 'enter');
      if (t.mr.red) e('copy the failure brief of ' + bang + (agent ? ' + go to its agent' : ''), 'ci:brief', 's');
      if (agent) e('jump to the session that owns ' + bang + ' (m again comes back)', 'jump', 'm');
      e('copy the unresolved review comments' + (agent ? ' + go to its agent' : ''), 'ci:comments', 'C');
      e('copy the ci-failures command', 'ci:classifier', 'c');
      if (t.mr.retry) e('copy the retry command (the verdict allows one)', 'ci:retry');
      e('copy the merge command', 'ci:merge', 'M');
      e(t.mr.snoozed ? 'unsnooze its alerts' : 'snooze its alerts (gitlab.snoozeMinutes)', 'snooze:time', 'z');
      if (!t.mr.snoozed) e('snooze its alerts until it changes', 'snooze:change', 'Z');
      e(onJob ? 'open the job under the cursor in the browser' : 'open ' + bang + ' in the browser', 'open', 'o');
      e(onJob ? 'copy the url of the job under the cursor' : 'copy the url of ' + bang, 'copy-url', 'y');
      e(ui.glLog?.focus ? 'close the log pane (← / esc)' : ui.glLog ? 'give the log pane the keys (scroll · f follow · / search · n/N · ← closes)' : 'view the log of the job under the cursor (pane: f follow · / search · n/N · ← closes)', 'log', 'v');
      e('auto-show the log of the job the cursor rests on: ' + (ui.glAutoOff ? 'off, turn on' : 'on, turn off'), 'log:auto', 'V');
      const off = ui.writeActions ? '' : '  (gitlab.writeActions off)';
      e('toggle draft' + off, 'write:draft');
      e('add a reviewer' + off, 'write:reviewer', 'R');
      e('add a label' + off, 'write:label-add');
      e('remove a label' + off, 'write:label-remove');
      e('resolve a thread' + off, 'write:resolve', 't');
      e('pin / unpin its project (stays listed with 0 open MRs)', 'pin-project', 'P');
    } else if (t?.ref.kind === 'train') {
      // the merge train of a project: on a car or a ready MR (detail focus) its MR; else the project's merge_trains page
      const cur = ui.focus === 'detail' ? treeCursor(ui, ctx) : null;
      const job = !!(cur && ctx.tree?.jobs?.[cur]);
      const name = cur ? ctx.tree?.labels?.[cur] ?? 'the job under the cursor' : '';
      if (cur && ctx.tree?.goto?.[cur]) e('go to ' + name + ' in the list (its detail, its tree)', 'focus', 'enter');
      if (cur && ctx.tree?.agents?.[cur]) e('jump to the session that owns ' + (job ? 'this job\'s MR' : name) + ' (m again comes back)', 'jump', 'm');
      if (cur && job) e('view the log of the job under the cursor (pane: f follow · / search · n/N · ← closes)', 'log', 'v');
      const url = cur ? ctx.tree?.urls[cur] : t.url;
      if (url) { e(job ? 'open the job under the cursor in the browser' : cur ? 'open ' + name + ' in the browser' : 'open the project\'s merge trains page', 'open', 'o'); e('copy the url of ' + (job ? 'the job under the cursor' : cur ? name : 'the merge trains page'), 'copy-url', 'y'); }
    } else if (t?.url) { e('open in the browser', 'open', 'o'); e('copy its url', 'copy-url', 'y'); }
    const trainOf = t && t.ref.kind !== 'train' ? projectOfTarget(t) : null;
    if (trainOf && trainTarget(ctx, trainOf)) e('open the merge train of ' + (trainOf.split('/').pop() ?? trainOf) + ': every car, its pipeline, ready to board, history (the cursor lands on this MR\'s car)', 'train', 'w');
    if (t && !t.mr && projectOfTarget(t)) e('pin / unpin ' + (projectOfTarget(t)!.split('/').pop() ?? '') + ' (stays listed with 0 open MRs)', 'pin-project', 'P');
  } else if (ui.tab !== 'day' && ui.tab !== 'insights') {
    const r = ctx.order.find((x) => x.s.id === ui.selectedId);
    const res = resumeSel(ui, ctx);
    if (res) {
      e('reopen it: claude --resume in a new Terminal tab, in ' + (res.cwd.split('/').pop() ?? res.cwd), 'resume', 'R');
      e(res.dismissed ? 'undismiss (back in TO RESUME)' : 'dismiss from TO RESUME (show dismissed, in this menu, undoes it)', 'dismiss', 'x');
      e('rename… (written to its transcript at once: claude --resume shows it; tab in the prompt asks haiku for a name)', 'rename', 'n');
      e('suggest a name (haiku): rename prompt filled from the session\'s first prompts', 'suggest');
    }
    if (r) {
      e('go to its Terminal tab', 'focus', 'enter');
      e('set phase… (exploring, building, harden … auto)', 'phase', 'e');
      e('rename… (Claude Code picks it up on your next prompt; tab in the prompt asks haiku for a name)', 'rename', 'n');
      e('suggest a name (haiku): rename prompt filled from the session\'s first prompts', 'suggest');
      e(r.pinned ? 'unpin' : 'pin (stays on top)', 'pin', 'p');
      e(r.archived ? 'unarchive' : 'archive (a session that needs you still shows)', 'archive');
      const links = r.links ?? [];
      if (links.length) e('jump to its MR in the GitLab tab' + (links.length > 1 ? ' (pick one of ' + links.length + ')' : ' (!' + links[0].iid + ')') + ', m again comes back', 'jump', 'm');
      e('link an MR to this session… (!iid; wins over every other link)', 'link-mr');
      if (links.length) e('unlink an MR from this session… (' + links.map((l) => '!' + l.iid).join(' ') + ')', 'unlink-mr');
      if (r.ci) {
        const bang = r.ci.view.label;
        if (r.ci.view.red) e('copy the failure brief of ' + bang + ' + go to its tab', 'ci:brief', 's');
        e('copy the unresolved review comments + go to its tab', 'ci:comments', 'C');
        e('copy the ci-failures command', 'ci:classifier', 'c');
        e('copy the retry command (only when the verdict allows one)', 'ci:retry');
        e('copy the merge command', 'ci:merge', 'M');
        e(r.ci.snoozed ? 'unsnooze its alerts' : 'snooze its alerts (gitlab.snoozeMinutes)', 'snooze:time', 'z');
        if (!r.ci.snoozed) e('snooze its alerts until it changes', 'snooze:change', 'Z');
        e('open ' + bang + ' in the browser', 'open', 'o');
        e('copy the url of ' + bang, 'copy-url', 'y');
        const off = ui.writeActions ? '' : '  (gitlab.writeActions off)';
        e('toggle draft' + off, 'write:draft');
        e('add a reviewer' + off, 'write:reviewer', 'R');
        e('add a label' + off, 'write:label-add');
        e('remove a label' + off, 'write:label-remove');
        e('resolve a thread' + off, 'write:resolve', 't');
      }
    }
  }
  const pending = ctx.resumePending ?? [];
  if (pending.length) e('reopen all unfinished (' + pending.length + ')… claude --resume in a new tab each, after a y/N line', 'resume-all');
  if (ui.showDismissed || (ctx.resume ?? []).some((x) => x.dismissed) || pending.length) e(ui.showDismissed ? 'hide dismissed sessions (TO RESUME)' : 'show dismissed sessions (TO RESUME; x brings one back)', 'show-dismissed');
  e(ui.showArchived ? 'hide archived sessions' : 'show archived sessions', 'show-archived');
  e('group by ' + (ui.group === 'state' ? 'project' : 'state'), 'group', 'g');
  e('inbox… (every notification, newest first; enter goes there)', 'inbox', 'N');
  {
    const u = ctx.update;
    const n = u?.state?.behind ?? 0;
    e(u?.reload ? 'reload the dashboard on the updated code (the installed copy changed)' : n > 0 && u?.mode !== 'off' ? 'update switchboard… (' + n + ' commit' + (n === 1 ? '' : 's') + ' behind origin/main' + (u?.state?.blocked ? ", can't update: " + u.state.blocked : '; U / y in the overlay applies it') + ')' : 'check for a switchboard update… (origin/main, then pull + tests + copy on y)', 'update', 'U');
  }
  e(ctx.caffeinate?.state ? 'keep awake… (caffeinate ' + ctx.caffeinate.state.flags + ' is running; stop it or change it)' : 'keep awake… (caffeinate -ims / -dims in the background, for a while or until stopped)', 'caffeinate', 'K');
  e('slack status… (suggestions for today: startup-speak, lunch, focus, shipping; set, clear, or write your own; slack.enabled)', 'slackstatus', 'Y');
  e('services… (the selected session\'s dev servers and watchers: start, stop, restart, logs; config projects.<checkout>.services)', 'services', 'S');
  {
    const row = ctx.order.find((r) => r.s.id === ui.selectedId);
    if (row) e('tear down ' + row.s.title + (row.ship?.some((s) => s.onProduction) ? ' (its MR is on production)' : '') + '… stop its services and dev servers, close its tab once it ended; lists them first, then y/N', 'teardown');
  }
  e('close idle Terminal tabs… (tabs that run nothing but a shell: ended sessions, stopped servers; lists them, then y/N)', 'tidy');
  if (ui.tab !== 'insights') e('the Insights tab: week heatmap, MR lead time, CI health, cost, session swimlanes, release calendar', 'insights:go', 'I');
  e('quiet mode on / off (only needs-you alerts)', 'quiet');
  e('settings… (config values, written to config.json)', 'settings', ',');
  return out;
}

export function filterMenu(entries: MenuEntry[], q: string): MenuEntry[] {
  const t = q.trim().toLowerCase();
  return t ? entries.filter((m) => m.label.toLowerCase().includes(t) || m.key === q.trim()) : entries;
}

/**
 * Pure key handling. `ctx` is what the frame shows (old callers may pass the session rows alone, plus the GitLab lines).
 * Global: ↑↓/jk move · →/l detail (or open a fold) · ←/h back (or fold) · enter go there · space next attention · tab switch
 * tab · / filter · ? actions & keys · esc back / clear filter / close (no-op at the top) · q and Ctrl-C quit · digits focus a session.
 * Item keys: s brief · y copy url · o open, plus the shortcuts the menu lists. A menu, a filter being typed or a write prompt
 * take every key first.
 */
export function reduceDash(ui0: UiState, key: Key, ctxIn: DashCtx | DashRow[], now: number, gl: GlTarget[] = []): Reduced {
  const ctx = toCtx(ctxIn, gl);
  // the mouse is reduced against the drawn geometry (reduceMouse): as a key it does nothing, and never reaches a prompt or a filter
  // (ctrl+k belongs to the new look)
  if (key.t === 'mouse' || key.t === 'find') return { ui: ui0, action: null };
  const overlaid = !!(ui0.prompt || ui0.confirm || ui0.menu || ui0.picker || ui0.mrPick || ui0.settings || ui0.filter?.editing);
  if (ui0.inbox && !ui0.prompt && !ui0.confirm) return inboxKey({ ...ui0, lastKeyAt: now }, ui0.inbox, key, ctx);
  if (ui0.update && !ui0.prompt && !ui0.confirm) return updateKey({ ...ui0, lastKeyAt: now }, ui0.update, key, ctx);
  if (ui0.caffeinate && !ui0.prompt && !ui0.confirm) return caffeinateKey({ ...ui0, lastKeyAt: now }, ui0.caffeinate, key, ctx);
  if (ui0.services && !ui0.prompt && !ui0.confirm) return servicesKey({ ...ui0, lastKeyAt: now }, ui0.services, key, ctx);
  if (ui0.status && !ui0.prompt && !ui0.confirm) return statusKey({ ...ui0, lastKeyAt: now }, ui0.status, key, ctx, now);
  // the toast takes enter (go there) and esc (dismiss) while it shows; every other key carries on as usual
  if (ui0.toast && !overlaid && (key.t === 'enter' || key.t === 'esc')) {
    const t = ui0.toast;
    const ui = { ...ui0, toast: null, lastKeyAt: now, flash: null };
    if (now < t.until) return key.t === 'esc' ? { ui, action: null } : { ui, action: { t: 'inbox-open', id: t.id, session: t.session ?? null, url: t.url ?? null } };
    ui0 = { ...ui0, toast: null };
  }
  const board = boardKeys(ui0, key, ctx, now, reduceDash);
  if (board) return board;
  const ui: UiState = { ...ui0, lastKeyAt: now };
  if (ui.prompt) return promptKey(ui, ui.prompt, key);
  if (key.t === 'cancel') return { ui, action: { t: 'quit' } };
  if (ui.confirm) return confirmKey(ui, ui.confirm, key);
  if (ui.menu) return menuKey(ui, ui.menu, key, ctx, now);
  if (ui.picker) return pickerKey(ui, ui.picker, key);
  if (ui.mrPick) return mrPickKey(ui, ui.mrPick, key, ctx);
  if (ui.settings) return settingsKey(ui, ui.settings, key);
  const lg = ui.tab === 'gitlab' ? ui.glLog : null;
  if (lg && (lg.focus || lg.search?.editing) && LOG_KEYS.has(key.t)) {
    // the focused log pane takes its keys first; the ones it does not use (q, tab, v, digits …) carry on below
    const r = reduceLog(lg, key as LogKey, ctx.log?.lines ?? [], Math.max(1, ctx.log?.view ?? 10));
    if (r.handled) return { ui: { ...ui, glLog: r.pane, ...(r.pane === null ? { glLogDismissed: lg.key } : {}), flash: r.flash ?? null, digitBuf: '' }, action: null };
  }
  if (ui.filter?.editing) {
    const f = ui.filter;
    const set = (q: string): Reduced => ({ ui: { ...ui, flash: null, filter: { q, editing: true } }, action: null });
    if (key.t === 'esc') return { ui: { ...ui, filter: null, flash: null }, action: null };
    if (key.t === 'enter') return { ui: { ...ui, filter: f.q.trim() ? { q: f.q, editing: false } : null }, action: null };
    if (key.t === 'backspace') return set(f.q.slice(0, -1));
    if (key.t === 'clear') return set('');
    if (key.t === 'wordback') return set(dropWord(f.q));
    if (key.t === 'char') return printable(key.ch) ? set(f.q + key.ch) : { ui, action: null };
    // typing a filter: switching tab or focus would strand it; ↑↓ still move the list cursor (they fall through)
    if (key.t === 'tab' || key.t === 'btab' || key.t === 'left' || key.t === 'right') return { ui, action: null };
  }
  const cleared: UiState = { ...ui, flash: null, digitBuf: '' };
  const onGl = ui.tab === 'gitlab';
  const sel = onGl ? null : ctx.order.find((r) => r.s.id === ui.selectedId) ?? null;
  const onResFold = !onGl && ui.selectedId === RESUME_FOLD;
  const onFold = !onGl && !onResFold && !!ui.selectedId?.startsWith('fold:');
  const onRes = !onGl && !!ui.selectedId?.startsWith(RESUME_PREFIX);

  const move = (delta: number): Reduced => {
    if (onGl) {
      if (ui.focus === 'detail' && ui.glGraph && ctx.tree?.grid?.length) {
        const cur = treeCursor(ui, ctx);
        return { ui: { ...cleared, glTree: gridMove(ctx.tree.grid, cur, delta < 0 ? 'up' : 'down') ?? cur }, action: null };
      }
      if (ui.focus === 'detail' && ctx.tree?.keys.length) {
        const keys = ctx.tree.keys;
        const i = Math.max(0, keys.indexOf(treeCursor(ui, ctx) ?? ''));
        return { ui: { ...cleared, glTree: keys[Math.max(0, Math.min(i + delta, keys.length - 1))] }, action: null };
      }
      if (ctx.gl.length === 0) return { ui: cleared, action: null };
      const i = Math.max(0, ctx.gl.findIndex((t) => t.key === ui.glSel));
      const t = ctx.gl[Math.max(0, Math.min(i + delta, ctx.gl.length - 1))];
      return { ui: { ...cleared, glSel: t.key, glTree: t.key === ui.glSel ? ui.glTree : null, known: landOnGl(ui.known, t) }, action: null };
    }
    if (ctx.nav.length === 0) return { ui: { ...cleared, selectedId: null }, action: null };
    const i = Math.max(0, ctx.nav.indexOf(ui.selectedId ?? ''));
    const id = ctx.nav[Math.max(0, Math.min(i + delta, ctx.nav.length - 1))];
    return { ui: { ...cleared, selectedId: id, known: landOn(ui.known, ctx.order.find((r) => r.s.id === id)) }, action: null };
  };

  switch (key.t) {
    case 'esc':
      if (onGl && ui.glGrid) return { ui: { ...cleared, glGrid: null }, action: null };
      if (onGl && ui.glLog) return { ui: { ...cleared, glLog: null, glLogDismissed: ui.glLog.key }, action: null };
      if (ui.focus === 'detail') return { ui: { ...cleared, focus: 'list' }, action: null };
      if (ui.filter && !onGl) return { ui: { ...cleared, filter: null }, action: null };
      return { ui: cleared, action: null };
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'right': return onGl ? glRight(cleared, ctx) : onResFold ? expandResume(cleared) : right(cleared, sel, onFold);
    case 'left': return onGl ? glLeft(cleared, ctx) : onRes && ui.focus !== 'detail' ? foldResume(cleared) : left(cleared, sel, ctx);
    case 'tab': return { ui: goTab({ ...cleared, glLog: null }, nextTab(ui.tab), ui.tab), action: null };
    case 'btab': return { ui: goTab({ ...cleared, glLog: null }, prevTab(ui.tab), ui.tab), action: null };
    case 'pgup': case 'pgdn': return { ui: cleared, action: null };
    case 'enter':
      if (onResFold) return expandResume(cleared);
      if (onRes) return { ui: { ...cleared, flash: 'R reopens it (claude --resume in a new Terminal tab) · → its detail · x dismisses' }, action: null };
      if (onFold) return { ui: { ...cleared, idleOpen: true }, action: null };
      if (onGl) {
        const t = ctx.gl.find((x) => x.key === ui.glSel);
        if (t?.group) return { ui: { ...cleared, glOpen: toggle(ui.glOpen, t.group) }, action: null };
        // a project's merge train: enter opens its detail, like → (enter inside it goes to the car's MR)
        if (t?.ref.kind === 'train' && ui.focus === 'list') return glRight(cleared, ctx);
        return runCmd('focus', cleared, ctx, null);
      }
      if (ui.selectedId?.startsWith(RELEASE_PREFIX)) return toLane(cleared, ctx, ui.selectedId.slice(RELEASE_PREFIX.length));
      return { ui: { ...cleared, known: landOn(ui.known, sel) }, action: sel ? { t: 'focus', id: sel.s.id } : null };
    case 'backspace':
    case 'wordback':
    case 'home':
    case 'end':
    case 'wordleft':
    case 'wordright':
    case 'clear': return { ui: cleared, action: null };
    case 'char': {
      const ch = key.ch;
      if (ch === 'j') return move(1);
      if (ch === 'k') return move(-1);
      if (ch === 'l') return onGl ? glRight(cleared, ctx) : onResFold ? expandResume(cleared) : right(cleared, sel, onFold);
      if (ch === 'h') return onGl ? glLeft(cleared, ctx) : onRes && ui.focus !== 'detail' ? foldResume(cleared) : left(cleared, sel, ctx);
      // R and x act on a TO RESUME row only (R elsewhere keeps adding a reviewer)
      if (ch === 'R' && onRes) return runCmd('resume', cleared, ctx, ch);
      if (ch === 'x') return runCmd('dismiss', cleared, ctx, ch);
      if (ch === 'q') return { ui, action: { t: 'quit' } };
      if (ch === 'f' && onGl && ui.glLog) return { ui: { ...cleared, glLog: { ...ui.glLog, follow: !ui.glLog.follow, top: ui.glLog.follow ? ui.glLog.top : null } }, action: null };
      if (ch === ' ') return nextAttention(cleared, ctx);
      if (ch === ',') return openSettings(cleared);
      if (ch === 'r' && onGl) return retryKey(cleared, ctx, treeCursor(cleared, ctx));
      if (ch === 'H' && onGl) return gridToggle(cleared, ctx);
      if (ch === '?') return { ui: { ...cleared, menu: { q: '', cmd: menuEntries(cleared, ctx)[0]?.cmd ?? null } }, action: null };
      if (ch === '/' && onGl) return { ui: { ...cleared, flash: '/: filters the Agents list only' }, action: null };
      if (ch === '/') return { ui: { ...cleared, filter: { q: ui.filter?.q ?? '', editing: true } }, action: null };
      if (/^[0-9]$/.test(ch)) return digit(ui, ch, ctx, now);
      if ((ch === 'a' || ch === 'd' || ch === 'r') && !onGl && ui.focus === 'detail' && canReply(sel)) return channelKey(cleared, sel!, ch);
      const cmd = DIRECT[ch];
      if (cmd) return runCmd(cmd, cleared, ctx, ch);
      if (MOVED[ch]) return { ui: { ...cleared, flash: ch + ': ' + MOVED[ch] + ' is in the ? menu now' }, action: null };
      return { ui: cleared, action: null };
    }
  }
}

/** The TO RESUME entry under the Agents cursor, if any. */
export function resumeSel(ui: Pick<UiState, 'tab' | 'selectedId'>, ctx: DashCtx): ResumeEntry | null {
  if (ui.tab !== 'agents' || !ui.selectedId?.startsWith(RESUME_PREFIX)) return null;
  const id = ui.selectedId.slice(RESUME_PREFIX.length);
  return ctx.resume?.find((e) => e.id === id) ?? null;
}
const expandResume = (ui: UiState): Reduced => ({ ui: { ...ui, resumeOpen: true }, action: null });
const foldResume = (ui: UiState): Reduced => ({ ui: { ...ui, resumeOpen: false, selectedId: RESUME_FOLD, focus: 'list' }, action: null });

const toggle = (list: string[] | undefined, k: string): string[] => ((list ?? []).includes(k) ? (list ?? []).filter((x) => x !== k) : [...(list ?? []), k]);
const without = (list: string[] | undefined, k: string): string[] => (list ?? []).filter((x) => x !== k);

/** The tree line under the GitLab detail cursor: the one chosen, else where the tree opens (the failing job). */
export function treeCursor(ui: Pick<UiState, 'glTree'>, ctx: DashCtx): string | null {
  const t = ctx.tree;
  if (!t) return null;
  return ui.glTree && t.keys.includes(ui.glTree) ? ui.glTree : t.initial;
}

/** The keys the log pane may take. */
const LOG_KEYS = new Set<Key['t']>(['up', 'down', 'left', 'pgup', 'pgdn', 'enter', 'esc', 'backspace', 'clear', 'char']);

/**
 * v: the log pane on the job under the tree cursor (from the list too: the cursor then is where the tree opens, the failing job).
 * Following from the start while the job runs. v on the job the pane already shows closes it; on another job it switches.
 */
function openLog(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.tab !== 'gitlab' || !ctx.tree) return { ui: { ...ui, flash: 'v: the log of a job of an MR, on the GitLab tab' }, action: null };
  const cur = treeCursor(ui, ctx);
  if (ui.glLog && ui.glLog.key === cur) {
    // an auto-show pane (or one a click took the keys from) is on this job: v gives it the keys, v again closes it
    if (!ui.glLog.focus) return { ui: { ...ui, focus: 'detail', glLog: takeKeys(ui.glLog) }, action: null };
    return { ui: { ...ui, glLog: null, glLogDismissed: cur }, action: null };
  }
  if (cur && ctx.tree.shards.includes(cur)) return { ui: { ...ui, flash: 'v: expand the shard (→) and pick one of its jobs' }, action: null };
  const ref = cur ? ctx.tree.jobs?.[cur] : undefined;
  if (!ref) return { ui: { ...ui, flash: 'v: put the cursor on a job (→ into the detail)' }, action: null };
  if (ref.id === null) return { ui: { ...ui, flash: 'v: no job id for ' + ref.name + ' yet (the watcher has not read this pipeline\'s jobs)' }, action: null };
  const running = ref.status === 'running';
  return { ui: { ...ui, focus: 'detail', glTree: cur, glLog: { key: cur!, jobId: ref.id, projectPath: ref.projectPath, label: ref.name, follow: running, top: null, focus: true, search: null } }, action: null };
}

/** V: auto-show of the log pane off / on for the session. Turning it off closes a pane it opened (one you took the keys of stays). */
function toggleAutoLog(ui: UiState): Reduced {
  if (ui.tab !== 'gitlab') return { ui: { ...ui, flash: 'V: auto-show of the job log, on the GitLab tab' }, action: null };
  const off = !ui.glAutoOff;
  return { ui: { ...ui, glAutoOff: off, glLogDismissed: null, glLog: off && ui.glLog?.auto ? null : ui.glLog, flash: 'log auto-show ' + (off ? 'off (v opens the log)' : 'on') }, action: null };
}

/** → on the GitLab tab: a group opens; an MR row focuses its job tree; in the tree, a shard expands. */
function glRight(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.glGrid) ui = { ...ui, glGrid: null };
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  if (t?.group) return { ui: (ui.glOpen ?? []).includes(t.group) ? ui : { ...ui, glOpen: [...(ui.glOpen ?? []), t.group] }, action: null };
  if (ui.focus === 'detail') {
    const cur = treeCursor(ui, ctx);
    if (ctx.tree && cur && ctx.tree.shards.includes(cur)) {
      const k = ctx.tree.mrKey + ' ' + cur;
      if (!(ui.glOpen ?? []).includes(k)) return { ui: { ...ui, glOpen: [...(ui.glOpen ?? []), k], glTree: cur }, action: null };
      if (!ui.glGraph) return { ui, action: null };
    }
    // a merge train's car: → goes into its pipeline's columns
    if (ui.glGraph && cur && ctx.tree?.into?.[cur]) return { ui: { ...ui, glTree: ctx.tree.into[cur] }, action: null };
    // stage columns: → moves to the next column once there is no shard to expand
    if (ui.glGraph && ctx.tree?.grid?.length) return { ui: { ...ui, glTree: gridMove(ctx.tree.grid, cur, 'right') ?? cur }, action: null };
    return { ui, action: null };
  }
  return { ui: { ...ui, focus: 'detail', known: landOnGl(ui.known, t) }, action: null };
}

/** H: the job history grid of the default-branch line under the cursor (jobgrid.ts); H again, ← or esc close it. */
function gridToggle(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.glGrid) return { ui: { ...ui, glGrid: null }, action: null };
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  const p = t && (t.ref.kind === 'master' || t.ref.kind === 'project') ? t.ref.id : null;
  if (!p) return { ui: { ...ui, flash: 'H: on a default-branch line, opens its job history grid' }, action: null };
  return { ui: { ...ui, glGrid: p, focus: 'list', glLog: null }, action: null };
}

/** ← on the GitLab tab: in the tree, an expanded shard (or the shard of the job under the cursor) folds, else back to the list; in the list, an open group folds. */
function glLeft(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.glGrid) return { ui: { ...ui, glGrid: null }, action: null };
  if (ui.focus === 'detail') {
    const cur = treeCursor(ui, ctx);
    const shard = ctx.tree && cur ? (ctx.tree.shards.includes(cur) ? cur : ctx.tree.parent[cur] ?? null) : null;
    const k = shard ? ctx.tree!.mrKey + ' ' + shard : null;
    if (k && (ui.glOpen ?? []).includes(k)) return { ui: { ...ui, glOpen: without(ui.glOpen, k), glTree: shard }, action: null };
    // stage columns: ← moves to the previous column; from the first one, back to the list
    const prev = ui.glGraph && ctx.tree?.grid?.length ? gridMove(ctx.tree.grid, cur, 'left') : null;
    if (prev) return { ui: { ...ui, glTree: prev }, action: null };
    // a merge train's columns: ← from the first one goes back to the car they belong to
    if (ctx.tree?.back && cur && cur !== ctx.tree.back && !cur.startsWith('car:') && !cur.startsWith('rdy:') && !cur.startsWith('jam:')) return { ui: { ...ui, glTree: ctx.tree.back }, action: null };
    return { ui: { ...ui, focus: 'list' }, action: null };
  }
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  if (t?.parent) return { ui: { ...ui, glOpen: without(ui.glOpen, t.parent), glSel: t.parent }, action: null };
  if (t?.group && (ui.glOpen ?? []).includes(t.group)) return { ui: { ...ui, glOpen: without(ui.glOpen, t.group) }, action: null };
  return { ui, action: null };
}

function right(ui: UiState, sel: DashRow | null, onFold: boolean): Reduced {
  if (onFold) return { ui: { ...ui, idleOpen: true }, action: null };
  return { ui: { ...ui, focus: 'detail', known: landOn(ui.known, sel) }, action: null };
}

function left(ui: UiState, sel: DashRow | null, ctx: DashCtx): Reduced {
  if (ui.focus === 'detail') return { ui: { ...ui, focus: 'list' }, action: null };
  if (ui.tab === 'agents' && ui.idleOpen && ctx.idleFoldable && sel?.s.state === 'idle' && !sel.pinned) return { ui: { ...ui, idleOpen: false, selectedId: 'fold:IDLE' }, action: null };
  return { ui, action: null };
}

/** Space: the next entry of the attention queue. A target hidden by the filter or the fold is revealed. */
function nextAttention(ui: UiState, ctx: DashCtx): Reduced {
  const e = nextInQueue(ctx.queue, ui.tab, ui.tab === 'agents' ? ui.selectedId : ui.glSel);
  if (!e) return { ui: { ...ui, flash: 'nothing waiting' }, action: null };
  const flash = e.tab !== ui.tab ? '→ ' + e.label : null;
  if (e.tab === 'gitlab') return { ui: { ...ui, tab: 'gitlab', focus: 'list', glSel: e.id, glTree: null, filter: null, flash, known: landOnGl(ui.known, ctx.gl.find((t) => t.key === e.id)) }, action: null };
  return { ui: reveal({ ...ui, tab: 'agents', flash }, e.id, ctx), action: null };
}

/** Put the Agents cursor on a session (landing on it): back to the list, clears a filter that hides it, opens the fold it sits in. */
function reveal(ui: UiState, id: string, ctx: DashCtx): UiState {
  const row = ctx.visible.find((r) => r.s.id === id) ?? ctx.order.find((r) => r.s.id === id);
  const hidden = !ctx.nav.includes(id);
  return {
    ...ui,
    tab: 'agents',
    focus: 'list',
    selectedId: id,
    filter: hidden ? null : ui.filter,
    idleOpen: hidden ? true : ui.idleOpen,
    known: landOn(ui.known, row),
  };
}

/** "agent 3": the session row's number, for the footer of an MR row. */
function agentLabel(ctx: DashCtx, id: string): string {
  const r = ctx.visible.find((x) => x.s.id === id) ?? ctx.order.find((x) => x.s.id === id);
  return r ? 'agent ' + r.s.number : 'agent';
}

/** The GitLab project a line of the GitLab tab belongs to: an MR's, a default-branch / manual line's, a pinned project's. */
export function projectOfTarget(t: GlTarget): string | null {
  if (t.ref.kind === 'mr') return t.ref.id.split('!')[0] || null;
  return t.ref.kind === 'master' || t.ref.kind === 'manual' || t.ref.kind === 'project' || t.ref.kind === 'train' ? t.ref.id : null;
}

/** The GitLab line of an MR: the session's link key ("group/project!iid", lowercased) against the tab's MR rows. */
const mrTarget = (ctx: DashCtx, key: string): GlTarget | undefined => ctx.gl.find((t) => t.ref.kind === 'mr' && t.ref.id.toLowerCase() === key);

/** Land on an MR row of the GitLab tab (list focus, its tree from where it opens). */
const goMr = (ui: UiState, t: GlTarget): UiState => ({ ...ui, tab: 'gitlab', focus: 'list', glSel: t.key, glTree: null, glLog: null, mrPick: null, known: landOnGl(ui.known, t) });

/**
 * m: the other side of a link. On a session (row or detail): its MR in the GitLab tab, a picker when it owns several open ones
 * (most urgent first). On an MR row or one of its jobs in the GitLab tab: the owning session's row in the Agents tab. m again
 * goes back, since each side points at the other.
 */
function jump(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.tab === 'agents' && ui.selectedId?.startsWith(RELEASE_PREFIX)) return toLane(ui, ctx, ui.selectedId.slice(RELEASE_PREFIX.length));
  if (ui.tab === 'gitlab' && ui.focus === 'detail' && ctx.tree?.lane) {
    const cur = treeCursor(ui, ctx);
    const sid = cur ? ctx.tree.agents?.[cur] : undefined;
    if (!sid) return { ui: { ...ui, flash: ctx.tree.train ? 'm: this car\'s MR has no session (link one from its session: ? then link)' : 'm: on a commit whose MR a session owns, jumps to that session' }, action: null };
    if (!ctx.order.some((r) => r.s.id === sid) && !ctx.visible.some((r) => r.s.id === sid)) return { ui: { ...ui, flash: 'm: that session is not listed (archived? show archived from the ? menu)' }, action: null };
    return { ui: { ...reveal({ ...ui, glLog: null }, sid, ctx), flash: '→ ' + agentLabel(ctx, sid) }, action: null };
  }
  if (ui.tab === 'gitlab') {
    const t = ctx.gl.find((x) => x.key === ui.glSel);
    if (!t?.mr) return { ui: { ...ui, flash: 'm: on an MR row (or one of its jobs), jumps to the session that owns it' }, action: null };
    if (!t.mr.agentId) return { ui: { ...ui, flash: 'm: no session owns ' + glLabel(t) + ' (link it from its session: ? → link an MR)' }, action: null };
    if (!ctx.order.some((r) => r.s.id === t.mr!.agentId) && !ctx.visible.some((r) => r.s.id === t.mr!.agentId)) return { ui: { ...ui, flash: 'm: the session that owns ' + glLabel(t) + ' is not listed (archived? show archived from the ? menu)' }, action: null };
    return { ui: { ...reveal({ ...ui, glLog: null }, t.mr.agentId, ctx), flash: '→ ' + agentLabel(ctx, t.mr.agentId) + ' (m goes back to ' + glLabel(t) + ')' }, action: null };
  }
  const r = ctx.order.find((x) => x.s.id === ui.selectedId) ?? null;
  if (!r) return { ui: { ...ui, flash: 'no session selected' }, action: null };
  const links = r.links ?? [];
  const targets = links.flatMap((l) => { const t = mrTarget(ctx, l.key); return t ? [t] : []; });
  if (targets.length === 0) {
    if (links.length) return { ui: { ...ui, flash: 'm: ' + links.map((l) => '!' + l.iid + ' ' + l.state).join(', ') + ' — the GitLab tab lists open MRs only' }, action: null };
    return { ui: { ...ui, flash: 'm: no MR linked to this session (? → link an MR)' }, action: null };
  }
  if (targets.length === 1) return { ui: { ...goMr(ui, targets[0]), flash: '→ ' + glLabel(targets[0]) + ' (m goes back to ' + r.s.number + ')' }, action: null };
  return { ui: { ...ui, flash: null, mrPick: { id: r.s.id, keys: targets.map((t) => t.key), at: targets[0].key } }, action: null };
}

/** A pinned project's release line (Agents) -> its default-branch line in the GitLab tab, whose detail is the lane. */
function toLane(ui: UiState, ctx: DashCtx, project: string): Reduced {
  const p = project.toLowerCase();
  const t = ctx.gl.find((x) => (x.ref.kind === 'master' || x.ref.kind === 'project') && x.ref.id.toLowerCase() === p);
  if (!t) return { ui: { ...ui, flash: 'the GitLab tab has no line for ' + project + ' yet' }, action: null };
  return { ui: { ...ui, tab: 'gitlab', focus: 'list', glSel: t.key, glTree: null, glLog: null, flash: '→ ' + glLabel(t) + ' release lane (→ walks it)', known: landOnGl(ui.known, t) }, action: null };
}

/** Every key while the MR picker is open: ↑↓ / j k move, a digit picks that line, enter goes, esc (or m) closes. */
function mrPickKey(ui: UiState, p: NonNullable<UiState['mrPick']>, key: Key, ctx: DashCtx): Reduced {
  const keys = p.keys.filter((k) => ctx.gl.some((t) => t.key === k));
  const at = Math.max(0, keys.indexOf(p.at));
  const closed: UiState = { ...ui, mrPick: null, flash: null };
  const to = (i: number): Reduced => ({ ui: { ...ui, flash: null, mrPick: { ...p, at: keys[Math.max(0, Math.min(i, keys.length - 1))] ?? p.at } }, action: null });
  const go = (k: string | undefined): Reduced => {
    const t = k ? ctx.gl.find((x) => x.key === k) : undefined;
    return t ? { ui: goMr(closed, t), action: null } : { ui: { ...closed, flash: 'that MR left the GitLab tab' }, action: null };
  };
  switch (key.t) {
    case 'esc': case 'left': return { ui: closed, action: null };
    case 'up': return to(at - 1);
    case 'down': return to(at + 1);
    case 'enter': case 'right': return go(keys[at]);
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'char':
      if (key.ch === 'j') return to(at + 1);
      if (key.ch === 'k') return to(at - 1);
      if (key.ch === 'm' || key.ch === 'h') return { ui: closed, action: null };
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      if (/^[1-9]$/.test(key.ch)) return go(keys[Number(key.ch) - 1]);
      return { ui, action: null };
    default: return { ui, action: null };
  }
}

/** P: pin or unpin the project of the GitLab line under the cursor (projects[<checkout>].gitlab.pinned, through the settings writer). */
function pinProject(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.tab !== 'gitlab') return { ui: { ...ui, flash: 'P: on a project\'s line of the GitLab tab (or , → Projects)' }, action: null };
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  const project = t ? projectOfTarget(t) : null;
  if (!project) return { ui: { ...ui, flash: 'P: on an MR or a default-branch line, pins its project' }, action: null };
  const d = defsOf(ui).find((x) => x.id === pinId(project));
  if (!d) return { ui: { ...ui, flash: 'P: no local checkout of ' + project + ' known (open a session in it, or add it under "projects" in config.json)' }, action: null };
  const now = ui.settingValues?.[d.id] === true;
  return { ui: { ...ui, flash: null }, action: { t: 'setting', id: d.id, value: !now } };
}

/** The GitLab tab's TRAINS entry of a project, when it lists one. */
const trainTarget = (ctx: DashCtx, project: string): GlTarget | undefined => ctx.gl.find((x) => x.ref.kind === 'train' && x.ref.id.toLowerCase() === project.toLowerCase());

/**
 * w: the merge train of the project of the line under the cursor, its detail focused with the cursor on this MR's car (when the MR rides
 * it). On the train's own line it focuses the detail, like →.
 */
function toTrain(ui: UiState, ctx: DashCtx): Reduced {
  if (ui.tab !== 'gitlab') return { ui: { ...ui, flash: 'w: the merge train of a project, from its MR or its line in the GitLab tab' }, action: null };
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  if (t?.ref.kind === 'train') return { ui: { ...ui, focus: 'detail', glTree: null }, action: null };
  const project = t ? projectOfTarget(t) : null;
  if (!project) return { ui: { ...ui, flash: 'w: on an MR or a project line, opens its merge train' }, action: null };
  const tt = trainTarget(ctx, project);
  if (!tt) return { ui: { ...ui, flash: 'no merge train listed for ' + (project.split('/').pop() ?? project) + ' (TRAINS lists the pinned projects and any project with a car)' }, action: null };
  const iid = t!.ref.kind === 'mr' ? Number(t!.ref.id.split('!').pop()) : null;
  return { ui: { ...ui, glSel: tt.key, focus: 'detail', glTree: iid !== null && Number.isFinite(iid) ? 'car:' + iid : null, glLog: null, glGrid: null, known: landOnGl(ui.known, tt), flash: null }, action: null };
}

/** One command for the selection, from a direct key (`ch`) or the menu (`ch` null). */
export function runCmd(cmd: Cmd, ui: UiState, ctx: DashCtx, ch: string | null): Reduced {
  if (cmd === 'insights:go') return ui.tab === 'insights' ? insightsKey(ui, { t: 'char', ch: 'I' }, ctx, 0, reduceDash)! : { ui: goTab(ui, 'insights', ui.tab), action: null };
  if (cmd === 'insights:view' || cmd === 'insights:period' || cmd === 'insights:mode') return insightsKey(ui, { t: 'char', ch: cmd === 'insights:view' ? ']' : cmd === 'insights:period' ? '+' : 'm' }, ctx, 0, reduceDash) ?? { ui, action: null };
  if (cmd === 'copy-recap') return ui.tab === 'day' ? { ui, action: { t: 'copy-recap' } } : { ui: { ...ui, flash: 'the recap is on the Day tab (T)' }, action: null };
  if (cmd === 'update') return openUpdate(ui, ctx);
  if (cmd === 'caffeinate') return openCaffeinate(ui, ctx);
  if (cmd === 'services') return openServices(ui, ctx);
  if (cmd === 'slackstatus') return openStatus(ui, ctx);
  if (cmd === 'teardown') {
    const row = ctx.order.find((r) => r.s.id === ui.selectedId);
    return row ? { ui: { ...ui, flash: 'looking at what ' + row.s.title + ' left behind …' }, action: { t: 'teardown-plan', id: row.s.id } } : { ui: { ...ui, flash: 'select a session first' }, action: null };
  }
  if (cmd === 'tidy') return { ui: { ...ui, flash: 'looking at the Terminal tabs …' }, action: { t: 'tidy-scan' } };
  if (cmd === 'inbox') return { ui: { ...ui, inbox: { at: ctx.inbox?.[0]?.id ?? null }, toast: null }, action: null };
  if (cmd === 'log') return openLog(ui, ctx);
  if (cmd === 'log:auto') return toggleAutoLog(ui);
  if (cmd === 'jump') return jump(ui, ctx);
  if (cmd === 'pin-project') return pinProject(ui, ctx);
  if (cmd === 'retry-job') return retryKey(ui, ctx, treeCursor(ui, ctx));
  if (cmd === 'job-grid') return gridToggle(ui, ctx);
  if (cmd === 'train') return toTrain(ui, ctx);
  let mrId: string | null = null;
  if (ui.tab === 'gitlab') {
    const t = ctx.gl.find((x) => x.key === ui.glSel) ?? null;
    // in the job tree, o, y and enter act on the job under the cursor ("enter = go there": for a job, there is the job). A job
    // with no link yet says so rather than opening the MR; a shard line or the MR row (list focus) keeps the MR's behaviour.
    const cur = ui.focus === 'detail' && (cmd === 'open' || cmd === 'copy-url' || cmd === 'focus') ? treeCursor(ui, ctx) : null;
    // a merge train's car or ready MR: enter goes to its MR in the list
    if (cur && cmd === 'focus' && ctx.tree?.goto?.[cur]) {
      const to = ctx.gl.find((x) => x.key === ctx.tree!.goto![cur]);
      return to ? { ui: { ...ui, glSel: to.key, focus: 'list', glTree: null, glLog: null, known: landOnGl(ui.known, to), flash: '→ ' + glLabel(to) }, action: null } : { ui: { ...ui, flash: 'that MR left the GitLab tab' }, action: null };
    }
    // a release lane's gate: y copies the play command (never runs it); its other lines open their commit, MR or job
    if (cur && cmd === 'copy-url' && ctx.tree?.copies?.[cur]) {
      const cp = ctx.tree.copies[cur];
      return { ui, action: { t: 'copy', text: cp.text, label: cp.label } };
    }
    if (cur && ctx.tree?.lane && !ctx.tree.jobs?.[cur]) {
      const url = ctx.tree.urls[cur];
      return url ? { ui, action: { t: 'gl-link', kind: cmd === 'copy-url' ? 'copy-url' : 'open', url, label: ctx.tree.labels?.[cur] ?? cur.replace(/^(?:c:[sp]|r):(.{8}).*/, 'commit $1').replace(/^pos:/, '') } } : { ui: { ...ui, flash: 'no link on this line' }, action: null };
    }
    if (cur && ctx.tree?.jobs?.[cur]) {
      const jobUrl = ctx.tree.urls[cur];
      if (!jobUrl) return { ui: { ...ui, flash: 'no link for ' + cur.replace(/^job:/, 'job ') + ' yet (the watcher has not read this pipeline\'s jobs)' }, action: null };
      return { ui, action: { t: 'gl-link', kind: cmd === 'copy-url' ? 'copy-url' : 'open', url: jobUrl, label: ctx.tree.lane ? 'job ' + ctx.tree.jobs[cur].name : cur.replace(/^job:/, 'job ') } };
    }
    // enter on an MR: its agent's Terminal tab when a session is on its branch, else the browser
    if (cmd === 'focus' && t?.mr?.agentId) return { ui: { ...ui, known: landOnGl(ui.known, t) }, action: { t: 'focus', id: t.mr.agentId } };
    if (cmd === 'open' || cmd === 'copy-url' || cmd === 'focus') {
      const kind = cmd === 'copy-url' ? 'copy-url' : 'open';
      return t?.url ? { ui: { ...ui, known: landOnGl(ui.known, t) }, action: { t: 'gl-link', kind, url: t.url, label: glLabel(t) } } : { ui: { ...ui, flash: 'no link on this line' }, action: null };
    }
    if (t?.mr && MR_CMDS.has(cmd)) mrId = 'mr:' + t.ref.id;
    else if (SESSION_ONLY.has(cmd)) return { ui: { ...ui, flash: (ch ?? cmd) + ': sessions only, not a GitLab line' }, action: null };
  }
  const sel = ui.tab === 'agents' ? ctx.order.find((r) => r.s.id === ui.selectedId) ?? null : null;
  const id = mrId ?? (sel?.ci ? sel.s.id : null);
  switch (cmd) {
    case 'resume': case 'dismiss': {
      const e = resumeSel(ui, ctx);
      if (!e) return { ui: { ...ui, flash: (ch ?? cmd) + ': ' + (cmd === 'resume' ? 'reopens' : 'dismisses') + ' a TO RESUME row only' }, action: null };
      return { ui, action: cmd === 'resume' ? { t: 'resume', ids: [e.id] } : { t: 'dismiss', id: e.id, on: !e.dismissed } };
    }
    case 'resume-all': {
      const list = ctx.resumePending ?? [];
      if (!list.length) return { ui: { ...ui, flash: 'nothing to resume' }, action: null };
      const n = list.length;
      return { ui: { ...ui, confirm: { text: 'reopen all ' + n + ' unfinished session' + (n === 1 ? '' : 's') + ' (claude --resume, a new Terminal tab each)?', action: { t: 'resume', ids: list.map((x) => x.id) } } }, action: null };
    }
    case 'show-dismissed': return { ui: { ...ui, showDismissed: !ui.showDismissed, flash: ui.showDismissed ? 'dismissed sessions hidden' : 'dismissed sessions shown in TO RESUME (dim): x brings one back' }, action: null };
    case 'group': return { ui: { ...ui, group: ui.group === 'state' ? 'project' : 'state' }, action: null };
    case 'show-archived': return { ui: { ...ui, showArchived: !ui.showArchived }, action: null };
    case 'quiet': return { ui, action: { t: 'quiet' } };
    case 'settings': return openSettings(ui);
    case 'focus': return { ui: { ...ui, known: landOn(ui.known, sel) }, action: sel ? { t: 'focus', id: sel.s.id } : null };
    case 'phase': {
      if (!sel) return { ui: { ...ui, flash: 'no session selected' }, action: null };
      const cur = ui.phases.find((p) => p.id === sel.s.phase?.id) ?? ui.phases[0];
      return { ui: { ...ui, flash: null, picker: { id: sel.s.id, q: '', at: cur?.arg ?? null } }, action: null };
    }
    // a TO RESUME row renames too: its name is written to the transcript (rename-run.ts renameEnded)
    case 'rename': {
      const ended = sel ? null : resumeSel(ui, ctx);
      if (!sel && !ended) return { ui: { ...ui, flash: 'no session selected' }, action: null };
      return { ui: { ...ui, flash: null, prompt: { kind: 'rename', id: sel ? sel.s.id : ended!.id, label: 'rename', buf: renamePrefill(sel ? sel.s.title : ended!.title) } }, action: null };
    }
    case 'suggest': {
      const ended = sel ? null : resumeSel(ui, ctx);
      if (!sel && !ended) return { ui: { ...ui, flash: 'no session selected' }, action: null };
      const sid = sel ? sel.s.id : ended!.id;
      return { ui: { ...ui, flash: null, prompt: { kind: 'rename', id: sid, label: 'rename', buf: '', busy: true } }, action: { t: 'suggest-name', id: sid } };
    }
    case 'pin': return { ui, action: sel ? { t: 'pin', id: sel.s.id } : null };
    case 'link-mr': case 'unlink-mr': {
      if (!sel) return { ui: { ...ui, flash: 'no session selected' }, action: null };
      const off = cmd === 'unlink-mr';
      const only = off && sel.links?.length === 1 ? String(sel.links[0].iid) : '';
      return { ui: { ...ui, flash: null, prompt: { kind: off ? 'unlink' : 'link', id: sel.s.id, label: (off ? 'unlink' : 'link') + ' MR !', buf: only } }, action: null };
    }
    case 'archive': return { ui, action: sel ? { t: 'archive', id: sel.s.id } : null };
    case 'ci:brief': case 'ci:comments': case 'ci:classifier': case 'ci:retry': case 'ci:merge':
      return { ui, action: mrId ? { t: 'ci', id: mrId, kind: cmd.slice(3) as CiKey } : sel ? { t: 'ci', id: sel.s.id, kind: cmd.slice(3) as CiKey } : null };
    case 'snooze:time': case 'snooze:change':
      return { ui, action: id ? { t: 'snooze', id, mode: cmd === 'snooze:time' ? 'time' : 'change' } : null };
    case 'open': case 'copy-url':
      return { ui, action: id ? { t: 'link', id, kind: cmd } : null };
    case 'write:draft': case 'write:reviewer': case 'write:label-add': case 'write:label-remove': case 'write:resolve':
      // checked before the row is: a refusal must read the same wherever the cursor is, and no write path may open while the switch is off
      if (!ui.writeActions) return { ui: { ...ui, flash: WRITES_OFF }, action: null };
      if (!id) return { ui: { ...ui, flash: 'no merge request for this row' }, action: null };
      if (cmd === 'write:draft') return { ui, action: { t: 'write', id, kind: 'draft', arg: null } };
      return { ui: { ...ui, prompt: { ...PROMPTS[cmd], id, buf: '' } }, action: null };
  }
}

/**
 * Every key while the menu is open: arrows move, printable text filters, enter runs the highlighted entry, esc closes. The
 * highlight is a command, found again in the list each time: when it is gone (the list changed under the cursor) enter only
 * re-highlights the first entry and runs nothing, so a key never runs an entry other than the one highlighted.
 */
function menuKey(ui: UiState, m: { q: string; cmd: Cmd | null }, key: Key, ctx: DashCtx, now: number): Reduced {
  const entries = menuEntries(ui, ctx);
  const list = filterMenu(entries, m.q);
  const at = list.findIndex((e) => e.cmd === m.cmd);
  const shown = (q: string, cmd: Cmd | null): Reduced => ({ ui: { ...ui, flash: null, menu: { q, cmd } }, action: null });
  const first = (q: string): Cmd | null => filterMenu(entries, q)[0]?.cmd ?? null;
  const step = (d: number): Reduced => (list.length === 0 ? shown(m.q, null) : shown(m.q, list[Math.max(0, Math.min((at < 0 ? 0 : at) + d, list.length - 1))].cmd));
  switch (key.t) {
    case 'esc': return { ui: { ...ui, menu: null, flash: null }, action: null };
    case 'up': return step(-1);
    case 'down': return step(1);
    case 'backspace': { const q = m.q.slice(0, -1); return shown(q, first(q)); }
    case 'clear': return shown('', first(''));
    case 'wordback': { const q = dropWord(m.q); return shown(q, first(q)); }
    case 'char': return printable(key.ch) ? shown(m.q + key.ch, first(m.q + key.ch)) : { ui, action: null };
    case 'enter': {
      const closed: UiState = { ...ui, menu: null, flash: null };
      if (list.length === 0) return { ui: closed, action: null };
      if (at < 0) return shown(m.q, list[0].cmd);
      return runCmd(list[at].cmd, closed, ctx, null);
    }
    default: return { ui, action: null };
  }
}

/**
 * Every key while the phase picker is open: arrows move (j / k too while the filter is empty), printable text filters, enter
 * sets the highlighted phase, esc closes. Like the menu, enter on a highlight that vanished only re-highlights the first entry.
 */
function pickerKey(ui: UiState, p: PhasePicker, key: Key): Reduced {
  const list = filterPhases(ui.phases, p.q);
  const at = list.findIndex((e) => e.arg === p.at);
  const shown = (q: string, cur: string | null): Reduced => ({ ui: { ...ui, flash: null, picker: { ...p, q, at: cur } }, action: null });
  const first = (q: string): string | null => filterPhases(ui.phases, q)[0]?.arg ?? null;
  const step = (d: number): Reduced => (list.length === 0 ? shown(p.q, null) : shown(p.q, list[Math.max(0, Math.min((at < 0 ? 0 : at) + d, list.length - 1))].arg));
  switch (key.t) {
    case 'esc': return { ui: { ...ui, picker: null, flash: null }, action: null };
    case 'up': return step(-1);
    case 'down': return step(1);
    case 'backspace': { const q = p.q.slice(0, -1); return shown(q, first(q)); }
    case 'clear': return shown('', first(''));
    case 'wordback': { const q = dropWord(p.q); return shown(q, first(q)); }
    case 'char':
      if (p.q === '' && key.ch === 'j') return step(1);
      if (p.q === '' && key.ch === 'k') return step(-1);
      return printable(key.ch) ? shown(p.q + key.ch, first(p.q + key.ch)) : { ui, action: null };
    case 'enter': {
      const closed: UiState = { ...ui, picker: null, flash: null };
      if (list.length === 0) return { ui: closed, action: null };
      if (at < 0) return shown(p.q, list[0].arg);
      return { ui: closed, action: { t: 'phase', id: p.id, arg: list[at].arg } };
    }
    default: return { ui, action: null };
  }
}

/** What Option+Backspace / Ctrl-W leave of a text: without its last word (and the spaces before it). */
export const dropWord = (s: string): string => s.replace(/\s+$/, '').replace(/\S+$/, '');

const printable = (s: string) => s.length > 0 && [...s].every((c) => c.codePointAt(0)! >= 32 && c.codePointAt(0) !== 127);

/** Every key while a prompt is open: Esc closes the prompt (never quits), Enter submits, anything printable is text. */
function promptKey(ui: UiState, p: Prompt, key: Key): Reduced {
  const at = Math.min(p.cur ?? p.buf.length, p.buf.length);
  const set = (buf: string, cur = buf.length): Reduced => { const { busy: _wait, ...rest } = p; return { ui: { ...ui, flash: null, prompt: { ...rest, buf, cur } }, action: null }; };
  const wordStart = (): number => { let i = at; while (i > 0 && p.buf[i - 1] === ' ') i--; while (i > 0 && p.buf[i - 1] !== ' ') i--; return i; };
  const wordEnd = (): number => { let i = at; while (i < p.buf.length && p.buf[i] === ' ') i++; while (i < p.buf.length && p.buf[i] !== ' ') i++; return i; };
  switch (key.t) {
    case 'cancel':
    case 'esc': return { ui: { ...ui, prompt: null, flash: null }, action: null };
    case 'enter':
      if (p.kind === 'setting') {
        const d = findSetting(p.id, defsOf(ui));
        const v = d ? parseSetting(d, p.buf) : null;
        // a refused value keeps the prompt open and says why on its line
        if (!d || !v || !v.ok) return { ui: { ...ui, flash: v && !v.ok ? v.error : 'unknown setting' }, action: null };
        return { ui: { ...ui, prompt: null, flash: null }, action: { t: 'setting', id: d.id, value: v.value } };
      }
      if (p.kind === 'slacktoken') {
        const tok = p.buf.trim();
        if (!tok) return { ui: { ...ui, prompt: null, flash: 'nothing stored' }, action: null };
        // the buffer is never echoed back, not even in the refusal
        if (!tok.startsWith('xoxp-')) return { ui: { ...ui, flash: 'a user token starts with xoxp- (OAuth & Permissions, User OAuth Token)' }, action: null };
        return { ui: { ...ui, prompt: null, flash: 'checking the token …' }, action: { t: 'slack', op: 'token', token: tok } };
      }
      if (p.kind === 'status') {
        // ":rocket: text" picks the emoji, plain words get the speech balloon
        const m = /^:([a-z0-9_+'-]+):\s*(.*)$/i.exec(p.buf.trim());
        const text = (m ? m[2] : p.buf).trim();
        if (!text) return { ui: { ...ui, prompt: null, flash: 'nothing set' }, action: null };
        if (text.length > STATUS_MAX) return { ui: { ...ui, flash: 'Slack keeps 100 characters at most: that is ' + text.length }, action: null };
        return { ui: { ...ui, prompt: null, flash: 'setting …' }, action: { t: 'slack', op: 'say', code: m ? m[1].toLowerCase() : 'speech_balloon', text, dur: Math.min(ui.status?.dur ?? 0, STATUS_DURATIONS.length - 1) } };
      }
      if (p.kind === 'rename') return p.busy ? { ui: { ...ui, flash: 'asking haiku… (esc cancels, or type a name)' }, action: null } : { ui: { ...ui, prompt: null, flash: null }, action: { t: 'rename', id: p.id, name: p.buf } };
      if (p.kind === 'link' || p.kind === 'unlink') return p.buf.trim() ? { ui: { ...ui, prompt: null, flash: null }, action: { t: 'mr-link', id: p.id, text: p.buf, off: p.kind === 'unlink' } } : { ui: { ...ui, prompt: null, flash: 'nothing linked' }, action: null };
      if (p.kind === 'reply') return p.buf.trim() ? { ui: { ...ui, prompt: null, flash: null }, action: { t: 'channel-say', id: p.id, text: p.buf } } : { ui: { ...ui, prompt: null, flash: 'nothing sent' }, action: null };
      return { ui: { ...ui, prompt: null, flash: null }, action: { t: 'write', id: p.id, kind: p.kind as Exclude<WriteKind, 'draft'>, arg: p.buf } };
    // Tab asks Haiku for a name (the rename prompt only; the buffer is emptied while it thinks, typing or esc ends the wait)
    case 'tab':
      if (p.kind !== 'rename' || p.busy) return { ui, action: null };
      { const { cur: _cur, ...rest } = p; return { ui: { ...ui, flash: null, prompt: { ...rest, buf: '', busy: true } }, action: { t: 'suggest-name', id: p.id } }; }
    case 'backspace': return at ? set(p.buf.slice(0, at - 1) + p.buf.slice(at), at - 1) : { ui, action: null };
    case 'clear': return set('');
    case 'wordback': { const s = wordStart(); return set(p.buf.slice(0, s) + p.buf.slice(at), s); }
    case 'left': return set(p.buf, Math.max(0, at - 1));
    case 'right': return set(p.buf, Math.min(p.buf.length, at + 1));
    case 'home': return set(p.buf, 0);
    case 'end': return set(p.buf, p.buf.length);
    case 'wordleft': return set(p.buf, wordStart());
    case 'wordright': return set(p.buf, wordEnd());
    case 'char': return printable(key.ch) ? set(p.buf.slice(0, at) + key.ch + p.buf.slice(at), at + key.ch.length) : { ui, action: null };
    default: return { ui, action: null };
  }
}

/** Haiku answered (or did not) for the rename prompt of `id`: fills the prompt, only while it still waits (typed, esc, another session: the answer is dropped). */
export function applySuggestion(ui: UiState, id: string, name: string | null, why = 'no suggestion'): UiState {
  const p = ui.prompt;
  if (!p || p.kind !== 'rename' || p.id !== id || !p.busy) return ui;
  return name ? { ...ui, flash: null, prompt: { ...p, busy: false, buf: name } } : { ...ui, flash: why, prompt: { ...p, busy: false } };
}

/**
 * a / d / r in the focused Wants block of a session with a live channel (the only place these keys exist). a and d answer the
 * request shown, bound to its id; r opens a one-line reply.
 */
function channelKey(ui: UiState, sel: DashRow, ch: 'a' | 'd' | 'r'): Reduced {
  if (ch === 'r') return { ui: { ...ui, prompt: { kind: 'reply', id: sel.s.id, label: 'reply ›', buf: '' } }, action: null };
  const req = channelRequest(sel);
  if (!req) return { ui: { ...ui, flash: 'no permission request from its channel: answer in its tab (enter)' }, action: null };
  return { ui, action: { t: 'channel-verdict', id: sel.s.id, requestId: req.request_id, behavior: ch === 'a' ? 'allow' : 'deny', tool: req.tool_name } };
}

/** Open the settings screen on its first setting. */
function openSettings(ui: UiState): Reduced {
  return { ui: { ...ui, flash: null, settings: { at: defsOf(ui)[0].id } }, action: null };
}

/** The settings screen's entries: the runner's list (with the project pins), else the curated keys. */
export const defsOf = (ui: Pick<UiState, 'settingDefs'>): SettingDef[] => (ui.settingDefs?.length ? ui.settingDefs : SETTINGS);

/** The value in effect for a setting, as the runner last mirrored it. */
const settingNow = (ui: UiState, d: SettingDef): unknown => ui.settingValues?.[d.id] ?? d.def;

/** Enter / space on a setting: a bool or an enum goes to its next value, a number opens the prompt. A value that needs a confirmation asks first. */
function activateSetting(ui: UiState, d: SettingDef): Reduced {
  if (d.kind === 'int' || d.kind === 'number') return { ui: { ...ui, flash: null, prompt: { kind: 'setting', id: d.id, label: d.id, buf: fmtSetting(settingNow(ui, d)) } }, action: null };
  const value = nextValue(d, settingNow(ui, d));
  const action = { t: 'setting', id: d.id, value } as const;
  if (d.confirmOn !== undefined && value === d.confirmOn) return { ui: { ...ui, flash: null, confirm: { text: d.confirm ?? 'change ' + d.id + '?', action } }, action: null };
  return { ui: { ...ui, flash: null }, action };
}

/** Every key while the settings screen is open: ↑↓ / j k move, enter / space / l change, r resets to the default, esc / h / , go back. */
function settingsKey(ui: UiState, st: { at: string }, key: Key): Reduced {
  const defs = defsOf(ui);
  const i = Math.max(0, defs.findIndex((d) => d.id === st.at));
  const d = defs[i];
  const to = (n: number): Reduced => ({ ui: { ...ui, flash: null, settings: { at: defs[Math.max(0, Math.min(n, defs.length - 1))].id } }, action: null });
  const back: Reduced = { ui: { ...ui, flash: null, settings: null }, action: null };
  switch (key.t) {
    case 'esc': case 'left': return back;
    case 'up': return to(i - 1);
    case 'down': return to(i + 1);
    case 'enter': case 'right': return activateSetting(ui, d);
    case 'char':
      if (key.ch === 'j') return to(i + 1);
      if (key.ch === 'k') return to(i - 1);
      if (key.ch === ' ' || key.ch === 'l') return activateSetting(ui, d);
      if (key.ch === 'h' || key.ch === ',') return back;
      if (key.ch === 'r') return { ui: { ...ui, flash: null }, action: { t: 'setting', id: d.id, value: d.def, reset: true } };
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    default: return { ui, action: null };
  }
}

/** The inbox entry under the cursor: the one chosen, else the newest. */
export function inboxCursor(st: { at: string | null }, ctx: Pick<DashCtx, 'inbox'>): InboxEntry | null {
  const list = ctx.inbox ?? [];
  return list.find((e) => e.id === st.at) ?? list[0] ?? null;
}

/** The inbox's keys: ↑↓ / jk move, enter goes there (and marks it read), a marks all read, esc / N / ← close, q quits. */
function inboxKey(ui: UiState, st: { at: string | null }, key: Key, ctx: DashCtx): Reduced {
  const list = ctx.inbox ?? [];
  const cur = inboxCursor(st, ctx);
  const i = cur ? list.indexOf(cur) : 0;
  const to = (n: number): Reduced => ({ ui: { ...ui, flash: null, inbox: { at: list[Math.max(0, Math.min(n, list.length - 1))]?.id ?? null } }, action: null });
  const close: Reduced = { ui: { ...ui, flash: null, inbox: null }, action: null };
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'esc': case 'left': return close;
    case 'up': return to(i - 1);
    case 'down': return to(i + 1);
    case 'pgup': return to(i - 10);
    case 'pgdn': return to(i + 10);
    case 'enter': case 'right':
      if (!cur) return { ui: { ...ui, flash: 'the inbox is empty' }, action: null };
      return { ui: { ...ui, flash: null, inbox: null }, action: { t: 'inbox-open', id: cur.id, session: cur.session ?? null, url: cur.url ?? null } };
    case 'char':
      if (key.ch === 'j') return to(i + 1);
      if (key.ch === 'k') return to(i - 1);
      if (key.ch === 'N' || key.ch === 'h') return close;
      if (key.ch === 'a') return { ui: { ...ui, flash: null }, action: { t: 'inbox-read-all' } };
      if (key.ch === 'q') return { ui, action: { t: 'quit' } };
      return { ui, action: null };
    default: return { ui, action: null };
  }
}

/** The y / N question: y runs the action, anything else drops it. */
function confirmKey(ui: UiState, c: NonNullable<UiState['confirm']>, key: Key): Reduced {
  if (key.t === 'char' && (key.ch === 'y' || key.ch === 'Y')) return { ui: { ...ui, confirm: null, flash: null }, action: c.action };
  return { ui: { ...ui, confirm: null, flash: 'cancelled' }, action: null };
}

/** A digit focuses the session with that number (sb list numbers) and lands the cursor on it; several digits when more than nine. */
function digit(ui: UiState, ch: string, ctx: DashCtx, now: number): Reduced {
  const all = ctx.visible.length ? ctx.visible : ctx.order;
  const prev = now - ui.digitAt > DIGIT_WAIT_MS ? '' : ui.digitBuf;
  for (const buf of [prev + ch, ch]) {
    if (buf === '0' || buf.startsWith('0')) continue;
    const exact = all.find((r) => String(r.s.number) === buf);
    const longer = all.some((r) => String(r.s.number).startsWith(buf) && String(r.s.number) !== buf);
    if (exact && !longer) return { ui: { ...reveal(ui, exact.s.id, ctx), digitBuf: '', flash: null }, action: { t: 'focus', id: exact.s.id } };
    if (exact || longer) return { ui: { ...ui, digitBuf: buf, digitAt: now, flash: null }, action: null };
  }
  return { ui: { ...ui, digitBuf: '', flash: 'no row ' + (prev + ch) }, action: null };
}

/** The pending digits ran out of time: focus the row they spell, if any. */
export function commitDigits(ui: UiState, ctxIn: DashCtx | DashRow[], now: number): Reduced {
  if (!ui.digitBuf || now - ui.digitAt < DIGIT_WAIT_MS) return { ui, action: null };
  const ctx = toCtx(ctxIn);
  const all = ctx.visible.length ? ctx.visible : ctx.order;
  const hit = all.find((r) => String(r.s.number) === ui.digitBuf);
  return { ui: hit ? { ...reveal(ui, hit.s.id, ctx), digitBuf: '' } : { ...ui, digitBuf: '' }, action: hit ? { t: 'focus', id: hit.s.id } : null };
}
