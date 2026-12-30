/**
 * Patchbay inside the running dashboard: turns the collector's facts into the shell's frame, and keys into actions. It holds the
 * new look's state and nothing else; reading, refreshing and performing stay in src/dash/run.ts, shared with the classic look.
 */
import { caffChip } from '../caffeinate/state.ts';
import type { Config } from '../config.ts';
import type { GlTabData } from '../dash/gltab.ts';
import type { Action, DashCtx, Key, Toast } from '../dash/keys.ts';
import type { LogData, LogPane } from '../dash/logpane.ts';
import type { PeekItem } from '../dash/peek.ts';
import type { Recap } from '../dash/recap.ts';
import type { Collector } from '../dash/run.ts';
import type { TimelineData } from '../dash/timeline.ts';
import type { InsightsView } from '../insights/types.ts';
import type { Projection } from '../cost/quota.ts';
import type { Depth } from './canvas.ts';
import { commitDigits, initShell, shellDraw, shellKey, shellMouse, type Bar, type Env, type ShellState, type ShellStep, type Views } from './shell.ts';
import type { Command, Hit, Source, ViewId } from './view.ts';
import { VIEWS } from './view.ts';
import { board, calls, seen, type BoardModel, type BoardState } from './views/board.ts';
import { day } from './views/day.ts';
import { desk, servicesAt, servicesRoot, type DeskModel, type DeskState } from './views/desk.ts';
import { insights } from './views/insights.ts';
import { openShards } from './views/mr.ts';
import { ship, shown, type ShipModel, type ShipState } from './views/ship.ts';

/** Each view keeps its own model and state types; the shell only hands them back to the view they came from. */
export const PATCHBAY: Views = { board, ship, day, insights, desk } as unknown as Views;

/** What the runner reads for the views, cached there. */
export interface Reads {
  col: Collector;
  ctx(): DashCtx;
  gl(): GlTabData | null;
  peek(sessionId: string): PeekItem[];
  recap(): Recap | null;
  timeline(): TimelineData | null;
  insights(view: InsightsView, days: number): unknown;
  log(jobId: number): LogData | null;
}

export interface Keyed { actions: Array<NonNullable<Action>>; quit: boolean }

const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "back 17:10" within the day, "resets Mon" beyond it. */
export function resetNote(p: Projection, now: number): string {
  // the statusline's reset times are epoch seconds
  const at = p.resetsAt < 1e12 ? p.resetsAt * 1000 : p.resetsAt;
  if (at <= now) return '';
  return at - now < 20 * 3600_000 ? 'back ' + hhmm(at) : 'resets ' + new Date(at).toLocaleDateString('en-GB', { weekday: 'short' });
}

const CLASSIC: Command = { cmd: 'settings', label: 'Go back to the classic look', act: { t: 'do', action: { t: 'setting', id: 'dashboard.look', value: 'classic' } } };

export class Patchbay {
  st: ShellState = initShell(PATCHBAY);
  /** The job whose log the last frame showed: the runner keeps it read. */
  wanted: LogPane | null = null;
  private message: string | null = null;
  private hits: Hit[] = [];
  private models: Record<ViewId, unknown> | null = null;
  private src: Source | null = null;
  private reads: Reads;
  private depth: Depth;
  /** dashboard.seeThrough */
  seeThrough = false;

  constructor(reads: Reads, depth: Depth) {
    this.reads = reads;
    this.depth = depth;
  }

  /** The facts changed: the models are built again at the next draw or key. */
  stale(): void { this.models = null; this.src = null; }

  say(text: string | null): void { this.message = text; }

  /** A question the runner prepared (a teardown plan, the idle tabs found). */
  ask(text: string, action: NonNullable<Action>): void { this.st = { ...this.st, over: { t: 'confirm', text, action } }; }

  /** Haiku answered: its name fills the rename line still waiting for it (never applied by itself), else `why` shows there. */
  suggest(id: string, name: string | null, why: string): void {
    const o = this.st.over;
    if (o?.t !== 'ask' || !o.asking || o.session !== id) return;
    this.st = { ...this.st, over: { ...o, asking: false, ...(name ? { buf: name } : { note: why }) } };
  }

  /** The checkout whose services the Desk shows, and the service whose log it reads. */
  services(): { root: string; at: number } | null {
    if (this.st.view !== 'desk') return null;
    const m = this.modelsNow(Date.now()).desk as DeskModel;
    const s = this.st.states.desk as DeskState;
    const root = servicesRoot(m, s);
    return root ? { root, at: servicesAt(m, s) } : null;
  }

  private onShip(): ReturnType<typeof shown> { return shown(this.modelsNow(Date.now()).ship as ShipModel, this.st.states.ship as ShipState); }

  /** What is open now: a merge request ("mr:…"), a default branch ("master:…") or a session's id. Its running tests are counted, its failure's log is read. */
  opened(): string | null {
    if (this.st.view === 'ship') return this.onShip()?.id ?? null;
    return this.st.view === 'board' ? (this.st.states.board as BoardState).open : null;
  }

  /** What the user stands on (moved to, opened, called): it counts as seen. */
  seen(): string | null {
    if (this.st.view === 'board') return seen(this.st.states.board as BoardState);
    return this.st.view === 'ship' ? this.onShip()?.id ?? null : null;
  }

  /** The test groups unfolded there, as shownTestJobs names them: a folded group shows no count, so its logs are not read. */
  unfolded(owner: string): string[] {
    const open = this.st.view === 'ship' ? this.onShip() : null;
    const dt = open && (this.modelsNow(Date.now()).ship as ShipModel).details[open.id];
    return dt ? openShards(dt, open).map((k) => owner + ' ' + k) : [];
  }

  draw(now: number, cols: number, rows: number, toast: Toast | null | undefined): string[] {
    this.wanted = null;
    const f = shellDraw(PATCHBAY, this.modelsNow(now), this.st, this.bar(now, toast), this.env(), cols, rows, this.depth, this.seeThrough);
    this.st = f.st;
    this.hits = f.hits;
    return f.lines;
  }

  key(k: Key, now: number, toast: Toast | null | undefined): Keyed {
    const m = this.modelsNow(now);
    if (k.t !== 'mouse') return this.took(shellKey(PATCHBAY, m, this.st, k, this.env()));
    return this.took(shellMouse(PATCHBAY, m, this.st, k, this.hits, this.env(), this.bar(now, toast)));
  }

  /** No other digit followed: the number typed so far is the session. */
  digits(now: number): Keyed {
    this.modelsNow(now);
    return this.took(commitDigits(this.st, this.env()));
  }

  private took(r: ShellStep): Keyed {
    this.st = r.st;
    this.message = r.flash ?? null;
    return { actions: r.actions, quit: !!r.quit };
  }

  private source(now: number): Source {
    const r = this.reads;
    return this.src ??= {
      now, cfg: r.col.cfg as Config, col: r.col, ctx: r.ctx(), gl: r.gl(),
      peek: r.peek, recap: r.recap, timeline: r.timeline, insights: r.insights,
      log: (j) => {
        this.wanted = { key: 'job:' + j.name, jobId: j.jobId, projectPath: j.projectPath, label: j.name, follow: true, top: null, focus: false, search: null };
        return r.log(j.jobId);
      },
    };
  }

  /** The five models, each built when first asked for: a key on the Board never pays for the Insights wall. */
  private modelsNow(now: number): Record<ViewId, unknown> {
    if (this.models) return this.models;
    const src = this.source(now);
    const built = new Map<ViewId, unknown>();
    const out = {} as Record<ViewId, unknown>;
    for (const v of VIEWS) {
      Object.defineProperty(out, v, { enumerable: true, get: () => { if (!built.has(v)) built.set(v, PATCHBAY[v].model(src)); return built.get(v); } });
    }
    return this.models = out;
  }

  private env(): Env {
    const { col } = this.reads;
    return {
      calls: calls(this.modelsNow(Date.now()).board as BoardModel),
      numbers: new Map(col.sessions.map((s) => [s.number, s.id])),
      extra: [CLASSIC],
    };
  }

  private bar(now: number, toast: Toast | null | undefined): Bar {
    const { col } = this.reads;
    const gauge = (p: Projection | null): Bar['five'] => (p ? { pct: p.pct, note: resetNote(p, now) } : null);
    return {
      clock: hhmm(now),
      awake: caffChip(col.caffeinate, now)?.replace('☕', '').trim().replace(/^∞?$/, 'on') ?? null,
      five: gauge(col.quota.five),
      week: gauge(col.quota.seven),
      message: this.message,
      toast: toast && toast.until > now ? { text: toast.title + (toast.body ? ': ' + toast.body : ''), action: { t: 'inbox-open', id: toast.id, session: toast.session ?? null, url: toast.url ?? null } } : null,
    };
  }
}
