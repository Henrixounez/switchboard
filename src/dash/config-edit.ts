import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_CAFFEINATE, DEFAULT_CONFIG, DEFAULT_GITLAB, DEFAULT_PHASES, DEFAULT_SLACK, DEFAULT_TRAIN_HEALTH, DEFAULT_UPDATE } from '../config.ts';
import { configFile, home } from '../paths.ts';
import { DASH_DEFAULTS } from './settings.ts';

/**
 * The dashboard's settings screen: a curated set of config.json keys, how each one cycles or is typed, and the one place that
 * writes the user's config file. The file is the user's: only the edited key changes, an unreadable file is never overwritten.
 */

export interface SettingDef {
  /** The dotted path in config.json, also the setting's identity. */
  id: string;
  path: string[];
  kind: 'bool' | 'enum' | 'int' | 'number';
  /** enum: the values enter cycles through, in order. */
  options?: unknown[];
  min?: number;
  max?: number;
  def: unknown;
  /** One line, shown beside the value. */
  desc: string;
  /** Extra sentence for the detail line under the list. */
  note?: string;
  /** Setting it to this value first asks y/N (it enables something with side effects). */
  confirmOn?: unknown;
  confirm?: string;
  /** The screen's heading above this setting (first of a run): "Projects" for the per-project pins. */
  section?: string;
  /** Shown instead of the id (a project pin's id is "pin:<path>", its label the project path). */
  label?: string;
}

const def = (id: string, kind: SettingDef['kind'], defv: unknown, desc: string, more: Partial<SettingDef> = {}): SettingDef => ({ id, path: id.split('.'), kind, def: defv, desc, ...more });

/** The curated keys, in the order the screen lists them. Defaults come from the modules that own them. */
export const SETTINGS: SettingDef[] = [
  def('autoName', 'enum', DEFAULT_CONFIG.autoName, 'name an unnamed session after its worktree or branch', { options: [true, false, 'haiku'], note: 'haiku = branch name, then one Haiku call per new session (costs a model call)' }),
  def('autoNameHaiku', 'bool', DEFAULT_CONFIG.autoNameHaiku, 'name a session still unnamed (on master) with Haiku after its 2nd prompt', { note: 'one Haiku call per such session; never over a name you chose' }),
  def('dashboard.grouping', 'enum', DASH_DEFAULTS.grouping, 'how the Agents list is grouped', { options: ['state', 'project'] }),
  def('dashboard.tabTint', 'bool', DASH_DEFAULTS.tabTint, 'tint each Terminal tab background by state'),
  def('dashboard.refreshMs', 'int', DASH_DEFAULTS.refreshMs, 'dashboard refresh interval, in milliseconds', { min: 250, max: 60_000 }),
  def('dashboard.contextWarnTokens', 'int', DASH_DEFAULTS.contextWarnTokens, 'context size where a row turns orange (time to compact)', { min: 1000, max: 10_000_000 }),
  def('dashboard.contextRedTokens', 'int', DASH_DEFAULTS.contextRedTokens, 'context size where a row turns red', { min: 1000, max: 10_000_000 }),
  def('dashboard.coldCacheMinutes', 'number', DASH_DEFAULTS.coldCacheMinutes, 'idle minutes after which the prompt cache counts as cold', { min: 0.5, max: 1440, note: 'only used when the real cache lifetime is unknown (dashboard.coldCacheUseTtl)' }),
  def('dashboard.look', 'enum', DASH_DEFAULTS.look, 'the interface: classic, or patchbay (the new one)', { options: ['classic', 'patchbay'] }),
  def('dashboard.seeThrough', 'bool', DASH_DEFAULTS.seeThrough, 'patchbay: do not paint its background, so the Terminal profile shows (its colour and opacity)', { note: 'raised panels stay solid; for the dark green, give the profile the background colour #10211D' }),
  def('dashboard.landingTab', 'enum', DASH_DEFAULTS.landingTab, 'the tab the dashboard opens on', { options: ['agents', 'board', 'gitlab', 'day', 'insights'] }),
  def('dashboard.shippingState', 'bool', DASH_DEFAULTS.shippingState, 'a ⇡ SHIPPING group for done sessions whose MR is still in CI, review, on the train or on master', { note: 'also recorded to ships.jsonl for the Day timeline (▞) and the recap; off = such sessions stay under DONE' }),
  def('dashboard.actionsPanel', 'bool', DASH_DEFAULTS.actionsPanel, 'the ACTIONS panel under the list: every action for the selection, clickable'),
  def('dashboard.celebrate', 'bool', DASH_DEFAULTS.celebrate, 'confetti when a merge request merges (or a release reaches production), a train crossing the screen when a car joins the merge train'),
  def('phases.enabled', 'bool', DEFAULT_PHASES.enabled, 'lifecycle phase emoji in session names and tab titles'),
  def('phases.parkedHours', 'number', DEFAULT_PHASES.parkedHours, 'hours without activity before an idle session shows as parked', { min: 0.5, max: 8760 }),
  def('gitlab.todos', 'enum', DEFAULT_GITLAB.todos, 'which GitLab todos the tab and the alerts show', { options: ['own', 'all', 'off'], note: 'own = only those on your own merge requests; review requests always show' }),
  def('gitlab.snoozeMinutes', 'int', DEFAULT_GITLAB.snoozeMinutes, 'how long z snoozes a merge request\'s alerts, in minutes', { min: 1, max: 10_080 }),
  def('gitlab.writeActions', 'bool', DEFAULT_GITLAB.writeActions, 'allow writes to GitLab (draft, reviewer, label, resolve)', {
    confirmOn: true,
    confirm: 'turn ON gitlab.writeActions? the dashboard may then change merge requests on GitLab (draft, reviewer, label, resolve)',
  }),
  def('gitlab.train.slowFactor', 'number', DEFAULT_TRAIN_HEALTH.slowFactor, 'a merge-train car running this many times the median car time is flagged slow', { min: 1.1, max: 20, note: 'needs 5 merged cars read; the car\'s card, the track and the TRAINS line say "slow: 31m vs ~14m", the inbox gets one line per car (notifications.sounds.trainSlow: silent unless you name a sound)' }),
  def('gitlab.train.jamCount', 'int', DEFAULT_TRAIN_HEALTH.jamCount, 'the same job dropping this many cars in a row (or this many + 1 of the last 5 drops) is a train JAM', { min: 2, max: 10, note: 'a red JAM line in the train detail and the TRAINS list, one notification per jam (pipelineFailed sound), o opens the last failing job; a car merging clears it' }),
  def('update.mode', 'enum', DEFAULT_UPDATE.mode, 'look for new switchboard commits on origin/main: notify (header ⬆ + inbox), auto (apply when safe) or off', {
    options: ['notify', 'auto', 'off'], section: 'Updates',
    note: 'auto = git pull --ff-only in the checkout, the test suite, then the copy to the installed copy; only on main with a clean tree and no local commits (else it falls back to notify, saying why). U in the dashboard, sb update by hand',
    confirmOn: 'auto',
    confirm: 'turn ON update.mode auto? switchboard may then pull origin/main into its checkout and copy it to the installed copy by itself (only when the tree is clean and on main; the tests too when update.runTests is on)',
  }),
  def('update.everyHours', 'number', DEFAULT_UPDATE.everyHours, 'check for an update at most this often, in hours', { min: 0.5, max: 720, note: 'the watcher and an open dashboard look; a failed check retries after an hour at most' }),
  def('update.runTests', 'bool', DEFAULT_UPDATE.runTests, 'run the whole test suite before an update is copied to the installed copy', { note: 'off: an update is a pull and a copy (about 3 s); on: 10 to 25 s more, and a red suite leaves the installed copy as it was' }),
  def('caffeinate.whileWorking', 'bool', DEFAULT_CAFFEINATE.whileWorking, 'keep the Mac awake by itself while a session works', { section: 'Keep awake', note: 'the watcher runs caffeinate -ims while any session works and lets go 2 minutes after the last one stops (a run you started with K is never touched; stopping the automatic one pauses it for an hour). K in the dashboard, sb caffeinate' }),
  def('caffeinate.display', 'bool', DEFAULT_CAFFEINATE.display, 'the automatic keep-awake keeps the screen on too (-dims)'),
  def('slack.enabled', 'bool', DEFAULT_SLACK.enabled, 'let sb status, the dashboard\'s Y page and quiet mode write to your Slack (status, do-not-disturb)', {
    section: 'Slack',
    confirmOn: true,
    confirm: 'turn ON slack.enabled? switchboard may then change your Slack status and snooze your Slack notifications (needs the token from sb slack setup)',
  }),
  def('slack.dnd', 'bool', DEFAULT_SLACK.dnd, 'quiet mode also snoozes your Slack notifications (and ends that snooze when it goes off)'),
  def('slack.language', 'enum', DEFAULT_SLACK.language, 'language of the Slack status suggestions: en or fr', { options: ['en', 'fr'], note: 'sb status --lang overrides it for one call; L on the dashboard\'s Y page switches it; fresh batches from Haiku follow it too' }),
  def('slack.dndMinutes', 'int', DEFAULT_SLACK.dndMinutes, 'how long the Slack snooze that goes with quiet mode lasts, in minutes', { min: 1, max: 1440 }),
  def('channel.enabled', 'bool', true, 'start claude with the switchboard channel (allow / deny and briefs from the dashboard)', { section: 'Channel', note: 'off while an admin has not enabled channels: claude starts as plain claude (sessions already running keep theirs). Same as sb channel off / on' }),
  def('notifications.backend', 'enum', DEFAULT_CONFIG.notifications.backend, 'what posts the banners', { options: ['auto', 'alerter', 'terminal-notifier', 'osascript'], section: 'Notifications', note: 'auto = alerter (action buttons: brew install vjeantet/tap/alerter) when installed, else terminal-notifier, else osascript' }),
  def('notifications.volume', 'number', DEFAULT_CONFIG.notifications.volume, 'sound volume, 0 (silent) to 1', { min: 0, max: 1, note: 'sound names: notifications.sounds in config.json (system sounds or ~/Library/Sounds)' }),
  def('notifications.speak', 'bool', DEFAULT_CONFIG.notifications.speak, 'say "<session> needs you" out loud (needs-you and escalations)'),
  def('notifications.burstSeconds', 'int', DEFAULT_CONFIG.notifications.burstSeconds, 'session alerts this close together fold into one summary banner (0 = off)', { min: 0, max: 120 }),
  def('notifications.escalate', 'bool', DEFAULT_CONFIG.notifications.escalate, 'post an unanswered needs-you again, louder', { note: 'at notifications.escalateMinutes (default 3 and 10), then never again' }),
  def('notifications.smartQuiet', 'bool', DEFAULT_CONFIG.notifications.smartQuiet, 'quiet while macOS Focus is on or the screen is shared (needs-you still pass)', { note: 'sb doctor says whether the Focus state can be read' }),
  def('notifications.icons', 'bool', DEFAULT_CONFIG.notifications.icons, 'a picture per kind of banner, and the Switchboard sender icon', { note: 'the sender icon needs "sb notifier install" once; off = plain terminal-notifier look' }),
  def('notifications.bell', 'bool', DEFAULT_CONFIG.notifications.bell, 'sb dash rings the bell on a needs-you (the Dock icon bounces)'),
  def('notifications.toastSeconds', 'int', DEFAULT_CONFIG.notifications.toastSeconds, 'seconds the notification line stays on top of sb dash (0 = none)', { min: 0, max: 60 }),
  def('notifications.reviewNudgeHours', 'int', DEFAULT_CONFIG.notifications.reviewNudgeHours, 'nudge once a day about an MR waiting this long for your review (0 = off)', { min: 0, max: 720 }),
  def('notifications.reviewNudgeWorkingHours', 'bool', DEFAULT_CONFIG.notifications.reviewNudgeWorkingHours, 'weekends do not count toward the review wait'),
];

export const findSetting = (id: string, defs: readonly SettingDef[] = SETTINGS): SettingDef | undefined => defs.find((d) => d.id === id);

/** A GitLab project with a local checkout: its config key (the main checkout, "~" kept) and its path on GitLab. */
export interface KnownProject { key: string; projectPath: string }

/** The setting id of a project's pin: case-insensitive, like GitLab paths. */
export const pinId = (projectPath: string): string => 'pin:' + projectPath.toLowerCase();

/** One bool per known project, writing projects[<checkout>].gitlab.pinned (false removes the key, and a block left empty). */
export function projectPinDefs(known: readonly KnownProject[]): SettingDef[] {
  return known.map((p, i) => ({
    id: pinId(p.projectPath), path: ['projects', p.key, 'gitlab', 'pinned'], kind: 'bool', def: false, label: p.projectPath,
    desc: 'pinned: listed in the GitLab tab with 0 open MRs, its default branch read first',
    note: 'projects["' + p.key + '"].gitlab.pinned · P on the project\'s lines in the GitLab tab toggles it too',
    ...(i === 0 ? { section: 'Projects' } : {}),
  }));
}

/** The settings screen's list: the curated keys, then one pin per known project. */
export function settingDefs(known: readonly KnownProject[] = []): SettingDef[] {
  return [...SETTINGS, ...projectPinDefs(known)];
}

export function getAt(obj: unknown, path: readonly string[]): unknown {
  let cur = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** Is `v` a value the setting accepts? */
export function isValid(d: SettingDef, v: unknown): boolean {
  switch (d.kind) {
    case 'bool': return typeof v === 'boolean';
    case 'enum': return (d.options ?? []).includes(v);
    case 'int': return typeof v === 'number' && Number.isInteger(v) && inRange(d, v);
    case 'number': return typeof v === 'number' && Number.isFinite(v) && inRange(d, v);
  }
}

const inRange = (d: SettingDef, n: number): boolean => (d.min === undefined || n >= d.min) && (d.max === undefined || n <= d.max);

/** The value in effect for each curated key: the config's, else the default (a value of the wrong type or range counts as unset, as the readers treat it). */
export function settingValues(cfg: unknown, defs: readonly SettingDef[] = SETTINGS): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    const v = getAt(cfg, d.path);
    out[d.id] = isValid(d, v) ? v : d.def;
  }
  return out;
}

export const fmtSetting = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** What enter / space does to a bool or an enum: the next value (a number is typed, not cycled). */
export function nextValue(d: SettingDef, cur: unknown): unknown {
  if (d.kind === 'bool') return cur !== true;
  const o = d.options ?? [];
  if (o.length === 0) return cur;
  const i = o.indexOf(cur);
  return o[(i + 1) % o.length];
}

/** The prompt's text to a value, or why it is refused. */
export function parseSetting(d: SettingDef, text: string): { ok: true; value: number } | { ok: false; error: string } {
  const t = text.trim();
  if (d.kind !== 'int' && d.kind !== 'number') return { ok: false, error: d.id + ' is not typed' };
  if (!/^-?\d+(\.\d+)?$/.test(t)) return { ok: false, error: 'not a number' };
  const n = Number(t);
  if (d.kind === 'int' && !Number.isInteger(n)) return { ok: false, error: 'a whole number, please' };
  if (!inRange(d, n)) return { ok: false, error: 'between ' + d.min + ' and ' + d.max };
  return { ok: true, value: n };
}

/** Pass as the value to remove the key (back to the default). */
export const REMOVE: unique symbol = Symbol('remove');

export type EditResult = { ok: true; text: string; changed: boolean } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Pure: the config file's text with one key set (or removed with REMOVE). Everything else stays: every other key and its order,
 * the indentation (2 spaces unless the file uses another), the trailing newline. `text` null = no file yet. Text that is not a JSON
 * object is refused, never rewritten; so is a path that runs through something that is not an object. Removing a key also drops
 * the parent objects that removal left empty.
 */
export function editConfigText(text: string | null, path: readonly string[], value: unknown | typeof REMOVE): EditResult {
  let root: Record<string, unknown> = {};
  if (text !== null && text.trim() !== '') {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: 'config.json is not valid JSON (' + (e as Error).message.slice(0, 80) + '): fix it by hand, nothing was written' }; }
    if (!isObj(parsed)) return { ok: false, error: 'config.json is not a JSON object: fix it by hand, nothing was written' };
    root = parsed;
  }
  const before = JSON.stringify(root);
  const chain: Array<Record<string, unknown>> = [root];
  for (const k of path.slice(0, -1)) {
    const cur = chain[chain.length - 1];
    if (cur[k] === undefined) {
      if (value === REMOVE) return { ok: true, text: text ?? '', changed: false };
      cur[k] = {};
    } else if (!isObj(cur[k])) return { ok: false, error: path.slice(0, chain.length).join('.') + ' in config.json is not an object: fix it by hand, nothing was written' };
    chain.push(cur[k] as Record<string, unknown>);
  }
  const leaf = path[path.length - 1];
  if (value === REMOVE) {
    if (!(leaf in chain[chain.length - 1])) return { ok: true, text: text ?? '', changed: false };
    delete chain[chain.length - 1][leaf];
    for (let i = chain.length - 1; i > 0 && Object.keys(chain[i]).length === 0; i--) delete chain[i - 1][path[i - 1]];
  } else chain[chain.length - 1][leaf] = value;
  if (JSON.stringify(root) === before) return { ok: true, text: text ?? '', changed: false };
  const indent = text && /^[ \t]+(?=")/m.exec(text)?.[0] || '  ';
  return { ok: true, text: JSON.stringify(root, null, indent) + (text === null || text === '' || text.endsWith('\n') ? '\n' : ''), changed: true };
}

/** The config file's path with the home directory as "~". */
export function configPathLabel(file = configFile()): string {
  const h = home();
  return file.startsWith(h + '/') ? '~' + file.slice(h.length) : file;
}

/**
 * Set (or REMOVE) one key of the user's config file: read, edit as text, write a temp file beside it and rename it over, so a
 * reader never sees half a file. A missing file is created; an unreadable one is refused. `changed` false = nothing to write.
 */
export function writeConfigValue(path: readonly string[], value: unknown | typeof REMOVE, file: string = configFile()): { ok: true; changed: boolean } | { ok: false; error: string } {
  let target = file;
  try { target = realpathSync(file); } catch { /* no file yet (or a dangling link): write where it points */ }
  let text: string | null = null;
  try { text = readFileSync(target, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, error: 'could not read config.json: ' + (e as Error).message.slice(0, 80) };
  }
  const r = editConfigText(text, path, value);
  if (!r.ok || !r.changed) return r.ok ? { ok: true, changed: false } : r;
  const tmp = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, r.text);
    if (existsSync(target)) chmodSync(tmp, statSync(target).mode & 0o777);
    renameSync(tmp, target);
    return { ok: true, changed: true };
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never written */ }
    return { ok: false, error: 'could not write config.json: ' + (e as Error).message.slice(0, 80) };
  }
}
