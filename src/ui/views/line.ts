/**
 * The opened line of the Board (a session, a merge request with no session, or a session to resume): its drawing, and what
 * each command does for one line. The command table lives here so the action list of the opened line and ctrl+k never
 * disagree. The detail fills the box it is given; the actions sit behind `;`. Pure: the transcript comes in through `peek`.
 */
import type { Action, Cmd, PhaseChoice } from '../../dash/keys.ts';
import type { PeekItem } from '../../dash/peek.ts';
import { inlineMd, renderMarkdown } from '../../dash/markdown.ts';
import { ccSplit } from '../../dash/glrow.ts';
import { stripSgr, strWidth } from '../../dash/text.ts';
import { sanitize } from '../../gitlab/sanitize.ts';
import { formatAge } from '../../render.ts';
import { renamePrefill } from '../../rename.ts';
import type { Canvas } from '../canvas.ts';
import { drawRows, type Row, type Seg } from '../list.ts';
import { CORD, INK, gaugeColor } from '../theme.ts';
import type { Act, Hit } from '../view.ts';
import { writeAct } from './mr.ts';

export type Glyph = '●' | '◐' | '✗' | '‖' | '○';

/** What a cord asks of the eye: failed, waits for the user, running, good to go; null: nothing, it stays grey. */
export type Tone = 'bad' | 'wait' | 'run' | 'ok' | null;

/** Where a line's cord ends (0 coding .. 5 production), how, and what happens next. */
export interface Cord { at: number; end: Glyph; note: string; bad: boolean; dashed: boolean; tone: Tone }

export const toneColor = (t: Tone): string => (t === 'bad' ? CORD.red : t === 'wait' ? CORD.sun : t === 'run' ? CORD.sky : t === 'ok' ? CORD.lime : INK.mut);

export const STAGES = ['coding', 'checks', 'review', 'train', 'staging', 'production'] as const;
export const STAGES_SHORT = ['code', 'checks', 'review', 'train', 'stage', 'prod'] as const;

export interface JobBar { stage: string; name: string; status: string; startedAt: number | null; duration: number | null }

/** Why a merge request is red, as far as the watcher's caches say. */
export interface RedView {
  job: string;
  verdict: string;
  alsoOnMaster: boolean;
  alsoOn: number[];
  spec: string | null;
  trace: string[];
  jobs: JobBar[];
  failedAt: number | null;
}

export interface MrView {
  /** "group/project!iid" as GitLab writes it. */
  key: string;
  iid: number;
  title: string;
  url: string | null;
  state: string;
  open: boolean;
  project: string;
  /** The id the ci and snooze actions take (the session, or "mr:<key>"); null: no pipeline data for it. */
  ciId: string | null;
  snoozed: boolean;
  retryAllowed: boolean;
  unresolved: number;
  red: RedView | null;
  /** The pipeline's jobs, as far as they are read. */
  jobs: JobBar[];
  /** Jobs finished over jobs to run, while a pipeline is read. */
  progress: { done: number; total: number } | null;
}

/** A permission request a live channel holds. `complete`: what arrived is the whole call, nothing cut, nothing hidden. */
export interface RequestView { id: string; tool: string; text: string; complete: boolean }

export interface LineInfo {
  /** The session id, or "mr:<mr key>" for a merge request with no session. */
  id: string;
  kind: 'session' | 'mr';
  n: number | null;
  emoji: string;
  title: string;
  /** A cloud session, and what it last said of itself: there is no transcript to read on this Mac. */
  cloud?: boolean;
  about?: string;
  project: string;
  worktree: string | null;
  branch: string | null;
  state: string;
  stateWord: string;
  /** What it does now, in a few words. */
  sub: string;
  /** The same when the session says it itself (its summary, its background tasks), never the start of its last message. */
  doing: string;
  cost: number | null;
  ctxPct: number | null;
  ctxTokens: number | null;
  coldInMs: number | null;
  coldMin: number | null;
  since: number | null;
  lastActivityAt: number | null;
  helpers: number;
  background: number;
  ports: string[];
  next: string | null;
  phase: string | null;
  unseen: boolean;
  pinned: boolean;
  archived: boolean;
  /** A channel that has delivered something: replies and verdicts can reach the session. */
  channel: boolean;
  /** A channel server runs but has delivered nothing: an org policy may block it. */
  channelUnproven: boolean;
  /** Other sessions editing the same files. */
  shares: number;
  request: RequestView | null;
  /** The pending question or prompt in full when no channel holds it; null when nothing waits. */
  wants: { what: string; text: string } | null;
  cord: Cord;
  /** The MR the cord follows. */
  mr: MrView | null;
  mrs: MrView[];
}

export interface ResumeInfo {
  id: string;
  title: string;
  emoji: string;
  folder: string;
  endedAt: number;
  next: string | null;
  mrText: string | null;
  mrBad: boolean;
  lastState: string;
  dismissed: boolean;
  mr: { key: string; iid: number; url: string | null } | null;
}

export type Target = { kind: 'line'; line: LineInfo } | { kind: 'resume'; entry: ResumeInfo };

export const money = (n: number): string => '$' + n.toFixed(2);
export const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export const one = (s: string | null | undefined): string => sanitize(s ?? '').replace(/\s+/g, ' ').trim();
export const plural = (n: number, word: string): string => n + ' ' + word + (n === 1 ? '' : 's');

/**
 * Wraps without losing a character: breaks after a space when one is there, else mid-word. A command shown for approval
 * must read exactly as it will run, so the word wrapper that drops spaces and cuts long words cannot be used.
 */
export function hardWrap(text: string, w: number): string[] {
  const width = Math.max(1, w);
  const out: string[] = [];
  for (const para of text.replace(/\t/g, '    ').split('\n')) {
    let line: string[] = [];
    let used = 0;
    for (const ch of para) {
      const n = strWidth(ch);
      if (used + n > width && line.length) {
        const sp = line.lastIndexOf(' ');
        const cut = sp > width / 2 ? sp + 1 : line.length;
        out.push(line.slice(0, cut).join(''));
        line = line.slice(cut);
        used = strWidth(line.join(''));
      }
      line.push(ch);
      used += n;
    }
    out.push(line.join(''));
  }
  return out;
}

/** A merge request's title in `width` cells: the "fix(scope): " prefix goes before any of the words do. */
export const fitTitle = (lead: string, title: string, width: number): string => lead + (strWidth(lead + title) > width ? ccSplit(title).rest : title);

// ---------- commands ----------

export interface LineCommand {
  cmd: Cmd;
  label: string;
  key?: string;
  act: Act;
  /** false: the act only says why it cannot be done; the action list leaves it out, ctrl+k keeps it. */
  ok: boolean;
}

const run = (action: NonNullable<Action>): Act => ({ t: 'do', action });
const say = (text: string): Act => ({ t: 'flash', text });
const goBoard = (open: string): Act => ({ t: 'go', view: 'board', open });
const renameAsk = (id: string, title: string, asking = false): Act => ({ t: 'ask', label: 'rename', value: renamePrefill(title), session: id, asking, then: (v) => (v ? run({ t: 'rename', id, name: v }) : null) });

const bangOf = (iid: number | null): string => (iid === null ? 'the merge request' : '!' + iid);
const WRITE_LABEL = [
  ['write:draft', (iid: number | null) => 'Toggle draft of ' + bangOf(iid)],
  ['write:reviewer', (iid: number | null) => 'Add a reviewer to ' + bangOf(iid)],
  ['write:label-add', (iid: number | null) => 'Add a label to ' + bangOf(iid)],
  ['write:label-remove', (iid: number | null) => 'Remove a label from ' + bangOf(iid)],
  ['write:resolve', (iid: number | null) => 'Resolve a thread of ' + bangOf(iid)],
] as const;

export const CI_LABEL = {
  'ci:brief': 'Copy the failure brief',
  'ci:comments': 'Copy the review comments',
  'ci:classifier': 'Copy the ci-failures command',
  'ci:retry': 'Copy the retry command',
  'ci:merge': 'Copy the merge command',
} as const;

/** Every command for one line, in the action list's order. Always the same set, so ctrl+k can say why one is not available. */
export function lineCommands(t: Target, phases: PhaseChoice[], writes: boolean): LineCommand[] {
  const out: LineCommand[] = [];
  const add = (cmd: Cmd, label: string, act: Act, key?: string, ok = true) => out.push({ cmd, label, act, ok, ...(key ? { key } : {}) });
  const no = (cmd: Cmd, label: string, why: string, key?: string) => add(cmd, label, say(why), key, false);

  if (t.kind === 'resume') {
    const e = t.entry;
    add('resume', 'Reopen it', { t: 'confirm', text: 'Reopen "' + e.title + '"? claude --resume in a new Terminal tab, in ' + e.folder, action: { t: 'resume', ids: [e.id] } }, 'R');
    add('dismiss', e.dismissed ? 'Bring it back' : 'Dismiss it', run({ t: 'dismiss', id: e.id, on: !e.dismissed }), 'x');
    add('rename', 'Rename it', renameAsk(e.id, e.title), 'n');
    add('suggest', 'Suggest a name (Haiku)', renameAsk(e.id, e.title, true));
    if (e.mr) {
      const url = e.mr.url;
      if (url) {
        add('open', 'Open !' + e.mr.iid, run({ t: 'gl-link', kind: 'open', url, label: '!' + e.mr.iid }), 'o');
        add('copy-url', 'Copy the link of !' + e.mr.iid, run({ t: 'gl-link', kind: 'copy-url', url, label: '!' + e.mr.iid }), 'y');
      }
    }
    for (const c of ['focus', 'phase', 'pin', 'archive', 'link-mr', 'unlink-mr'] as const) no(c, c === 'focus' ? 'Go to its tab' : c, 'this session has ended: reopen it first');
    return out;
  }

  const l = t.line;
  const session = l.kind === 'session';
  const sessionOnly = 'no session owns this merge request';
  if (session) add('focus', l.cloud ? 'Open in the Claude app' : 'Go to its tab', run({ t: 'focus', id: l.id }), 'enter');
  else no('focus', 'Go to its tab', sessionOnly);
  if (session) {
    add('rename', 'Rename it', renameAsk(l.id, l.title), 'n');
    add('suggest', 'Suggest a name (Haiku)', renameAsk(l.id, l.title, true));
    add('phase', 'Set the phase', { t: 'pick', title: 'Phase of ' + l.title, options: phases.map((p) => ({ label: p.emoji + ' ' + p.label, act: run({ t: 'phase', id: l.id, arg: p.arg }) })) }, 'e');
    add('pin', l.pinned ? 'Unpin' : 'Pin to the top', run({ t: 'pin', id: l.id }), 'p');
    add('archive', l.archived ? 'Unarchive' : 'Archive', run({ t: 'archive', id: l.id }));
    add('link-mr', 'Link a merge request', { t: 'ask', label: 'link MR !', then: (v) => (v ? run({ t: 'mr-link', id: l.id, text: v, off: false }) : null) });
    if (l.mrs.length) add('unlink-mr', 'Unlink a merge request', { t: 'ask', label: 'unlink MR !', value: l.mrs.length === 1 ? String(l.mrs[0].iid) : '', then: (v) => (v ? run({ t: 'mr-link', id: l.id, text: v, off: true }) : null) });
    else no('unlink-mr', 'Unlink a merge request', 'no merge request is linked to it');
  } else {
    for (const c of ['rename', 'suggest', 'phase', 'pin', 'archive', 'link-mr', 'unlink-mr'] as const) no(c, c, sessionOnly);
  }

  const open = l.mrs.filter((m) => m.open);
  if (open.length === 1) add('jump', 'Show !' + open[0].iid + ' in Ship', { t: 'go', view: 'ship', open: 'mr:' + open[0].key }, 'm');
  else if (open.length > 1) add('jump', 'Show a merge request in Ship', { t: 'pick', title: 'Show in Ship', options: open.map((m) => ({ label: '!' + m.iid + ' ' + m.title, note: m.state, act: { t: 'go', view: 'ship', open: 'mr:' + m.key } })) }, 'm');
  else no('jump', 'Show in Ship', l.mrs.length ? 'Ship lists open merge requests only' : 'no merge request is linked to it', 'm');

  const mr = l.mr;
  const noMr = 'no merge request on this line';
  if (mr && mr.ciId) {
    const ci = (cmd: keyof typeof CI_LABEL, key?: string) => add(cmd, CI_LABEL[cmd] + ' of !' + mr.iid, run({ t: 'ci', id: mr.ciId!, kind: cmd.slice(3) as 'brief' }), key);
    if (mr.red) ci('ci:brief', 's');
    else no('ci:brief', CI_LABEL['ci:brief'], '!' + mr.iid + ' has no failed job', 's');
    ci('ci:comments', 'C');
    ci('ci:classifier', 'c');
    if (mr.retryAllowed) ci('ci:retry');
    else no('ci:retry', CI_LABEL['ci:retry'], 'the verdict of !' + mr.iid + ' allows no retry');
    ci('ci:merge', 'M');
    add('snooze:time', mr.snoozed ? 'Unsnooze its alerts' : 'Snooze its alerts', run({ t: 'snooze', id: mr.ciId, mode: 'time' }), 'z');
    if (!mr.snoozed) add('snooze:change', 'Snooze until it changes', run({ t: 'snooze', id: mr.ciId, mode: 'change' }), 'Z');
    else no('snooze:change', 'Snooze until it changes', '!' + mr.iid + ' is already snoozed', 'Z');
  } else {
    const why = mr ? 'no pipeline data for !' + mr.iid + ' yet' : noMr;
    for (const c of ['ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge'] as const) no(c, CI_LABEL[c], why);
    no('snooze:time', 'Snooze its alerts', why, 'z');
    no('snooze:change', 'Snooze until it changes', why, 'Z');
  }
  if (mr && mr.ciId) {
    const ref = { id: mr.ciId, iid: mr.iid, unresolved: mr.unresolved };
    for (const [cmd, label] of WRITE_LABEL) {
      const act = writeAct(cmd, ref, writes);
      add(cmd, label(mr.iid), act, undefined, act.t !== 'flash');
    }
  } else {
    const why = mr ? 'no pipeline data for !' + mr.iid + ' yet' : noMr;
    for (const [cmd, label] of WRITE_LABEL) no(cmd, label(null), why);
  }
  if (mr?.url) {
    add('open', 'Open !' + mr.iid + ' in GitLab', run({ t: 'gl-link', kind: 'open', url: mr.url, label: '!' + mr.iid }), 'o');
    add('copy-url', 'Copy the link of !' + mr.iid, run({ t: 'gl-link', kind: 'copy-url', url: mr.url, label: '!' + mr.iid }), 'y');
  } else {
    no('open', 'Open in GitLab', mr ? 'no link for !' + mr.iid : noMr, 'o');
    no('copy-url', 'Copy the link', mr ? 'no link for !' + mr.iid : noMr, 'y');
  }
  return out;
}

export interface ActionItem { label: string; key?: string; act: Act }

/** Writing to a session needs a channel that has delivered something; without one the user types in the tab. */
export function replyAct(l: LineInfo): Act {
  if (!l.channel) return say('no channel: write to it in its tab (enter)');
  return { t: 'ask', label: 'write to ' + l.title, then: (v) => (v ? run({ t: 'channel-say', id: l.id, text: v }) : null) };
}

/** A merge request with no session: pick a live one and send it the failure in a line the user can still edit. */
export function sendAct(l: LineInfo, sessions: LineInfo[]): Act {
  const live = sessions.filter((s) => s.kind === 'session' && s.channel);
  if (!live.length) return say('no session has a channel: copy the brief (s) and paste it in a tab');
  const mr = l.mr!;
  const text = (mr.red ? 'Checks failed on !' + mr.iid + ' (job ' + mr.red.job + ')' : 'Please look at !' + mr.iid + ' ' + mr.title) + (mr.url ? ': ' + mr.url : '');
  return {
    t: 'pick', title: 'Send !' + mr.iid + ' to a session',
    options: live.map((s) => ({ label: s.n + ' ' + s.title, act: { t: 'ask', label: 'send to ' + s.title, value: text, then: (v: string) => (v ? run({ t: 'channel-say', id: s.id, text: v }) : null) } })),
  };
}

/** The opened line's action list: what can be done, in order. */
export function actionItems(t: Target, phases: PhaseChoice[], sessions: LineInfo[], writes: boolean): ActionItem[] {
  const cmds = lineCommands(t, phases, writes).filter((c) => c.ok);
  const items: ActionItem[] = cmds.map((c) => ({ label: c.label, act: c.act, ...(c.key ? { key: c.key } : {}) }));
  if (t.kind === 'line') {
    const l = t.line;
    if (l.kind === 'session') {
      if (l.channel) items.splice(1, 0, { label: 'Write to it', key: 'r', act: replyAct(l) });
      items.push({ label: 'Tear down its worktree', act: run({ t: 'teardown-plan', id: l.id }) });
    } else if (sessions.some((s) => s.channel)) items.unshift({ label: 'Send it to a session', key: 'r', act: sendAct(l, sessions) });
  }
  return items;
}

// ---------- drawing ----------

const paint = (code: string, s: string): string => '\x1b[' + code + 'm' + s + '\x1b[0m';

interface Said { text: string; fg?: string; ansi?: boolean }

const bare = (_code: string, s: string): string => s;

/** A conversation as lines: what was said, tool calls as a count, a blank only before the user speaks again. */
export function transcript(items: PeekItem[], w: number): Said[] {
  const rows: Said[] = [];
  let run = 0;
  const flush = () => { if (run) rows.push({ text: '⚙ ' + plural(run, 'tool call'), fg: INK.dim }); run = 0; };
  for (const it of items) {
    if (it.k === 'tool') { run++; continue; }
    flush();
    const text = sanitize(it.text);
    if (it.k === 'assistant') {
      for (const l of renderMarkdown(text, w, paint)) {
        // a table row reads as columns, not as pipes
        const plain = stripSgr(l);
        rows.push(plain.startsWith('|') ? { text: plain.replace(/^\|\s*|\s*\|$/g, '').replace(/\s*\|\s*/g, '   ') } : { text: l, ansi: true });
      }
    } else if (it.k === 'user') {
      if (rows.length) rows.push({ text: '' });
      for (const [i, l] of hardWrap(inlineMd(text.replace(/\s+/g, ' '), bare), w - 5).entries()) rows.push({ text: (i ? '     ' : 'You: ') + l, fg: INK.mut });
      rows.push({ text: '' });
    } else {
      const flat = text.replace(/\s+/g, ' ');
      // a tool at work asks nothing of the user (a permission is shown above, as a request): one grey line
      if (flat.startsWith('waiting on ')) { rows.push({ text: 'Running ' + flat.slice(11), fg: INK.dim }); continue; }
      // the others already say what they are ("plan approval: …", "? …")
      const said = flat.replace(/^\? /, 'asks: ');
      for (const l of hardWrap(said.charAt(0).toUpperCase() + said.slice(1), w)) rows.push({ text: l, fg: CORD.sun });
    }
  }
  flush();
  while (rows.length && !rows[rows.length - 1].text) rows.pop();
  return rows;
}

export interface OpenState { action: number; scroll: number; menu: boolean }

export interface OpenDrawn { action: number; scroll: number;
  hits: Hit[];
  /** The request id whose full text is on screen: only then may a or d answer it. */
  shown: string | null;
}

export interface OpenInput {
  now: number;
  target: Target;
  peek: PeekItem[];
  actions: ActionItem[];
  state: OpenState;
  /** Where to draw: the right of the list, or the whole body on a narrow window. */
  box: { x: number; y: number; w: number; h: number };
}

export const STATE_SENTENCE: Record<string, string> = { 'needs-you': 'Waits for you', working: 'Working', done: 'Finished', idle: 'Idle', failed: 'Failed', stuck: 'Stuck', shipping: 'Shipping' };

/** The widest prose gets: longer lines are harder to read. */
const PROSE = 140;

/** How full the context is, in grey until it asks for something. */
export const ctxColor = (pct: number): string => (pct >= 70 ? gaugeColor(pct) : INK.mut);

/** A green bar of `n` cells for jobs finished over jobs to run. */
export const jobBar = (done: number, total: number, n: number): Seg[] => {
  const full = Math.round((n * done) / Math.max(1, total));
  return [{ text: '━'.repeat(full), color: CORD.lime }, { text: '━'.repeat(n - full), color: INK.line }];
};

/** The second header line: every figure once, each a group of pieces that wraps as one. */
function facts(t: Target, now: number): Seg[][] {
  const out: Seg[][] = [];
  const add = (text: string, color: string = INK.mut) => out.push([{ text, color }]);
  if (t.kind === 'resume') {
    const e = t.entry;
    add('Ended ' + formatAge(Math.max(0, now - e.endedAt)) + ' ago');
    add('in ' + e.folder);
    add('left ' + e.lastState);
    if (e.mrText) add(e.mrText, e.mrBad ? CORD.red : INK.mut);
    if (e.dismissed) add('dismissed');
    return out;
  }
  const l = t.line;
  if (l.kind === 'mr') {
    const red = l.mr?.red;
    add(red ? 'Checks failed' + (red.failedAt ? ' ' + formatAge(Math.max(0, now - red.failedAt)) + ' ago' : '') : l.cord.note ? l.cord.note.charAt(0).toUpperCase() + l.cord.note.slice(1) : 'Open', red ? CORD.red : toneColor(l.cord.tone));
    add('no session owns it');
    add(l.project);
    return out;
  }
  add((STATE_SENTENCE[l.state] ?? l.state) + (l.since !== null ? ' for ' + formatAge(Math.max(0, now - l.since)) : ''), l.state === 'needs-you' ? CORD.sun : l.state === 'failed' || l.state === 'stuck' ? CORD.red : l.state === 'working' ? CORD.sky : INK.mut);
  if (l.state === 'failed' || l.state === 'stuck') add(l.sub, CORD.red);
  // a session that only waits on its background tasks names them as what it does
  else if (l.doing && !(l.background && /background/i.test(l.doing))) add(l.doing);
  if (l.phase) add(l.phase);
  add(l.project + (l.worktree && l.worktree !== l.project ? ', worktree ' + l.worktree : ''));
  if (!l.cloud) add(l.cost !== null ? money(l.cost) : 'cost not read yet');
  const tokens = l.ctxTokens !== null ? Math.round(l.ctxTokens / 1000) + 'k tokens' : '';
  if (!l.cloud) add(l.ctxPct !== null ? 'context ' + Math.round(l.ctxPct) + '%' + (tokens ? ', ' + tokens : '') : 'context ' + (tokens || 'not read yet'), l.ctxPct !== null ? ctxColor(l.ctxPct) : INK.mut);
  const main = l.mr;
  for (const mr of [...(main ? [main] : []), ...l.mrs.filter((x) => x.key !== main?.key)]) {
    const note = mr === main ? l.cord.note || mr.state : mr.red ? 'checks failed' : mr.state;
    const color = mr === main ? toneColor(l.cord.tone) : mr.red ? CORD.red : INK.mut;
    const pr = mr === main && l.cord.at === 1 && l.cord.end === '◐' ? mr.progress : null;
    out.push([{ text: '!' + mr.iid + ' ' + note, color }, ...(pr ? [{ text: ' ', color }, ...jobBar(pr.done, pr.total, 16)] : [])]);
  }
  // Claude reports no branch for most cloud sessions, so an unlinked one may well have an MR
  if (!l.mrs.length) add(l.cloud ? 'no merge request linked (; links one)' : 'no merge request yet');
  if (l.coldInMs !== null) add('cache goes cold in ' + formatAge(l.coldInMs));
  else if (l.coldMin !== null) add('cache cold for ' + formatAge(l.coldMin * 60_000));
  if (l.helpers) add(plural(l.helpers, 'helper') + ' running');
  if (l.background) add(plural(l.background, 'background task'));
  if (l.ports.length) add('ports ' + l.ports.join(' '));
  if (l.channel) add('channel live');
  else if (l.channelUnproven) add('channel not confirmed');
  if (l.pinned) add('pinned');
  if (l.shares) add('same files as ' + plural(l.shares, 'other session'), CORD.sun);
  return out;
}

/** Title and figures. Returns the first free row. */
function header(cv: Canvas, box: OpenInput['box'], title: string, t: Target, now: number): number {
  const { x, y: top, w } = box;
  cv.text(x, top, title, INK.ink, { bold: true, max: w });
  let cx = x;
  let y = top + 1;
  for (const f of facts(t, now)) {
    const need = f.reduce((n, s) => n + strWidth(s.text), 0) + (cx > x ? 3 : 0);
    if (cx > x && cx + need > x + w) { cx = x; y++; }
    if (cx > x) cx = cv.text(cx, y, ' · ', INK.dim);
    for (const s of f) cx = cv.text(cx, y, s.text, s.color, { max: Math.max(0, x + w - cx) });
  }
  return y + 2;
}

/** The cord of one line across at most `w` cells, with stage names under it: the passed part is a green bar. */
function stageCord(cv: Canvas, x: number, y: number, w: number, c: Cord): void {
  const gap = Math.max(8, Math.min(16, Math.floor((w - 11) / 5)));
  const labels = gap >= 12 ? STAGES : STAGES_SHORT;
  for (let j = 0; j < 6; j++) {
    const px = x + j * gap;
    if (j < c.at) cv.text(px, y, '━'.repeat(gap), CORD.lime);
    const here = c.tone ? toneColor(c.tone) : CORD.lime;
    cv.text(px, y, j < c.at ? '●' : j === c.at ? c.end : '○', j < c.at ? CORD.lime : j === c.at ? here : INK.line, { bold: true });
    cv.text(px, y + 1, labels[j], j <= c.at ? INK.mut : INK.dim);
  }
}

/** The action list, over the right side of the detail. */
function menu(cv: Canvas, i: OpenInput, hits: Hit[]): number {
  const n = i.actions.length;
  const action = Math.max(0, Math.min(i.state.action, n - 1));
  if (!i.state.menu) return action;
  const { x, y, w, h } = i.box;
  const boxW = Math.min(52, w);
  const bx = x + w - boxW;
  const boxH = Math.min(n + 2, h);
  cv.fill(bx, y, boxW, boxH, INK.up);
  cv.text(bx + 3, y, 'Actions', INK.ink, { bold: true });
  const rows: Row[] = i.actions.map((a, k) => ({ key: 'act:' + k, segs: [{ text: a.label, color: INK.ink }], ...(a.key ? { right: [{ text: a.key, color: INK.dim }] } : {}) }));
  hits.push(...drawRows(cv, rows, { x: bx + 3, y: y + 1, w: boxW - 6, h: boxH - 1 }, 'act:' + action, true));
  return action;
}

/** The pipeline's jobs on one time axis, failed and running ones first to stay when they do not all fit. */
function jobChart(cv: Canvas, x: number, y: number, w: number, h: number, jobs: JobBar[], now: number): number {
  if (!jobs.length) { cv.text(x, y, 'The pipeline\'s jobs are not read yet.', INK.dim); return y + 1; }
  const timed = jobs.filter((j) => j.startedAt !== null);
  const t0 = Math.min(...timed.map((j) => j.startedAt!));
  const len = (j: JobBar) => (j.duration !== null ? j.duration * 1000 : j.status === 'running' && j.startedAt !== null ? Math.max(0, now - j.startedAt) : 0);
  const span = timed.length ? Math.max(60_000, ...timed.map((j) => j.startedAt! - t0 + len(j))) : 60_000;
  const nameW = Math.max(12, Math.min(36, Math.floor(w * 0.26)));
  const stageW = Math.max(8, Math.min(12, Math.floor(w * 0.14)));
  const barX = x + stageW + nameW + 9;
  const barW = Math.max(6, x + w - barX);
  const room = Math.max(1, h - 2);
  const keep = jobs.length <= room ? jobs : (() => {
    const rank = (j: JobBar) => (j.status === 'failed' ? 0 : j.status === 'running' ? 1 : 2);
    const chosen = new Set([...jobs].sort((a, b) => rank(a) - rank(b)).slice(0, Math.max(1, room - 1)));
    return jobs.filter((j) => chosen.has(j));
  })();
  const mins = span / 60_000;
  const step = [1, 2, 5, 10, 15, 30, 60].find((s) => mins / s <= Math.max(2, barW / 8)) ?? 60;
  for (let m = 0; m <= mins; m += step) cv.text(barX + Math.round((m / mins) * (barW - 1)), y, String(m), INK.dim);
  cv.text(x + stageW, y, 'minutes', INK.dim);
  let row = y + 1;
  let stage = '';
  for (const j of keep) {
    const bad = j.status === 'failed';
    const color = bad ? CORD.red : j.status === 'success' ? CORD.lime : j.status === 'running' ? CORD.sky : INK.dim;
    if (j.stage !== stage) { cv.text(x, row, j.stage, INK.mut, { max: stageW - 1 }); stage = j.stage; }
    const g = bad ? '✗ ' : j.status === 'success' ? '✓ ' : j.status === 'running' ? '◐ ' : '○ ';
    cv.text(x + stageW, row, g + j.name, bad ? CORD.red : INK.ink, { bold: bad, max: nameW - 1 });
    const d = len(j);
    cv.text(x + stageW + nameW, row, d ? duration(d) : j.status, INK.mut, { max: 8 });
    if (j.startedAt !== null) {
      const from = Math.round(((j.startedAt - t0) / span) * barW);
      cv.text(barX + Math.min(from, barW - 1), row, '▆'.repeat(Math.max(1, Math.min(barW - from, Math.round((d / span) * barW)))), color);
    }
    row++;
  }
  if (keep.length < jobs.length) cv.text(x, row++, plural(jobs.length - keep.length, 'more job') + ' not shown', INK.dim);
  return row;
}

const duration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
};

/** A merge request with no session: where it is, its jobs over time, and for a red one the saved failure lines and the verdict. */
function mrBody(cv: Canvas, l: LineInfo, box: OpenInput['box'], y0: number, now: number): void {
  const { x } = box;
  const w = Math.min(box.w, PROSE);
  const bottom = box.y + box.h;
  const red = l.mr?.red;
  stageCord(cv, x, y0, w, l.cord);
  y0 += 3;
  if (!red) {
    const jobs = l.mr?.jobs ?? [];
    if (jobs.length && bottom - y0 > 4) {
      cv.text(x, y0, 'How the pipeline ran', INK.ink, { bold: true });
      jobChart(cv, x, y0 + 1, w, bottom - y0 - 1, jobs, now);
    }
    return;
  }
  const logRows = Math.min(red.trace.length, Math.max(3, Math.floor(box.h / 5)));
  const foot = 6 + (logRows || 1);
  cv.text(x, y0, 'How the pipeline ran', INK.ink, { bold: true });
  let y = jobChart(cv, x, y0 + 1, w, Math.max(4, bottom - y0 - 1 - foot), red.jobs, now) + 1;
  const name = one(red.job);
  cv.text(x, y, name, CORD.red, { bold: true, max: w });
  if (red.spec) cv.text(x + strWidth(name) + 2, y, one(red.spec), INK.mut, { max: Math.max(0, w - strWidth(name) - 2) });
  y++;
  if (!logRows) cv.text(x, y++, 'The log of this job is not saved yet.', INK.dim);
  for (const raw of red.trace.slice(red.trace.length - logRows)) cv.text(x + 2, y++, traceLine(raw), traceColor(raw), { max: w - 2 });
  y++;
  for (const line of red.alsoOnMaster ? ['The default branch fails this job too.', 'It is probably not your change.'] : hardWrap(red.verdict, w)) cv.text(x, y++, line, INK.ink, { max: w });
  if (red.alsoOn.length) cv.text(x, y, 'Also failing on ' + red.alsoOn.map((n) => '!' + n).join(', ') + '.', INK.ink, { max: w });
}

const traceLine = (raw: string): string => sanitize(raw).replace(/\t/g, '  ').trimEnd();
const traceColor = (raw: string): string => (/\b(error|expected|received|failed)\b|✗|✘/i.test(raw) ? CORD.red : INK.mut);

/**
 * The conversation in the rows from `y` to `end`, the newest at the bottom; `scroll` counts lines up from there. The row above
 * says how old it is and how much is out of sight. Returns the settled scroll and the row after the last one drawn.
 */
function talk(cv: Canvas, x: number, y: number, end: number, w: number, scroll: number, age: number | null, items: PeekItem[], empty: string[] = ['Nothing read yet.']): { scroll: number; end: number } {
  const rows = transcript(items, w);
  const room = end - y - 1;
  if (room < 1) return { scroll: 0, end: y };
  const up = Math.max(0, Math.min(scroll, rows.length - room));
  const top = Math.max(0, rows.length - room - up);
  const note = [top ? '↑ ' + plural(top, 'line') + ' above' : '', up ? '↓ ' + up + ' below' : '', age !== null ? 'said ' + formatAge(Math.max(0, age)) + ' ago' : ''].filter(Boolean).join('   ');
  if (note) cv.right(x + w, y, note, INK.dim);
  const none = rows.length ? [] : empty.flatMap((t) => hardWrap(t, w)).slice(0, room);
  none.forEach((t, k) => cv.text(x, y + 1 + k, t, INK.dim));
  const view = rows.slice(top, top + room);
  view.forEach((r, k) => (r.ansi ? cv.ansi(x, y + 1 + k, r.text) : cv.text(x, y + 1 + k, r.text, r.fg ?? INK.ink)));
  return { scroll: up, end: y + 1 + Math.max(1, view.length, none.length) };
}

/** The next step the session wrote down, in two lines at most. */
const nextLines = (next: string | null, w: number): string[] => {
  const all = next ? hardWrap('Next: ' + one(next), w) : [];
  return all.length > 2 ? [all[0], all[1].slice(0, -1).trimEnd() + '…'] : all;
};

/** Draws one session, merge request or ended session in its box and returns what drawing settled. */
export function drawDetail(cv: Canvas, i: OpenInput): OpenDrawn {
  const hits: Hit[] = [];
  const t = i.target;
  const box = i.box;
  const { x, w } = box;
  const bottom = box.y + box.h;
  const wide = Math.min(PROSE, w);
  let shown: string | null = null;
  let scroll = i.state.scroll;

  if (t.kind === 'line' && t.line.kind === 'mr') {
    const l = t.line;
    const y = header(cv, box, fitTitle('!' + (l.mr?.iid ?? '?') + ' ', l.title, w), t, i.now);
    mrBody(cv, l, box, y, i.now);
    scroll = 0;
  } else if (t.kind === 'line') {
    const l = t.line;
    let y = header(cv, box, l.n + ' · ' + (l.emoji ? l.emoji + ' ' : '') + l.title + (l.archived ? ' (archived)' : ''), t, i.now);
    // what waits on the user comes first and in full
    const req = l.request;
    if (req || l.wants) {
      cv.text(x, y++, req ? 'It asks to use ' + req.tool : l.wants!.what, CORD.sun, { bold: true, max: w });
      const all = hardWrap(req ? req.text : l.wants!.text, wide - 2);
      const room = Math.max(1, bottom - y - 1);
      const cut = all.length > room;
      for (const line of cut ? all.slice(0, room - 1) : all) cv.text(x + 2, y++, line, INK.ink);
      if (cut) cv.text(x + 2, y++, plural(all.length - room + 1, 'more line') + ': read it in its tab', CORD.sun, { max: w - 2 });
      if (req && req.complete && l.channel && !cut) {
        shown = req.id;
        cv.text(x, y++, 'a allow · d deny · r write to it', INK.ink, { bold: true, max: w });
      } else cv.text(x, y++, (req && !req.complete ? 'Not the whole call. ' : '') + (l.cloud ? 'Answer in the Claude app (enter).' : 'Answer in its tab (enter).'), INK.mut, { max: w });
      y++;
    }
    const red = l.mrs.find((m) => m.red)?.red;
    if (red) {
      cv.text(x, y++, '✗ ' + red.job + ': ' + (red.alsoOnMaster ? 'the default branch fails it too' : red.verdict), CORD.red, { max: w });
      for (const raw of red.trace.slice(-4)) cv.text(x + 2, y++, traceLine(raw), INK.mut, { max: wide - 2 });
      y++;
    }
    const next = nextLines(l.next, wide);
    const below = next.length ? next.length + 1 : 0;
    // the request is said above: the conversation does not repeat that it waits
    const items = req || l.wants ? i.peek.filter((it) => it.k !== 'pending') : i.peek;
    const said = talk(cv, x, y - 1, bottom - below, wide, scroll, l.lastActivityAt === null ? null : i.now - l.lastActivityAt, items,
      l.cloud ? [...(l.about ? [l.about] : []), 'The conversation is in the Claude app: enter opens it.'] : undefined);
    scroll = said.scroll;
    next.forEach((s, k) => cv.text(x, said.end + 1 + k, s, INK.mut));
  } else {
    const e = t.entry;
    const y = header(cv, box, (e.emoji ? e.emoji + ' ' : '') + e.title, t, i.now);
    const next = nextLines(e.next, wide);
    const below = next.length ? next.length + 1 : 0;
    const said = talk(cv, x, y - 1, bottom - below, wide, scroll, null, i.peek);
    scroll = said.scroll;
    next.forEach((s, k) => cv.text(x, said.end + 1 + k, s, INK.mut));
  }
  const action = menu(cv, i, hits);
  // the action list may lie over the request: it is no longer read in full
  return { hits, shown: i.state.menu ? null : shown, scroll, action };
}
