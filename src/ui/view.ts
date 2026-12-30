import type { Config } from '../config.ts';
import type { Action, Cmd, DashCtx, Key } from '../dash/keys.ts';
import type { LogData } from '../dash/logpane.ts';
import type { PeekItem } from '../dash/peek.ts';
import type { Recap } from '../dash/recap.ts';
import type { Collector } from '../dash/run.ts';
import type { GlTabData } from '../dash/gltab.ts';
import type { TimelineData } from '../dash/timeline.ts';
import type { InsightsView } from '../insights/types.ts';
import type { Canvas } from './canvas.ts';

export type ViewId = 'board' | 'ship' | 'day' | 'insights' | 'desk';
export const VIEWS: readonly ViewId[] = ['board', 'ship', 'day', 'insights', 'desk'];

/**
 * What a view may read, handed over by the shell at each refresh. The functions are read lazily and cached by the shell: a view
 * calls one only while it shows what it returns. A view never reads a file, spawns a process or calls GitLab itself.
 */
export interface Source {
  now: number;
  cfg: Config;
  /** The collector's facts (sessions, rows, resume, inbox, quota, health, caffeinate, services ...): read only. */
  col: Collector;
  /** The attention queue, selectable GitLab targets, Slack, update and services views, as buildFrame makes them. */
  ctx: DashCtx;
  /** The fleet's merge requests, release lanes, trains, reviews and todos; null when the GitLab module is off. */
  gl: GlTabData | null;
  peek(sessionId: string): PeekItem[];
  recap(): Recap | null;
  timeline(): TimelineData | null;
  insights(view: InsightsView, days: number): unknown;
  /** A job's log as loaded so far; asking for one starts the read. */
  log(job: { projectPath: string; jobId: number; name: string }): LogData | null;
}

/** What a key or a click asks of the shell. `do` goes through the same guarded runner as today's dashboard. */
export type Act =
  | { t: 'do'; action: NonNullable<Action> }
  /** A y / N question first. The text says what will happen. */
  | { t: 'confirm'; text: string; action: NonNullable<Action> }
  /** One line typed by the user. `session`: the line renames that session, so tab asks Haiku for a name (`asking`: it opens already waiting for one). `secret`: shown as dots, never kept. `empty`: an empty line is an answer too (it clears a filter); otherwise it cancels. `then` gets the trimmed text. */
  | { t: 'ask'; label: string; value?: string; secret?: boolean; empty?: boolean; session?: string; asking?: boolean; then: (text: string) => Act | null }
  /** A short list to choose from (a phase, a merge request). */
  | { t: 'pick'; title: string; options: Array<{ label: string; note?: string; act: Act }> }
  | { t: 'go'; view: ViewId; open?: string }
  | { t: 'flash'; text: string };

/** A command for ctrl+k. `cmd` names the existing command it covers, so a test can prove none was lost. */
export interface Command {
  cmd: Cmd;
  label: string;
  /** Its direct key on this view, when it has one. */
  key?: string;
  /** What people type that the label does not say, in English and French. */
  words?: string;
  /** One thing among many (a merge request, a session, a setting): listed only once something is typed. */
  quiet?: boolean;
  /** It acts on what is selected on its view: offered only while that view is the one on screen. */
  onSelection?: boolean;
  act: Act;
}

export interface Hit { x: number; y: number; w: number; h: number; id: string }

export interface Drawn<S> {
  cv: Canvas;
  /** The state with what drawing settled: a selection that vanished moved to a neighbour, a scroll clamped. */
  state: S;
  /** Clickable areas in body coordinates; the last one that contains the point wins. */
  hits: Hit[];
  /** The keys worth showing for what is selected now, most useful first. The shell drops the last ones when they do not fit. */
  hints: Array<[key: string, does: string]>;
}

export interface Step<S> { state: S; act?: Act | null }

/**
 * One view. All functions are pure. `model` runs once per refresh, `draw` at every key. The shell owns the top bar, the bottom
 * line and every overlay (find a command, questions, pickers, messages), and gives the view the area in between.
 *
 * The shell keeps for itself, unless the view is being typed in: ctrl+k and ?, tab and shift+tab, 1-9 and the
 * same keys without shift on a French keyboard (& é " ' ( § è ! ç: go to session n), space (next call), g (go to a page), backspace (back to
 * where you were), q, ctrl+c. Everything else reaches `key`;
 * `null` means the view has no use for it. esc and left close what is open inside the view first.
 */
export interface View<M, S> {
  id: ViewId;
  title: string;
  init(): S;
  model(src: Source): M;
  draw(m: M, s: S, w: number, h: number): Drawn<S>;
  key(m: M, s: S, k: Key): Step<S> | null;
  /** The user is typing inside the view (a filter, a search): it then gets every key except ctrl+c. */
  typing?(s: S): boolean;
  /** A click on a hit area (the first click selects, a click on what is selected opens it). */
  click(m: M, s: S, id: string): Step<S> | null;
  /** Shows one thing: `id` comes from another view, from space or from a digit. */
  open(m: M, s: S, id: string): S;
  commands(m: M, s: S): Command[];
}
