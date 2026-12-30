import { existsSync, statSync } from 'node:fs';
import { loadConfig, phaseConfigFor, trainHealthConfig, type Config } from '../config.ts';
import { setSessionPhase } from '../phase-cli.ts';
import { renameEnded, renameSession, suggestForSession } from '../rename-run.ts';
import { ttyOf } from '../proc.ts';
import { focusSession } from '../focus.ts';
import { alertCloud } from '../cloud/alerts.ts';
import { namedMrs } from '../cloud/sessions.ts';
import { renameCloud } from '../cloud/rename.ts';
import { abortCloud, refreshCloud, type CloudRunner } from '../cloud/feed.ts';
import { CostIndex } from '../cost/index.ts';
import { sharedCostIndex } from '../insights/cost.ts';
import { readAgents, takeSnapshot } from '../gather.ts';
import { chooseBackend } from '../notify/backend.ts';
import { smartQuiet } from '../notify/smart-quiet.ts';
import { blockedWarning } from '../notify/health.ts';
import { sweepSeen } from '../notify/watch.ts';
import { isArchived, isPinned, setArchived, setDismissed, setPinned } from '../prefs.ts';
import { ResumeReader } from './resume-read.ts';
import { mrStatus, reopenEntries, type ResumeEntry, type ResumeMr } from '../history/resume.ts';
import { transcriptUsesCodeMode } from '../history/codemode.ts';
import { markRestored } from '../history/restore.ts';
import { claudeBin, openTerminalTab } from '../terminal/open-tab.ts';
import { resumeRow, RESUME_PREFIX } from './resume-view.ts';
import { reconcile, type AgentRow } from '../reconcile.ts';
import { formatList } from '../render.ts';
import type { Session } from '../state/model.ts';
import { readRuntime, writeLastList, writeRuntime } from '../state/runtime.ts';
import { markInboxRead, readInbox, type InboxEntry } from '../notify/inbox.ts';
import { newToast } from './toast.ts';
import { CELEBRATION_MS, celebrationActive, celebrationFor, paintCelebration, type Celebration } from './celebrate.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { applyTints } from '../terminal/tint.ts';
import { enrichSessions, InfoCache, quotaView, type QuotaView } from './data.ts';
import { applySuggestion, commitDigits, type Key, ESC_FLUSH_MS, ensureSelection, initialUi, parseKeys, phaseChoices, reduceDash, splitPartialMouse, type Action, type DashCtx, type UiState } from './keys.ts';
import { layoutFrame, renderDashboard, type GlHealth } from './layout.ts';
import { reduceMouse, type Geometry } from './mouse.ts';
import { buildFrame, keyContext, landOn, landOnGl, observeGl, observeRows, staleness, type ListSnapshot } from './cockpit.ts';
import { emptyHistory, jobRefs, shardOf, type GlMr, type GlTabData } from './gltab.ts';
import { type LogData, type LogPane } from './logpane.ts';
import { autoLogStep, LogReader, type Rest } from './logauto.ts';
import { fetchTraceFollow } from '../gitlab/trace-follow.ts';
import { fetchTestCount, shownTestJobs, ShardCounter } from './shardcounts.ts';
import { cachedTabs } from './tabcache.ts';
import { readTailLines } from './peek.ts';
import { ciEntryFor, loadCiContext } from '../gitlab/rows.ts';
import { readJobs, readMasterHistory, readNeeds } from '../gitlab/cache.ts';
import type { PipelineNeeds } from '../gitlab/types.ts';
import { TRACE_KEEP } from './gltab.ts';
import { readPeek, type PeekItem } from './peek.ts';
import { glLink, type GlTarget } from './gltarget.ts';
import { glPeek, type GlPeek } from './glpeek.ts';
import { ENTER_ALL, LEAVE_ALL, diffFrame } from './screen.ts';
import { dashSettings } from './settings.ts';
import { configPathLabel, findSetting, fmtSetting, REMOVE, SETTINGS, settingDefs, settingValues, writeConfigValue, type KnownProject, type SettingDef } from './config-edit.ts';
import { appendLinks, foldLinks, joinBranch, joinNamed, linkKey, manualLink, readLinks, rowLinks, type LinkIndex, type LinkRecord, type RowLink } from '../gitlab/links.ts';
import { sessionGit } from '../gitlab/rows.ts';
import { readMerged } from '../gitlab/lot3-cache.ts';
import { readReleaseState } from '../gitlab/release-watch.ts';
import { laneJobStatus, laneViews } from './lane.ts';
import { laneGraphKey } from './lanegraph.ts';
import { keepShipping, shipOf, type Ship } from './ship.ts';
import { furthest, parseTestProgress } from './testprogress.ts';
import { readTimeline } from './timeline-read.ts';
import { readRecap } from './recap-read.ts';
import { INDEX_EVERY_MS, spawnIndexer } from '../insights/burn-index.ts';
import { periodOf, readInsights } from '../insights/index.ts';
import { refreshDue, refreshInsights } from '../insights/refresh.ts';
import { INSIGHTS_DEFAULT, VIEW_IDS, type InsightsUi, type InsightsView } from '../insights/types.ts';
import { recapMarkdown, type Recap } from './recap.ts';
import type { DashRow } from './view.ts';
import { indexFleet, indexMerged, shippingOf, type Shipping } from './shipping.ts';
import { recordShipping } from './shipping-store.ts';
import { ciEntries, logTail, threadsOf, type CiEntry } from '../gitlab/rows.ts';
import { ciAction } from '../gitlab/actions.ts';
import { gitlabSection, type SectionLine } from '../gitlab/lot3.ts';
import { readBeyond, readDropped, readSnoozes, readTodos, setSnooze, type Snooze } from '../gitlab/lot3-cache.ts';
import { isSnoozed, masterHealth, stateSig, todoGroups, trainEtaSeconds } from '../gitlab/rules.ts';
import { gitlabProjects, knownProjects } from '../gitlab/projects.ts';
import { openOrCopy, writeAction, WRITES_OFF } from '../gitlab/write.ts';
import type { Thread } from '../gitlab/cache.ts';
import type { Job, Mr } from '../gitlab/types.ts';
import { appendFleetEvents, readFleetCache, setFocus, touchDashAlive, writeKick } from '../gitlab/cache.ts';
import { retryJob } from '../gitlab/retry.ts';
import { gridInputs } from './jobgrid.ts';
import { ensureWatcher } from '../notify/watch.ts';
import { updateConfig } from '../config.ts';
import { readCodeStamp, readUpdateState, stampChanged, type CodeStamp, type UpdateState } from '../update/state.ts';
import { runUpdateChild, updateTick } from '../update/cycle.ts';
import type { UpdateView } from './update-pane.ts';
import { readCaffeinate, startCaffeinate, stopCaffeinate, type CaffeinateState } from '../caffeinate/state.ts';
import type { CaffView } from './caffeinate-pane.ts';
import { closeIdleTabs, findIdleTabs } from '../tidy/tidy.ts';
import { gitInfo } from '../project/git.ts';
import { projectConfigFor } from '../config.ts';
import { namesOf, restartNamed, startNamed, stopNamed, summarize } from '../services/control.ts';
import { tailLog } from '../services/state.ts';
import { serviceRows } from '../services/status.ts';
import { STATUS_DURATIONS, clearStatus, endsAt, saveToken, setStatus, syncQuiet, verifyConnection } from '../slack/actions.ts';
import { readToken } from '../slack/token.ts';
import { dayKey } from '../slack/packs.ts';
import { currentStatus, freshItems, readSlackState, rollFor, updateSlackState } from '../slack/state.ts';
import { generateFresh } from '../slack/fresh.ts';
import { FRESH_PACK, packIds } from '../slack/packs.ts';
import { slackConfig } from '../config.ts';
import type { SlackView } from './status-pane.ts';
import type { ServicesView } from './services-pane.ts';
import { planIsEmpty, planTeardown, runTeardown, summarizeSteps, type TeardownPlan } from '../teardown/teardown.ts';
import { spawnSync } from 'node:child_process';
import { Inflight, lockOf } from './inflight.ts';
import { Patchbay, type Keyed } from '../ui/runner.ts';
import { depthOf } from '../ui/canvas.ts';
import { gitlabEnabled } from '../gitlab/poller.ts';
import { runAction } from '../project/actions.ts';
import { channelFor, channelProven, readChannels, type ChannelInfo } from '../channel/state.ts';
import { briefViaChannel, channelCall } from '../channel/client.ts';

/** Everything the dashboard reads each refresh. One instance lives for the whole run. */
export class Collector {
  idx = new CostIndex();
  /** The cost index is kept in cost-dash-cache.json (the live dashboard only), saved at most every 30 s. */
  persistCost = false;
  costSavedAt = 0;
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
  /** Header facts of the GitLab module (null when off). */
  health: GlHealth | null = null;
  /** Train ETA (epoch ms) per session id. */
  eta = new Map<string, number>();
  /** Bumped by every refresh: a cached GitLab peek is valid for one refresh. */
  seq = 0;
  /** The GitLab tab: every MR of the fleet with its CI view and owning agent (null when the module is off). */
  glTab: GlTabData | null = null;
  /** CI entry per MR key (fleet-wide), for the GitLab tab's MR actions. */
  mrCi = new Map<string, CiEntry>();
  /** Live switchboard channels (sb channel), re-read every refresh and after each verdict. */
  channels: ChannelInfo[] = [];
  /** The link ledger folded: who owns which MR. */
  links: LinkIndex = foldLinks([]);
  /** Each session's owned MRs as rows, most urgent first. */
  rowLinks = new Map<string, RowLink[]>();
  /** GitLab projects with a local checkout (the settings screen's pins), and the settings list they extend. */
  known: KnownProject[] = [];
  defs: SettingDef[] = SETTINGS;
  /** The TO RESUME group: ended sessions of the last working day that left work (history/resume.ts). */
  resume: ResumeEntry[] = [];
  /** The notifications inbox, newest first (inbox.jsonl). */
  inbox: InboxEntry[] = [];
  /** The update check's cache (update.json), re-read every refresh. */
  update: UpdateState | null = null;
  /** The keep-awake run (caffeinate.json), re-read every refresh. */
  caffeinate: CaffeinateState | null = null;
  /** A check or an apply this dashboard started is running (the overlay says so, U / c refuse a second). */
  updateBusy = false;
  /** The installed copy's version stamp when this dashboard started: a later one means its code in memory is old. */
  stamp0: CodeStamp | null = readCodeStamp();
  codeChanged = false;
  resumeReader = new ResumeReader();

  constructor(onInfo: () => void = () => {}, opts: { persistCost?: boolean } = {}) {
    this.info = new InfoCache(30_000, onInfo);
    if (opts.persistCost) {
      this.persistCost = true;
      try { this.idx = CostIndex.loadDash(); } catch { /* unreadable cache: start empty */ }
    }
  }

  /** Writes the cost index when it changed, at most every 30 s; never throws. */
  saveCost(now = Date.now()): void {
    if (!this.persistCost || !this.withCost || now - this.costSavedAt < 30_000) return;
    this.costSavedAt = now;
    try { this.idx.save(); } catch { /* a full disk must not stop the dashboard */ }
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
    this.warning = [blockedWarning(), snap.cloudNotice].filter(Boolean).join(' · ') || null;
    this.ci = ciEntries(this.sessions, this.cfg, now);
    this.joinLinks(now);
    try { this.known = knownProjects(this.cfg, this.sessions.map((s) => s.cwd)); } catch { this.known = []; }
    this.defs = settingDefs(this.known);
    this.gitlab = gitlabLines(this.cfg, now);
    this.health = glHealth(this.cfg, now);
    this.eta = trainEtas(this.ci, now);
    this.glTab = glTabData(this.cfg, this.sessions, this.ci, this.gitlab, this.health, now, this.links);
    this.mrCi = new Map((this.glTab?.mrs ?? []).flatMap((m) => (m.ci ? [[m.mr.key, m.ci] as const] : [])));
    this.channels = readChannels();
    this.seq++;
    this.enrich(now);
    this.readResume(now);
    this.readInbox();
    this.readUpdate();
    this.caffeinate = readCaffeinate();
  }

  /** The update cache and whether the installed copy was replaced under this process. Never throws. */
  readUpdate(): void {
    try {
      this.update = readUpdateState();
      this.codeChanged = stampChanged(this.stamp0, readCodeStamp());
    } catch { /* keep the last */ }
  }

  /** The services page's data for the checkout it is open on (read while it is open), and what it was read for. */
  services: ServicesView | null = null;

  /** Reads the services of `root` (state files, ps, lsof, the selected log's tail). Never throws. */
  async readServices(root: string, at: number): Promise<void> {
    try {
      const g = await gitInfo(root).catch(() => null);
      const pc = g ? projectConfigFor(this.cfg, g) : null;
      const rows = await serviceRows(root, pc);
      const sel = rows[Math.max(0, Math.min(at, rows.length - 1))];
      this.services = { root, label: g?.worktree ?? root.split('/').pop() ?? root, configured: rows.length > 0, rows, tailName: sel?.name ?? null, tail: sel ? tailLog(root, sel.name, 40) : [] };
    } catch { /* keep the last */ }
  }

  caffView(): CaffView {
    return { state: this.caffeinate };
  }

  /** The Slack status page's data: slack.json and the config, read each time (a small file). */
  slackView(now: number = Date.now()): SlackView {
    const st = readSlackState();
    return { enabled: slackConfig(this.cfg).enabled, roll: rollFor(st, dayKey(now)), current: currentStatus(st, now), dnd: st.dnd && st.dnd.until > now ? st.dnd.until : null, token: this.slackToken, fresh: freshItems(st, slackConfig(this.cfg).language), language: slackConfig(this.cfg).language };
  }

  /** Is a Slack token stored? Asked of the Keychain when the Y page opens or a token was stored, not at every refresh. */
  slackToken: 'yes' | 'no' | 'unknown' = 'unknown';

  updateView(): UpdateView {
    return { mode: updateConfig(this.cfg).mode, state: this.update, busy: this.updateBusy, reload: this.codeChanged };
  }

  /** The inbox, newest first. Never throws. */
  readInbox(): void {
    try { this.inbox = readInbox().reverse(); } catch { this.inbox = []; }
  }

  /** The owned MRs of a session with their status (link ledger, fleet, merged.json, ship track); the fleet is read once, on first need. */
  mrsOf(now: number): (id: string) => ResumeMr[] {
    let src: Parameters<Collector['shipsOf']>[2] | null = null;
    return (id) => {
      const own = this.links.bySession.get(id);
      if (!own?.length) return [];
      src ??= { fleet: readFleetCache()?.fleet?.mrs ?? [], merged: readMerged(), beyond: readBeyond() };
      const rl = rowLinks([...own], src.fleet, src.merged);
      const ships = this.shipsOf(rl, now, src);
      return rl.map((l) => mrStatus(l, ships.find((s) => s.key === l.key) ?? null));
    };
  }

  /** The TO RESUME entries (off with dashboard.resumeSection false). Never throws. */
  readResume(now = Date.now()): void {
    if (!dashSettings(this.cfg).resumeSection) { this.resume = []; return; }
    try {
      this.resume = this.resumeReader.read(now, { liveIds: new Set(this.sessions.map((s) => s.id)), mrs: this.mrsOf(now), handoffPath: this.cfg.handoff?.path ?? '.claude/HANDOFF.md' });
    } catch {
      this.resume = [];
    }
  }

  /**
   * The ledger joined with the branch match: an MR the user unlinked from a session, or another session owns, leaves that
   * session's CI entry; a branch match nobody owns yet is recorded (it then outlives the merge); a session with no branch MR
   * takes its most urgent open owned MR as its CI line. Never throws.
   */
  joinLinks(now: number): void {
    try {
      const recs = readLinks();
      const fleet = readFleetCache()?.fleet?.mrs ?? [];
      // every open MR that names a cloud session is that session's, whatever branch the service reports; before the branch match, which is weaker
      const named = this.sessions.filter((s) => s.cloud).flatMap((s) => namedMrs(s.id, fleet).map((m) => ({ session: s.id, project: m.projectPath, iid: m.iid })));
      const said = joinNamed(recs, named, now);
      let idx = foldLinks([...recs, ...said]);
      const j = joinBranch(idx, [...this.ci].map(([session, e]) => ({ session, project: e.mr.projectPath, iid: e.mr.iid })), now, new Set(this.sessions.map((s) => s.id)));
      for (const sid of j.drop) this.ci.delete(sid);
      const add = [...said, ...j.add];
      if (add.length) {
        try { appendLinks(add); } catch { /* read-only state dir: the live match still shows */ }
        idx = foldLinks([...recs, ...add]);
      }
      this.links = idx;
      const merged = readMerged();
      this.rowLinks = new Map();
      for (const s of this.sessions) {
        const own = [...(idx.bySession.get(s.id) ?? [])];
        // the live branch match of a session whose MR an ended session owns still answers m
        const e = this.ci.get(s.id);
        if (e && !own.some((l) => l.key === linkKey(e.mr.projectPath, e.mr.iid))) own.push({ session: s.id, project: e.mr.projectPath, iid: e.mr.iid, key: linkKey(e.mr.projectPath, e.mr.iid), source: 'branch', at: now });
        if (own.length) this.rowLinks.set(s.id, rowLinks(own, fleet, merged));
      }
      let ctx: ReturnType<typeof loadCiContext> | null = null;
      for (const s of this.sessions) {
        if (this.ci.has(s.id)) continue;
        const top = this.rowLinks.get(s.id)?.find((l) => l.open);
        const mr = top ? fleet.find((m) => linkKey(m.projectPath, m.iid) === top.key) : undefined;
        if (!mr) continue;
        ctx ??= loadCiContext(this.cfg, now);
        const e = ciEntryFor({ id: s.id, cwd: s.cwd }, ctx, { git: { projectPath: mr.projectPath, branch: mr.sourceBranch, headSha: mr.diffHeadSha, mainRoot: null } });
        if (e) this.ci.set(s.id, e);
      }
    } catch {
      /* no ledger: the branch match alone */
    }
  }

  /** Each owned MR's way out (ship.ts), from the caches this refresh read. */
  shipsOf(links: RowLink[], now: number, src: { fleet: Mr[]; merged: ReturnType<typeof readMerged>; beyond: ReturnType<typeof readBeyond> }): Ship[] {
    try {
      const { fleet, merged, beyond } = src;
      const byKey = new Map(Object.values(merged).map((m) => [linkKey(m.projectPath, m.iid), m] as const));
      const lanes = this.glTab?.lanes ?? {};
      const laneOf = (p: string) => lanes[p] ?? Object.values(lanes).find((v) => v.project.toLowerCase() === p.toLowerCase()) ?? null;
      const ships = links.map((l) => shipOf({ link: l, mr: fleet.find((m) => linkKey(m.projectPath, m.iid) === l.key) ?? null, merged: byKey.get(l.key) ?? null, lane: laneOf(l.projectPath), masterPipes: beyond[l.projectPath]?.master?.pipelines ?? null, now }));
      return keepShipping(ships, now, this.writesShipped ? {} : { write: false });
    } catch {
      return [];
    }
  }

  /** false (--once, tests of the whole path): the first-seen-on-production dates are not written. */
  writesShipped = true;

  /** false (--once, tests of the whole path): the derived shipping transitions are not appended to ships.jsonl. */
  recordsShips = true;

  enrich(now = Date.now()): void {
    this.rows = enrichSessions(this.sessions, { idx: this.withCost ? this.idx : null, paths: this.paths, info: (id) => this.info.get(id), cfg: this.cfg, now, ci: (id) => this.ci.get(id) ?? null, eta: (id) => this.eta.get(id) ?? null, channel: (s) => channelFor(s, this.channels), links: (id) => this.rowLinks.get(id) ?? [] });
    this.saveCost(now);
    // the ship track of each row's MRs: only rows that own one, and none whose MRs all left it (a day on production)
    if (!this.rows.some((r) => r.links?.length)) { this.recordShips(); return; }
    let src: Parameters<Collector['shipsOf']>[2];
    try { src = { fleet: readFleetCache()?.fleet?.mrs ?? [], merged: readMerged(), beyond: readBeyond() }; } catch { return; }
    // the derived SHIPPING state (shipping.ts): a done or idle row whose MR is still on its way out (dashboard.shippingState)
    const on = dashSettings(this.cfg).shippingState;
    const fleet = indexFleet(src.fleet);
    const merged = indexMerged(src.merged);
    const shippingFor = (r: DashRow): Shipping | null => shippingOf({ state: r.s.state, reasonKind: r.s.reason?.kind ?? null, workers: r.s.workers, backgroundTasks: r.s.backgroundTasks, links: r.links ?? [], fleet, merged, master: (p) => src.beyond[p]?.master?.pipelines ?? null, now });
    this.rows = this.rows.map((r) => (r.links?.length ? { ...r, ship: this.shipsOf(r.links, now, src), ...(on ? { shipping: shippingFor(r) } : {}) } : r));
    this.recordShips(now);
  }

  /** Appends the shipping transitions of this frame (shipping-store.ts). Never throws; nothing without a read fleet (every MR would look gone). */
  recordShips(now = Date.now(), fleetKnown = !!readFleetCache()?.fleet): void {
    if (!this.recordsShips || !fleetKnown || !this.rows.length || !dashSettings(this.cfg).shippingState) return;
    recordShipping(new Map(this.rows.map((r) => [r.s.id, r.shipping ?? null] as const)), now);
  }

  /** The channel of a session proven live (Claude Code delivered a request to it), read now (not from the last refresh): a channel an org policy blocks is never used. */
  channelOf(id: string): ChannelInfo | null {
    const s = this.sessions.find((x) => x.id === id);
    const ch = s ? channelFor(s, readChannels()) : null;
    return channelProven(ch) ? ch : null;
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

/** The header's GitLab facts from the watcher's caches; null when the module is off or anything fails. */
export function glHealth(cfg: Config, now: number): GlHealth | null {
  try {
    if (!gitlabEnabled(cfg.gitlab)) return null;
    const fc = readFleetCache();
    const active = (cfg.gitlab?.activeSeconds ?? 30) * 1000;
    const idle = (cfg.gitlab?.idleSeconds ?? 300) * 1000;
    // the watcher's own cadence (active or idle), never read past its idle interval (an error backoff is not a cadence)
    const interval = fc && fc.nextAt > fc.attemptedAt ? Math.min(idle, Math.max(active, fc.nextAt - fc.attemptedAt)) : active;
    const ageMs = fc?.fleet ? Math.max(0, now - fc.fetchedAt) : null;
    const auth = fc?.status === 'auth';
    let master: GlHealth['master'] = null;
    const beyond = readBeyond();
    const masters: NonNullable<GlHealth['masters']> = [];
    // pinned projects first, the GitLab tab's order: every project's strip is named, so the header and each lane agree
    for (const p of [...gitlabProjects(cfg)].sort((a, b) => Number(!!b.cfg.pinned) - Number(!!a.cfg.pinned))) {
      const pipes = beyond[p.projectPath]?.master?.pipelines;
      if (!pipes?.length) continue;
      const h = masterHealth(pipes);
      master ??= { glyphs: h.glyphs, tone: h.tone };
      masters.push({ project: p.projectPath.split('/').pop() || p.projectPath, glyphs: h.glyphs.replace(/\s+/g, ''), tone: h.tone });
    }
    // the review requests addressed to me: the set the review nudges use (rules.ts todoGroups), not narrowed by gitlab.todos
    const reviews = todoGroups(readTodos()?.todos ?? [], cfg.gitlab?.todos ?? 'own', fc?.fleet?.username ?? '').reviews.length;
    return { master, masters, reviews, ageMs, stale: staleness(ageMs, interval, auth), auth };
  } catch {
    return null;
  }
}

/**
 * The GitLab tab's data from the caches: every fleet MR (the owning session's CI entry when a session is on its branch, else
 * one built from the MR alone), the red job's saved log tail, pipeline / job / train history. Null when the module is off.
 */
export function glTabData(cfg: Config, sessions: Session[], ci: Map<string, CiEntry>, lines: SectionLine[], health: GlHealth | null, now: number, links?: LinkIndex): GlTabData | null {
  try {
    if (!gitlabEnabled(cfg.gitlab)) return null;
    const ctx = loadCiContext(cfg, now);
    const own = new Map<string, string>();
    for (const [id, e] of ci) own.set(e.mr.key, id);
    const dropped = ctx.lot3?.dropped ?? readDropped();
    const mrs: GlMr[] = (ctx.fleet?.mrs ?? []).map((mr) => {
      // the ledger's owner first (when that session is listed), else the session on its branch
      const lk = links?.owner.get(linkKey(mr.projectPath, mr.iid));
      const owned = lk && sessions.some((x) => x.id === lk.session) ? lk : null;
      const sid = owned?.session ?? own.get(mr.key) ?? null;
      const s = sid ? sessions.find((x) => x.id === sid) ?? null : null;
      let entry = sid ? ci.get(sid) ?? null : null;
      if (entry && entry.mr.key !== mr.key) entry = null;
      if (!entry) {
        try {
          entry = ciEntryFor({ id: 'gitlab:' + mr.key, cwd: '' }, ctx, { git: { projectPath: mr.projectPath, branch: mr.sourceBranch, headSha: mr.diffHeadSha, mainRoot: null }, pushedAt: null });
        } catch { entry = null; }
      }
      const red = entry?.view.red ?? null;
      let trace: string[] | null = null;
      if (red && entry?.logPath) { try { trace = readTailLines(entry.logPath, 64_000).slice(-TRACE_KEEP); } catch { trace = null; } }
      const pid = mr.pipeline?.id ?? null;
      const childJobs: Record<number, Job[]> = {};
      const childNeeds: Record<number, PipelineNeeds> = {};
      for (const dn of mr.pipeline?.downstream ?? []) {
        const cj = typeof dn.id === 'number' ? readJobs(dn.id)?.jobs : undefined;
        if (cj && typeof dn.id === 'number') childJobs[dn.id] = cj;
        const cn = typeof dn.id === 'number' ? readNeeds(dn.id) : null;
        if (cn && typeof dn.id === 'number') childNeeds[dn.id] = cn;
      }
      // needs/<pipeline id>.json: the stage columns dim what the selected job does not touch (none cached: nothing dims)
      const needs = pid !== null ? readNeeds(pid) : null;
      const dr = dropped[mr.key];
      return { mr, ci: entry, agent: s ? { id: s.id, number: s.number, title: s.title } : null, why: owned && owned.source !== 'branch' ? { source: owned.source, at: owned.at } : null, trace, jobs: pid !== null ? readJobs(pid)?.jobs ?? null : null, childJobs, needs, childNeeds, dropped: dr ? { carId: dr.carId, at: dr.at } : null };
    });
    const beyond = ctx.lot3?.beyond ?? readBeyond();
    const history = emptyHistory();
    for (const [pp, e] of Object.entries(ctx.durations)) history.pipelines[pp] = e.mr ?? [];
    for (const [pp, b] of Object.entries(beyond)) {
      if (b.jobHistory?.runs) history.jobs[pp] = b.jobHistory.runs;
      if (b.trainDurations?.secs) history.trains[pp] = b.trainDurations.secs;
    }
    const masterReports: Record<string, boolean> = {};
    for (const [pp, h] of Object.entries(readMasterHistory())) masterReports[pp] = (h.pipelineIds?.length ?? 0) > 0;
    const fc = readFleetCache();
    const groups = todoGroups(readTodos()?.todos ?? [], cfg.gitlab?.todos ?? 'own', fc?.fleet?.username ?? '');
    const reviews = health?.reviews ?? groups.reviews.length;
    const pinned = gitlabProjects(cfg).filter((p) => p.cfg.pinned === true).map((p) => p.projectPath);
    // the release lanes of the pinned projects (the watcher's release.json); a commit's MR names its owning session
    let lanes: GlTabData['lanes'] = {};
    try {
      lanes = laneViews(pinned, readReleaseState(), beyond, now, (project, iid) => {
        const lk = links?.owner.get(linkKey(project, iid));
        const s = lk ? sessions.find((x) => x.id === lk.session) : undefined;
        return s ? { id: s.id, number: s.number, title: s.title } : null;
      });
      // needs/<id>.json of the master and tag pipelines the lane's stage columns draw (the watcher reads one per such pipeline): dimming only, none cached = nothing dims
      for (const v of Object.values(lanes)) {
        const needs: Record<number, PipelineNeeds> = {};
        for (const id of [v.master?.id, v.tag?.id]) {
          const n = typeof id === 'number' ? readNeeds(id) : null;
          if (n && typeof id === 'number') needs[id] = n;
        }
        if (Object.keys(needs).length) v.needs = needs;
      }
    } catch { lanes = {}; }
    // the job history grid (H) and the train diagram read caches the watcher already wrote: no call
    let grids: GlTabData['grids'] = {};
    try { grids = gridInputs(beyond, readReleaseState()); } catch { grids = {}; }
    // the train detail: merged cars and departures per project, the jobs of every car's pipeline the watcher read (jobs/<id>.json)
    const trainHist: NonNullable<GlTabData['trainHist']> = {};
    for (const [pp, b] of Object.entries(beyond)) if (b.trainDurations?.done || b.trainLeft) trainHist[pp] = { done: b.trainDurations?.done ?? [], left: b.trainLeft ?? [] };
    const carJobs: NonNullable<GlTabData['carJobs']> = {};
    for (const cars of Object.values(fc?.fleet?.trains ?? {})) for (const car of cars) if (car.pipelineId !== null) { const j = readJobs(car.pipelineId)?.jobs; if (j) carJobs[car.pipelineId] = j; }
    for (const h of Object.values(trainHist)) for (const l of h.left) if (l.pipelineId !== null && !carJobs[l.pipelineId]) { const j = readJobs(l.pipelineId)?.jobs; if (j) carJobs[l.pipelineId] = j; }
    return { mrs, lines, counts: { reviews, todos: groups.others.length }, history, masterReports, pinned, lanes, trains: fc?.fleet?.trains ?? {}, grids, trainHist, carJobs, trainCfg: trainHealthConfig(cfg) };
  } catch {
    return null;
  }
}

/** The ? menu's link / unlink prompt: the ledger record to append, or why none. */
function linkFromMenu(a: { id: string; text: string; off: boolean }, col: Collector, now: number): { record: LinkRecord | null; flash: string } {
  const s = col.sessions.find((x) => x.id === a.id);
  if (!s) return { record: null, flash: 'that session is gone' };
  let sessionProject: string | null = null;
  try { sessionProject = sessionGit(s.cwd)?.projectPath ?? null; } catch { /* no checkout */ }
  return manualLink({ session: a.id, text: a.text, off: a.off, sessionProject, owned: col.rowLinks.get(a.id) ?? [], fleet: readFleetCache()?.fleet?.mrs ?? [], merged: readMerged() }, now);
}

/** When each session's MR should merge, for those riding a merge train with enough history. */
function trainEtas(ci: Map<string, CiEntry>, now: number): Map<string, number> {
  const out = new Map<string, number>();
  try {
    let beyond: ReturnType<typeof readBeyond> | null = null;
    for (const [id, e] of ci) {
      if (!e.mr.train) continue;
      beyond ??= readBeyond();
      const s = trainEtaSeconds(e.mr.train, beyond[e.mr.projectPath]?.trainDurations?.secs, now);
      if (s !== null) out.set(id, now + s * 1000);
    }
  } catch { /* no ETA */ }
  return out;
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

/** What --once shows of the GitLab tab beyond its first line: a selection, a job under the cursor, the log pane. */
export interface OnceGl {
  /** The GitLab line to select: "!227", an MR key ("group/project!227") or a line key ("mr:…", "master:…", "train:<project>" or "train:<project>#<iid>" for a car of that merge train). */
  select?: string;
  /** A job of the selected MR to put the (focused) detail cursor on, by name ("test:e2e 3/6"). */
  job?: string;
  /** Open the log pane on that job: true reads it once from GitLab; LogData draws the lines given (tests, renders). */
  log?: boolean | LogData;
}

/** One frame of the dashboard as plain lines, for `sb dash --once` and for tests of the whole path. `peek` is accepted and ignored: the detail always shows. */
export async function renderOnce(adapter: TerminalAdapter, opts: { cols: number; rows: number; peek?: boolean; group?: 'state' | 'project'; color?: boolean; tab?: 'board' | 'agents' | 'gitlab' | 'day' | 'insights'; settings?: boolean; update?: boolean; caffeinate?: boolean; gl?: OnceGl; insights?: Partial<InsightsUi> }): Promise<string[]> {
  const col = new Collector();
  col.withCost = true;
  col.writesShipped = false;
  col.recordsShips = false;
  await col.refresh(adapter, { tint: false, sweep: false, writeList: false });
  // let background project lookups settle for one tick so --once shows what the live view shows after a second
  await new Promise((r) => setTimeout(r, 30));
  col.enrich();
  const now = Date.now();
  let ui: UiState = { ...initialUi(opts.group ?? dashSettings(col.cfg).grouping), tab: opts.tab ?? 'agents', ...(opts.tab === 'insights' ? { insights: { ...INSIGHTS_DEFAULT, ...opts.insights } } : {}), listRoom: Math.max(1, opts.rows - 3), settingDefs: col.defs, ...(opts.settings ? { settings: { at: col.defs[0].id }, settingValues: settingValues(col.cfg, col.defs) } : {}), ...(opts.update ? { update: { at: 0 } } : {}), ...(opts.caffeinate ? { caffeinate: { at: 0, dur: 0 } } : {}) };
  const first = buildFrame(col.rows, col.gitlab, ui, now, null, col.glTab, col.resume);
  ui = ensureSelection({ ...ui, known: observeGl(observeRows(ui.known, first.av.visible), first.ctx.gl) }, first.av.order, 0, first.ctx.gl, 0, first.av.nav);
  const g = opts.gl;
  if (g?.select) {
    // "train:<project>#<iid>": that project's merge train with the cursor on that car (focused)
    const carSel = /^(train:.+?)#(\d+)$/.exec(g.select);
    const want = carSel ? carSel[1] : g.select;
    const hit = first.ctx.gl.find((t) => t.key === want || t.key === 'mr:' + want || (want.startsWith('!') && t.ref.kind === 'mr' && t.ref.id.endsWith(want)) || (want.startsWith('train:') && t.ref.kind === 'train' && t.ref.id.toLowerCase().endsWith(want.slice(6).toLowerCase())));
    // a default-branch line draws its pipeline as stage columns when the pane is wide: its keys are the columns' (the frame says below whether they are)
    if (hit) ui = { ...ui, tab: 'gitlab', glSel: hit.key, ...(hit.ref.kind === 'master' || hit.ref.kind === 'project' || hit.ref.kind === 'train' ? { glGraph: true } : {}), ...(carSel && hit.ref.kind === 'train' ? { focus: 'detail' as const, glTree: 'car:' + carSel[2] } : {}) };
    // an Agents line: a TO RESUME row ("res:<id prefix>"), its folded line or a session id
    const nav = first.av.nav.find((k) => k === want || (want.startsWith(RESUME_PREFIX) && k.startsWith(want)));
    if (!hit && nav) ui = { ...ui, tab: opts.tab === 'board' ? 'board' : 'agents', selectedId: nav, boardSel: nav.startsWith(RESUME_PREFIX) ? 'b:res:' + nav.slice(RESUME_PREFIX.length) : ui.boardSel };
  }
  // the GitLab selection decides the job tree: build again with it
  let { av, ctx, glItems } = buildFrame(col.rows, col.gitlab, ui, now, null, col.glTab, col.resume);
  let glLog: LogData | null = null;
  if (g?.job && ctx.tree) {
    // a job drawn as a cell ("job:<name>") before a lane's gate / rail row of the same job
    const named = Object.keys(ctx.tree.jobs ?? {}).filter((k) => ctx.tree!.jobs![k].name === g.job);
    const key = named.find((k) => k.startsWith('job:')) ?? named[0] ?? ctx.tree.keys.find((k) => k === 'shard:' + g.job) ?? null;
    // a shard's job is drawn (and can hold the cursor) once its shard is expanded
    const sh = key?.startsWith('job:') ? shardOf(g.job) : null;
    if (key && sh) ui = { ...ui, glOpen: [...(ui.glOpen ?? []), ctx.tree.mrKey + ' shard:' + sh.base + key.slice(('job:' + g.job).length)] };
    if (key) ui = { ...ui, focus: 'detail', glTree: key };
    const ref = key ? ctx.tree.jobs?.[key] : undefined;
    if (g.log && ref && ref.id !== null) {
      ui = { ...ui, glLog: { key: key!, jobId: ref.id, projectPath: ref.projectPath, label: ref.name + (ref.attempt ? ' · ' + ref.attempt : ''), follow: ref.status === 'running', top: null, focus: true, search: null } };
      glLog = typeof g.log === 'object' ? g.log : await readLogOnce(ui.glLog!);
    }
    ({ av, ctx, glItems } = buildFrame(col.rows, col.gitlab, ui, now, null, col.glTab, col.resume));
  }
  // the test count a loaded log shows (94/231) in that job's cell, as the live dashboard does from its log cache
  if (glLog && ui.glLog && col.glTab) {
    const id = ui.glLog.jobId;
    const tp = parseTestProgress(glLog.lines);
    col.glTab = { ...col.glTab, testProgress: (j: number) => (j === id ? tp : null) };
    ({ av, ctx, glItems } = buildFrame(col.rows, col.gitlab, ui, now, null, col.glTab, col.resume));
  }
  const resSel = ui.selectedId?.startsWith(RESUME_PREFIX) ? ctx.resume?.find((e) => RESUME_PREFIX + e.id === ui.selectedId) ?? null : null;
  const row = av.order.find((r) => r.s.id === ui.selectedId) ?? (resSel ? resumeRow(resSel, now) : null);
  const peek = row ? readPeek(col.paths.get(row.s.id) ?? row.s.transcriptPath) : [];
  ctx.update = col.updateView();
  ctx.caffeinate = col.caffView();
  ctx.slack = col.slackView(now);
  const input = { items: av.items, quota: col.quota, warning: col.warning, quiet: col.quiet, now, peek, hiddenArchived: hiddenArchived(col.rows, ui), ciLog: logTail(row?.ci ?? null), gitlab: col.gitlab, glPeek: glOnce(ui, ctx, col), queue: ctx.queue, pending: av.pending, health: col.health, ctx, glTab: glItems && col.glTab ? { items: glItems, data: col.glTab } : null, glLog, glLogRunning: ui.glLog ? logJobRunning(col.glTab, ui.glLog) : false, glLogWaiting: ui.glLog ? logJobWaiting(col.glTab, ui.glLog) : false, actionsPanel: dashSettings(col.cfg).actionsPanel, ...(ui.tab === 'insights' ? { insights: readInsights((ui.insights ?? INSIGHTS_DEFAULT).view, { now, days: periodOf((ui.insights ?? INSIGHTS_DEFAULT).view, (ui.insights ?? INSIGHTS_DEFAULT).days), sessions: col.sessions, links: col.links, pinned: col.glTab?.pinned ?? [], cfg: col.cfg }) } : {}), ...(ui.tab === 'day' ? { timeline: readTimeline({ now, seq: col.seq, sessions: col.sessions, links: col.links }), recap: readRecap({ now, cfg: col.cfg, sessions: col.sessions, links: col.links, resume: col.resume, idx: sharedCostIndex() }) } : {}) };
  // the columns-or-tree decision is the frame's: draw once to learn it, then again with it (the cursor's keys read it)
  const probe = layoutFrame(input, ui, { cols: opts.cols, rows: opts.rows }, false);
  const graph = !!probe.geo.graph;
  if (graph !== !!ui.glGraph) {
    ui = { ...ui, glGraph: graph };
    // a lane's keys are the columns' only while they are drawn: build them again with the frame's answer
    if (ctx.tree?.lane) {
      ({ av, ctx, glItems } = buildFrame(col.rows, col.gitlab, ui, now, null, col.glTab, col.resume));
      input.ctx = ctx;
      input.items = av.items;
    }
  }
  return renderDashboard(input, ui, { cols: opts.cols, rows: opts.rows }, opts.color ?? false);
}

/** The status of the job a log pane shows (its MR's pipeline as the watcher last read it); null when it is not in a pipeline read. */
function logJobStatus(gl: GlTabData | null, p: LogPane): string | null {
  for (const m of gl?.mrs ?? []) {
    const r = jobRefs(m)[p.key];
    if (r && r.id === p.jobId) return r.status;
  }
  // a job of a merge-train car's pipeline (the train detail)
  for (const jobs of Object.values(gl?.carJobs ?? {})) {
    const j = jobs.find((x) => x.id === p.jobId);
    if (j) return j.status;
  }
  // a job of a release lane (its chain, its gates)
  return laneJobStatus(gl?.lanes, p.jobId);
}

/** Whether the job a log pane shows is running now. */
export function logJobRunning(gl: GlTabData | null, p: LogPane): boolean {
  return logJobStatus(gl, p) === 'running';
}

const NOT_STARTED = new Set(['created', 'pending', 'preparing', 'waiting_for_resource', 'scheduled']);

/** Whether the job a log pane shows has not started: it has no log yet, so the pane says "waiting for log…" and reads again. */
export function logJobWaiting(gl: GlTabData | null, p: LogPane): boolean {
  const s = logJobStatus(gl, p);
  return s !== null && NOT_STARTED.has(s);
}

/** One read of a job's log for --once (the live dashboard reads it in the background, see pumpLog). */
async function readLogOnce(p: LogPane): Promise<LogData> {
  const r = await fetchTraceFollow(p.projectPath, p.jobId, {}, { maxLines: LOG_MAX_LINES }).catch(() => null);
  if (!r?.value) return { lines: [], totalBytes: 0, truncated: false, fetchedAt: Date.now(), error: 'log read failed' + (r?.result?.httpStatus ? ' (HTTP ' + r.result.httpStatus + ')' : ''), loading: false };
  return { lines: r.value.lines, totalBytes: r.value.totalBytes, truncated: r.value.truncated, fetchedAt: Date.now(), error: null, loading: false };
}

/** The log pane holds this many of the job's last lines (search and scroll work within them). */
export const LOG_MAX_LINES = 1000;

/** --once on the GitLab tab: the selected section line's peek (an MR row or a group draws its own detail). */
function glOnce(ui: UiState, ctx: DashCtx, col: Collector): GlPeek | null {
  if (ui.tab !== 'gitlab') return null;
  const t = ctx.gl.find((x) => x.key === ui.glSel);
  return t && !t.mr && !t.group ? glPeek(t, col.cfg, Date.now()) : null;
}

function hiddenArchived(rows: DashRow[], ui: UiState): number {
  return ui.showArchived ? 0 : rows.filter((r) => r.archived && r.s.state !== 'ended' && r.s.state !== 'needs-you' && r.s.state !== 'failed').length;
}

/** The dashboard's own Terminal tab title: Terminal.app would otherwise show whatever process runs in the tab (node, osascript, git ...). */
export const DASH_TITLE = '🎛 switchboard';

/** The terminal the dashboard draws on. Tests hand in a fake one, with `quietly` so that nothing is started beside it (watcher, indexer, update check, `claude agents`). */
export interface DashIo {
  stdin: Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'resume' | 'pause'> & { on(ev: 'data', f: (b: Buffer) => void): unknown; off(ev: 'data', f: (b: Buffer) => void): unknown };
  stdout: Pick<NodeJS.WriteStream, 'isTTY' | 'columns' | 'rows'> & { write(s: string): unknown; on(ev: 'resize', f: () => void): unknown };
  quietly?: boolean;
  /** Who asks for the cloud list; default the real claude (not asked when `quietly`). */
  cloud?: CloudRunner;
}

/** Where the conversation of a session is: a live one, else one that ended and can be resumed. */
export function transcriptOf(col: Pick<Collector, 'rows' | 'paths' | 'resume'>, id: string): string | null {
  const live = col.rows.find((r) => r.s.id === id);
  if (live) return col.paths.get(id) ?? live.s.transcriptPath;
  return col.resume.find((e) => e.id === id)?.transcriptPath ?? null;
}

/** The live dashboard: alternate screen, mouse reporting, diffed redraw, refresh every second. Resolves with the exit code. */
export async function runDashboard(rawAdapter: TerminalAdapter, io: DashIo = { stdin: process.stdin, stdout: process.stdout }): Promise<number> {
  // one osascript listTabs per TABS_TTL_MS at most (Terminal titles the tab "osascript" while one runs); a focus refreshes it
  const adapter = cachedTabs(rawAdapter);
  const out = io.stdout;
  const stdin = io.stdin;
  if (!stdin.isTTY || !out.isTTY) {
    const col = new Collector();
    await col.refresh(adapter, { tint: false });
    console.error('sb dash needs an interactive terminal; showing the list instead\n');
    console.log(formatList(col.sessions));
    return 1;
  }

  let ui: UiState = { ...initialUi(dashSettings(loadConfig()).grouping), tab: dashSettings(loadConfig()).landingTab };
  let prev: string[] | null = null;
  let lastIdx = 0;
  let lastGlIdx = 0;
  let glCache: { key: string; peek: GlPeek } | null = null;
  let peekCache: { key: string; items: PeekItem[] } | null = null;
  let refreshing = false;
  /** The first frame was drawn (without the terminal's tabs). */
  let painted = false;
  let finished = false;
  /** U after an update: the loop ends, the terminal is restored, then the dashboard starts again on the new code. */
  let reloadRequested = false;
  /** The teardown plans the confirm line named, by session id: y runs exactly the plan that was shown. */
  const planCache = new Map<string, TeardownPlan>();
  let updateAt = Date.now();
  let digitTimer: ReturnType<typeof setTimeout> | null = null;
  let focusAsked: number | null = null;
  let watcherAt = 0;
  /** The geometry of the last draw(): mouse events are hit-tested against what is on screen. */
  let drawnGeo: Geometry | null = null;
  /** The head of a mouse report cut at the end of a stdin chunk, waiting for its tail. */
  let carry = '';
  let escTimer: ReturnType<typeof setTimeout> | null = null;
  const col = new Collector(() => draw(), { persistCost: true });
  /** The log pane's reads (what each job shows, the cache, the cadence) and where the cursor has been resting (auto-show). */
  const logReader = new LogReader({
    now: Date.now,
    fetch: (j, since) => fetchTraceFollow(j.projectPath, j.jobId, {}, { sinceBytes: since, maxLines: LOG_MAX_LINES }),
    changed: () => draw(),
  });
  /** Test counts of every running test job of the shown MR's pipeline, one whole-log read per tick at most (see shardcounts.ts). */
  const counter = new ShardCounter({ now: Date.now, fetch: (j) => fetchTestCount(j.projectPath, j.jobId, {}), changed: () => draw() });
  let logRest: Rest = { key: null, since: 0 };
  let logWake: ReturnType<typeof setTimeout> | null = null;

  /** Jobs whose closed log already asked for a pipeline poll. */
  const polledFor = new Set<number>();
  /** Reads the open log pane's job in the background (see LogReader); never awaited by a draw. */
  function pumpLog(): void {
    const lg = patchbay ? patchbay.wanted : ui.tab === 'gitlab' ? ui.glLog ?? null : null;
    if (!lg) { logReader.release(); return; }
    logReader.pump(lg, logJobRunning(col.glTab, lg) || logJobWaiting(col.glTab, lg));
    // the log closed before the pipeline said so: the watcher reads it now, for the other jobs too
    if (logReader.ended(lg.jobId) && logJobRunning(col.glTab, lg) && !polledFor.has(lg.jobId)) {
      polledFor.add(lg.jobId);
      try { writeKick(Date.now()); } catch { /* the next poll catches up */ }
    }
  }

  /** The new look (dashboard.look): it draws and takes the keys instead of the code below; everything it shows and does is read and performed here. */
  let patchbay: Patchbay | null = null;
  function setLook(look: 'classic' | 'patchbay'): void {
    if ((patchbay !== null) === (look === 'patchbay')) return;
    patchbay = look === 'classic' ? null : new Patchbay({
      col,
      ctx: () => frameNow().ctx,
      gl: glShown,
      peek: (id) => peekPath(transcriptOf(col, id)),
      recap: recapNow,
      timeline: () => readTimeline({ now: Date.now(), seq: col.seq, sessions: col.sessions, links: col.links }),
      insights: insightsOf,
      log: (jobId) => logReader.data(jobId),
    }, depthOf(process.env));
    if (patchbay) patchbay.seeThrough = dashSettings(col.cfg).seeThrough;
    ui = { ...initialUi(ui.group), known: ui.known, tab: ui.tab };
    prev = null;
  }

  let snap: ListSnapshot | null = null;
  /** What the frame shows and what keys act on; `snap` (the last drawn order) keeps a frozen list frozen. */
  /** The GitLab tab's data as drawn: with the test counts read from the logs the log pane has loaded. */
  const glShown = () => (col.glTab ? { ...col.glTab, testProgress: (id: number) => furthest(logReader.progress(id), counter.progress(id)), logEnd: (id: number) => logReader.ended(id) } : null);
  /** The Day tab's recap: read at most every 30 s while the tab is shown (it sums the day's transcripts), and afresh for y. */
  let recapCache: { at: number; value: Recap | null } = { at: 0, value: null };
  const recapNow = (force = false): Recap | null => {
    const now = Date.now();
    if (force || !recapCache.value || now - recapCache.at >= 30_000) {
      try {
        recapCache = { at: now, value: readRecap({ now, cfg: col.cfg, sessions: col.sessions, links: col.links, resume: col.resume, idx: sharedCostIndex(), nextOf: (id) => col.rows.find((r) => r.s.id === id)?.info?.handoff?.nextStep ?? null }) };
      } catch { recapCache = { ...recapCache, at: now }; }
    }
    return recapCache.value;
  };
  /** The Insights tab's data for the shown sub-view: read from the caches at most once a minute per view and period (and after a refresh). */
  let insCache: { key: string; data: unknown } | null = null;
  let insGen = 0;
  let insRefreshing = false;
  const insightsNow = (): unknown => {
    const iu = ui.insights ?? INSIGHTS_DEFAULT;
    const now = Date.now();
    const key = [iu.view, iu.days, Math.floor(now / 60_000), insGen].join('|');
    if (insCache?.key !== key) insCache = { key, data: readInsights(iu.view, { now, days: periodOf(iu.view, iu.days), sessions: col.sessions, links: col.links, pinned: col.glTab?.pinned ?? [], cfg: col.cfg }) };
    return insCache.data;
  };
  /** The same, for the Insights wall: all seven reports are on screen at once. */
  let wallCache = { key: '', data: new Map<string, unknown>() };
  const insightsOf = (view: InsightsView, days: number): unknown => {
    const now = Date.now();
    const key = Math.floor(now / 60_000) + '|' + insGen;
    if (wallCache.key !== key) wallCache = { key, data: new Map() };
    const k = view + '|' + days;
    if (!wallCache.data.has(k)) wallCache.data.set(k, readInsights(view, { now, days: periodOf(view, days), sessions: col.sessions, links: col.links, pinned: col.glTab?.pinned ?? [], cfg: col.cfg }));
    return wallCache.data.get(k);
  };
  /** The Burn view's transcript index, brought up to date by a child process every minute whatever tab is shown; the view re-reads when it ends. */
  let indexAt = 0;
  const kickIndex = (t: number): void => {
    if (t - indexAt < INDEX_EVERY_MS) return;
    indexAt = t;
    spawnIndexer(() => { insGen++; if (!finished) draw(); });
  };
  /** The sub-view's GitLab reads (CI pipelines, MR facts, tags and deployments): once an hour per kind, in the background, only while the tab shows it. */
  const kickInsights = (): void => {
    if (insRefreshing || !col.glTab || (patchbay ? patchbay.st.view !== 'insights' : ui.tab !== 'insights')) return;
    const now = Date.now();
    const due = patchbay ? VIEW_IDS.find((v) => refreshDue(v, now)) : undefined;
    const iu = patchbay ? { ...INSIGHTS_DEFAULT, view: due ?? INSIGHTS_DEFAULT.view, days: 30 as const } : ui.insights ?? INSIGHTS_DEFAULT;
    if (!refreshDue(iu.view, now)) return;
    insRefreshing = true;
    refreshInsights(iu.view, { glab: { writeActions: false }, now, pinned: col.glTab.pinned ?? [], days: periodOf(iu.view, iu.days) })
      .then((n) => { if (n > 0) insGen++; })
      .catch(() => {})
      .finally(() => { insRefreshing = false; if (!finished) draw(); });
  };
  const frameNow = () => {
    const fr = buildFrame(col.rows, col.gitlab, ui, Date.now(), snap, glShown(), col.resume);
    fr.ctx.inbox = col.inbox;
    fr.ctx.update = col.updateView();
    fr.ctx.caffeinate = col.caffView();
    fr.ctx.slack = col.slackView();
    if (col.services) fr.ctx.services = col.services;
    return fr;
  };
  /** Notifications posted before the dashboard opened never toast; each one after it toasts once. */
  const toastSince = Date.now();
  const toasted = new Set<string>();
  /** The celebration on screen (confetti, a train), redrawn a few times a second until it ends; each notification starts at most one. */
  let celebration: Celebration | null = null;
  let celebTimer: ReturnType<typeof setInterval> | null = null;
  const celebrated = new Set<string>();
  function startCelebration(c: Celebration): void {
    celebration = c;
    if (celebTimer) clearInterval(celebTimer);
    celebTimer = setInterval(() => {
      if (finished || !celebrationActive(celebration, Date.now())) {
        if (celebTimer) clearInterval(celebTimer);
        celebTimer = null;
        celebration = null;
        if (!finished) draw();
        return;
      }
      draw();
    }, 120);
  }
  /** The ctx of the last draw(): keys reduce against what the user sees, not against a frame rebuilt with a later clock. */
  let drawnCtx: DashCtx | null = null;
  const ctxNow = (): DashCtx => keyContext(drawnCtx, () => frameNow().ctx);

  /** The selected GitLab line's details, from the caches only; rebuilt once per refresh, never per key. */
  function glPeekFor(t: GlTarget | null): GlPeek | null {
    if (ui.tab !== 'gitlab' || !t || t.mr || t.group) return null;
    const key = t.key + '@' + col.seq;
    if (glCache?.key !== key) glCache = { key, peek: glPeek(t, col.cfg, Date.now()) };
    return glCache.peek;
  }

  function peekFor(row: DashRow | null): PeekItem[] {
    return row ? peekPath(col.paths.get(row.s.id) ?? row.s.transcriptPath) : [];
  }

  function peekPath(path: string | null): PeekItem[] {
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

  /** A failure on screen without its saved log: the watcher is asked to read that job's log, once. */
  function askLog(e: CiEntry | null): void {
    const jobId = e?.view.red?.jobId;
    if (!e || !jobId || e.logPath || focusAsked === jobId) return;
    focusAsked = jobId;
    try { setFocus({ jobId, projectPath: e.mr.projectPath }); } catch { /* the brief says "not fetched yet" */ }
  }

  function drawPatchbay(p: Patchbay, now: number): void {
    // what the user went to is seen; what changed since shows as unseen
    const fr = frameNow();
    ui = { ...ui, known: observeGl(observeRows(ui.known, fr.av.visible), fr.ctx.gl) };
    if (ui.confirm) { p.ask(ui.confirm.text, ui.confirm.action); ui = { ...ui, confirm: null }; }
    if (ui.flash) { p.say(ui.flash); ui = { ...ui, flash: null }; }
    const cols = out.columns || 100;
    const lines = p.draw(now, cols, out.rows || 30, ui.toast);
    const shown = celebrationActive(celebration, now) ? paintCelebration(lines, celebration, now, cols) : lines;
    out.write(diffFrame(prev, shown));
    prev = shown;
    const open = p.opened();
    if (open) askLog(entryFor(open));
    pumpLog();
    kickInsights();
  }

  /** `byKey`: only a key was pressed, so the facts are the ones already on screen. */
  function draw(byKey = false): void {
    if (finished) return;
    const now = Date.now();
    if (patchbay) {
      if (!byKey) patchbay.stale();
      drawPatchbay(patchbay, now);
      return;
    }
    // the TO RESUME group folds by itself when the live list needs the rows (header, tab bar and footer take 3)
    const room = Math.max(1, (out.rows || 30) - 3);
    if (ui.listRoom !== room) ui = { ...ui, listRoom: room };
    let fr = frameNow();
    const glBefore = ui.glSel;
    ui = ensureSelection({ ...ui, known: observeGl(observeRows(ui.known, fr.av.visible), fr.ctx.gl) }, fr.av.order, lastIdx, fr.ctx.gl, lastGlIdx, fr.av.nav);
    // the job tree belongs to the selected MR: a selection that moved (vanished, clamped) needs the frame built again
    if (ui.glSel !== glBefore) fr = frameNow();
    const { av, ctx } = fr;
    // auto-show: the log of the job the cursor has rested on opens (without the keys); the timer wakes this draw when the rest is up
    const auto = autoLogStep(ui, ctx, logRest, now);
    ui = auto.ui;
    logRest = auto.rest;
    if (logWake) clearTimeout(logWake);
    logWake = auto.wakeMs === null ? null : setTimeout(() => { logWake = null; draw(); }, auto.wakeMs + 20);
    pumpLog();
    snap = av.snap;
    drawnCtx = ctx;
    lastIdx = Math.max(0, av.nav.indexOf(ui.selectedId ?? ''));
    const glIdx = ui.glSel === null ? -1 : ctx.gl.findIndex((t) => t.key === ui.glSel);
    if (glIdx >= 0) lastGlIdx = glIdx;
    const resSel = ui.tab === 'agents' && ui.selectedId?.startsWith(RESUME_PREFIX) ? ctx.resume?.find((e) => RESUME_PREFIX + e.id === ui.selectedId) ?? null : null;
    const row = ui.tab === 'agents' ? av.order.find((r) => r.s.id === ui.selectedId) ?? (resSel ? resumeRow(resSel, now) : null) : null;
    const glMr = ui.tab === 'gitlab' ? col.glTab?.mrs.find((m) => 'mr:' + m.mr.key === ui.glSel) ?? null : null;
    const focusCi = ui.tab === 'gitlab' ? glMr?.ci ?? null : row?.ci ?? null;
    if (ui.focus === 'detail') askLog(focusCi);
    // the settings screen shows what the config holds now (it was just written, or edited by hand)
    const shown: UiState = ui.settings ? { ...ui, settingDefs: col.defs, settingValues: settingValues(col.cfg, col.defs) } : ui;
    const frame = layoutFrame(
      { items: av.items, quota: col.quota, warning: col.warning, quiet: col.quiet, now, peek: peekFor(row), hiddenArchived: hiddenArchived(col.rows, ui), ciLog: ui.focus === 'detail' ? logTail(row?.ci ?? null) : [], gitlab: col.gitlab, glPeek: glPeekFor(glIdx >= 0 ? ctx.gl[glIdx] : null), queue: ctx.queue, pending: av.pending, health: col.health, ctx, glTab: fr.glItems && col.glTab ? { items: fr.glItems, data: glShown()! } : null, glLog: ui.glLog ? logReader.data(ui.glLog.jobId) : null, glLogRunning: ui.glLog ? logJobRunning(col.glTab, ui.glLog) : false, glLogWaiting: ui.glLog ? logJobWaiting(col.glTab, ui.glLog) : false, timeline: ui.tab === 'day' ? readTimeline({ now, seq: col.seq, sessions: col.sessions, links: col.links }) : null, recap: ui.tab === 'day' ? recapNow() : null, insights: ui.tab === 'insights' ? insightsNow() : null, actionsPanel: dashSettings(col.cfg).actionsPanel },
      shown,
      { cols: out.columns || 100, rows: out.rows || 30 },
    );
    drawnGeo = frame.geo;
    if (frame.listOff !== ui.listOff) ui = { ...ui, listOff: frame.listOff };
    // the swimlane pick stays inside the sessions drawn (↑↓ only count), and the hourly reads start once the tab is up
    if (ui.tab === 'insights' && ui.insights && frame.geo.insights && frame.geo.insights.count > 0 && ui.insights.sel > frame.geo.insights.count - 1) ui = { ...ui, insights: { ...ui.insights, sel: frame.geo.insights.count - 1 } };
    kickInsights();
    // ←→ move between stage columns only while columns are drawn; the log pane's keys scroll what it showed
    if (!!frame.geo.graph !== !!ui.glGraph) ui = { ...ui, glGraph: !!frame.geo.graph };
    const shownLog = ui.glLog ? logReader.data(ui.glLog.jobId) : null;
    drawnCtx = { ...ctx, log: ui.glLog && shownLog ? { lines: shownLog.lines, view: Math.max(1, (frame.geo.log?.h ?? 2) - 1) } : null, insightsLinks: frame.geo.insights?.links };
    // a celebration is painted over the frame after it is laid out: nothing it covers is lost, the next frame is drawn clean
    const lines = celebrationActive(celebration, now) ? paintCelebration(frame.lines, celebration, now, out.columns || 100) : frame.lines;
    out.write(diffFrame(prev, lines));
    prev = lines;
  }

  /** A row's CI entry: a session id (Agents tab) or "mr:<key>" (an MR row of the GitLab tab). */
  const entryFor = (id: string): CiEntry | null => (id.startsWith('mr:') ? col.mrCi.get(id.slice(3)) ?? null : col.ci.get(id) ?? null);
  /** The session an action focuses: the session itself, or the MR's owning agent. */
  const sessionFor = (id: string): Session | undefined => {
    if (!id.startsWith('mr:')) return col.sessions.find((x) => x.id === id);
    const key = id.slice(3);
    for (const [sid, e] of col.ci) if (e.mr.key === key) return col.sessions.find((x) => x.id === sid);
    return undefined;
  };

  async function perform(a: Action): Promise<void> {
    if (!a) return;
    if (a.t === 'quit') return finish(0);
    if (a.t === 'focus') {
      const s = col.sessions.find((x) => x.id === a.id);
      if (s) {
        const ok = await focusSession(s, { adapter, backend: chooseBackend(col.cfg.notifications.backend) }).catch(() => false);
        ui = { ...ui, flash: ok ? (s.cloud ? 'opened ' : 'focused ') + s.number + ' ' + s.title : s.cloud ? 'could not open ' + s.cloud.url : s.tty ? 'could not find the tab for ' + s.title : s.title + ' has no terminal tab' };
      }
    } else if (a.t === 'resume') {
      // R on a TO RESUME row, or "reopen all" confirmed with y: the same launcher as sb restore (argv, no shell string)
      const list = a.ids.map((id) => col.resume.find((e) => e.id === id)).filter((e): e is ResumeEntry => !!e);
      if (!list.length) ui = { ...ui, flash: 'that session is no longer in TO RESUME' };
      else {
        const r = await reopenEntries(list, { open: openTerminalTab, claude: claudeBin(), codeMode: transcriptUsesCodeMode, mark: markRestored, now: Date.now, pause: (ms) => new Promise((res) => setTimeout(res, ms)) });
        ui = { ...ui, flash: r.flash };
        col.resumeReader.invalidate();
        col.resume = col.resume.filter((e) => !r.opened.includes(e.id));
      }
    } else if (a.t === 'dismiss') {
      setDismissed(a.id, a.on);
      col.resumeReader.invalidate();
      col.readResume();
      ui = { ...ui, flash: a.on ? 'dismissed from TO RESUME (? → show dismissed sessions, then x, brings it back)' : 'back in TO RESUME' };
    } else if (a.t === 'pin') {
      setPinned(a.id, !isPinned(a.id));
      col.enrich();
    } else if (a.t === 'archive') {
      const on = !isArchived(a.id);
      setArchived(a.id, on);
      col.enrich();
      ui = { ...ui, flash: on ? 'archived (? → show archived sessions)' : 'unarchived' };
    } else if (a.t === 'ci') {
      const s = sessionFor(a.id);
      const e = entryFor(a.id);
      const res = ciAction(a.kind, e, e ? threadsOf(e) : []);
      let flash = res.flash;
      // the brief goes straight into the owning session when it has a live channel; else copy + jump as before
      const via = await briefViaChannel(a.kind, res.clipboard, a.kind === 'brief' && s ? col.channelOf(s.id) : null);
      if (via.sent && s) flash = 'brief sent to ' + s.number + ' ' + s.title + ' (through its channel)';
      else if (res.clipboard !== null) {
        if (via.error) flash += ' (channel: ' + via.error + ')';
        const copied = await runAction({ key: 'copy', label: 'copy', command: ['pbcopy'], stdin: res.clipboard });
        if (!copied.ok) flash = 'could not copy to the clipboard: ' + copied.detail;
        else if (res.focus && s) {
          const ok = await focusSession(s, { adapter, backend: chooseBackend(col.cfg.notifications.backend) }).catch(() => false);
          if (!ok) flash += ' (could not focus its tab)';
        }
      }
      ui = { ...ui, flash };
    } else if (a.t === 'channel-verdict' || a.t === 'channel-say') {
      const s = col.sessions.find((x) => x.id === a.id);
      const ch = col.channelOf(a.id);
      const who = s ? s.number + ' ' + s.title : 'the session';
      if (!ch) ui = { ...ui, flash: 'no live channel for ' + who + ': answer in its tab (enter)' };
      else if (a.t === 'channel-verdict') {
        const r = await channelCall(ch.sock, { op: 'verdict', request_id: a.requestId, behavior: a.behavior });
        ui = { ...ui, flash: r.ok ? (a.behavior === 'allow' ? 'allowed ' : 'denied ') + a.tool + ' in ' + who : 'not answered: ' + (r.error ?? 'failed') };
      } else {
        const r = await channelCall(ch.sock, { op: 'say', text: a.text });
        ui = { ...ui, flash: r.ok ? 'sent to ' + who : 'not sent: ' + (r.error ?? 'failed') };
      }
      col.channels = readChannels();
      col.enrich();
    } else if (a.t === 'snooze') {
      const e = entryFor(a.id);
      if (!e) ui = { ...ui, flash: 'no merge request for this row' };
      else {
        try {
          const now = Date.now();
          const d = snoozeDecision(a.mode, e.mr, readSnoozes(), col.cfg.gitlab?.snoozeMinutes ?? 60, now);
          setSnooze(e.mr.key, d.next);
          col.ci = ciEntries(col.sessions, col.cfg, now);
          col.glTab = glTabData(col.cfg, col.sessions, col.ci, col.gitlab, col.health, now);
          col.mrCi = new Map((col.glTab?.mrs ?? []).flatMap((m) => (m.ci ? [[m.mr.key, m.ci] as const] : [])));
          col.enrich(now);
          ui = { ...ui, flash: d.flash };
        } catch (err) {
          ui = { ...ui, flash: 'could not change the snooze: ' + (err as Error).message };
        }
      }
    } else if (a.t === 'link') {
      const e = entryFor(a.id);
      if (!e) ui = { ...ui, flash: 'no merge request for this row' };
      else {
        const l = openOrCopy(a.kind, e.mr);
        if (l.argv.length === 0) ui = { ...ui, flash: l.flash };
        else {
          const res = await runAction({ key: 'link', label: a.kind, command: l.argv, stdin: l.stdin });
          ui = { ...ui, flash: res.ok ? l.flash : 'could not ' + (a.kind === 'open' ? 'open' : 'copy') + ' the link: ' + res.detail };
        }
      }
    } else if (a.t === 'copy-recap') {
      // y on the Day tab: the recap as stand-up markdown, read afresh, on the clipboard
      const r = recapNow(true);
      if (!r) ui = { ...ui, flash: 'the recap could not be read' };
      else {
        const md = recapMarkdown(r, Date.now());
        const res = await runAction({ key: 'copy', label: 'copy', command: ['pbcopy'], stdin: md });
        ui = { ...ui, flash: res.ok ? 'copied the day recap as markdown (' + md.trim().split('\n').length + ' lines): paste it in your stand-up' : 'could not copy to the clipboard: ' + res.detail };
      }
    } else if (a.t === 'copy') {
      // a lane gate's play command: on the clipboard for you to run; switchboard never plays a job
      const res = await runAction({ key: 'copy', label: 'copy', command: ['pbcopy'], stdin: a.text });
      ui = { ...ui, flash: res.ok ? 'copied ' + a.label + ': paste it yourself, nothing ran' : 'could not copy to the clipboard: ' + res.detail };
    } else if (a.t === 'gl-link') {
      const l = glLink(a.kind, a.url, a.label);
      if (l.argv.length === 0) ui = { ...ui, flash: l.flash };
      else {
        const res = await runAction({ key: 'link', label: a.kind, command: l.argv, stdin: l.stdin });
        ui = { ...ui, flash: res.ok ? l.flash : 'could not ' + (a.kind === 'open' ? 'open' : 'copy') + ' the link: ' + res.detail };
      }
    } else if (a.t === 'retry-job') {
      // the one job write (owner decision 2026-11-27), after r and y: retry.ts checks the guards again, re-reads the job, writes the audit line
      const res = await retryJob(a.target, { glab: {}, writeActions: col.cfg.gitlab?.writeActions === true, now: Date.now(), audit: (e) => appendFleetEvents([e], col.cfg.gitlab?.eventsKeep ?? 500) }).catch((err: Error) => ({ ok: false, flash: 'retry failed: ' + err.message }));
      ui = { ...ui, flash: res.flash };
      if (res.ok) { try { writeKick(Date.now()); } catch { /* the next poll catches up */ } }
    } else if (a.t === 'write') {
      // The only GitLab writes the dashboard makes: draft, reviewer, label, resolve. Never merge, retry, cancel, rebase or play a job.
      if (col.cfg.gitlab?.writeActions !== true) ui = { ...ui, flash: WRITES_OFF };
      else {
        const e = entryFor(a.id);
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
    } else if (a.t === 'phase') {
      // the same code as `sb phase <n> <phase>`; it prints nothing, its message is the flash
      const r = await setSessionPhase(a.id, a.arg, { adapter, cfg: col.cfg, sessions: async () => col.sessions }).catch((err: Error) => ({ code: 1, message: 'could not set the phase: ' + err.message }));
      ui = { ...ui, flash: r.message };
    } else if (a.t === 'rename') {
      // stored on the hook record (the tab retitles now); Claude Code gets the name at the session's next prompt
      const ended = col.sessions.some((s) => s.id === a.id) ? null : col.resume?.find((e) => e.id === a.id) ?? null;
      if (ended) { ui = { ...ui, flash: renameEnded(ended, a.name).message }; col.resumeReader.invalidate(); } else {
        const r = await renameSession(a.id, a.name, { adapter, sessions: async () => col.sessions }).catch((err: Error) => ({ code: 1, message: 'could not rename: ' + err.message }));
        ui = { ...ui, flash: r.message };
      }
    } else if (a.t === 'suggest-name') {
      // up to 30 s while Haiku thinks; the answer fills the prompt if it still waits
      await suggestForSession(a.id, { sessions: async () => col.sessions, ended: col.resume?.find((e) => e.id === a.id) ?? null })
        .catch((err: Error) => ({ code: 1, name: null as string | null, message: 'could not ask haiku: ' + err.message }))
        .then((r) => {
          if (finished) return;
          if (patchbay) patchbay.suggest(a.id, r.name, r.message);
          else ui = applySuggestion(ui, a.id, r.name, r.message);
          draw();
        });
    } else if (a.t === 'setting') {
      const d = findSetting(a.id, col.defs);
      if (!d) return;
      // a project pin turned off removes the key (and a gitlab block it leaves empty): the project goes back to unconfigured
      const res = writeConfigValue(d.path, a.reset || (d.id.startsWith('pin:') && a.value === false) ? REMOVE : a.value);
      if (!res.ok) ui = { ...ui, flash: res.error };
      else {
        col.cfg = loadConfig();
        const set = dashSettings(col.cfg);
        // what the dashboard itself runs on takes the new value now, not at the next start
        if (d.id === 'dashboard.refreshMs') startLoop();
        if (d.id === 'dashboard.grouping') ui = { ...ui, group: set.grouping };
        if (d.id === 'dashboard.look') setLook(set.look);
        if (d.id === 'dashboard.seeThrough' && patchbay) patchbay.seeThrough = set.seeThrough;
        col.known = knownProjects(col.cfg, col.sessions.map((s) => s.cwd));
        col.defs = settingDefs(col.known);
        const name = d.label ?? d.id;
        const shownNow = fmtSetting(settingValues(col.cfg, col.defs)[d.id]);
        if (d.id.startsWith('pin:')) {
          col.glTab = glTabData(col.cfg, col.sessions, col.ci, col.gitlab, col.health, Date.now(), col.links);
          ui = { ...ui, flash: name + (shownNow === 'true' ? ' pinned (listed with 0 open MRs)' : ' unpinned') + ' · ' + configPathLabel() };
        } else ui = { ...ui, flash: a.reset ? (res.changed ? name + ' reset to the default (' + shownNow + ')' : name + ' is already the default (' + shownNow + ')') : name + ' = ' + shownNow + (d.id === 'autoName' && a.value === 'haiku' ? ' (one Haiku call per new session)' : '') };
      }
    } else if (a.t === 'mr-link') {
      const r = linkFromMenu(a, col, Date.now());
      if (r.record) {
        try {
          appendLinks([r.record]);
          col.joinLinks(Date.now());
          col.enrich();
          col.glTab = glTabData(col.cfg, col.sessions, col.ci, col.gitlab, col.health, Date.now(), col.links);
        } catch (e) { ui = { ...ui, flash: 'could not write the link: ' + (e as Error).message.slice(0, 80) }; return; }
      }
      ui = { ...ui, flash: r.flash };
    } else if (a.t === 'inbox-open') {
      markInboxRead([a.id]);
      col.readInbox();
      const s = a.session ? col.sessions.find((x) => x.id === a.session) : undefined;
      if (s) await perform({ t: 'focus', id: s.id });
      else if (a.url) await perform({ t: 'gl-link', kind: 'open', url: a.url, label: 'the notification\'s page' });
      else ui = { ...ui, flash: a.session ? 'that session is gone' : 'nothing to open for this notification' };
    } else if (a.t === 'inbox-read-all') {
      const n = markInboxRead('all');
      col.readInbox();
      ui = { ...ui, flash: n ? n + ' marked read' : 'nothing unread' };
    } else if (a.t === 'update-check' || a.t === 'update-apply') {
      if (col.updateBusy) { ui = { ...ui, flash: 'an update is already running' }; return; }
      col.updateBusy = true;
      const applying = a.t === 'update-apply';
      // a child `sb update`: git, the tests and the copy never run in this process (the screen keeps answering); its result is in update.json
      await runUpdateChild(applying ? ['--yes'] : ['--check']).then((code) => {
        col.updateBusy = false;
        col.readUpdate();
        const s = col.update;
        ui = { ...ui, flash: code === null ? 'could not run sb update' : applying ? s?.lastApply?.message ?? 'update finished (exit ' + code + ')' : s?.error ? s.error : s && s.behind > 0 ? s.behind + ' commit' + (s.behind === 1 ? '' : 's') + ' behind origin/main' : 'up to date' };
        if (!finished) draw();
      });
    } else if (a.t === 'caffeinate') {
      // the process is detached: it outlives this dashboard; the file says what runs
      const r = a.op === 'stop' ? stopCaffeinate() : startCaffeinate({ display: a.display, seconds: a.seconds });
      col.caffeinate = readCaffeinate();
      ui = { ...ui, flash: r.message };
    } else if (a.t === 'service') {
      // processes start and stop beside the screen; the page reads the result on the next refresh
      const g = await gitInfo(a.root).catch(() => null);
      const pc = g ? projectConfigFor(col.cfg, g) : null;
      const names = a.name ? namesOf(pc, [a.name]).names : namesOf(pc, 'all').names;
      const rs = a.op === 'start' || a.op === 'start-all' ? await startNamed(a.root, pc, names) : a.op === 'stop' || a.op === 'stop-all' ? await stopNamed(a.root, names) : await restartNamed(a.root, pc, names);
      ui = { ...ui, flash: summarize(rs) };
      await col.readServices(a.root, ui.services?.at ?? 0);
    } else if (a.t === 'teardown-plan') {
      const s = col.sessions.find((x) => x.id === a.id);
      if (!s) { ui = { ...ui, flash: 'that session is gone' }; return; }
      const merged = !!col.rows.find((r) => r.s.id === a.id)?.info?.merged;
      await planTeardown(s, col.cfg, adapter, { merged, others: col.sessions }).then((plan) => {
        planCache.set(a.id, plan);
        if (planIsEmpty(plan)) ui = { ...ui, flash: 'nothing to tear down for ' + s.title + (plan.notes.length ? ' (' + plan.notes[0] + ')' : '') + (plan.tree?.removable ? ' · its worktree is clean: sb teardown --worktree removes it' : '') };
        else {
          const bits = [plan.services.length ? plan.services.length + ' service' + (plan.services.length === 1 ? '' : 's') + ' (' + plan.services.join(', ') + ')' : '', plan.listeners.length ? plan.listeners.length + ' dev server' + (plan.listeners.length === 1 ? '' : 's') + ' (' + plan.listeners.map((l) => ':' + l.port).join(' ') + ')' : '', plan.tab ? 'close its tab ' + plan.tab : ''].filter(Boolean);
          ui = { ...ui, flash: null, confirm: { text: 'tear down ' + s.title + ': stop ' + bits.join(', ') + '?', action: { t: 'teardown-run', id: a.id } } };
        }
        if (!finished) draw();
      });
    } else if (a.t === 'teardown-run') {
      const plan = planCache.get(a.id);
      if (!plan) { ui = { ...ui, flash: 'plan expired: run it again' }; return; }
      planCache.delete(a.id);
      await runTeardown(plan, {}, {}, adapter).then((rs) => {
        ui = { ...ui, flash: summarizeSteps(rs) + (plan.tree?.removable ? ' · worktree is clean: sb teardown ' + a.id.slice(0, 8) + ' --worktree removes it' : '') };
        if (!finished) draw();
      });
    } else if (a.t === 'tidy-scan') {
      // osascript and ps run beside the screen: the list comes back as a y/N line naming the tabs
      await findIdleTabs(adapter).then((tabs) => {
        if (!tabs.length) ui = { ...ui, flash: 'no idle tab: every tab runs something' };
        else ui = { ...ui, flash: null, confirm: { text: 'close ' + tabs.length + ' idle tab' + (tabs.length === 1 ? '' : 's') + '? ' + tabs.slice(0, 4).map((t) => t.tty + ' ' + (t.title.replace(/\s+/g, ' ').trim().slice(0, 28) || t.reason)).join(' · ') + (tabs.length > 4 ? ' · +' + (tabs.length - 4) + ' more' : ''), action: { t: 'tidy-close', ttys: tabs.map((x) => x.tty) } } };
        if (!finished) draw();
      });
    } else if (a.t === 'tidy-close') {
      await closeIdleTabs(adapter, a.ttys).then((r) => {
        ui = { ...ui, flash: 'closed ' + r.closed.length + ' tab' + (r.closed.length === 1 ? '' : 's') + (r.skipped.length ? ', left ' + r.skipped.length + ' (something started on it)' : '') };
        if (!finished) draw();
      });
    } else if (a.t === 'slack') {
      if (a.op === 'roll') {
        const day = dayKey(Date.now());
        updateSlackState((s) => ({ ...s, rollDay: day, roll: a.roll }));
        return;
      }
      if (a.op === 'fresh') {
        // one model call beside the screen; the new lines show on the "fresh" pack, which the page switches to
        await generateFresh(a.pack === FRESH_PACK ? 'mix' : a.pack, { lang: slackConfig(col.cfg).language }).then((r) => {
          ui = { ...ui, flash: r.message };
          if (r.ok && ui.status) ui = { ...ui, status: { ...ui.status, pack: Math.max(0, packIds(Date.now()).indexOf(FRESH_PACK)), at: 0, roll: 0, q: null } };
          if (!finished) draw();
        });
        return;
      }
      if (a.op === 'check') {
        col.slackToken = 'token' in readToken() ? 'yes' : 'no';
        return;
      }
      if (a.op === 'verify' || a.op === 'token') {
        const job = a.op === 'verify' ? verifyConnection() : saveToken(a.token);
        await job.then((r) => {
          if (a.op === 'token' && r.ok) col.slackToken = 'yes';
          ui = { ...ui, flash: r.message };
          if (!finished) draw();
        });
        return;
      }
      // the call goes beside the screen; the page reads the result (slack.json) on the next refresh
      const now = Date.now();
      const job = a.op === 'clear'
        ? clearStatus(col.cfg)
        : setStatus(col.cfg, { text: a.text, code: a.code }, a.op === 'say' ? endsAt(STATUS_DURATIONS[a.dur]?.minutes ?? 'auto', undefined, now) : a.until);
      await job.then((r) => {
        ui = { ...ui, flash: r.message };
        if (!finished) draw();
      });
    } else if (a.t === 'update-reload') {
      // the reload replaces this process: an action still running would lose its result (a retry its audit line, an update its output)
      if (inflight.size > 0) { ui = { ...ui, flash: 'something is still running: reload again when it is done' }; return; }
      reloadRequested = true;
      finish(0);
    } else if (a.t === 'quiet') {
      const rt = readRuntime();
      rt.quiet = !rt.quiet;
      writeRuntime(rt);
      col.quiet = rt.quiet;
      ui = { ...ui, flash: 'quiet mode ' + (rt.quiet ? 'on (only needs-you alerts)' : 'off') };
      void syncQuiet(col.cfg, rt.quiet).then((m) => {
        if (!m) return;
        ui = { ...ui, flash: (ui.flash ?? '') + ' · ' + m };
        if (!finished) draw();
      });
    }
  }

  const inflight = new Inflight();
  /** The session or merge request an action or space went to is seen from now on. */
  function landed(id: string): void {
    ui = { ...ui, known: landOnGl(landOn(ui.known, col.rows.find((r) => r.s.id === id)), frameNow().ctx.gl.find((t) => t.key === id)) };
  }
  function patchbayKeyed(p: Patchbay, r: Keyed): void {
    if (r.quit) { start({ t: 'quit' }); return; }
    for (const a of r.actions) {
      if (a.t === 'focus') landed(a.id);
      start(a);
    }
    if (patchbay !== p) return;
    const sv = p.services();
    if (sv?.root !== ui.services?.root || sv?.at !== ui.services?.at) {
      ui = { ...ui, services: sv };
      if (sv) void col.readServices(sv.root, sv.at).then(() => draw());
    }
  }
  function patchbayKeys(p: Patchbay, keys: Key[]): void {
    for (const k of keys) {
      const view = p.st.view;
      patchbayKeyed(p, p.key(k, Date.now(), ui.toast));
      if (finished) return;
      const on = p.seen();
      if (on) landed(on);
      // whether a Slack token is stored is asked of the Keychain once, when the page that says so opens
      if (p.st.view === 'desk' && view !== 'desk' && col.slackToken === 'unknown') start({ t: 'slack', op: 'check' });
    }
    if (patchbay !== p) { draw(); return; }
    draw(true);
    if (digitTimer) clearTimeout(digitTimer);
    if (p.st.digits) digitTimer = setTimeout(() => { patchbayKeyed(p, p.digits(Date.now())); draw(true); }, 750);
  }
  /** Starts an action and returns at once: what it does before its first wait shows in the caller's draw, the rest in its own. */
  function start(a: Action): void {
    if (!a) return;
    const started = inflight.run(lockOf(a), () => perform(a), (err) => {
      if (finished) return;
      if (err) ui = { ...ui, flash: 'that failed: ' + err.message.slice(0, 120) };
      draw();
    });
    if (!started) ui = { ...ui, flash: 'still working on that' };
  }

  function onKeys(chunk: string, flushed = false): void {
    if (escTimer) { clearTimeout(escTimer); escTimer = null; }
    const split = flushed ? { whole: carry + chunk, rest: '' } : splitPartialMouse(carry + chunk);
    carry = split.rest;
    // a held ESC that nothing follows is the Esc key: let it through after a moment
    if (carry) escTimer = setTimeout(() => { escTimer = null; if (!finished) onKeys('', true); }, ESC_FLUSH_MS);
    if (patchbay) { patchbayKeys(patchbay, parseKeys(split.whole)); return; }
    for (const k of parseKeys(split.whole)) {
      const base: UiState = { ...ui, writeActions: col.cfg.gitlab?.writeActions === true, phases: phaseChoices(phaseConfigFor(col.cfg, null).emoji), settingDefs: col.defs, settingValues: settingValues(col.cfg, col.defs) };
      const r = k.t === 'mouse' ? (drawnGeo ? reduceMouse(base, k, ctxNow(), drawnGeo, Date.now()) : { ui, action: null }) : reduceDash(base, k, ctxNow(), Date.now());
      ui = r.ui;
      start(r.action);
      if (finished) return;
    }
    draw();
    if (digitTimer) clearTimeout(digitTimer);
    if (ui.digitBuf) {
      digitTimer = setTimeout(() => {
        const r = commitDigits(ui, ctxNow(), Date.now());
        ui = r.ui;
        start(r.action);
        draw();
      }, 750);
    }
  }

  let done: (code: number) => void = () => {};
  const result = new Promise<number>((resolve) => { done = resolve; });
  let timer: ReturnType<typeof setTimeout> | null = null;
  let agentTimer: ReturnType<typeof setInterval> | null = null;

  // This tab's own title: set on start, put back on every exit path (finish, a signal, an uncaught error).
  const ownTty = ttyOf(process.pid);
  let prevTitle = '';
  /** The tab may carry our title: true from just before the claim's osascript starts until a restore is confirmed (a claim still in flight or a timed-out restore count). */
  let titleDirty = false;
  const claimTitle = async (): Promise<void> => {
    try {
      const me = ownTty ? (await adapter.listTabs()).find((t) => t.tty === ownTty) : undefined;
      if (!ownTty || !me || finished) return; // not a tab of this terminal adapter, or already quit
      prevTitle = me.title === DASH_TITLE ? '' : me.title;
      titleDirty = true;
      titleDirty = await adapter.setTitle(ownTty, DASH_TITLE);
    } catch { /* the tab keeps its title */ }
  };
  const titleReady = claimTitle();
  const restoreTitle = async (): Promise<void> => {
    await titleReady;
    if (!titleDirty || !ownTty) return;
    // stays dirty until the restore is confirmed: a race that timed out leaves restoreAllSync to finish the job
    if (await adapter.setTitle(ownTty, prevTitle).catch(() => false)) titleDirty = false;
  };

  /** Everything the dashboard turned on, turned off, synchronously and once: mouse reporting, the alternate screen, the cursor. */
  let screenRestored = false;
  function restoreScreen(): void {
    if (screenRestored) return;
    screenRestored = true;
    out.write(LEAVE_ALL);
  }
  /** The 'exit' path cannot await: put the title back with the blocking call. */
  function restoreAllSync(): void {
    restoreScreen();
    if (titleDirty && ownTty) {
      titleDirty = false;
      try { adapter.setTitleSync?.(ownTty, prevTitle); } catch { /* best effort */ }
    }
  }

  function finish(code: number): void {
    if (finished) return;
    finished = true;
    loopGen++;
    abortCloud();
    if (timer) clearTimeout(timer);
    if (agentTimer) clearInterval(agentTimer);
    if (celebTimer) clearInterval(celebTimer);
    if (digitTimer) clearTimeout(digitTimer);
    if (logWake) clearTimeout(logWake);
    if (escTimer) clearTimeout(escTimer);
    stdin.off('data', dataHandler);
    // mouse reporting and the alternate screen go off first: no report is generated after this, and what is already in flight is
    // read and thrown away while the tty is still raw (so nothing is echoed at the shell prompt), then cooked mode comes back
    restoreScreen();
    const discard = (): void => {};
    stdin.on('data', discard);
    stdin.resume();
    const drained = new Promise<void>((r) => setTimeout(r, 60));
    // the title goes back before the command returns, but a stuck osascript never keeps the user waiting
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise((r) => { giveUp = setTimeout(r, 3000); giveUp.unref?.(); });
    void Promise.race([restoreTitle(), stuck])
      .then(() => drained)
      .finally(() => {
        clearTimeout(giveUp);
        stdin.off('data', discard);
        try { stdin.setRawMode(false); } catch { /* already restored */ }
        stdin.pause();
        done(code);
      });
  }

  const dataHandler = (buf: Buffer) => { lastInputAt = Date.now(); onKeys(buf.toString('utf8')); };
  /**
   * The refresh loop: the next tick is scheduled when the last one ends, never on a fixed clock (a setInterval whose refresh took
   * longer than its period ran the next one at once, so the loop never left the CPU and keys waited behind it). The gap is the
   * refresh interval, at least twice the last refresh (it never takes more than a third of the time), and idleRefreshMs once no
   * key was pressed for a minute (the header and the notifications do not need a 1 s pace for a screen nobody touches).
   */
  const IDLE_AFTER_MS = 60_000;
  const IDLE_REFRESH_MS = 3_000;
  let lastInputAt = Date.now();
  let lastTickMs = 0;
  let loopGen = 0;
  const nextGapMs = (): number => {
    const base = Math.max(dashSettings(col.cfg).refreshMs, lastTickMs * 2);
    return Date.now() - lastInputAt > IDLE_AFTER_MS ? Math.max(base, IDLE_REFRESH_MS) : base;
  };
  /** (Re)starts the loop: a tick already scheduled or running belongs to the old generation and does not schedule another. */
  function startLoop(): void {
    const gen = ++loopGen;
    if (timer) clearTimeout(timer);
    const step = (): void => {
      timer = setTimeout(() => {
        const t0 = Date.now();
        void tick().finally(() => {
          lastTickMs = Date.now() - t0;
          if (!finished && gen === loopGen) step();
        });
      }, nextGapMs());
    };
    step();
  }
  async function tick(): Promise<void> {
    if (refreshing || finished) return;
    refreshing = true;
    try {
      // the GitLab watcher polls while a dashboard is open (it exits on its own when idle otherwise)
      const t = Date.now();
      try { touchDashAlive(t); } catch { /* no state dir */ }
      if (!io.quietly) kickIndex(t);
      // beside the screen: the answer lands in cloud.json and a later tick shows it
      if (!io.quietly || io.cloud) void refreshCloud(col.cfg, { run: io.cloud, changed: (prev, next) => { void alertCloud(prev, next, { cfg: col.cfg, backend: chooseBackend(col.cfg.notifications.backend, col.cfg.notifications.icons !== false), quiet: readRuntime().quiet || smartQuiet(col.cfg) !== null }).catch(() => {}); } });
      // cloud names follow their merge request, from the links the last refresh read
      if (!io.quietly) void renameCloud(col.cfg, col.rowLinks, readFleetCache()?.fleet?.mrs ?? []).catch(() => {});
      if (!io.quietly && t - watcherAt > 30_000 && gitlabEnabled(col.cfg.gitlab)) {
        watcherAt = t;
        ensureWatcher();
      }
      if (!painted) {
        painted = true;
        // the first frame does not wait for the terminal to list its tabs (an osascript, a third of a second or more)
        await col.refresh({ ...adapter, listTabs: async () => [] }, { tint: false, sweep: false, writeList: false });
        draw();
      }
      await col.refresh(adapter);
      if (ui.services) await col.readServices(ui.services.root, ui.services.at);
      // a due update check (update.mode, update.everyHours) runs as its own process; the result shows in the header next refresh
      if (!io.quietly && t - updateAt > 60_000) { updateAt = t; try { updateTick(col.cfg, t, { state: col.update }); } catch { /* the next tick */ } }
      // the shown MR's running test jobs, minus the one the log pane already follows
      const followed = patchbay ? patchbay.wanted : ui.tab === 'gitlab' ? ui.glLog : null;
      counter.pump((patchbay ? shownTestJobs(col.glTab, 'gitlab', patchbay.opened(), patchbay.unfolded(ownerKeyOf(patchbay.opened()))) : shownTestJobs(col.glTab, ui.tab, ui.glSel, ui.glOpen ?? [])).filter((j) => j.jobId !== followed?.jobId));
      const nt = newToast(col.inbox, toasted, toastSince, Date.now(), col.cfg.notifications);
      if (nt.toast) ui = { ...ui, toast: nt.toast };
      if (nt.bell) out.write('\x07');
      if (dashSettings(col.cfg).celebrate) {
        const fresh = col.inbox.filter((e) => e.at >= toastSince && !celebrated.has(e.id));
        for (const e of fresh) celebrated.add(e.id);
        const kinds = fresh.map((e) => celebrationFor(e.kind));
        const kind = kinds.includes('confetti') ? 'confetti' : kinds.includes('train') ? 'train' : null;
        if (kind) startCelebration({ kind, start: Date.now(), seed: fresh[0].id });
      }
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

  setLook(dashSettings(col.cfg).look);
  out.write(ENTER_ALL);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', dataHandler);
  out.on('resize', () => { prev = null; draw(); });
  process.once('exit', restoreAllSync);
  // an uncaught error would print its stack on the alternate screen and leave the mouse reporting on
  process.once('uncaughtException', (err) => { restoreAllSync(); console.error(err); process.exit(1); });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => finish(0));

  const refreshAgents = () => { void readAgents().then((r) => { col.agents = r; }, () => {}); };
  if (!io.quietly) {
    refreshAgents();
    agentTimer = setInterval(refreshAgents, 10_000);
  }
  await tick();
  // the start-up check: after the first frame, in a child process (never blocks the screen); the chip appears when it lands. Skipped when the last check is under 10 minutes old
  if (!io.quietly) try { updateTick(col.cfg, Date.now(), { state: col.update, startup: true }); } catch { /* the periodic one */ }
  startLoop();
  const code = await result;
  if (reloadRequested) return reexecDashboard();
  return code;
}

/** The name shownTestJobs gives the owner of what is open: the merge request's key, or the default branch's graph. */
const ownerKeyOf = (id: string | null): string => (id?.startsWith('master:') ? laneGraphKey(id.slice(7)) : id?.replace(/^mr:/, '') ?? '');

/** The argv that starts this very dashboard again: the same node, flags and script (the installed copy now holds the new code). Pure. */
export function reexecArgv(execPath: string, execArgv: readonly string[], argv: readonly string[]): { cmd: string; args: string[] } {
  return { cmd: execPath, args: [...execArgv, ...argv.slice(1)] };
}

/**
 * The dashboard starts again on the new code in this same process (execve: same pid, same terminal), so any number of updates
 * in a day leaves one process. finish() restored the terminal before this runs. execve ends the process when it fails, so the
 * files are looked at first; a node without it (or one that moved) starts a child and waits for it.
 */
function reexecDashboard(): number {
  const { cmd, args } = reexecArgv(process.execPath, process.execArgv, process.argv);
  if (typeof process.execve === 'function' && existsSync(cmd) && existsSync(process.argv[1] ?? '')) process.execve(cmd, [cmd, ...args], process.env);
  // the child owns the terminal now: a Ctrl-C reaching the process group must not kill the waiting parent first
  const ignore = () => {};
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, ignore);
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.error) {
    console.error('sb dash: could not restart on the updated code (' + r.error.message + '): run sb dash again');
    return 1;
  }
  return r.status ?? 0;
}
