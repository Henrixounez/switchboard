import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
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
export const FISH_ALIAS = "alias claude 'claude " + DEV_FLAG + "'";
export const FISH_MARKER = '# switchboard channel (sb channel install)';

export function fishConfigPath(): string {
  return process.env.SWITCHBOARD_FISH_CONFIG || join(home(), '.config', 'fish', 'config.fish');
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
  log('fish alias (' + fish + '):');
  log('  ' + FISH_ALIAS);
  if (!existsSync(script)) log('note: ' + script + ' does not exist yet: run "sb self-update" first, the channel runs the installed copy');
  if (!args.includes('--apply')) {
    log('nothing was written. --apply registers the server and adds the alias.');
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
  if (text.split('\n').some((l) => l.trim() === FISH_ALIAS)) log('the alias is already in ' + fish);
  else {
    mkdirSync(dirname(fish), { recursive: true });
    appendFileSync(fish, (text && !text.endsWith('\n') ? '\n' : '') + FISH_MARKER + '\n' + FISH_ALIAS + '\n');
    log('added the alias to ' + fish + ' (open a new terminal, or: source ' + fish + ')');
  }
  return code;
}
