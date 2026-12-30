import { basename } from 'node:path';
import { cloudUrl, type CloudEntry } from './cloud/sessions.ts';
import { DEFAULT_CONFIG, type Config, type PhaseConfig } from './config.ts';
import { displayPhase, leadingEmoji, stripLeadingEmoji, type PhaseFacts } from './phase.ts';
import { effectiveState } from './state/machine.ts';
import type { Ageing, HookRecord, NeedsKind, Reason, Session, SessionPhase, SessionState, TabRef } from './state/model.ts';

/** ~/.claude/sessions/<pid>.json (undocumented, read defensively). */
export interface ProcFile {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string | null;
  status?: 'busy' | 'waiting' | 'idle' | string;
  statusUpdatedAt?: number;
  updatedAt?: number;
  startedAt?: number;
}

/** One row of `claude agents --json` (documented). */
export interface AgentRow {
  pid?: number;
  cwd?: string;
  kind?: string;
  status?: string;
  sessionId: string;
  name?: string | null;
  waitingFor?: string | null;
}

export interface TabInfo {
  windowId: number;
  tabIndex: number;
  /** Device without /dev/, e.g. "ttys002". */
  tty: string;
  title: string;
  selected: boolean;
  windowFrontmost: boolean;
  appFrontmost: boolean;
}

export interface Snapshot {
  now: number;
  hooks: HookRecord[];
  procs: ProcFile[];
  agents: AgentRow[];
  /** Pids known to be alive. A pid in neither set is treated as unknown, not dead. */
  alivePids: Set<number>;
  /** Pids probed and found dead. */
  deadPids: Set<number>;
  ttyByPid: Map<number, string | null>;
  /** sessionId -> transcript mtime (epoch ms). */
  transcriptMtimes: Map<string, number>;
  tabs: TabInfo[];
  /** Per hook session: the phase settings and git/forge facts read when the snapshot was taken. Without it the stored phase is shown. */
  phases?: Map<string, { pc: PhaseConfig; facts: PhaseFacts }>;
  /** Switchboard writes the tab title (CLAUDE_CODE_DISABLE_TERMINAL_TITLE): a ◐ or ✳ there is ours, not Claude's. */
  titleOwned?: boolean;
  /** Claude cloud sessions as cloud.json holds them, and why that list is missing or late. */
  cloud?: CloudEntry[];
  cloudNotice?: string | null;
}

/** Claude writes these at the start of the tab title; ours (✋ • ✗, and ◐ when we own the title) are deliberately not read back. */
export function titleGlyph(title: string | null | undefined): 'working' | 'idle' | null {
  const c = (title ?? '').trimStart().charAt(0);
  if ('◐◑◒◓'.includes(c) && c) return 'working';
  if (c === '✳') return 'idle';
  return null;
}

function needsKindFromWaitingFor(w: string | null | undefined): NeedsKind {
  switch (w) {
    case 'permission prompt': return 'permission';
    case 'input needed': return 'question';
    case 'sandbox request': return 'permission';
    case 'dialog open': return 'unknown';
    case 'worker request': return 'unknown';
    default: return 'unknown';
  }
}

export function ageingOf(state: SessionState, ageMs: number, cfg: Config): Ageing {
  if (state !== 'needs-you' && state !== 'done' && state !== 'failed') return 'fresh';
  const m = ageMs / 60_000;
  if (m >= cfg.ageing.staleMinutes) return 'stale';
  if (m >= cfg.ageing.agingMinutes) return 'aging';
  return 'fresh';
}

interface Derived {
  state: SessionState;
  reason: Reason | null;
  since: number;
  healed: string | null;
}

/** Hook-less fallback: derive from Claude's own status files. */
function deriveFromProc(proc: ProcFile | null, agent: AgentRow | null, now: number): Derived {
  const status = proc?.status ?? agent?.status;
  const at = proc?.statusUpdatedAt ?? proc?.updatedAt ?? proc?.startedAt ?? now;
  if (status === 'busy') return { state: 'working', reason: null, since: at, healed: null };
  if (status === 'waiting') {
    const kind = needsKindFromWaitingFor(agent?.waitingFor);
    return { state: 'needs-you', reason: { kind, detail: agent?.waitingFor || 'waiting for you' }, since: at, healed: null };
  }
  return { state: 'idle', reason: null, since: at, healed: null };
}

/** Apply the self-healing rules to a hook-derived state. Esc fires no Stop hook, so "working" must be doubted. */
function heal(h: HookRecord, proc: ProcFile | null, agent: AgentRow | null, glyph: 'working' | 'idle' | null, now: number, cfg: Config): Derived {
  const eff = effectiveState(h);
  const base: Derived = { state: eff.state, reason: eff.reason, since: h.since, healed: h.healedBy };
  const procAt = proc?.statusUpdatedAt ?? 0;
  const idleNothingRunning = h.workerIds.length === 0 && h.backgroundTasks === 0;
  const graceMs = cfg.glyphGraceSeconds * 1000;
  const quiet = now - h.lastEventAt > graceMs;

  if (h.state === 'working') {
    if (proc?.status === 'idle' && procAt > h.since && idleNothingRunning) {
      return { state: 'idle', reason: { kind: 'interrupted', detail: 'turn ended without a Stop hook' }, since: procAt, healed: 'proc-idle' };
    }
    if (proc?.status === 'waiting' && procAt > h.since) {
      const kind = needsKindFromWaitingFor(agent?.waitingFor);
      return { state: 'needs-you', reason: { kind, detail: agent?.waitingFor || 'waiting for you' }, since: procAt, healed: 'proc-waiting' };
    }
    if (glyph === 'idle' && quiet && idleNothingRunning && proc?.status !== 'busy') {
      return { state: 'idle', reason: { kind: 'interrupted', detail: 'tab shows idle' }, since: h.lastEventAt, healed: 'tab-idle' };
    }
    return base;
  }
  if (h.state === 'needs-you') {
    if (proc?.status === 'busy' && procAt > h.since + 1000) {
      return { state: 'working', reason: null, since: procAt, healed: 'proc-busy' };
    }
    if (proc?.status === 'idle' && procAt > h.since + 1000) {
      return { state: 'idle', reason: { kind: 'interrupted', detail: 'prompt dismissed' }, since: procAt, healed: 'proc-idle' };
    }
    return base;
  }
  if (h.state === 'done' || h.state === 'failed' || h.state === 'idle') {
    if (proc?.status === 'busy' && procAt > h.since + 1000) {
      return { state: 'working', reason: null, since: procAt, healed: 'proc-busy' };
    }
    if (!proc && glyph === 'working' && quiet) {
      return { state: 'working', reason: null, since: h.lastEventAt, healed: 'tab-working' };
    }
  }
  return base;
}

/** A worker the hooks still list while the process has said "idle" for this long lost its SubagentStop. */
const WORKERS_IDLE_MS = 30_000;

/** Drop workers a lost SubagentStop left behind: the process itself reports idle, and nothing was heard from the hooks, for over 30 s. */
export function dropStaleWorkers(h: HookRecord, proc: ProcFile | null, now: number): HookRecord {
  if (h.workerIds.length === 0 || proc?.status !== 'idle' || proc.statusUpdatedAt === undefined) return h;
  if (now - proc.statusUpdatedAt <= WORKERS_IDLE_MS || now - h.lastEventAt <= WORKERS_IDLE_MS) return h;
  return { ...h, workerIds: [], healedBy: h.healedBy ?? 'workers-idle' };
}

/** The phase to show: re-resolved from the stored data and today's forge facts when the snapshot has them, else as stored. */
function phaseOf(hook: HookRecord | null, pf: { pc: PhaseConfig; facts: PhaseFacts } | undefined, state: SessionState, lastActivityAt: number, now: number): SessionPhase | null {
  if (!hook || state === 'ended') return null;
  if (pf) return pf.pc.enabled ? displayPhase(pf.pc, hook, pf.facts, { state, lastActivityAt, now }) : null;
  return hook.phase && hook.phaseEmoji ? { id: hook.phase, emoji: hook.phaseEmoji, source: hook.phaseSource ?? '', since: hook.phaseSince ?? lastActivityAt } : null;
}

function shortProject(cwd: string): string {
  return basename(cwd) || cwd || '?';
}

/** A cloud session's row. The service's own words decide the state: a silent one is never 'stuck' or 'ended'. */
export function cloudSession(c: CloudEntry, now: number, cfg: Config): Session {
  const asks = c.worker === 'requires_action' || (c.worker !== 'running' && ['need_input', 'blocked', 'waiting'].includes(c.category ?? ''));
  const state: SessionState = asks ? 'needs-you' : c.worker === 'running' ? 'working' : c.category === 'failed' ? 'failed' : c.category === 'review_ready' || c.category === 'completed' ? 'done' : 'idle';
  const why = c.needs || c.detail;
  const reason: Reason | null = state === 'needs-you' ? { kind: 'question', detail: why || 'waiting for you on claude.ai' } : state === 'failed' ? { kind: 'error', detail: why || 'failed' } : null;
  const since = c.at || now;
  const ageMs = Math.max(0, now - since);
  const project = c.repo?.name ?? 'cloud';
  // a cloud title often starts with a phase emoji of its own: beside the cloud it would be a second icon, pushing that name out of line
  const name = stripLeadingEmoji(c.title);
  return {
    id: c.id, number: 0, pid: null, tty: null, cwd: '', project, name: name || null, title: name || project,
    state, reason, since, ageMs, ageing: ageingOf(state, ageMs, cfg), stuck: false, unseen: (state === 'done' || state === 'failed') && c.unread,
    workers: 0, backgroundTasks: 0, lastMessage: c.detail || null, summary: null, lastActivityAt: since, transcriptPath: null, startedAt: c.created,
    tab: null, sources: { hook: false, proc: false, agent: false }, healed: null,
    cloud: { url: cloudUrl(c.id), branch: c.branch, repo: c.repo ? c.repo.owner + '/' + c.repo.name : null, phase: leadingEmoji(c.title)?.emoji ?? null },
  };
}

/**
 * Merge every source into one Session per session id. Pure: all I/O happened when the snapshot was taken.
 * Ended sessions are included (state 'ended'); callers filter.
 */
export function reconcile(snap: Snapshot, cfg: Config = DEFAULT_CONFIG): Session[] {
  const ids = new Set<string>();
  for (const h of snap.hooks) ids.add(h.sessionId);
  for (const p of snap.procs) ids.add(p.sessionId);
  for (const a of snap.agents) ids.add(a.sessionId);

  const out: Session[] = [];
  for (const id of ids) {
    let hook = snap.hooks.find((h) => h.sessionId === id) ?? null;
    const procs = snap.procs.filter((p) => p.sessionId === id);
    const proc = procs.find((p) => snap.alivePids.has(p.pid)) ?? procs.find((p) => !snap.deadPids.has(p.pid)) ?? procs[0] ?? null;
    const agent = snap.agents.find((a) => a.sessionId === id) ?? null;

    const pid = proc?.pid ?? hook?.pid ?? agent?.pid ?? null;
    const tty = (pid != null ? snap.ttyByPid.get(pid) : null) ?? hook?.tty ?? null;
    const tabInfo = tty ? snap.tabs.find((t) => t.tty === tty) ?? null : null;
    const glyph = snap.titleOwned ? null : titleGlyph(tabInfo?.title);
    const dead = pid != null && snap.deadPids.has(pid);

    let d: Derived;
    if (hook?.state === 'ended') {
      d = { state: 'ended', reason: null, since: hook.since, healed: null };
    } else if (dead) {
      d = { state: 'ended', reason: { kind: 'process-gone', detail: 'process ' + pid + ' is gone' }, since: hook?.lastEventAt ?? snap.now, healed: 'pid-dead' };
    } else if (hook) {
      hook = dropStaleWorkers(hook, proc, snap.now);
      d = heal(hook, proc, agent, glyph, snap.now, cfg);
    } else {
      d = deriveFromProc(proc, agent, snap.now);
    }

    const transcriptMtime = snap.transcriptMtimes.get(id) ?? 0;
    const lastActivityAt = Math.max(hook?.lastEventAt ?? 0, transcriptMtime, proc?.updatedAt ?? 0, proc?.statusUpdatedAt ?? 0) || d.since;
    const workers = hook?.workerIds.length ?? 0;
    const bg = hook?.backgroundTasks ?? 0;

    if (d.state === 'working' && workers === 0 && bg === 0 && snap.now - lastActivityAt > cfg.stuckMinutes * 60_000) {
      const mins = Math.floor((snap.now - lastActivityAt) / 60_000);
      d = { ...d, state: 'stuck', reason: { kind: 'no-activity', detail: 'no activity for ' + mins + ' min' }, healed: d.healed };
    }

    const cwd = hook?.cwd || proc?.cwd || agent?.cwd || '';
    const project = shortProject(cwd);
    const name = hook?.pendingName?.name ?? hook?.name ?? proc?.name ?? agent?.name ?? null;
    const unseenByHook = !!hook && (d.state === 'done' || d.state === 'failed') && (hook.seenAt ?? 0) < d.since;
    const tab: TabRef | null = tabInfo
      ? { windowId: tabInfo.windowId, tabIndex: tabInfo.tabIndex, title: tabInfo.title, selected: tabInfo.selected, frontmost: tabInfo.selected && tabInfo.windowFrontmost && tabInfo.appFrontmost }
      : null;
    const ageMs = Math.max(0, snap.now - d.since);
    const phase = phaseOf(hook, snap.phases?.get(id), d.state, lastActivityAt, snap.now);

    out.push({
      id,
      number: 0,
      pid,
      tty,
      cwd,
      project,
      name,
      title: name || project,
      state: d.state,
      reason: d.reason,
      since: d.since,
      ageMs,
      ageing: ageingOf(d.state, ageMs, cfg),
      stuck: d.state === 'stuck',
      unseen: unseenByHook && !(tab?.frontmost ?? false),
      workers,
      backgroundTasks: bg,
      lastMessage: hook?.lastMessage ?? null,
      summary: hook?.summary && hook.summaryFor === hook.lastMessage ? hook.summary : null,
      lastActivityAt,
      transcriptPath: hook?.transcriptPath ?? null,
      startedAt: proc?.startedAt ?? hook?.startedAt ?? null,
      tab,
      sources: { hook: !!hook, proc: !!proc, agent: !!agent },
      healed: d.healed,
      ...(phase ? { phase } : {}),
    });
  }
  for (const c of snap.cloud ?? []) out.push(cloudSession(c, snap.now, cfg));
  return orderSessions(out);
}

const PRIORITY: Record<SessionState, number> = { 'needs-you': 0, failed: 1, stuck: 2, working: 3, done: 4, idle: 5, ended: 6 };

/** Stable display order; assigns `number` (1-based). needs-you, failed, stuck, working, done, idle, ended; oldest first inside a group, unseen done first. */
export function orderSessions(sessions: Session[]): Session[] {
  const sorted = [...sessions].sort((a, b) => {
    const pa = PRIORITY[a.state] * 2 + (a.state === 'done' && !a.unseen ? 1 : 0);
    const pb = PRIORITY[b.state] * 2 + (b.state === 'done' && !b.unseen ? 1 : 0);
    // cloud ones after every local one, as the board lists them: the numbers run down the screen
    return (a.cloud ? 1 : 0) - (b.cloud ? 1 : 0) || pa - pb || a.since - b.since || (a.id < b.id ? -1 : 1);
  });
  return sorted.map((s, i) => ({ ...s, number: i + 1 }));
}

/** `sb next`: oldest needs-you, then unseen failures, then oldest unseen done. Never the tab already in front. */
export function nextTarget(sessions: Session[]): Session | null {
  const live = sessions.filter((s) => s.state !== 'ended' && !(s.tab?.frontmost));
  const byAge = (a: Session, b: Session) => a.since - b.since;
  const pick = (xs: Session[]): Session | undefined =>
    xs.filter((s) => s.state === 'needs-you').sort(byAge)[0] ??
    xs.filter((s) => s.state === 'failed' && s.unseen).sort(byAge)[0] ??
    xs.filter((s) => s.state === 'done' && s.unseen).sort(byAge)[0];
  // cloud ones come after every local one: a page left waiting for days must not take the key from your tabs
  return pick(live.filter((s) => !s.cloud)) ?? pick(live.filter((s) => !!s.cloud)) ?? null;
}
