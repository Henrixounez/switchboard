/** sb status ...: your Slack status from the terminal; sb slack setup: how to get a token. */
import { loadConfig, slackConfig, type Config } from '../config.ts';
import { parseDuration } from '../caffeinate/state.ts';
import { SlackClient, errorText } from './api.ts';
import { clearStatus, clientOrError, endsAt, hhmm, setStatus, SLACK_OFF, type SlackDeps } from './actions.ts';
import { STATUS_MAX, dayKey, glyphFor, isLanguage, packIds, packLabel, parseEmoji, suggest, type Language, type StatusItem } from './packs.ts';
import { currentStatus, freshItems, readSlackState, rollFor, updateSlackState } from './state.ts';
import { FRESH_COUNT, generateFresh } from './fresh.ts';
import type { RunClaude } from '../summary.ts';
import { KEYCHAIN_COMMAND, readToken } from './token.ts';

export const STATUS_HELP = `  sb status [--pack mix|startup|focus|meeting|food|away|ship|monday|friday|xmas] [--lang en|fr]   today's Slack status suggestions, numbered (offline); --lang picks English or French for this call (slack.language is the default)
  sb status <n> [--for 90m | --until 17:30 | --forever] [--pack P]   set suggestion n (default end: its own, else 19:00)
  sb status set "text" [--emoji :rocket:] [--for 2h]   your own words (100 characters at most)
  sb status random [--pack P] | more | clear   a surprise, other suggestions, or no status; --dry-run shows without writing
  sb status fresh [--pack P] [--n 12]   ask Haiku for new lines in that pack's voice (one model call; they land in the "fresh" pack: sb status --pack fresh)
  sb slack setup   the app manifest, where to store the token, and a connection check (needs slack.enabled in config.json to set anything)`;

export const MANIFEST = `display_information:
  name: switchboard
  description: Sets my own Slack status and DND from my terminal
oauth_config:
  scopes:
    user:
      - users.profile:write
      - users.profile:read
      - dnd:write
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false`;

export interface StatusIo {
  log: (s: string) => void;
  err: (s: string) => void;
  now: () => number;
  cfg: Config;
  deps: SlackDeps;
  /** The model call behind `fresh`; absent = the real Haiku (never under test). */
  run?: RunClaude;
}

function flagValue(args: string[], name: string): string | null | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? null : v;
}

/** Pure: the arguments with the flags (and their values) taken out. */
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (['--pack', '--for', '--until', '--emoji', '--lang'].includes(args[i])) { i++; continue; }
    if (args[i].startsWith('--')) continue;
    out.push(args[i]);
  }
  return out;
}

/** Pure: "17:30" as the next such time today (ms), null when it is not a time or has passed. */
export function untilToday(s: string, now: number): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d.getTime() > now ? d.getTime() : null;
}

/** The end the flags ask for: ms, null = never, undefined = nothing asked (the item decides), 'bad' = a flag that does not parse. */
function endFromFlags(args: string[], item: StatusItem | null, now: number, err: (s: string) => void): number | null | 'bad' {
  if (args.includes('--forever')) return null;
  const f = flagValue(args, '--for');
  if (f !== undefined) {
    const secs = f === null ? undefined : parseDuration(f);
    if (secs === undefined) { err('--for takes a duration with a unit: 30m, 2h, 1h30m (or --forever)'); return 'bad'; }
    return secs === null ? null : now + secs * 1000;
  }
  const u = flagValue(args, '--until');
  if (u !== undefined) {
    const t = u === null ? null : untilToday(u, now);
    if (t === null) { err('--until takes a time still to come today, like 17:30'); return 'bad'; }
    return t;
  }
  return endsAt('auto', item?.minutes, now);
}

function line(i: number, it: StatusItem): string {
  return String(i + 1).padStart(2) + '  ' + it.glyph + ' ' + it.text + (it.minutes ? '  (' + (it.minutes >= 60 ? it.minutes / 60 + 'h' : it.minutes + 'm') + ')' : '');
}

function show(io: StatusIo, pack: string, lang: Language): void {
  const now = io.now();
  const st = readSlackState();
  const cur = currentStatus(st, now);
  io.log('status: ' + (cur ? glyphFor(cur.code) + ' ' + cur.text + (cur.until ? ' (until ' + hhmm(cur.until) + ')' : '') : 'none set from here'));
  const list = suggest(pack, now, rollFor(st, dayKey(now)), freshItems(st, lang), lang);
  list.forEach((it, i) => io.log(line(i, it)));
  if (!list.length) io.log(pack === 'fresh' ? 'no fresh lines yet: sb status fresh asks Haiku for a batch (one model call)' : 'nothing in that pack');
  io.log('packs: ' + packIds(now).map((p) => (p === pack ? '[' + packLabel(p) + ']' : packLabel(p))).join(' ') + '   sb status <n> to set, more for others   language: ' + lang + ' (--lang en|fr)');
  if (!slackConfig(io.cfg).enabled) io.log('(Slack is off: set "slack": { "enabled": true } in config.json to set these)');
}

export async function runStatus(args: string[], io: StatusIo): Promise<number> {
  const now = io.now();
  const packArg = flagValue(args, '--pack');
  const pack = packArg ?? 'mix';
  if (packArg === null || (packArg && !packIds(now).includes(packArg))) { io.err('unknown pack "' + (packArg ?? '') + '": ' + packIds(now).join(', ')); return 2; }
  const langArg = flagValue(args, '--lang');
  if (langArg === null || (langArg !== undefined && !isLanguage(langArg))) { io.err('--lang takes en or fr'); return 2; }
  const lang: Language = langArg ?? slackConfig(io.cfg).language;
  const dry = args.includes('--dry-run');
  const [sub, ...rest] = positional(args);
  const apply = async (item: { text: string; code: string }, until: number | null): Promise<number> => {
    if (dry) { io.log('would set ' + glyphFor(item.code) + ' ' + item.text + (until === null ? '' : ' (until ' + hhmm(until) + ')')); return 0; }
    const r = await setStatus(io.cfg, item, until, io.deps);
    (r.ok ? io.log : io.err)(r.message);
    return r.ok ? 0 : 1;
  };

  if (sub === undefined) { show(io, pack, lang); return 0; }

  if (/^\d+$/.test(sub)) {
    const st0 = readSlackState();
    const list = suggest(pack, now, rollFor(st0, dayKey(now)), freshItems(st0, lang), lang);
    const item = list[Number(sub) - 1];
    if (!item) { io.err('no suggestion ' + sub + ' (1 to ' + list.length + ')'); return 2; }
    const until = endFromFlags(args, item, now, io.err);
    return until === 'bad' ? 2 : apply(item, until);
  }

  switch (sub) {
    case 'more': {
      const day = dayKey(now);
      updateSlackState((s) => ({ ...s, rollDay: day, roll: rollFor(s, day) + 1 }));
      show(io, pack, lang);
      return 0;
    }
    case 'fresh': {
      const nArg = flagValue(args, '--n');
      const n = nArg === undefined ? FRESH_COUNT : Number(nArg);
      if (!Number.isFinite(n) || n < 1) { io.err('--n takes a count, like 12'); return 2; }
      const r = await generateFresh(pack, { n, run: io.run, now: io.now, lang });
      if (!r.ok) { io.err(r.message); return 1; }
      io.log(r.message);
      for (const it of r.items) io.log('  ' + it.glyph + ' ' + it.text);
      io.log('sb status --pack fresh lists them numbered, sb status <n> --pack fresh sets one');
      return 0;
    }
    case 'random': {
      const st1 = readSlackState();
      const list = suggest(pack, now, Math.floor(Math.random() * 1e6), freshItems(st1, lang), lang);
      if (!list.length) { io.err('nothing to pick from in that pack: sb status fresh asks Haiku for lines'); return 1; }
      const item = list[Math.floor(Math.random() * list.length)];
      const until = endFromFlags(args, item, now, io.err);
      return until === 'bad' ? 2 : apply(item, until);
    }
    case 'clear': {
      if (dry) { io.log('would clear the status'); return 0; }
      const r = await clearStatus(io.cfg, io.deps);
      (r.ok ? io.log : io.err)(r.message);
      return r.ok ? 0 : 1;
    }
    case 'set': {
      const text = rest.join(' ').trim();
      if (!text) { io.err('usage: sb status set "text" [--emoji :rocket:] [--for 2h]'); return 2; }
      if (text.length > STATUS_MAX) { io.err('Slack keeps 100 characters at most: that is ' + text.length); return 2; }
      const e = flagValue(args, '--emoji');
      const code = e === undefined ? 'speech_balloon' : e === null ? null : parseEmoji(e);
      if (!code) { io.err('--emoji takes a Slack shortcode like :rocket: (or one of the emoji of the suggestions)'); return 2; }
      const until = endFromFlags(args, null, now, io.err);
      return until === 'bad' ? 2 : apply({ text, code }, until);
    }
    default:
      io.err('usage: sb status [n | set "text" | random | more | fresh | clear] [--pack P] [--for 2h] [--dry-run]');
      return 2;
  }
}

/** sb slack setup: the manifest, the Keychain command, and a check of what is stored. */
export async function runSlack(args: string[], io: { log: (s: string) => void; err: (s: string) => void; client?: SlackClient | null; cfg: Config }): Promise<number> {
  if (args[0] !== 'setup') { io.err('usage: sb slack setup'); return 2; }
  const t = io.client ? { token: 'injected' } : readToken();
  if ('token' in t) {
    const c = clientOrError({ client: io.client ?? null });
    if ('error' in c) { io.err(c.error); return 1; }
    const who = await c.client.whoAmI();
    if (!who.ok) { io.err(errorText(who)); return 1; }
    io.log('connected as ' + who.data.user + ' in ' + who.data.team);
    const prof = await c.client.getProfile();
    io.log(prof.ok ? 'can read your status: yes' : 'can read your status: no (' + errorText(prof) + ')');
    io.log('slack.enabled in config.json: ' + (slackConfig(io.cfg).enabled ? 'on' : 'off (set "slack": { "enabled": true } to let sb status write)'));
    return prof.ok ? 0 : 1;
  }
  io.log('Slack is not connected yet (' + t.error + '). Each person makes their own app and token (a token acts as the person it belongs to):');
  io.log('');
  io.log('1. At api.slack.com/apps: Create New App, From manifest, pick the workspace and paste:');
  io.log('');
  io.log(MANIFEST.split('\n').map((l) => '     ' + l).join('\n'));
  io.log('');
  io.log('2. Install to Workspace (an admin may have to approve it), then OAuth & Permissions, copy the User OAuth Token (xoxp-...).');
  io.log('3. Store it, typing the token at the prompt (it never lands in the shell history):');
  io.log('');
  io.log('     ' + KEYCHAIN_COMMAND);
  io.log('');
  io.log('4. Set "slack": { "enabled": true } in config.json, then run sb slack setup again to check it.');
  io.log('');
  io.log('Or do steps 3 and 4 inside sb dash: Y opens the status page, p pastes the token (checked, then kept in the Keychain), E turns Slack on, v checks the connection.');
  return 0;
}

export async function statusMain(args: string[]): Promise<number> {
  return runStatus(args, { log: console.log, err: console.error, now: Date.now, cfg: loadConfig(), deps: {} });
}
export async function slackMain(args: string[]): Promise<number> {
  return runSlack(args, { log: console.log, err: console.error, cfg: loadConfig() });
}
