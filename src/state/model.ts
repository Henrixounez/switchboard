/**
 * Public, stable model. Lots 2 (dashboard, cost, menu bar) and 3 (project integrations, search, restore)
 * build on `Session`: add optional fields, never rename or retype existing ones.
 */

export type SessionState = 'working' | 'needs-you' | 'done' | 'idle' | 'stuck' | 'failed' | 'ended';

export type NeedsKind = 'permission' | 'question' | 'plan' | 'elicitation' | 'auth' | 'unknown';

export type Ageing = 'fresh' | 'aging' | 'stale';

export interface Reason {
  kind: NeedsKind | 'error' | 'background' | 'interrupted' | 'no-activity' | 'process-gone' | 'other';
  /** One short human line: the command to approve, the question, the error text... */
  detail: string;
  /** Tool that raised it (needs-you only): lets PostToolUse clear exactly its own prompt. */
  tool?: string;
}

export interface TabRef {
  windowId: number;
  /** 1-based tab index inside the window. */
  tabIndex: number;
  title: string;
  selected: boolean;
  /** True only when this is the tab the user is looking at: selected, front window, Terminal active. */
  frontmost: boolean;
}

/** One live (or recently ended) Claude Code session, merged from every source. */
export interface Session {
  id: string;
  /** 1-based position in the current ordering (see orderSessions); what `sb <n>` jumps to. */
  number: number;
  pid: number | null;
  /** Terminal device without /dev/, e.g. "ttys002". */
  tty: string | null;
  cwd: string;
  /** Last path segment of cwd (the worktree folder). */
  project: string;
  /** Claude's session name (/rename, -n) when known. */
  name: string | null;
  /** What to show: name, else project. */
  title: string;
  state: SessionState;
  reason: Reason | null;
  /** Epoch ms the session entered `state`. */
  since: number;
  ageMs: number;
  ageing: Ageing;
  /** state === 'stuck'; kept as a field so consumers need not know the enum. */
  stuck: boolean;
  /** done or failed and not looked at since it finished. */
  unseen: boolean;
  workers: number;
  backgroundTasks: number;
  lastMessage: string | null;
  /** One-line Haiku summary of lastMessage (lot 3, only when config summaries is on); null otherwise. */
  summary?: string | null;
  /** Epoch ms of the latest sign of life (hook event, transcript write, process status change). */
  lastActivityAt: number;
  transcriptPath: string | null;
  startedAt: number | null;
  tab: TabRef | null;
  sources: { hook: boolean; proc: boolean; agent: boolean };
  /** Name of the self-healing rule that overrode the hook state, if any. */
  healed: string | null;
  /** Lifecycle phase (exploring, building, ...) with its emoji; absent when phases are off or the session has no hook record. */
  phase?: SessionPhase;
  /** Only a Claude cloud session: it runs on claude.ai, so pid, tty and tab are null and cwd is ''. repo is "owner/name". */
  cloud?: { url: string; branch: string | null; repo: string | null; /** The emoji its title starts with: all the service says of its phase. */ phase?: string | null };
}

/** Where a session is in its lifecycle. 'parked' is a display overlay for an idle session and is never stored. */
export interface SessionPhase {
  id: string;
  emoji: string;
  /** What decided it: "forge:merged", "tool:bash:harden", "plan-mode", "edits", "manual", ... */
  source: string;
  since: number;
}

/** Internals of the phase classifier, persisted on the record so a transition survives from one hook process to the next. */
export interface PhaseData {
  /** A source file was edited in this session (a RECETTE or a doc does not count). */
  edits: boolean;
  /** The latest tool-signal phase; stays until a later signal or a source edit replaces it. */
  sticky: 'exploring' | 'harden' | 'accept' | 'shipping' | null;
  stickySource?: string;
  /** "<id>|<emoji>" of the last automatic result, to tell when a detected transition happened. */
  auto?: string;
  /** Set by "sb phase": wins until the automatic result changes. */
  manual?: { id: string; emoji: string; autoAtSet: string } | null;
  /** The emoji this tool last wrote at the start of the session name. */
  applied?: string | null;
  /** A leading emoji the user chose with /rename; respected until phaseSince changes. */
  override?: { emoji: string; since: number } | null;
  /** The "merged, archive?" notification was posted. */
  mergedNotified?: boolean;
  /** Epoch ms of the last ship command (git push, glab mr create): the row says it waits for the pipeline. */
  pushedAt?: number;
  /** Epoch ms of the last source edit in this session: a merged MR older than it is not this work, and it outranks a pipeline started before it. */
  editedAt?: number;
}

/** What the hooks persist per session in sessions/<id>.json. Raw facts, no judgement beyond the state machine. */
export interface HookRecord {
  sessionId: string;
  cwd: string;
  transcriptPath: string | null;
  pid: number | null;
  tty: string | null;
  name: string | null;
  state: SessionState;
  reason: Reason | null;
  since: number;
  lastEvent: string;
  lastEventAt: number;
  startedAt: number;
  turnStartedAt: number | null;
  /** How long the last finished turn ran (Stop / StopFailure), for the done banner's subtitle; absent on older records. */
  lastTurnMs?: number | null;
  workerIds: string[];
  backgroundTasks: number;
  lastMessage: string | null;
  /** Lot 3: summary of the message in summaryFor; only shown while summaryFor === lastMessage. */
  summary?: string | null;
  summaryFor?: string | null;
  /** Epoch ms the user last looked at the tab (sb focus, or the watcher saw it frontmost). */
  seenAt: number | null;
  compactions: number;
  endReason: string | null;
  healedBy: string | null;
  /** Lifecycle phase (all optional: records written before phases existed have none). */
  phase?: string;
  phaseEmoji?: string;
  phaseSince?: number;
  phaseSource?: string;
  phaseData?: PhaseData;
  /** A name waiting for the session's next UserPromptSubmit (the only moment besides SessionStart a hook can rename): the dashboard's rename, or the Haiku auto-name. */
  pendingName?: PendingName | null;
  /** Who chose the current name: the user in the dashboard (never overwritten by auto-naming), or the Haiku auto-name. */
  nameBy?: 'user' | 'haiku';
  /** Epoch ms of the one Haiku auto-name attempt of this session. */
  haikuTriedAt?: number;
  /** The name SessionStart (or the late auto-name) gave from the worktree or branch (no phase emoji): tells an automatic name from one the user typed. */
  branchTitle?: string;
  /** The cwd whose worktree / branch the automatic name was last read from: the late auto-name looks at git again only when cwd moved off it (EnterWorktree, cd). */
  nameCwd?: string;
  /** UserPromptSubmit count (real prompts only, no slash command): the Haiku auto-name of a still unnamed session waits for the 2nd. */
  promptCount?: number;
}

export interface PendingName {
  /** Without the phase emoji: the hook adds it. */
  name: string;
  /** true: from Haiku; false: typed by the user. */
  auto: boolean;
  at: number;
}

export interface HookEvent {
  /** Hook event name, e.g. "Stop". */
  name: string;
  payload: Record<string, any>;
  now: number;
}
