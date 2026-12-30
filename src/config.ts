import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configFile } from './paths.ts';

export interface Config {
  /** Minutes without any activity (hook event, transcript write) before a working session is flagged stuck. */
  stuckMinutes: number;
  /** Ageing thresholds for needs-you / done sessions, in minutes. */
  ageing: { agingMinutes: number; staleMinutes: number };
  /** Seconds a hook-recorded "working" must be older than before the tab glyph may override it. */
  glyphGraceSeconds: number;
  notifications: {
    enabled: boolean;
    /** auto = alerter (action buttons) when installed, else terminal-notifier, else osascript. */
    backend: 'auto' | 'alerter' | 'terminal-notifier' | 'osascript';
    /** Needs-you alerts stay on screen until acted on (see README for how each backend does it). */
    persistentNeedsYou: boolean;
    sounds: NotifySounds;
    /** Seconds to wait before posting, so a state that flips straight back never alerts. */
    settleSeconds: number;
    /** 0..1, afplay -v. */
    volume: number;
    /** Say a short phrase ("caisse refund needs you") for needs-you and its escalations (macOS say). */
    speak: boolean;
    /** Session alerts posted within this many seconds of each other fold into one summary banner; 0 = off. */
    burstSeconds: number;
    /** Re-post an unanswered needs-you (louder: sounds.escalation) at each of these minutes, then stop. */
    escalate: boolean;
    escalateMinutes: number[];
    /** sb dash rings the terminal bell once on a needs-you (the Dock icon bounces). */
    bell: boolean;
    /** Seconds the one-line toast stays at the top of sb dash after a notification. 0 = no toast. */
    toastSeconds: number;
    /** Quiet by itself while macOS Focus / Do Not Disturb is on or the screen is shared (quietAllows still pass). */
    smartQuiet: boolean;
    /** A merge request waiting this many hours for your review gets one nudge a day; 0 = off. */
    reviewNudgeHours: number;
    /** Count only weekdays (Saturday and Sunday do not age a review request). */
    reviewNudgeWorkingHours: boolean;
    /** Lines kept in the inbox (inbox.jsonl). */
    inboxKeep: number;
    /** A picture per kind of banner (assets/icons) and, once `sb notifier install` has run, Switchboard's own icon and name as the sender. */
    icons: boolean;
    /**
     * Per alert kind (needs-you, done, failed, escalation, ci-failed, merged, train-joined, train-dropped, train-jam, train-slow, release-failed,
     * release-staging, release-production, review, stale, night, todo, token, update): "banner" (default), "inbox" (the inbox and the dashboard toast, no
     * banner, no sound) or "off" (not even the inbox). A kind not listed is a banner.
     */
    banners: Record<string, 'banner' | 'inbox' | 'off'>;
  };
  /** State kinds still alerting while quiet mode is on. */
  quietAllows: Array<'needs-you' | 'done' | 'failed'>;
  /** Lot 3: per-project entries, keyed by the repo's main checkout (absolute path, "~" allowed). See ProjectConfig. */
  projects?: Record<string, ProjectConfig>;
  /** Lot 3: HANDOFF file lookup, used when a project does not override it. */
  handoff?: { path: string; staleHours: number };
  /** Lot 3: merge/pull request status. */
  forge?: { enabled: boolean; cacheSeconds: number; authBackoffMinutes: number };
  /** Lot 3: argv of the editor "sb open <n> editor" starts; null = agy (or agy-ide) if present, else code. */
  editor?: string[] | null;
  /** Lot 3: one-line Haiku summary at the end of a long turn (costs a model call, so off by default). */
  summaries?: boolean;
  /** Lot 3: only turns longer than this get a summary. */
  summaryMinTurnSeconds?: number;
  /** Lot 3: name an unnamed session after its worktree or branch (SessionStart sessionTitle). "haiku" also renames it from the first prompt with one Haiku call per session (costs a model call, so opt-in). */
  autoName?: boolean | 'haiku';
  /** Name a session that is still unnamed (no worktree or branch name possible: master) with one Haiku call after its 2nd prompt (costs a model call per such session; default on). */
  autoNameHaiku?: boolean;
  /** Lifecycle phase emoji in the session name and tab title; see PhaseConfig. */
  phases?: PhaseConfig;
  /** GitLab module (lot 1: data layer only). See GitlabConfig. */
  gitlab?: GitlabConfig;
  /** Where the installed copy lives and where its `sb` launcher goes (env SWITCHBOARD_APP_DIR / SWITCHBOARD_BIN_DIR win). "~" allowed. */
  install?: { appDir?: string; binDir?: string };
  /** Update check against the checkout's origin/main (src/update/): off, notify (header chip + inbox) or auto (apply when safe). */
  update?: UpdateConfig;
  /** The switchboard channel (sb channel install): false stops the fish function from adding the flag, for a while. */
  channel?: { enabled: boolean };
  /** Keep the Mac awake by itself while a session works (src/caffeinate/auto.ts). */
  caffeinate?: CaffeinateConfig;
  /** Claude cloud sessions (claude.ai/code) listed beside the local ones (src/cloud/). */
  cloud?: CloudConfig;
  /** Your Slack status and do-not-disturb, from sb status and the dashboard (Y). Off by default: it writes to Slack. */
  slack?: SlackConfig;
}

export interface SlackConfig {
  /** sb status, the dashboard's Y page and the DND follow-up of quiet mode may write to your Slack. Needs a user token (sb slack setup). */
  enabled: boolean;
  /** sb quiet on also snoozes Slack notifications (dndMinutes), sb quiet off ends that snooze. */
  dnd: boolean;
  /** How long the Slack snooze that goes with quiet mode lasts, in minutes. */
  dndMinutes: number;
  /** The language of the status suggestions: English (default) or French. sb status --lang overrides it, L on the dashboard's Y page switches it. */
  language: 'en' | 'fr';
}

export const DEFAULT_SLACK: SlackConfig = { enabled: false, dnd: true, dndMinutes: 120, language: 'en' };

/** The Slack settings in effect: a wrong type falls back to the default. */
export function slackConfig(cfg: { slack?: Partial<SlackConfig> } | undefined): SlackConfig {
  const s = cfg?.slack;
  const minutes = typeof s?.dndMinutes === 'number' && Number.isFinite(s.dndMinutes) && s.dndMinutes >= 1 ? Math.min(Math.round(s.dndMinutes), 1440) : DEFAULT_SLACK.dndMinutes;
  return { enabled: s?.enabled === true, dnd: typeof s?.dnd === 'boolean' ? s.dnd : DEFAULT_SLACK.dnd, dndMinutes: minutes, language: s?.language === 'fr' ? 'fr' : 'en' };
}

export interface CaffeinateConfig {
  /** The watcher runs caffeinate while at least one session works, and lets go two minutes after the last one stops. Off by default. */
  whileWorking: boolean;
  /** The automatic run also keeps the screen on (-dims instead of -ims). */
  display: boolean;
}

export const DEFAULT_CAFFEINATE: CaffeinateConfig = { whileWorking: false, display: false };

export function caffeinateConfig(cfg: { caffeinate?: Partial<CaffeinateConfig> } | undefined): CaffeinateConfig {
  const c = cfg?.caffeinate;
  return { whileWorking: typeof c?.whileWorking === 'boolean' ? c.whileWorking : DEFAULT_CAFFEINATE.whileWorking, display: typeof c?.display === 'boolean' ? c.display : DEFAULT_CAFFEINATE.display };
}

export interface CloudConfig {
  enabled: boolean;
  /** The dashboard asks for the list at most this often (15 to 300). */
  pollSeconds: number;
  /** The dashboard writes the phase its merge request says into the session's name. */
  rename: boolean;
}

export const DEFAULT_CLOUD: CloudConfig = { enabled: true, pollSeconds: 60, rename: true };

/** The cloud settings in effect: a wrong type or range falls back (300 s keeps a row younger than the 10 min it is shown for). */
export function cloudConfig(cfg: { cloud?: Partial<CloudConfig> } | undefined): CloudConfig {
  const c = cfg?.cloud;
  const s = c?.pollSeconds;
  return { enabled: typeof c?.enabled === 'boolean' ? c.enabled : DEFAULT_CLOUD.enabled, pollSeconds: typeof s === 'number' && Number.isFinite(s) && s >= 15 && s <= 300 ? s : DEFAULT_CLOUD.pollSeconds, rename: typeof c?.rename === 'boolean' ? c.rename : DEFAULT_CLOUD.rename };
}

export interface UpdateConfig {
  mode: 'off' | 'notify' | 'auto';
  /** The watcher and the dashboard check at most this often. */
  everyHours: number;
  /** Run the whole test suite before copying an update to the installed copy (10 to 25 s). Off: pull, then copy. */
  runTests: boolean;
}

export const DEFAULT_UPDATE: UpdateConfig = { mode: 'notify', everyHours: 6, runTests: false };

/** The update settings in effect: an unknown mode or a bad interval falls back to the default. */
export function updateConfig(cfg: { update?: Partial<UpdateConfig> } | undefined): UpdateConfig {
  const u = cfg?.update;
  const mode = u?.mode === 'off' || u?.mode === 'notify' || u?.mode === 'auto' ? u.mode : DEFAULT_UPDATE.mode;
  const everyHours = typeof u?.everyHours === 'number' && Number.isFinite(u.everyHours) && u.everyHours > 0 ? u.everyHours : DEFAULT_UPDATE.everyHours;
  const runTests = typeof u?.runTests === 'boolean' ? u.runTests : DEFAULT_UPDATE.runTests;
  return { mode, everyHours, runTests };
}

/** Sound names: a macOS system sound (/System/Library/Sounds) or one of ~/Library/Sounds (.aiff, .wav, .m4a, .caf). Names only, never a path. */
export interface NotifySounds {
  done: string | null;
  needsYou: string | null;
  failed: string | null;
  /** A pipeline of your MR failed (its first red job). */
  pipelineFailed: string | null;
  mrMerged: string | null;
  deployedStaging: string | null;
  releasedProduction: string | null;
  /** A needs-you still unanswered (notifications.escalateMinutes). */
  escalation: string | null;
  /** A merge-train car running past gitlab.train.slowFactor times the median car time (silent by default). */
  trainSlow: string | null;
}

export interface GitlabConfig {
  /** 'auto' = on when glab is installed. */
  enabled: boolean | 'auto';
  /** Fleet poll interval while any MR has a pipeline queued or running, or sits on a merge train. */
  activeSeconds: number;
  /** Fleet poll interval when every MR is idle. */
  idleSeconds: number;
  /** Poll interval of the one job log being followed (setFocus). */
  focusSeconds: number;
  /** A focus nobody renewed stops after this long. */
  focusMaxMinutes: number;
  /** After an auth failure nothing is called for this long: never probe a credential we cannot fix. */
  authBackoffMinutes: number;
  /** Cap of the exponential backoff after errors. */
  maxBackoffMinutes: number;
  /** Project full paths to watch ("group/project"); null = every project. */
  projects: string[] | null;
  /** Lot 1 makes no write call; false makes the runner refuse non-GET REST calls and GraphQL mutations. */
  writeActions: boolean;
  /** Lines kept in gitlab/events.jsonl. */
  eventsKeep: number;
  trace: { maxLines: number; maxBytes: number };
  /** Lot 3: no GitLab alert is posted inside this local-time window ("HH:MM", end exclusive, may wrap midnight); null = none. Quiet mode still applies too. */
  quietHours: { start: string; end: string } | null;
  /** Lot 3: an own open MR with no activity for this many days gets one nudge a day; 0 = off. */
  staleDays: number;
  /** Lot 3: how long the dashboard's "z" key snoozes an MR's alerts. */
  snoozeMinutes: number;
  /** Which GitLab todos the section and the todo alerts show: 'own' = only those on your own merge requests, 'all', or 'off'. */
  todos: 'own' | 'all' | 'off';
  /** The merge train's health flags (src/gitlab/train-health.ts). */
  train: TrainHealthConfig;
}

export interface TrainHealthConfig {
  /** A car running longer than this many times the project's median car time (5 merged cars read) is flagged slow. */
  slowFactor: number;
  /** The same job dropping this many cars in a row (or this many + 1 of the last 5 drops) is a JAM. */
  jamCount: number;
}

export const DEFAULT_TRAIN_HEALTH: TrainHealthConfig = { slowFactor: 2, jamCount: 2 };

/** The train thresholds in effect: a value of the wrong type or range falls back to the default. */
export function trainHealthConfig(cfg: { gitlab?: { train?: Partial<TrainHealthConfig> } } | undefined): TrainHealthConfig {
  const t = cfg?.gitlab?.train;
  const slow = t?.slowFactor;
  const jam = t?.jamCount;
  return {
    slowFactor: typeof slow === 'number' && Number.isFinite(slow) && slow >= 1.1 && slow <= 20 ? slow : DEFAULT_TRAIN_HEALTH.slowFactor,
    jamCount: typeof jam === 'number' && Number.isInteger(jam) && jam >= 2 && jam <= 10 ? jam : DEFAULT_TRAIN_HEALTH.jamCount,
  };
}

export const DEFAULT_GITLAB: GitlabConfig = {
  enabled: 'auto',
  activeSeconds: 30,
  idleSeconds: 300,
  focusSeconds: 3,
  focusMaxMinutes: 10,
  authBackoffMinutes: 10,
  maxBackoffMinutes: 15,
  projects: null,
  writeActions: false,
  eventsKeep: 500,
  trace: { maxLines: 200, maxBytes: 32_000 },
  quietHours: null,
  staleDays: 3,
  snoozeMinutes: 60,
  todos: 'own',
  train: DEFAULT_TRAIN_HEALTH,
};

export type PhaseId = 'exploring' | 'building' | 'harden' | 'accept' | 'shipping' | 'pipeline-red' | 'conflicts' | 'merged' | 'parked';

export interface PhaseConfig {
  enabled: boolean;
  emoji: Record<PhaseId, string>;
  /** Branch prefix to building emoji and label ("feat/" -> 👷 Feat). First match wins. */
  branchTypes: Array<{ prefix: string; emoji: string; label: string }>;
  /** Regex sources tested on a Bash command: a harden/review run. */
  hardenCommands: string[];
  /** Regex sources tested on a Bash command: shipping. */
  shipCommands: string[];
  /** Regex source tested on an Agent call's description, type and the start of its prompt: a review agent. */
  reviewAgent: string;
  /** Skill name (the part after any "namespace:") to the phase it starts. Also matched on a typed "/skill" prompt. */
  skills: Record<string, 'exploring' | 'harden' | 'accept' | 'shipping'>;
  /** Regex sources of file paths whose edits are not source work (docs, scratch). A RECETTE file is checked before these. */
  ignoreEditPaths: string[];
  /** Hours without activity before an idle session shows as parked. */
  parkedHours: number;
}

export const DEFAULT_PHASES: PhaseConfig = {
  enabled: true,
  emoji: { exploring: '🔍', building: '👷', harden: '🧪', accept: '🧾', shipping: '📦', 'pipeline-red': '🚨', conflicts: '⚔️', merged: '✅', parked: '💤' },
  branchTypes: [
    { prefix: 'feat/', emoji: '👷', label: 'Feat' },
    { prefix: 'fix/', emoji: '🐛', label: 'Fix' },
    { prefix: 'chore/', emoji: '🧹', label: 'Chore' },
    { prefix: 'refactor/', emoji: '🧹', label: 'Refactor' },
  ],
  // Harden-only signals: Build also runs "check:changed --no-tests", single specs, focused e2e and a review per lot.
  hardenCommands: ['check:changed(?![^\\n;&|]*--no-tests)', '--coverage\\b', 'cover-changed', '\\bpnpm\\s+(?:run\\s+)?mutate\\b', '\\bpnpm\\s+screenshot\\b'],
  shipCommands: ['\\bgit\\s+push\\b', '\\bglab\\s+mr\\s+create\\b'],
  reviewAgent: '', // off: reviews happen per lot during Build too
  skills: { etude: 'exploring', 'ship-mr': 'shipping' },
  ignoreEditPaths: ['\\.md$', '(^|/)\\.claude/', '^/(private/)?tmp/', '^/var/folders/', '/scratchpad/'],
  parkedHours: 8,
};

/** One service of a project: what runs in a session's checkout, detached, with its output in a log file under the state dir. */
export interface ServiceDef {
  /** argv (run directly) or one string (run by sh -c). */
  command: string | string[];
  /** Relative to the checkout (worktree) root; default the root. */
  cwd?: string;
  /** The name of one of devStack.ports: the service is "up" once something listens there (else once it runs). */
  port?: string;
  /** Added to switchboard's own environment. */
  env?: Record<string, string>;
  /** Put the Node version the checkout's .nvmrc names (from ~/.nvm, or $NVM_DIR) first on PATH. Default true; false = the PATH switchboard itself runs with. */
  nvm?: boolean;
}

/** Where a dev-stack port is written: env files (globs relative to the worktree root, later files win) and the key to read. */
export interface PortSource {
  files: string[];
  key: string;
  default?: number;
}

export interface ProjectConfig {
  /** How to find the ports of the project's dev stack and decide whether it runs. */
  devStack?: { ports: Record<string, PortSource> };
  /** auto-detected from the origin remote when omitted. */
  forge?: 'gitlab' | 'github' | 'none';
  handoff?: { path?: string; staleHours?: number };
  /** Long-running commands of the project (dev servers, watchers) that switchboard starts, stops and tails from the dashboard (S) and `sb services`. */
  services?: Record<string, ServiceDef>;
  /** argv run in the main checkout by "sb new"; {name} and {base} are substituted. Omitted: plain git worktree add. */
  worktree?: { command?: string[]; base?: string; dir?: string };
  editor?: string[];
  /** Overrides of the global "phases" block for this project (merged key by key). */
  phases?: Partial<PhaseConfig>;
  /** GitLab module, lot 2: the project's own CI tooling. See ProjectGitlabConfig. */
  gitlab?: ProjectGitlabConfig;
}

export interface ProjectGitlabConfig {
  /**
   * argv run read-only in the main checkout to classify a red job; "{pipeline}" and "{job}" are filled in, else
   * "<pipeline> --job <job>" is appended. Its output must carry "=== <job> (id=<id>, stage=...)" headers and a verdict line
   * starting "FIX, DO NOT RETRY", "INFRA (" or "RETRY ONCE" (lokki-caisse's ship-mr/ci-failures.mjs).
   */
  ciFailures?: { command: string[] };
  /** JSON file relative to the main checkout: { "flakes": [{ "spec", "case", "deadline" }] }. */
  knownFlakes?: string;
  /** The job that merges a sharded job's results; "{base}" is the shard's name without " i/n" ("{base}:coverage"). */
  coverageJob?: string;
  /** Lot 3: argv of the project's merge command, "{iid}" and "{sha}" filled in; copied (never run) when a train drops the car. */
  mergeCommand?: string[];
  /** Lot 3: the branch whose last pipelines make the master health line; default "master". */
  defaultBranch?: string;
  /** Lot 3: UTC hours [start, end) when a push gets a warning (date-sensitive specs, no proof reuse); may wrap midnight. */
  nightWindowUtc?: { start: number; end: number };
  /** Lot 3: the proof job that reuses green jobs, its text artifact, and its token's expiry ("YYYY-MM-DD") warned warnDays before. */
  proof?: { job: string; artifact: string; tokenName?: string; tokenExpires?: string; warnDays?: number };
  /** Lot 3: environments to show the last deployment of; omitted = the first four found. */
  deployEnvironments?: string[];
  /**
   * Keep the project in the GitLab tab with 0 open MRs; the watcher reads its default branch first among configured projects
   * (same read budget). Toggled with P on the project's lines in the GitLab tab, or in the settings screen (,), Projects.
   */
  pinned?: boolean;
}

export const DEFAULT_CONFIG: Config = {
  stuckMinutes: 45,
  ageing: { agingMinutes: 5, staleMinutes: 30 },
  glyphGraceSeconds: 10,
  notifications: {
    enabled: true,
    backend: 'auto',
    persistentNeedsYou: false,
    sounds: { done: 'Glass', needsYou: 'Sosumi', failed: 'Basso', pipelineFailed: 'Basso', mrMerged: 'Purr', deployedStaging: 'Pop', releasedProduction: 'Hero', escalation: 'Funk', trainSlow: null },
    settleSeconds: 1.5,
    volume: 1,
    speak: false,
    burstSeconds: 10,
    escalate: true,
    escalateMinutes: [3, 10],
    bell: true,
    toastSeconds: 5,
    smartQuiet: true,
    reviewNudgeHours: 24,
    reviewNudgeWorkingHours: true,
    inboxKeep: 200,
    icons: true,
    banners: { merged: 'inbox', 'train-joined': 'inbox', 'train-slow': 'inbox', 'release-staging': 'inbox', review: 'inbox', stale: 'inbox', night: 'inbox' },
  },
  quietAllows: ['needs-you'],
  projects: {},
  handoff: { path: '.claude/HANDOFF.md', staleHours: 12 },
  forge: { enabled: true, cacheSeconds: 60, authBackoffMinutes: 10 },
  editor: null,
  summaries: false,
  summaryMinTurnSeconds: 60,
  autoName: true,
  autoNameHaiku: true,
  phases: DEFAULT_PHASES,
  gitlab: DEFAULT_GITLAB,
  update: DEFAULT_UPDATE,
  channel: { enabled: true },
  caffeinate: DEFAULT_CAFFEINATE,
  cloud: DEFAULT_CLOUD,
  slack: DEFAULT_SLACK,
};

function merge<T>(base: T, over: unknown): T {
  if (over === null || typeof over !== 'object' || Array.isArray(over)) return (over === undefined ? base : (over as T));
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    out[k] = k in out ? merge(out[k], v) : v;
  }
  return out as T;
}

/** Deep-merge a user config over the defaults. Unknown keys are kept (lot 2/3 add their own). */
export function resolveConfig(user: unknown): Config {
  return merge(DEFAULT_CONFIG, user) as Config;
}

export function loadConfig(): Config {
  try {
    return resolveConfig(JSON.parse(readFileSync(configFile(), 'utf8')));
  } catch {
    return DEFAULT_CONFIG;
  }
}

function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/** The config entry whose key is this checkout or its main checkout. Pure. */
export function projectConfigFor(cfg: Pick<Config, 'projects'>, g: { repoRoot: string; mainRoot: string }): ProjectConfig | null {
  for (const [key, value] of Object.entries(cfg.projects ?? {})) {
    const k = expandHome(key).replace(/\/+$/, '');
    if (k === g.mainRoot || k === g.repoRoot) return value;
  }
  return null;
}

/** The phase settings for a checkout: the global block with the project's overrides on top. */
export function phaseConfigFor(cfg: Pick<Config, 'phases' | 'projects'>, g: { repoRoot: string; mainRoot: string } | null): PhaseConfig {
  const base = merge(DEFAULT_PHASES, cfg.phases ?? {});
  const over = g ? projectConfigFor(cfg, g)?.phases : undefined;
  return over ? merge(base, over) : base;
}
