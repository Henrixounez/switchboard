import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { pidAlive } from '../proc.ts';
import { readJson } from '../state/store.ts';
import type { Session } from '../state/model.ts';

/**
 * Shared facts of the switchboard channel (sb channel): one MCP server per Claude Code session that was started with
 * --dangerously-load-development-channels server:switchboard. Each server writes <pid>.json (who it serves, the permission
 * request waiting, if any) and listens on <pid>.sock for the dashboard. Both live in a 0700 directory and go when it exits.
 */

/** notifications/claude/channel/permission_request params, as documented (channels reference, "Permission request fields"). */
export interface PermissionRequest {
  /** Five lowercase letters a-z without l. */
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}

export interface ChannelPending extends PermissionRequest {
  /** Epoch ms the server received it. */
  at: number;
}

export type Behavior = 'allow' | 'deny';

export interface ChannelInfo {
  v: 1;
  /** The channel server's own pid: the file and the socket are named after it. */
  serverPid: number;
  /** The claude process that spawned the server (its ancestor with a ~/.claude/sessions/<pid>.json), null until found. */
  claudePid: number | null;
  /** The session id Claude Code wrote for claudePid (it changes on /clear), null until known. */
  sessionId: string | null;
  sock: string;
  startedAt: number;
  /** The MCP handshake finished: Claude Code talks to this server. */
  connected: boolean;
  /**
   * Epoch ms Claude Code first delivered something over this channel (a permission_request): the proof it really delivers. The
   * handshake alone proves nothing: an org that blocks channels (channelsEnabled off) still starts the server and finishes it,
   * and then no prompt and no message ever arrives. Absent (older servers) or null until then.
   */
  provenAt?: number | null;
  /** The permission prompt waiting for an answer, as relayed by Claude Code. */
  pending: ChannelPending | null;
  /** How the last request ended: a verdict sent from here, or 'local' (the session stopped waiting: answered in the terminal). */
  last?: { request_id: string; behavior: Behavior | 'local'; at: number } | null;
}

/** Commands the dashboard sends on the socket, one JSON line each. */
export type ChannelCommand = { op: 'verdict'; request_id: string; behavior: Behavior } | { op: 'say'; text: string } | { op: 'status' };
export interface ChannelReply { ok: boolean; error?: string; pending?: ChannelPending | null }

export function channelDir(): string {
  return process.env.SWITCHBOARD_CHANNEL_DIR || join(stateDir(), 'channels');
}
export function channelFile(pid: number): string { return join(channelDir(), pid + '.json'); }
export function channelSock(pid: number): string { return join(channelDir(), pid + '.sock'); }

export function ensureChannelDir(): string {
  const dir = channelDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Every channel whose server still runs. A file left by a server that died is skipped (the next server with that pid replaces it). */
export function readChannels(alive: (pid: number) => boolean = pidAlive): ChannelInfo[] {
  let files: string[] = [];
  try {
    files = readdirSync(channelDir());
  } catch {
    return [];
  }
  const out: ChannelInfo[] = [];
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    const c = readJson<ChannelInfo>(join(channelDir(), f));
    if (!c || c.v !== 1 || typeof c.serverPid !== 'number' || typeof c.sock !== 'string' || !alive(c.serverPid)) continue;
    out.push(c);
  }
  return out;
}

/** The channel is proven live: Claude Code delivered at least one request to it (a request waiting or answered counts, for servers older than provenAt). */
export function channelProven(ch: Pick<ChannelInfo, 'provenAt' | 'pending' | 'last'> | null | undefined): boolean {
  return !!ch && (ch.provenAt != null || ch.pending != null || ch.last != null);
}

/** The live channel of a session: matched by session id, else (before the server learnt it) by the claude pid. */
export function channelFor(s: Pick<Session, 'id' | 'pid'>, list: ChannelInfo[]): ChannelInfo | null {
  return list.find((c) => c.connected && c.sessionId === s.id) ?? list.find((c) => c.connected && !c.sessionId && s.pid != null && c.claudePid === s.pid) ?? null;
}