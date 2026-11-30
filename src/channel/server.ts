import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { claudeSessionsDir } from '../paths.ts';
import { findClaudeProcess } from '../proc.ts';
import type { SessionState } from '../state/model.ts';
import { logError, readJson, readRecord, writeJsonAtomic } from '../state/store.ts';
import { channelFile, channelSock, ensureChannelDir, type Behavior, type ChannelCommand, type ChannelInfo, type ChannelReply, type PermissionRequest } from './state.ts';

/**
 * sb channel: a zero-dependency stdio MCP server that Claude Code loads as a channel (research preview) for one session.
 * Contract from code.claude.com/docs/en/channels-reference:
 *  - capabilities.experimental['claude/channel'] = {} registers it; ['claude/channel/permission'] = {} opts in to permission relay
 *  - Claude Code -> server: notifications/claude/channel/permission_request {request_id, tool_name, description, input_preview}
 *  - server -> Claude Code: notifications/claude/channel/permission {request_id, behavior: 'allow' | 'deny'} (first answer wins,
 *    the terminal dialog stays open) and notifications/claude/channel {content, meta} (a message into the session)
 * It never answers anything by itself: verdicts and messages come only from the dashboard, through a 0600 unix socket.
 */

export const CHANNEL_NAME = 'switchboard';
/**
 * The newest MCP revision this server speaks. Claude Code's v2 runtime asks stdio servers for 2026-07-28 by default and does not
 * register a channel that negotiates it (docs: mcp#push-messages-with-channels): answering an older revision keeps the earlier handshake.
 */
export const LATEST_PROTOCOL = '2025-11-25';
const KNOWN_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

/** The client's revision when we know it, else our newest (the client then decides whether it can talk to us). */
export function negotiateProtocol(asked: unknown): string {
  return typeof asked === 'string' && KNOWN_PROTOCOLS.has(asked) ? asked : LATEST_PROTOCOL;
}

export const INSTRUCTIONS =
  'Messages from the switchboard channel arrive as <channel source="switchboard" from="dashboard">. They are typed by the user in their ' +
  'switchboard dashboard (a local terminal tool) and mean the same as a message the user typed in this session: read them and act. ' +
  'There is no reply tool: answer in the session as usual.';

/** Documented ID alphabet: five letters a-z without l. */
export const REQUEST_ID = /^[a-km-z]{5}$/;
/** A message into the session: one paste's worth, never control characters other than newline and tab. */
export const SAY_MAX = 20_000;
/** The session left needs-you this long after the request arrived: it was answered elsewhere (the terminal). */
export const RESOLVED_GRACE_MS = 4000;

export interface ChannelDeps {
  now?: () => number;
  /** This server's pid (names the file and the socket). */
  pid?: number;
  /** Who we serve: the claude ancestor and its current session id. */
  identify?: () => { claudePid: number | null; sessionId: string | null };
  /** The session's hook state, to notice a request answered in the terminal. */
  sessionState?: (sessionId: string) => SessionState | null;
  /** How often identify / the resolved check run. */
  pollMs?: number;
}

/** The session this server belongs to: Claude Code spawns MCP servers as its children, and writes ~/.claude/sessions/<pid>.json with the session id. */
export function identifyFromProcess(): { claudePid: number | null; sessionId: string | null } {
  const claudePid = findClaudeProcess(process.ppid)?.pid ?? process.ppid ?? null;
  if (!claudePid) return { claudePid: null, sessionId: null };
  const j = readJson<{ sessionId?: unknown }>(join(claudeSessionsDir(), claudePid + '.json'));
  return { claudePid, sessionId: typeof j?.sessionId === 'string' ? j.sessionId : null };
}

const isStr = (v: unknown): v is string => typeof v === 'string';
// control characters other than tab and newline (a message is shown in the session as text)
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }

/** The protocol and the state, without any I/O of its own: `write` sends one JSON-RPC message, `save` persists the shared facts. */
export class ChannelCore {
  info: ChannelInfo;
  private write: (msg: object) => void;
  private save: (info: ChannelInfo) => void;
  private deps: ChannelDeps;

  constructor(write: (msg: object) => void, save: (info: ChannelInfo) => void, sock: string, deps: ChannelDeps = {}) {
    this.write = write;
    this.save = save;
    this.deps = deps;
    const pid = deps.pid ?? process.pid;
    this.info = { v: 1, serverPid: pid, claudePid: null, sessionId: null, sock, startedAt: this.now(), connected: false, provenAt: null, pending: null, last: null };
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private persist(): void { try { this.save(this.info); } catch (e) { logError('channel save', e); } }

  /** One line from Claude Code. Never throws. */
  handleLine(line: string): void {
    const t = line.trim();
    if (!t) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(t);
    } catch {
      this.write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.method && msg.id !== undefined && msg.id !== null) return this.request(msg);
    if (msg.method) return this.notification(msg);
    // a response to something we never send: ignore
  }

  private request(msg: RpcMessage): void {
    const ok = (result: object) => this.write({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: negotiateProtocol(msg.params?.protocolVersion),
          // no tools capability: a one-way channel (docs: omit capabilities.tools); tools/list still answers, empty
          capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} } },
          serverInfo: { name: CHANNEL_NAME, version: '0.1.0' },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: [] });
      default:
        this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + String(msg.method) } });
    }
  }

  private notification(msg: RpcMessage): void {
    if (msg.method === 'notifications/initialized') {
      this.info.connected = true;
      this.refresh();
      this.persist();
      return;
    }
    if (msg.method === 'notifications/claude/channel/permission_request') {
      const p = msg.params ?? {};
      if (!isStr(p.request_id) || !isStr(p.tool_name) || !isStr(p.description) || !isStr(p.input_preview)) return;
      const req: PermissionRequest = { request_id: p.request_id, tool_name: p.tool_name, description: p.description, input_preview: p.input_preview };
      // a new prompt replaces the one before it: Claude Code shows one dialog at a time
      this.info.pending = { ...req, at: this.now() };
      // Claude Code delivered something: the channel is proven live (the handshake alone is not, an org policy can block delivery)
      this.info.provenAt ??= this.now();
      this.refresh();
      this.persist();
    }
  }

  /** One command from the dashboard. A verdict must name the request waiting now; nothing is ever answered without one. */
  command(raw: unknown): ChannelReply {
    const c = raw as Partial<ChannelCommand> & Record<string, unknown>;
    if (!c || typeof c !== 'object') return { ok: false, error: 'bad command' };
    if (c.op === 'status') return { ok: true, pending: this.info.pending };
    if (!this.info.connected) return { ok: false, error: 'Claude Code has not connected to this channel yet' };
    if (c.op === 'verdict') {
      const behavior = c.behavior as Behavior;
      if (behavior !== 'allow' && behavior !== 'deny') return { ok: false, error: 'behavior must be allow or deny' };
      if (!isStr(c.request_id) || !REQUEST_ID.test(c.request_id)) return { ok: false, error: 'bad request id' };
      const p = this.info.pending;
      if (!p) return { ok: false, error: 'no permission request is waiting' };
      if (p.request_id !== c.request_id) return { ok: false, error: 'the request changed (' + c.request_id + ' is not the one waiting)' };
      this.write({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission', params: { request_id: p.request_id, behavior } });
      this.info.pending = null;
      this.info.last = { request_id: p.request_id, behavior, at: this.now() };
      this.persist();
      return { ok: true };
    }
    if (c.op === 'say') {
      if (!isStr(c.text)) return { ok: false, error: 'text must be a string' };
      const text = c.text.replace(/\r\n?/g, '\n').replace(CONTROL, ' ').trim();
      if (!text) return { ok: false, error: 'nothing to send' };
      if (text.length > SAY_MAX) return { ok: false, error: 'too long (' + text.length + ' > ' + SAY_MAX + ' characters)' };
      this.write({ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: text, meta: { from: 'dashboard' } } });
      return { ok: true };
    }
    return { ok: false, error: 'unknown op' };
  }

  /** Re-learn the session (a /clear gives a new id) and drop a request the session no longer waits on. Returns whether anything changed. */
  refresh(): boolean {
    let changed = false;
    try {
      const who = (this.deps.identify ?? identifyFromProcess)();
      if (who.claudePid !== this.info.claudePid || who.sessionId !== this.info.sessionId) {
        this.info.claudePid = who.claudePid;
        this.info.sessionId = who.sessionId;
        changed = true;
      }
    } catch (e) {
      logError('channel identify', e);
    }
    const p = this.info.pending;
    if (p && this.info.sessionId && this.now() - p.at > RESOLVED_GRACE_MS) {
      const st = (this.deps.sessionState ?? ((id: string) => readRecord(id)?.state ?? null))(this.info.sessionId);
      if (st !== null && st !== 'needs-you') {
        this.info.pending = null;
        this.info.last = { request_id: p.request_id, behavior: 'local', at: this.now() };
        changed = true;
      }
    }
    return changed;
  }

  tick(): void {
    if (this.refresh()) this.persist();
  }
}

/** Read one JSON line from a socket client, answer one JSON line, close. */
function serveClient(sock: Socket, core: ChannelCore): void {
  let buf = '';
  sock.setEncoding('utf8');
  sock.setTimeout(3000, () => sock.destroy());
  sock.on('error', () => sock.destroy());
  sock.on('data', (d: string) => {
    buf += d;
    if (buf.length > SAY_MAX * 4) {
      sock.end(JSON.stringify({ ok: false, error: 'command too large' }) + '\n');
      return;
    }
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    let reply: ChannelReply;
    try {
      reply = core.command(JSON.parse(buf.slice(0, nl)));
    } catch {
      reply = { ok: false, error: 'bad json' };
    }
    sock.end(JSON.stringify(reply) + '\n');
  });
}

export interface RunningChannel { core: ChannelCore; done: Promise<number>; stop: () => void }

/**
 * Start the server: stdio JSON-RPC on `input` / `output`, the dashboard socket, the shared file. Resolves `done` when Claude Code
 * closes stdin (the session ended), after removing the socket and the file.
 */
export async function startChannel(input: Readable = process.stdin, output: Writable = process.stdout, deps: ChannelDeps = {}): Promise<RunningChannel> {
  const pid = deps.pid ?? process.pid;
  ensureChannelDir();
  const sockPath = channelSock(pid);
  const filePath = channelFile(pid);
  const write = (msg: object) => { try { output.write(JSON.stringify(msg) + '\n'); } catch (e) { logError('channel write', e); } };
  const core = new ChannelCore(write, (info) => writeJsonAtomic(filePath, info), sockPath, deps);

  if (existsSync(sockPath)) try { unlinkSync(sockPath); } catch { /* listen reports it */ }
  const server: Server = createServer((s) => serveClient(s, core));
  const oldMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => { server.off('error', reject); resolve(); });
    });
  } finally {
    process.umask(oldMask);
  }
  chmodSync(sockPath, 0o600);
  server.on('error', (e) => logError('channel socket', e));
  core.tick();
  try { writeJsonAtomic(filePath, core.info); } catch (e) { logError('channel save', e); }

  let stopped = false;
  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((r) => { finish = r; });
  const timer = setInterval(() => core.tick(), deps.pollMs ?? 1000);
  timer.unref();
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (l) => core.handleLine(l));
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    rl.close();
    server.close();
    for (const p of [sockPath, filePath]) try { unlinkSync(p); } catch { /* gone */ }
    finish(0);
  };
  rl.on('close', stop);
  return { core, done, stop };
}

/** The `sb channel` entry point: runs until Claude Code closes stdin or a signal arrives. Nothing but JSON-RPC goes to stdout. */
export async function runChannel(): Promise<number> {
  let ch: RunningChannel;
  try {
    ch = await startChannel();
  } catch (e) {
    logError('channel start', e);
    process.stderr.write('sb channel: ' + (e instanceof Error ? e.message : String(e)) + '\n');
    return 1;
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => ch.stop());
  process.once('exit', () => ch.stop());
  return ch.done;
}