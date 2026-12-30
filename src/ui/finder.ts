/**
 * The command finder (ctrl+k): a panel over the faded screen with a query line and the ranked commands. Pure: the shell hands in
 * the commands of the screen and keeps the FinderState; a null state in the answer means the panel closes.
 */
import { strWidth } from '../dash/text.ts';
import type { Key } from '../dash/keys.ts';
import { Canvas } from './canvas.ts';
import { CORD, INK } from './theme.ts';
import type { Act, Command, Drawn, Hit } from './view.ts';

export interface FinderState { q: string; at: number; off: number }
export interface FinderStep { state: FinderState | null; act?: Act | null }

export const openFinder = (): FinderState => ({ q: '', at: 0, off: 0 });

/** Accents and case aside, so "eteindre" finds "Éteindre". */
export const fold = (s: string): string => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Commands that stay useful whatever is on screen: listed together near the end when nothing is typed. */
const ALWAYS = new Set<Command['cmd']>(['caffeinate', 'slackstatus', 'services', 'resume', 'resume-all', 'settings', 'quiet', 'inbox', 'update', 'tidy', 'teardown']);
/** Switches of a list. Some are written as a `go`, but they change what is shown rather than open something. */
const TOGGLES = new Set<Command['cmd']>(['show-archived', 'show-dismissed', 'group', 'log:auto', 'insights:mode', 'insights:period']);
/** How many of the view's own commands lead the list, so the general ones stay in sight below them. */
const HERE_MAX = 8;

/** A command that only answers why it cannot run now. */
const unavailable = (c: Command): boolean => c.act.t === 'flash';

export type Group = 'Here' | 'Open' | 'Do' | 'Always close by' | 'Not now';
export const groupOf = (c: Command): Exclude<Group, 'Here'> =>
  (unavailable(c) ? 'Not now' : ALWAYS.has(c.cmd) ? 'Always close by' : c.act.t === 'go' && !TOGGLES.has(c.cmd) ? 'Open' : 'Do');

/** What people type that the labels do not say, by the existing command's name. */
const SYNONYMS: Partial<Record<Command['cmd'], string>> = {
  caffeinate: 'awake coffee caffeinate sleep don not ne pas dormir veille', services: 'logs server api dev serveur demarrer arreter', log: 'logs trace journal', 'log:auto': 'logs trace',
  slackstatus: 'statut humeur', quiet: 'silence mute do not disturb notifications ne pas deranger', inbox: 'notifications messages unread boite reception',
  settings: 'preferences options config reglages parametres', teardown: 'delete remove worktree supprimer nettoyer', tidy: 'clean close tabs nettoyer fermer onglets',
  resume: 'reopen reprendre rouvrir', 'resume-all': 'reopen reprendre rouvrir', rename: 'renommer nom', suggest: 'haiku rename renommer nom name', open: 'ouvrir', update: 'upgrade version mise a jour', 'retry-job': 'relancer rerun',
};

/** The list shown when nothing is typed, each command with its heading. `here`: how many leading commands are the current view's. */
function grouped(all: Command[], here0: number): Array<{ group: Group; cmd: Command }> {
  const commands = all.filter((c) => !c.quiet);
  const here = all.slice(0, here0).filter((c) => !c.quiet).length;
  const first = commands.slice(0, Math.max(0, here)).filter((c) => !unavailable(c)).slice(0, HERE_MAX);
  const taken = new Set(first);
  const rest = commands.filter((c) => !taken.has(c));
  return [
    ...first.map((cmd) => ({ group: 'Here' as const, cmd })),
    ...(['Open', 'Do', 'Always close by', 'Not now'] as const).flatMap((group) => rest.filter((c) => groupOf(c) === group).map((cmd) => ({ group, cmd }))),
  ];
}

const wordsOf = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Can `q` be typed by taking the first letters of words, going on inside a word or jumping to the start of a later one? */
function fromStarts(words: string[], q: string, i = 0, w = 0, c = 0): boolean {
  if (i === q.length) return true;
  if (c > 0 && words[w][c] === q[i] && fromStarts(words, q, i + 1, w, c + 1)) return true;
  for (let n = c > 0 ? w + 1 : w; n < words.length; n++) if (words[n][0] === q[i] && fromStarts(words, q, i + 1, n, 1)) return true;
  return false;
}

const SMALL = new Set(['a', 'the', 'my', 'to', 'le', 'la', 'les', 'un', 'une', 'de', 'des', 'du', 'mon', 'ma', 'mes', 'l', 'd', 't', 's']);

/** Lower is better, null is no match: whole word starts, then the words people use for it, initials, the old name. Letters scattered in order are no match: "back" must not offer something unrelated. */
function rank(c: Command, q: string): number | null {
  const words = wordsOf(c.label);
  const terms = wordsOf(q).filter((t, _i, a) => a.length === 1 || !SMALL.has(t));
  const letters = terms.join('');
  if (!letters) return 0;
  const startsAll = (hay: string[]): boolean => terms.every((t) => hay.some((w) => w.startsWith(t)));
  if (startsAll(words)) return fold(c.label).startsWith(fold(q).trim()) ? 0 : 1;
  if (startsAll([...words, ...wordsOf((c.words ?? '') + ' ' + (SYNONYMS[c.cmd] ?? ''))])) return 2;
  if (fromStarts(words, letters)) return 3;
  if (c.cmd.startsWith(letters)) return 4;
  return null;
}

/** The commands the panel lists, in the order it lists them: grouped when nothing is typed, else best match first. */
export function finderItems(commands: Command[], q: string, here = 0): Command[] {
  if (!wordsOf(q).length) return grouped(commands, here).map((x) => x.cmd);
  return commands
    .flatMap((c) => { const r = rank(c, q); return r === null ? [] : [{ c, r }]; })
    .sort((a, b) => Number(unavailable(a.c)) - Number(unavailable(b.c)) || a.r - b.r)
    .map((x) => x.c);
}

/**
 * Which rows of a list of `count` show in `n` lines, keeping `sel` in sight and the offset where it was. When rows are cut, one
 * line above and one below are kept to say how many.
 */
export function windowed(count: number, sel: number, off: number, n: number): { from: number; to: number; above: number; below: number } {
  if (n <= 0) return { from: 0, to: 0, above: 0, below: 0 };
  if (count <= n) return { from: 0, to: count, above: 0, below: 0 };
  const marks = n >= 3;
  const size = (from: number): number => {
    let cap = n - (marks && from > 0 ? 1 : 0);
    if (marks && from + cap < count) cap -= 1;
    return cap;
  };
  let from = Math.max(0, Math.min(off, count - 1));
  if (sel >= 0 && sel < from) from = sel;
  while (sel >= 0 && sel >= from + size(from)) from++;
  // never a half-empty window at the end of the list
  while (from > 0 && from - 1 + size(from - 1) >= count && sel < from - 1 + size(from - 1)) from--;
  const to = Math.min(count, from + size(from));
  return { from, to, above: marks ? from : 0, below: marks ? count - to : 0 };
}

type Row = { head: string } | { cmd: Command; i: number } | { gap: true };

function rowsOf(list: Command[], headings: Group[] | null): Row[] {
  const out: Row[] = [];
  list.forEach((cmd, i) => {
    if (headings && headings[i] !== headings[i - 1]) {
      if (i) out.push({ gap: true });
      out.push({ head: headings[i] });
    }
    out.push({ cmd, i });
  });
  return out;
}

const clamp = (n: number, len: number): number => Math.max(0, Math.min(n, len - 1));

/** Draws the panel over `cv`, which holds the screen underneath and is faded. */
export function drawFinder(cv: Canvas, commands: Command[], st: FinderState, here = 0): Drawn<FinderState> {
  cv.fade();
  const list = finderItems(commands, st.q, here);
  const at = clamp(st.at, list.length);
  const w = Math.max(20, Math.min(76, cv.w - 4));
  const x = Math.max(0, Math.floor((cv.w - w) / 2));
  const y = Math.max(0, Math.min(6, Math.floor(cv.h * 0.1)));
  const rows = rowsOf(list, wordsOf(st.q).length ? null : grouped(commands, here).map((x) => x.group));
  const room = Math.max(1, cv.h - y - 6);
  const body = Math.max(1, Math.min(room, rows.length));
  const win = windowed(rows.length, rows.findIndex((r) => 'i' in r && r.i === at), st.off, body);

  cv.fill(x, y, w, body + 5, INK.hi);
  cv.fill(x, y, w, 3, INK.ink);
  const closes = 'esc closes';
  // a long query keeps its end in sight: that is where the typing happens
  const space = Math.max(4, w - 8 - closes.length);
  let q = st.q;
  while (strWidth(q) > space) q = [...q].slice(1).join('');
  const end = cv.text(x + 3, y + 1, q, INK.dark, { bold: true });
  cv.text(end, y + 1, '▏', CORD.coral);
  if (!st.q) cv.text(end + 2, y + 1, 'type to find a command', INK.line);
  cv.right(x + w - 3, y + 1, closes, INK.line);

  // a click on the panel outside a command leaves it open
  const hits: Hit[] = [{ x, y, w, h: body + 5, id: 'panel' }];
  let ry = y + 4;
  if (!list.length) cv.text(x + 3, ry, 'Nothing matches "' + st.q.trim() + '"', INK.ink, { max: w - 6 });
  if (win.above) cv.text(x + 3, ry++, '↑ ' + win.above + ' more', INK.mut);
  for (const r of rows.slice(win.from, win.to)) {
    if ('head' in r) cv.text(x + 3, ry, r.head, INK.mut, { bold: true });
    else if ('cmd' in r) {
      const sel = r.i === at;
      const key = r.cmd.key ?? (r.cmd.act.t === 'go' ? '→' : '');
      if (sel) cv.fill(x, ry, w, 1, CORD.sun);
      cv.text(x + 1, ry, sel ? '▸' : ' ', INK.dark, { bold: true });
      cv.text(x + 3, ry, r.cmd.label, sel ? INK.dark : unavailable(r.cmd) ? INK.dim : INK.ink, { bold: sel, max: Math.max(1, w - 8 - strWidth(key)) });
      if (key) cv.right(x + w - 3, ry, key, sel ? INK.dark : INK.mut, { bold: sel });
      hits.push({ x, y: ry, w, h: 1, id: 'f:' + r.i });
    }
    ry++;
  }
  if (win.below) cv.text(x + 3, ry, '↓ ' + win.below + ' more', INK.mut);
  return { cv, state: { q: st.q, at, off: win.from }, hits, hints: [['↑↓', 'choose'], ['enter', 'run'], ['esc', 'close']] };
}

export function finderKey(commands: Command[], st: FinderState, k: Key, here = 0): FinderStep {
  const list = finderItems(commands, st.q, here);
  const at = clamp(st.at, list.length);
  const move = (n: number): FinderStep => ({ state: { ...st, at: clamp(n, list.length) } });
  const type = (q: string): FinderStep => ({ state: { q, at: 0, off: 0 } });
  switch (k.t) {
    case 'esc': return { state: null };
    case 'enter': return list[at] ? { state: null, act: list[at].act } : { state: st };
    case 'up': return move(at - 1);
    case 'down': return move(at + 1);
    case 'pgup': return move(at - 8);
    case 'pgdn': return move(at + 8);
    case 'backspace': return type([...st.q].slice(0, -1).join(''));
    case 'clear': return type('');
    case 'wordback': return type(st.q.replace(/\S*\s*$/, ''));
    case 'char': return type(st.q + k.ch);
    default: return { state: st };
  }
}

/** A first click selects a command, a click on the selected one runs it. */
export function finderClick(commands: Command[], st: FinderState, id: string, here = 0): FinderStep {
  const i = id.startsWith('f:') ? Number(id.slice(2)) : NaN;
  const list = finderItems(commands, st.q, here);
  if (!list[i]) return { state: st };
  return i === clamp(st.at, list.length) ? { state: null, act: list[i].act } : { state: { ...st, at: i } };
}
