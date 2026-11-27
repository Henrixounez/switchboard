import { statSync } from 'node:fs';
import { loadConfig, type Config } from '../config.ts';
import { focusSession } from '../focus.ts';
import { CostIndex } from '../cost/index.ts';
import { readAgents, takeSnapshot } from '../gather.ts';
import { chooseBackend } from '../notify/backend.ts';
import { blockedWarning } from '../notify/health.ts';
import { sweepSeen } from '../notify/watch.ts';
import { isArchived, isPinned, setArchived, setPinned } from '../prefs.ts';
import { reconcile, type AgentRow } from '../reconcile.ts';
import { formatList } from '../render.ts';
import type { Session } from '../state/model.ts';
import { readRuntime, writeLastList, writeRuntime } from '../state/runtime.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { applyTints } from '../terminal/tint.ts';
import { enrichSessions, InfoCache, quotaView, type QuotaView } from './data.ts';
import { commitDigits, ensureSelection, initialUi, parseKeys, reduceDash, type Action, type UiState } from './keys.ts';
import { renderDashboard } from './layout.ts';
import { readPeek, type PeekItem } from './peek.ts';
import { glLink, glTargets, type GlTarget } from './gltarget.ts';
import { glPeek, type GlPeek } from './glpeek.ts';
import { ENTER_ALT, LEAVE_ALT, diffFrame } from './screen.ts';
import { dashSettings } from './settings.ts';
import { layoutItems, selectableRows, type DashRow } from './view.ts';
import { ciEntries, logTail, threadsOf, type CiEntry } from '../gitlab/rows.ts';
import { ciAction } from '../gitlab/actions.ts';
import { gitlabSection, type SectionLine } from '../gitlab/lot3.ts';
import { readSnoozes, setSnooze, type Snooze } from '../gitlab/lot3-cache.ts';
import { isSnoozed, stateSig } from '../gitlab/rules.ts';
import { openOrCopy, writeAction, WRITES_OFF } from '../gitlab/write.ts';
import type { Thread } from '../gitlab/cache.ts';
import type { Mr } from '../gitlab/types.ts';
import { setFocus, touchDashAlive, writeKick } from '../gitlab/cache.ts';
import { ensureWatcher } from '../notify/watch.ts';
import { gitlabEnabled } from '../gitlab/poller.ts';
import { runAction } from '../project/actions.ts';

/** Everything the dashboard reads each refresh. One instance lives for the whole run. */
export class Collector {
  idx = new CostIndex();
  paths = new Map<string, string | null>();
  agents: AgentRow[] = [];
  lastHarvest = 0;
  withCost = false;
  info: InfoCache;
  sessions: Session[] = [];
  rows: DashRow[] = [];
  quota: QuotaView = { five: null, seven: null };
  quiet = false;
  warning: string | null = null;
  tabTtys: string[] = [];
  cfg: Config = loadConfig();
  ci = new Map<string, CiEntry>();
  gitlab: SectionLine[] = [];
  /** Bumped by every refresh: a cached GitLab peek is valid for one refresh. */
  seq = 0;

  constructor(onInfo: () => void = () => {}) {
    this.info = new InfoCache(30_000, onInfo);
  }

  /** Re-read every source. `withCost` false skips the transcripts (first paint, menu bar). */
  async refresh(adapter: TerminalAdapter, opts: { tint?: boolean; sweep?: boolean; writeList?: boolean } = {}): Promise<void> {
    const now = Date.now();
    this.cfg = loadConfig();
    const settings = dashSettings(this.cfg);
    const snap = await takeSnapshot(adapter, { agents: false, pruneEndedAfterMs: 24 * 3600_000 });
    snap.agents = this.agents;
    this.sessions = reconcile(snap, this.cfg).filter((s) => s.state !== 'ended');
    this.tabTtys = snap.tabs.map((t) => t.tty);
    if (opts.sweep !== false) await sweepSeen({ adapter, backend: chooseBackend(this.cfg.notifications.backend), tabs: snap.tabs }).catch(() => []);
    if (opts.writeList !== false) writeLastList(this.sessions.map((s) => s.id), now);
    this.info.poke(this.sessions, now);
    if (opts.tint !== false) await applyTints(adapter, this.sessions, this.tabTtys, { enabled: settings.tabTint, strength: settings.tintStrength, now }).catch(() => []);
    this.quota = quotaView(now, this.lastHarvest);
    this.lastHarvest = now;
    this.quiet = readRuntime().quiet;
    this.warning = blockedWarning();
    this.ci = ciEntries(this.sessions, this.cfg, now);
    this.gitlab = gitlabLines(this.cfg, now);
    this.seq++;
    this.enrich(now);
  }

  enrich(now = Date.now()): void {
    this.rows = enrichSessions(this.sessions, { idx: this.withCost ? this.idx : null, paths: this.paths, info: (id) => this.info.get(id), cfg: this.cfg, now, ci: (id) => this.ci.get(id) ?? null });
  }
}

/** The GitLab section, [] when the module is off or anything fails: a refresh never throws for it. */
function gitlabLines(cfg: Config, now: number): SectionLine[] {
  try {
    return gitlabEnabled(cfg.gitlab) ? gitlabSection(cfg, now) : [];
  } catch {
    return [];
  }
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** What z / Z do to one MR: a snoozed MR (either kind) is unsnoozed, else z snoozes for `minutes`, Z until its state signature changes. */
export function snoozeDecision(mode: 'time' | 'change', mr: Mr, snoozes: Record<string, Snooze>, minutes: number, now: number): { next: Snooze | null; flash: string } {
  const bang = '!' + mr.iid;
  if (isSnoozed(snoozes[mr.key], mr, now)) return { next: null, flash: bang + ' unsnoozed' };
  if (mode === 'change') return { next: { until: null, sig: stateSig(mr), at: now }, flash: bang + ' snoozed until it changes' };
  const until = now + minutes * 60_000;
  return { next: { until, sig: null, at: now }, flash: bang + ' snoozed until ' + hhmm(until) };
}

/** The prompt's thread number (1-based, empty = 1) in threadsOf order, as the discussion id GitLab wants. */
export function threadChoice(threads: Thread[], buf: string): { id: string } | { error: string } {
  const text = buf.trim();
  const n = text === '' ? 1 : /^[0-9]+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < 1) return { error: 'not a thread number' };
  const t = threads[n - 1];
  if (!t) return { error: threads.length ? 'no thread ' + n + ' (there are ' + threads.length + ')' : 'no thread fetched yet: the watcher reads them on its next poll' };
  return { id: t.id };
}

/** One frame of the dashboard as plain lines, for `sb dash --once` and for tests of the whole path. */
export async function renderOnce(adapter: TerminalAdapter, opts: { cols: number; rows: number; peek: boolean; group?: 'state' | 'project'; color?: boolean }): Promise<string[]> {
  const col = new Collector();
  col.withCost = true;
  await col.refresh(adapter, { tint: false, sweep: false });
  // let background project lookups settle for one tick so --once shows what the live view shows after a second
  await new Promise((r) => setTimeout(r, 30));
  col.enrich();
  const ui: UiState = { ...initialUi(opts.group ?? dashSettings(col.cfg).grouping), peek: opts.peek };
  const items = layoutItems(col.rows, ui.group, ui.showArchived);
  const order = selectableRows(items);
  const sel = ensureSelection(ui, order, 0);
  const row = order.find((r) => r.s.id === sel.selectedId) ?? null;
  const peek = opts.peek && row ? readPeek(col.paths.get(row.s.id) ?? row.s.transcriptPath) : [];
  return renderDashboard({ items, quota: col.quota, warning: col.warning, quiet: col.quiet, now: Date.now(), peek, hiddenArchived: hiddenArchived(col.rows, sel), ciLog: opts.peek ? logTail(row?.ci ?? null) : [], gitlab: col.gitlab }, sel, { cols: opts.cols, rows: opts.rows }, opts.color ?? false);
}

function hiddenArchived(rows: DashRow[], ui: UiState): number {
  return ui.showArchived ? 0 : rows.filter((r) => r.archived && r.s.state !== 'ended' && r.s.state !== 'needs-you' && r.s.state !== 'failed').length;
}

/** The live dashboard: alternate screen, diffed redraw, refresh every second. Resolves with the exit code. */
export async function runDashboard(adapter: TerminalAdapter): Promise<number> {
  const out = process.stdout;
  const stdin = process.stdin;
  if (!stdin.isTTY || !out.isTTY) {
    const col = new Collector();
    await col.refresh(adapter, { tint: false });
    console.error('sb dash needs an interactive terminal; showing the list instead\n');
    console.log(formatList(col.sessions));
    return 1;
  }

  let ui = initialUi(dashSettings(loadConfig()).grouping);
  let prev: string[] | null = null;
  let lastIdx = 0;
  let lastGlIdx = 0;
  let glCache: { key: string; peek: GlPeek } | null = null;
  let peekCache: { key: string; items: PeekItem[] } | null = null;
  let refreshing = false;
  let finished = false;
  let digitTimer: ReturnType<typeof setTimeout> | null = null;
  let focusAsked: number | null = null;
  let watcherAt = 0;
  const col = new Collector(() => draw());

  const orderNow = () => selectableRows(layoutItems(col.rows, ui.group, ui.showArchived));
  /** The GitLab lines the cursor can stand on, for the terminal's current height. */
  const glNow = (): GlTarget[] => glTargets(col.gitlab, out.rows || 30);

  /** The selected GitLab line's details, from the caches only; rebuilt once per refresh, never per key. */
  function glPeekFor(t: GlTarget | null): GlPeek | null {
    if (!ui.peek || !t) return null;
    const key = t.key + '@' + col.seq;
    if (glCache?.key !== key) glCache = { key, peek: glPeek(t, col.cfg, Date.now()) };
    return glCache.peek;
  }

  function peekFor(row: DashRow | null): PeekItem[] {
    if (!ui.peek || !row) return [];
    const path = col.paths.get(row.s.id) ?? row.s.transcriptPath;
    if (!path) return [];
    let key = path;
    try {
      const st = statSync(path);
      key = path + ':' + st.mtimeMs + ':' + st.size;
    } catch {
      return [];
    }
    if (peekCache?.key !== key) peekCache = { key, items: readPeek(path) };
    return peekCache.items;
  }

  function draw(): void {
    if (finished) return;
    const items = layoutItems(col.rows, ui.group, ui.showArchived);
    const order = selectableRows(items);
    const gl = glNow();
    ui = ensureSelection(ui, order, lastIdx, gl, lastGlIdx);
    lastIdx = Math.max(0, order.findIndex((r) => r.s.id === ui.selectedId));
    const glIdx = ui.glSel === null ? -1 : gl.findIndex((t) => t.key === ui.glSel);
    if (glIdx >= 0) lastGlIdx = glIdx;
    const row = glIdx >= 0 ? null : order[lastIdx] ?? null;
    const red = ui.peek ? row?.ci?.view.red : null;
    if (red?.jobId && !row?.ci?.logPath && focusAsked !== red.jobId) {
      // no saved log yet: ask the watcher to read this job's log once
      focusAsked = red.jobId;
      try { setFocus({ jobId: red.jobId, projectPath: row!.ci!.mr.projectPath }); } catch { /* the brief says "not fetched yet" */ }
    }
    const lines = renderDashboard(
      { items, quota: col.quota, warning: col.warning, quiet: col.quiet, now: Date.now(), peek: peekFor(row), hiddenArchived: hiddenArchived(col.rows, ui), ciLog: ui.peek ? logTail(row?.ci ?? null) : [], gitlab: col.gitlab, glPeek: glPeekFor(glIdx >= 0 ? gl[glIdx] : null) },
      ui,
      { cols: out.columns || 100, rows: out.rows || 30 },
    );
    out.write(diffFrame(prev, lines));
    prev = lines;
  }

  async function perform(a: Action): Promise<void> {
    if (!a) return;
    if (a.t === 'quit') return finish(0);
    if (a.t === 'focus') {
      const s = col.sessions.find((x) => x.id === a.id);
      if (s) {
        const ok = await focusSession(s, { adapter, backend: chooseBackend(col.cfg.notifications.backend) }).catch(() => false);
        ui = { ...ui, flash: ok ? 'focused ' + s.number + ' ' + s.title : s.tty ? 'could not find the tab for ' + s.title : s.title + ' has no terminal tab' };
      }
    } else if (a.t === 'pin') {
      setPinned(a.id, !isPinned(a.id));
      col.enrich();
    } else if (a.t === 'archive') {
      const on = !isArchived(a.id);
      setArchived(a.id, on);
      col.enrich();
      ui = { ...ui, flash: on ? 'archived (A shows archived)' : 'unarchived' };
    } else if (a.t === 'ci') {
      const s = col.sessions.find((x) => x.id === a.id);
      const e = col.ci.get(a.id) ?? null;
      const res = ciAction(a.kind, e, e ? threadsOf(e) : []);
      let flash = res.flash;
      if (res.clipboard !== null) {
        const copied = await runAction({ key: 'copy', label: 'copy', command: ['pbcopy'], stdin: res.clipboard });
        if (!copied.ok) flash = 'could not copy to the clipboard: ' + copied.detail;
        else if (res.focus && s) {
          const ok = await focusSession(s, { adapter, backend: chooseBackend(col.cfg.notifications.backend) }).catch(() => false);
          if (!ok) flash += ' (could not focus its tab)';
        }
      }
      ui = { ...ui, flash };
    } else if (a.t === 'snooze') {
      const e = col.ci.get(a.id) ?? null;
      if (!e) ui = { ...ui, flash: 'no merge request for this row' };
      else {
        try {
          const now = Date.now();
          const d = snoozeDecision(a.mode, e.mr, readSnoozes(), col.cfg.gitlab?.snoozeMinutes ?? 60, now);
          setSnooze(e.mr.key, d.next);
          col.ci = ciEntries(col.sessions, col.cfg, now);
          col.enrich(now);
          ui = { ...ui, flash: d.flash };
        } catch (err) {
          ui = { ...ui, flash: 'could not change the snooze: ' + (err as Error).message };
        }
      }
    } else if (a.t === 'link') {
      const e = col.ci.get(a.id) ?? null;
      if (!e) ui = { ...ui, flash: 'no merge request for this row' };
      else {
        const l = openOrCopy(a.kind, e.mr);
        if (l.argv.length === 0) ui = { ...ui, flash: l.flash };
        else {
          const res = await runAction({ key: 'link', label: a.kind, command: l.argv, stdin: l.stdin });
          ui = { ...ui, flash: res.ok ? l.flash : 'could not ' + (a.kind === 'open' ? 'open' : 'copy') + ' the link: ' + res.detail };
        }
      }
    } else if (a.t === 'gl-link') {
      const l = glLink(a.kind, a.url, a.label);
      if (l.argv.length === 0) ui = { ...ui, flash: l.flash };
      else {
        const res = await runAction({ key: 'link', label: a.kind, command: l.argv, stdin: l.stdin });
        ui = { ...ui, flash: res.ok ? l.flash : 'could not ' + (a.kind === 'open' ? 'open' : 'copy') + ' the link: ' + res.detail };
      }
    } else if (a.t === 'write') {
      // The only GitLab writes the dashboard makes: draft, reviewer, label, resolve. Never merge, retry, cancel, rebase or play a job.
      if (col.cfg.gitlab?.writeActions !== true) ui = { ...ui, flash: WRITES_OFF };
      else {
        const e = col.ci.get(a.id) ?? null;
        let arg = a.arg;
        let error: string | null = e ? null : 'no merge request for this row';
        if (e && a.kind === 'resolve') {
          const pick = threadChoice(threadsOf(e), a.arg ?? '');
          if ('error' in pick) error = pick.error;
          else arg = pick.id;
        }
        if (!e || error) ui = { ...ui, flash: error ?? '' };
        else {
          const res = await writeAction(a.kind, e.mr, arg, { glab: {}, writeActions: true }).catch((err: Error) => ({ ok: false, flash: 'write failed: ' + err.message }));
          ui = { ...ui, flash: res.flash };
          // re-read the fleet within seconds: a second key press must see the new draft/label state, not the cached one
          if (res.ok) { try { writeKick(Date.now()); } catch { /* the next poll catches up */ } }
        }
      }
    } else if (a.t === 'quiet') {
      const rt = readRuntime();
      rt.quiet = !rt.quiet;
      writeRuntime(rt);
      col.quiet = rt.quiet;
      ui = { ...ui, flash: 'quiet mode ' + (rt.quiet ? 'on (only needs-you alerts)' : 'off') };
    }
  }

  async function onKeys(chunk: string): Promise<void> {
    for (const k of parseKeys(chunk)) {
      const r = reduceDash({ ...ui, writeActions: col.cfg.gitlab?.writeActions === true }, k, orderNow(), Date.now(), glNow());
      ui = r.ui;
      await perform(r.action);
      if (finished) return;
    }
    draw();
    if (digitTimer) clearTimeout(digitTimer);
    if (ui.digitBuf) {
      digitTimer = setTimeout(async () => {
        const r = commitDigits(ui, orderNow(), Date.now());
        ui = r.ui;
        await perform(r.action);
        draw();
      }, 750);
    }
  }

  let done: (code: number) => void = () => {};
  const result = new Promise<number>((resolve) => { done = resolve; });
  let timer: ReturnType<typeof setInterval> | null = null;
  let agentTimer: ReturnType<typeof setInterval> | null = null;

  function finish(code: number): void {
    if (finished) return;
    finished = true;
    if (timer) clearInterval(timer);
    if (agentTimer) clearInterval(agentTimer);
    if (digitTimer) clearTimeout(digitTimer);
    stdin.off('data', dataHandler);
    try { stdin.setRawMode(false); } catch { /* already restored */ }
    stdin.pause();
    out.write(LEAVE_ALT);
    done(code);
  }

  const dataHandler = (buf: Buffer) => { void onKeys(buf.toString('utf8')); };
  async function tick(): Promise<void> {
    if (refreshing || finished) return;
    refreshing = true;
    try {
      // the GitLab watcher polls while a dashboard is open (it exits on its own when idle otherwise)
      const t = Date.now();
      try { touchDashAlive(t); } catch { /* no state dir */ }
      if (t - watcherAt > 30_000 && gitlabEnabled(col.cfg.gitlab)) {
        watcherAt = t;
        ensureWatcher();
      }
      await col.refresh(adapter);
      draw();
      if (!col.withCost) {
        // the first paint did not wait for the transcripts: read them now and paint again
        await new Promise((r) => setImmediate(r));
        col.withCost = true;
        col.enrich();
        draw();
      }
    } catch {
      /* a failed refresh keeps the last frame */
    } finally {
      refreshing = false;
    }
  }

  out.write(ENTER_ALT);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', dataHandler);
  out.on('resize', () => { prev = null; draw(); });
  process.once('exit', () => { if (!finished) out.write(LEAVE_ALT); });
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.once(sig, () => finish(0));

  const refreshAgents = () => { void readAgents().then((r) => { col.agents = r; }, () => {}); };
  refreshAgents();
  agentTimer = setInterval(refreshAgents, 10_000);
  await tick();
  timer = setInterval(() => { void tick(); }, dashSettings(col.cfg).refreshMs);
  return result;
}
