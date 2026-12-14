import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Under node --test every location without an explicit env override lands in one per-process temp dir:
 * tests once overwrote the real SwiftBar plugin and stripped the real statusline tee.
 */
let testRoot: string | null = null;
export function home(): string {
  if (!process.env.NODE_TEST_CONTEXT) return homedir();
  return (testRoot ??= mkdtempSync(join(tmpdir(), 'sb-test-home-')));
}

/** All filesystem locations, each overridable by an env var so tests never touch the real machine. */
export function stateDir(): string {
  return process.env.SWITCHBOARD_STATE_DIR || join(home(), '.local', 'state', 'switchboard');
}
export function sessionsDir(): string { return join(stateDir(), 'sessions'); }
export function statuslineDir(): string { return join(stateDir(), 'statusline'); }
export function eventsFile(): string { return join(stateDir(), 'events.jsonl'); }
/** The derived "shipping" transitions (src/dash/shipping-store.ts): kept apart from events.jsonl, whose every line is a hook state change. */
export function shipsFile(): string { return join(stateDir(), 'ships.jsonl'); }
export function runtimeFile(): string { return join(stateDir(), 'runtime.json'); }
export function notificationsFile(): string { return join(stateDir(), 'notifications.json'); }
export function lastListFile(): string { return join(stateDir(), 'last-list.json'); }
export function recentFile(): string { return join(stateDir(), 'recent.json'); }
export function watcherPidFile(): string { return join(stateDir(), 'watch.pid'); }
export function errorsFile(): string { return join(stateDir(), 'errors.log'); }
/** The update check's cache (src/update/state.ts): { checkedAt, behind, ahead, subjects, error? … }. */
export function updateFile(): string { return join(stateDir(), 'update.json'); }
/** The update audit log: one line per apply (src/update/state.ts). */
export function updateLogFile(): string { return join(stateDir(), 'updates.jsonl'); }
/** The keep-awake run (src/caffeinate/state.ts): { pid, flags, startedAt, until }. */
export function caffeinateFile(): string { return join(stateDir(), 'caffeinate.json'); }
/** The services switchboard started (src/services/state.ts): one <hash>-<name>.json and .log per service of a checkout. */
export function servicesDir(): string { return join(stateDir(), 'services'); }
/** What switchboard remembers about Slack (src/slack/state.ts): the suggestion roll, the last status it set, the DND it started. */
export function slackFile(): string { return join(stateDir(), 'slack.json'); }
/** Until when the automatic keep-awake stays off after you stopped one of its runs: { until }. */
export function caffeinateMuteFile(): string { return join(stateDir(), 'caffeinate-mute.json'); }
/** Held (pid + time) by the process running an update cycle, so the watcher, the dashboard and a manual `sb update` never overlap. */
export function updateRunFile(): string { return join(stateDir(), 'update.run'); }

export function configDir(): string {
  return process.env.SWITCHBOARD_CONFIG_DIR || join(home(), '.config', 'switchboard');
}
export function configFile(): string { return join(configDir(), 'config.json'); }

/** Absolute path of bin/sb.ts, used to build commands that re-invoke ourselves (hooks, click actions). */
export function sbScriptPath(): string {
  return fileURLToPath(new URL('../bin/sb.ts', import.meta.url));
}

/** Bundled images (assets/icons/*.png): the installed copy carries them too (sb self-update copies everything but RSYNC_EXCLUDES). */
export function assetsDir(): string {
  return fileURLToPath(new URL('../assets', import.meta.url));
}

/** Claude Code's own directory (~/.claude). */
export function claudeDir(): string {
  return process.env.SWITCHBOARD_CLAUDE_DIR || join(home(), '.claude');
}
export function claudeSessionsDir(): string { return join(claudeDir(), 'sessions'); }
export function defaultSettingsPath(): string { return join(claudeDir(), 'settings.json'); }

/** Claude Code names a project folder after the cwd with every non-alphanumeric character replaced by "-". */
export function transcriptPathGuess(cwd: string, sessionId: string): string {
  return join(claudeDir(), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
}
