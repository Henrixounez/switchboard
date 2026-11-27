import { parseKeys, type Key } from '../picker.ts';
import type { WriteKind } from '../gitlab/write.ts';
import { WRITES_OFF } from '../gitlab/write.ts';
import type { CiKey } from '../gitlab/actions.ts';
import { glLabel, type GlTarget } from './gltarget.ts';
import type { DashRow } from './view.ts';

export { parseKeys };
export type { Key };

export interface UiState {
  selectedId: string | null;
  /** Key of the GitLab section line the cursor is on, or null while it is on a session row (selectedId then stays the last session). */
  glSel: string | null;
  peek: boolean;
  group: 'state' | 'project';
  showArchived: boolean;
  help: boolean;
  digitBuf: string;
  digitAt: number;
  flash: string | null;
  /** Mirror of config gitlab.writeActions, set by the runner before each key: the reducer never opens a write prompt when false. */
  writeActions: boolean;
  /** An open one-line input (reviewer, label, thread number): while set, every key types into it. */
  prompt: Prompt | null;
}

export interface Prompt { kind: Exclude<WriteKind, 'draft'>; id: string; label: string; buf: string }

export type Action =
  | { t: 'focus'; id: string }
  | { t: 'pin'; id: string }
  | { t: 'archive'; id: string }
  | { t: 'quiet' }
  | { t: 'quit' }
  | { t: 'ci'; id: string; kind: CiKey }
  | { t: 'snooze'; id: string; mode: 'time' | 'change' }
  | { t: 'link'; id: string; kind: 'open' | 'copy-url' }
  | { t: 'gl-link'; kind: 'open' | 'copy-url'; url: string; label: string }
  | { t: 'write'; id: string; kind: WriteKind; arg: string | null }
  | null;

export const DIGIT_WAIT_MS = 700;

/** Keys that act on a session or its merge request: a GitLab line refuses them. */
const SESSION_ONLY = new Set(['p', 'a', 's', 'm', 'c', 'r', 'M', 'z', 'Z', 'd', 'R', 'l', 'L', 't']);

const CI_KEYS: Record<string, CiKey> = { s: 'brief', m: 'comments', c: 'classifier', r: 'retry', M: 'merge' };

const PROMPTS: Record<string, { kind: Prompt['kind']; label: string }> = {
  R: { kind: 'reviewer', label: 'reviewer @' },
  l: { kind: 'label-add', label: 'label +' },
  L: { kind: 'label-remove', label: 'label -' },
  t: { kind: 'resolve', label: 'thread # (1)' },
};

export function initialUi(group: 'state' | 'project' = 'state'): UiState {
  return { selectedId: null, glSel: null, peek: false, group, showArchived: false, help: false, digitBuf: '', digitAt: 0, flash: null, writeActions: false, prompt: null };
}

/**
 * Keep a selection that exists; when it vanished (archived, ended) stay at the same position. `gl` are the section lines the
 * cursor can stand on: a GitLab line that vanished (the section shrank) moves the cursor to the nearest one still there,
 * and to the session row when none is. With no session at all the cursor lives on the first GitLab line.
 */
export function ensureSelection(ui: UiState, order: DashRow[], lastIndex: number, gl: GlTarget[] = [], lastGlIndex = 0): UiState {
  let u = ui;
  if (u.glSel !== null && !gl.some((t) => t.key === u.glSel)) u = { ...u, glSel: gl.length ? gl[Math.max(0, Math.min(lastGlIndex, gl.length - 1))].key : null };
  if (order.length === 0) {
    const want = u.glSel ?? (gl.length ? gl[0].key : null);
    return u.selectedId === null && want === u.glSel ? u : { ...u, selectedId: null, glSel: want };
  }
  if (u.selectedId && order.some((r) => r.s.id === u.selectedId)) return u;
  return { ...u, selectedId: order[Math.max(0, Math.min(lastIndex, order.length - 1))].s.id };
}

export interface Reduced { ui: UiState; action: Action }

/**
 * Pure key handling. `order` is the selectable rows in display order. j/k/arrows move, Enter focuses, a digit focuses the row
 * with that number (several digits when more than nine rows: it waits DIGIT_WAIT_MS for the next one), Space peeks,
 * g groups, p pins, a archives, A shows archived, q toggles quiet mode, ? help, Esc / Ctrl-C quit.
 * Keys on a row with a merge request: M merge command, z / Z snooze, o / y link, d R l L t write (only when ui.writeActions).
 * The cursor continues past the last session into `gl`, the GitLab section's lines that have an item behind them: there enter / o open
 * the url, y copies it, space peeks, digits still jump to a session, and the session-only keys refuse with a flash.
 * While ui.prompt is open nothing else is a key: digits and j/k are text.
 */
export function reduceDash(ui: UiState, key: Key, order: DashRow[], now: number, gl: GlTarget[] = []): Reduced {
  if (ui.prompt) return promptKey(ui, ui.prompt, key);
  const cleared: UiState = { ...ui, flash: null, digitBuf: '' };
  const glIdx = ui.glSel === null ? -1 : gl.findIndex((t) => t.key === ui.glSel);
  const onGl = glIdx >= 0;
  const idx = Math.max(0, order.findIndex((r) => r.s.id === ui.selectedId));
  const sel = onGl ? null : order[idx] ?? null;
  const tgt = onGl ? gl[glIdx] : null;
  // one list for the cursor: the sessions, then the GitLab lines
  const move = (to: number): Reduced => {
    const total = order.length + gl.length;
    if (total === 0) return { ui: { ...cleared, selectedId: null, glSel: null }, action: null };
    const n = Math.max(0, Math.min(to, total - 1));
    return n < order.length ? { ui: { ...cleared, selectedId: order[n].s.id, glSel: null }, action: null } : { ui: { ...cleared, glSel: gl[n - order.length].key }, action: null };
  };
  const at = onGl ? order.length + glIdx : idx;
  const glLink = (kind: 'open' | 'copy-url'): Reduced => (tgt?.url
    ? { ui: cleared, action: { t: 'gl-link', kind, url: tgt.url, label: glLabel(tgt) } }
    : { ui: { ...cleared, flash: 'no link on this line' }, action: null });
  switch (key.t) {
    case 'cancel': return { ui, action: { t: 'quit' } };
    case 'up': return move(at - 1);
    case 'down': return move(at + 1);
    case 'enter': return tgt ? glLink('open') : { ui: cleared, action: sel ? { t: 'focus', id: sel.s.id } : null };
    case 'backspace':
    case 'clear': return { ui: cleared, action: null };
    case 'char': {
      const ch = key.ch;
      if (ch === 'j') return move(at + 1);
      if (ch === 'k') return move(at - 1);
      if (ch === ' ') return { ui: { ...cleared, peek: !ui.peek }, action: null };
      if (ch === 'g') return { ui: { ...cleared, group: ui.group === 'state' ? 'project' : 'state' }, action: null };
      if (ch === 'A') return { ui: { ...cleared, showArchived: !ui.showArchived }, action: null };
      if (ch === '?') return { ui: { ...cleared, help: !ui.help }, action: null };
      if (ch === 'q') return { ui: cleared, action: { t: 'quiet' } };
      if (tgt) {
        if (ch === 'o') return glLink('open');
        if (ch === 'y') return glLink('copy-url');
        if (/^[0-9]$/.test(ch)) return digit(ui, ch, order, now);
        if (SESSION_ONLY.has(ch)) return { ui: { ...cleared, flash: ch + ': sessions only, not a GitLab line' }, action: null };
        return { ui: cleared, action: null };
      }
      if (ch === 'p') return { ui: cleared, action: sel ? { t: 'pin', id: sel.s.id } : null };
      if (ch === 'a') return { ui: cleared, action: sel ? { t: 'archive', id: sel.s.id } : null };
      const ci = CI_KEYS[ch];
      if (ci) return { ui: cleared, action: sel ? { t: 'ci', id: sel.s.id, kind: ci } : null };
      const id = sel?.ci ? sel.s.id : null;
      if (ch === 'z' || ch === 'Z') return { ui: cleared, action: id ? { t: 'snooze', id, mode: ch === 'z' ? 'time' : 'change' } : null };
      if (ch === 'o' || ch === 'y') return { ui: cleared, action: id ? { t: 'link', id, kind: ch === 'o' ? 'open' : 'copy-url' } : null };
      if (ch === 'd' || PROMPTS[ch]) {
        // checked before the row is: a refusal must read the same wherever the cursor is, and no write path may open while the switch is off
        if (!ui.writeActions) return { ui: { ...cleared, flash: WRITES_OFF }, action: null };
        if (!id) return { ui: { ...cleared, flash: 'no merge request for this row' }, action: null };
        if (ch === 'd') return { ui: cleared, action: { t: 'write', id, kind: 'draft', arg: null } };
        return { ui: { ...cleared, prompt: { ...PROMPTS[ch], id, buf: '' } }, action: null };
      }
      if (/^[0-9]$/.test(ch)) return digit(ui, ch, order, now);
      return { ui: cleared, action: null };
    }
  }
}

const printable = (s: string) => s.length > 0 && [...s].every((c) => c.codePointAt(0)! >= 32 && c.codePointAt(0) !== 127);

/** Every key while a prompt is open: Esc closes the prompt (never quits), Enter submits, anything printable is text. */
function promptKey(ui: UiState, p: Prompt, key: Key): Reduced {
  const set = (buf: string): Reduced => ({ ui: { ...ui, flash: null, prompt: { ...p, buf } }, action: null });
  switch (key.t) {
    case 'cancel': return { ui: { ...ui, prompt: null, flash: null }, action: null };
    case 'enter': return { ui: { ...ui, prompt: null, flash: null }, action: { t: 'write', id: p.id, kind: p.kind, arg: p.buf } };
    case 'backspace': return set(p.buf.slice(0, -1));
    case 'clear': return set('');
    case 'char': return printable(key.ch) ? set(p.buf + key.ch) : { ui, action: null };
    default: return { ui, action: null };
  }
}

function digit(ui: UiState, ch: string, order: DashRow[], now: number): Reduced {
  const prev = now - ui.digitAt > DIGIT_WAIT_MS ? '' : ui.digitBuf;
  for (const buf of [prev + ch, ch]) {
    if (buf === '0' || buf.startsWith('0')) continue;
    const exact = order.find((r) => String(r.s.number) === buf);
    const longer = order.some((r) => String(r.s.number).startsWith(buf) && String(r.s.number) !== buf);
    if (exact && !longer) return { ui: { ...ui, digitBuf: '', flash: null }, action: { t: 'focus', id: exact.s.id } };
    if (exact || longer) return { ui: { ...ui, digitBuf: buf, digitAt: now, flash: null }, action: null };
  }
  return { ui: { ...ui, digitBuf: '', flash: 'no row ' + (prev + ch) }, action: null };
}

/** The pending digits ran out of time: focus the row they spell, if any. */
export function commitDigits(ui: UiState, order: DashRow[], now: number): Reduced {
  if (!ui.digitBuf || now - ui.digitAt < DIGIT_WAIT_MS) return { ui, action: null };
  const hit = order.find((r) => String(r.s.number) === ui.digitBuf);
  return { ui: { ...ui, digitBuf: '' }, action: hit ? { t: 'focus', id: hit.s.id } : null };
}
