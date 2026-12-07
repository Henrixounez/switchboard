import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { home } from '../paths.ts';
import { appDir } from '../install/app.ts';
import { CHANNEL_NAME } from './server.ts';

/** The user-scope MCP server entry: the INSTALLED copy (what the hooks run too), with an absolute node path. */
export function mcpEntry(node: string = process.execPath, script: string = join(appDir(), 'bin', 'sb.ts')): { type: 'stdio'; command: string; args: string[] } {
  return { type: 'stdio', command: node, args: [script, 'channel'] };
}

/** The flag that loads a custom channel during the research preview (it is not on the approved allowlist). */
export const DEV_FLAG = '--dangerously-load-development-channels server:' + CHANNEL_NAME;
/** The first version of the install: an alias, which put the flag before every argument (so `claude update` failed: the flag takes a list). */
export const LEGACY_FISH_ALIAS = "alias claude 'claude " + DEV_FLAG + "'";
export const FISH_MARKER = '# switchboard channel (sb channel install)';
/** A function instead: `sb channel flag` decides, per call, whether the flag goes on the command line (and puts it last). */
export const FISH_FUNCTION = ['function claude', '    command claude $argv (command sb channel flag -- $argv 2>/dev/null)', 'end'];

/** The claude CLI's own subcommands: they never take the channel flag. */
const CLAUDE_SUBCOMMANDS = new Set(['agents', 'auth', 'config', 'doctor', 'install', 'mcp', 'migrate-installer', 'plugin', 'plugins', 'setup-token', 'update', 'upgrade']);

/**
 * The words to add after claude's own arguments to load the channel, or none: the channel is off (config `channel.enabled`, or
 * env SWITCHBOARD_CHANNEL=0/off/false for one call), the call is a subcommand (`claude update`), or it is not an interactive
 * session (-p, --version, --help: channels never load there). The flag goes last because it takes a list: in front, it swallows
 * the first argument (a subcommand, a prompt).
 */
export function channelFlagArgs(argv: string[], enabled: boolean, env: Record<string, string | undefined> = process.env): string[] {
  if (!enabled) return [];
  if (/^(0|off|false|no)$/i.test(env.SWITCHBOARD_CHANNEL ?? '')) return [];
  if (argv.length > 0 && CLAUDE_SUBCOMMANDS.has(argv[0])) return [];
  if (argv.some((a) => a === '-p' || a === '--print' || a === '-v' || a === '--version' || a === '-h' || a === '--help')) return [];
  return DEV_FLAG.split(' ');
}

export function fishConfigPath(): string {
  return process.env.SWITCHBOARD_FISH_CONFIG || join(home(), '.config', 'fish', 'config.fish');
}

/** sb channel flag -- <claude's arguments>: one word per line, empty when the channel must not load (the fish function runs it on every call). */
export function runChannelFlag(args: string[], out: (s: string) => void, enabled: boolean): number {
  const argv = args[0] === '--' ? args.slice(1) : args;
  for (const w of channelFlagArgs(argv, enabled)) out(w);
  return 0;
}

/** sb channel on|off|status: the config's channel.enabled (on = back to the default, the key removed). */
export async function runChannelSwitch(sub: 'on' | 'off' | 'status', log: (s: string) => void, err: (s: string) => void): Promise<number> {
  const { loadConfig } = await import('../config.ts');
  const { REMOVE, writeConfigValue } = await import('../dash/config-edit.ts');
  if (sub !== 'status') {
    const r = writeConfigValue(['channel', 'enabled'], sub === 'on' ? REMOVE : false);
    if (!r.ok) { err('could not write the config: ' + r.error); return 1; }
  }
  const on = sub === 'status' ? loadConfig().channel?.enabled !== false : sub === 'on';
  log(on ? 'channel on: claude starts with the switchboard channel (new sessions only)' : 'channel off: claude starts as plain claude (new sessions only; sb channel on to bring it back)');
  return 0;
}

export interface ChannelInstallDeps {
  /** `claude mcp add-json --scope user switchboard <json>`: Claude Code writes its own config (it rewrites ~/.claude.json while it runs). */
  addMcp: (json: string) => { code: number | null; out: string };
  fishConfig: () => string;
}

export const defaultChannelInstallDeps: ChannelInstallDeps = {
  addMcp(json) {
    if (process.env.NODE_TEST_CONTEXT) return { code: 1, out: 'refused under node --test' };
    const r = spawnSync('claude', ['mcp', 'add-json', '--scope', 'user', CHANNEL_NAME, json], { encoding: 'utf8', timeout: 30_000 });
    return { code: r.status, out: ((r.stdout ?? '') + (r.stderr ?? '')).trim() || (r.error ? String(r.error.message) : '') };
  },
  fishConfig: fishConfigPath,
};

/**
 * sb channel install [--apply]: print the MCP entry and the fish alias; --apply registers the entry through the claude CLI and
 * appends the alias to config.fish (once). Nothing is written without --apply.
 */
export function runChannelInstall(args: string[], log: (s: string) => void, err: (s: string) => void, deps: ChannelInstallDeps = defaultChannelInstallDeps): number {
  const entry = mcpEntry();
  const json = JSON.stringify(entry);
  const script = entry.args[0];
  const fish = deps.fishConfig();
  log('MCP server (user scope, in ~/.claude.json under mcpServers.' + CHANNEL_NAME + '):');
  log('  ' + JSON.stringify({ [CHANNEL_NAME]: entry }));
  log('  same as: claude mcp add-json --scope user ' + CHANNEL_NAME + " '" + json + "'");
  log('fish function (' + fish + '):');
  for (const l of FISH_FUNCTION) log('  ' + l);
  log('turn the channel off for a while: sb channel off (back on: sb channel on), or one call: SWITCHBOARD_CHANNEL=0 claude');
  if (!existsSync(script)) log('note: ' + script + ' does not exist yet: run "sb self-update" first, the channel runs the installed copy');
  if (!args.includes('--apply')) {
    log('nothing was written. --apply registers the server and adds the function.');
    return 0;
  }
  let code = 0;
  const r = deps.addMcp(json);
  if (r.code === 0) log('registered the MCP server ' + CHANNEL_NAME + (r.out ? ': ' + r.out : ''));
  else {
    err('could not register the MCP server (exit ' + r.code + '): ' + r.out + (/exists/i.test(r.out) ? ' (claude mcp remove --scope user ' + CHANNEL_NAME + ' first, to replace it)' : ''));
    code = 1;
  }
  let text = '';
  try { text = readFileSync(fish, 'utf8'); } catch { /* absent: created */ }
  const lines = text.split('\n');
  const hasFunction = lines.some((l) => l.trim() === FISH_FUNCTION[1].trim());
  const legacy = lines.some((l) => l.trim() === LEGACY_FISH_ALIAS);
  if (hasFunction && !legacy) log('the function is already in ' + fish);
  else {
    mkdirSync(dirname(fish), { recursive: true });
    // the old alias (and its marker line) goes: an alias and a function of the same name would fight
    const kept = lines.filter((l, n) => l.trim() !== LEGACY_FISH_ALIAS && !(l.trim() === FISH_MARKER && lines[n + 1]?.trim() === LEGACY_FISH_ALIAS));
    const base = kept.join('\n');
    writeFileSync(fish, base + (base && !base.endsWith('\n') ? '\n' : '') + (hasFunction ? '' : FISH_MARKER + '\n' + FISH_FUNCTION.join('\n') + '\n'));
    log((legacy ? 'replaced the old alias in ' : 'added the function to ') + fish + ' (open a new terminal, or: source ' + fish + ')');
  }
  return code;
}
