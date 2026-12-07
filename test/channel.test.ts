import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ChannelCore, INSTRUCTIONS, LATEST_PROTOCOL, RESOLVED_GRACE_MS, startChannel, type ChannelDeps } from '../src/channel/server.ts';
import { briefViaChannel, channelCall } from '../src/channel/client.ts';
import { channelFile, channelFor, channelProven, channelSock, readChannels, type ChannelInfo } from '../src/channel/state.ts';
import { runChannelInstall, runChannelFlag, channelFlagArgs, FISH_FUNCTION, FISH_MARKER, LEGACY_FISH_ALIAS, DEV_FLAG, mcpEntry } from '../src/channel/install.ts';
import { appDir } from '../src/install/app.ts';

// unix socket paths are limited to 104 bytes on macOS: the temp home is too deep, so the channel dir is a short one
const CH_DIR = mkdtempSync('/tmp/sbch-');
process.env.SWITCHBOARD_CHANNEL_DIR = CH_DIR;
process.on('exit', () => rmSync(CH_DIR, { recursive: true, force: true }));

/** A documented permission_request (channels reference, "Permission request fields"). */
const REQ = { request_id: 'abcde', tool_name: 'Bash', description: 'List the files', input_preview: '{"command":"ls -la"}' };

let nextPid = 900_000;
/** Every server a test started: a failing assertion must not leave a socket holding the test process open. */
const started: Array<{ stop: () => void }> = [];
after(() => { for (const s of started) s.stop(); });
/** An in-process server on PassThrough stdio; `lines` collects every JSON-RPC message it wrote. */
async function harness(deps: ChannelDeps = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: any[] = [];
  let buf = '';
  output.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
  });
  const pid = nextPid++;
  const ch = await startChannel(input, output, { pid, identify: () => ({ claudePid: 4242, sessionId: 'sess-1' }), sessionState: () => 'needs-you', pollMs: 60_000, ...deps });
  started.push(ch);
  const send = (m: object) => input.write(JSON.stringify(m) + '\n');
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const info = (): ChannelInfo => JSON.parse(readFileSync(channelFile(pid), 'utf8'));
  return { input, lines, ch, send, settle, info, pid, sock: channelSock(pid) };
}

async function connected(deps: ChannelDeps = {}) {
  const h = await harness(deps);
  h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.300' } } });
  h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await h.settle();
  return h;
}

test('channel: initialize answers the documented channel capabilities, the asked revision and the instructions', { timeout: 15_000 }, async () => {
  const h = await harness();
  h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.300' } } });
  h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  h.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  h.send({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
  await h.settle();
  const init = h.lines.find((l) => l.id === 1);
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities.experimental, { 'claude/channel': {}, 'claude/channel/permission': {} });
  assert.equal(init.result.capabilities.tools, undefined, 'one-way channel: no tools capability');
  assert.equal(init.result.serverInfo.name, 'switchboard');
  assert.equal(init.result.instructions, INSTRUCTIONS);
  assert.deepEqual(h.lines.find((l) => l.id === 2).result, { tools: [] });
  assert.deepEqual(h.lines.find((l) => l.id === 3).result, {});
  assert.equal(h.lines.find((l) => l.id === 4).error.code, -32601);
  // not connected before notifications/initialized: the dashboard cannot use it yet
  assert.equal(h.info().connected, false);
  assert.equal((await channelCall(h.sock, { op: 'say', text: 'hi' })).ok, false);
  h.input.end();
  await h.ch.done;
});

test('channel: a client asking for 2026-07-28 gets the older revision (the v2 runtime only registers a channel on the earlier handshake)', { timeout: 15_000 }, async () => {
  const h = await harness();
  h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {} } });
  await h.settle();
  assert.equal(h.lines[0].result.protocolVersion, LATEST_PROTOCOL);
  assert.notEqual(LATEST_PROTOCOL, '2026-07-28');
  h.input.end();
  await h.ch.done;
});

test('channel: a permission_request is recorded with its session; the verdict for its id goes out as the documented notification', { timeout: 15_000 }, async () => {
  const h = await connected();
  assert.equal(h.info().connected, true);
  assert.equal(h.info().sessionId, 'sess-1');
  assert.equal(h.info().claudePid, 4242);
  assert.equal(h.info().provenAt, null, 'the handshake alone proves nothing: an org that blocks channels still runs the server');
  h.send({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: REQ });
  await h.settle();
  assert.equal(typeof h.info().provenAt, 'number', 'the first permission_request proves Claude Code delivers over this channel');
  assert.ok(channelProven(h.info()));
  const p = h.info().pending!;
  assert.deepEqual({ request_id: p.request_id, tool_name: p.tool_name, description: p.description, input_preview: p.input_preview }, REQ);
  assert.equal(typeof p.at, 'number');
  const before = h.lines.length;
  const r = await channelCall(h.sock, { op: 'verdict', request_id: 'abcde', behavior: 'allow' });
  assert.deepEqual(r, { ok: true });
  await h.settle();
  assert.deepEqual(h.lines.slice(before), [{ jsonrpc: '2.0', method: 'notifications/claude/channel/permission', params: { request_id: 'abcde', behavior: 'allow' } }]);
  assert.equal(h.info().pending, null);
  assert.equal(h.info().last?.behavior, 'allow');
  // answered once: a second verdict for it is refused
  assert.equal((await channelCall(h.sock, { op: 'verdict', request_id: 'abcde', behavior: 'deny' })).ok, false);
  h.input.end();
  await h.ch.done;
});

test('channel: a verdict for another id (or a bad behavior) is refused and nothing is sent', { timeout: 15_000 }, async () => {
  const h = await connected();
  h.send({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: REQ });
  await h.settle();
  const before = h.lines.length;
  const wrong = await channelCall(h.sock, { op: 'verdict', request_id: 'fghij', behavior: 'allow' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error!, /changed/);
  assert.equal((await channelCall(h.sock, { op: 'verdict', request_id: 'abcde', behavior: 'yes' as any })).ok, false);
  assert.equal((await channelCall(h.sock, { op: 'verdict', request_id: 'ABCDE', behavior: 'allow' })).ok, false);
  await h.settle();
  assert.equal(h.lines.length, before);
  assert.equal(h.info().pending?.request_id, 'abcde');
  // a malformed request is not recorded
  h.send({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: { request_id: 'zzzzz', tool_name: 'Bash' } });
  await h.settle();
  assert.equal(h.info().pending?.request_id, 'abcde');
  h.input.end();
  await h.ch.done;
});

test('channel: say becomes a notifications/claude/channel event; control characters are dropped, empty text refused', { timeout: 15_000 }, async () => {
  const h = await connected();
  const before = h.lines.length;
  assert.deepEqual(await channelCall(h.sock, { op: 'say', text: 'run the e2e again\x1b[31m\r\nplease' }), { ok: true });
  assert.equal((await channelCall(h.sock, { op: 'say', text: '  \x07 ' })).ok, false);
  await h.settle();
  assert.deepEqual(h.lines.slice(before), [{ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: 'run the e2e again [31m\nplease', meta: { from: 'dashboard' } } }]);
  h.input.end();
  await h.ch.done;
});

test('channel: the socket is 0600 in a 0700 directory; the socket and the file go when Claude Code closes stdin', { timeout: 15_000 }, async () => {
  const h = await connected();
  assert.equal(statSync(h.sock).mode & 0o777, 0o600);
  assert.equal(statSync(CH_DIR).mode & 0o077, 0, 'the directory is private');
  assert.ok(existsSync(channelFile(h.pid)));
  h.input.end();
  assert.equal(await h.ch.done, 0);
  assert.equal(existsSync(h.sock), false);
  assert.equal(existsSync(channelFile(h.pid)), false);
});

test('channel: a request the session stopped waiting on (answered in the terminal) is dropped after the grace period', { timeout: 15_000 }, () => {
  let now = 1_000_000;
  let state: 'needs-you' | 'working' = 'needs-you';
  const out: object[] = [];
  const saved: ChannelInfo[] = [];
  const core = new ChannelCore((m) => out.push(m), (i) => saved.push(structuredClone(i)), '/x.sock', { pid: 1, now: () => now, identify: () => ({ claudePid: 7, sessionId: 's' }), sessionState: () => state });
  core.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  core.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: REQ }));
  state = 'working';
  now += RESOLVED_GRACE_MS - 1;
  core.tick();
  assert.equal(core.info.pending?.request_id, 'abcde', 'within the grace period the hook may lag');
  now += 2;
  core.tick();
  assert.equal(core.info.pending, null);
  assert.equal(core.info.last?.behavior, 'local');
  assert.equal(out.length, 0, 'nothing is ever answered by itself');
});

test('channel: proven = a request was delivered (provenAt, or a pending / answered one for servers older than provenAt); a connected server alone is not', () => {
  const base = { v: 1 as const, serverPid: 1, claudePid: 2, sessionId: 's', sock: '/s', startedAt: 0, connected: true };
  assert.equal(channelProven({ ...base, pending: null }), false);
  assert.equal(channelProven({ ...base, pending: null, provenAt: null }), false);
  assert.equal(channelProven({ ...base, pending: null, provenAt: 5 }), true);
  assert.equal(channelProven({ ...base, pending: { request_id: 'abcde', tool_name: 'Bash', description: 'd', input_preview: 'p', at: 1 } }), true);
  assert.equal(channelProven({ ...base, pending: null, last: { request_id: 'abcde', behavior: 'local', at: 1 } }), true);
  assert.equal(channelProven(null), false);
});

test('channel: readChannels skips dead servers; channelFor matches the session id, else the claude pid', { timeout: 15_000 }, () => {
  const base = { v: 1 as const, sock: '/s', startedAt: 0, connected: true, pending: null };
  writeFileSync(join(CH_DIR, '11.json'), JSON.stringify({ ...base, serverPid: 11, claudePid: 500, sessionId: 'a' }));
  writeFileSync(join(CH_DIR, '12.json'), JSON.stringify({ ...base, serverPid: 12, claudePid: 600, sessionId: null }));
  writeFileSync(join(CH_DIR, '13.json'), JSON.stringify({ ...base, serverPid: 13, claudePid: 700, sessionId: 'c' }));
  const list = readChannels((pid) => pid !== 13);
  assert.deepEqual(list.map((c) => c.serverPid).sort(), [11, 12]);
  assert.equal(channelFor({ id: 'a', pid: 1 }, list)?.serverPid, 11);
  assert.equal(channelFor({ id: 'b', pid: 600 }, list)?.serverPid, 12);
  assert.equal(channelFor({ id: 'c', pid: 700 }, list), null);
  for (const f of ['11', '12', '13']) rmSync(join(CH_DIR, f + '.json'));
});

test('channel: sb channel as a child process finds its session from the parent pid, speaks over stdio and cleans up', { timeout: 15_000 }, async () => {
  const claudeDir = mkdtempSync(join(tmpdir(), 'sbch-claude-'));
  mkdirSync(join(claudeDir, 'sessions'));
  // the child's parent is this test process: it plays the claude process
  writeFileSync(join(claudeDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: 'child-sess' }));
  const sb = fileURLToPath(new URL('../bin/sb.ts', import.meta.url));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', sb, 'channel'], { env: { ...process.env, SWITCHBOARD_CLAUDE_DIR: claudeDir, SWITCHBOARD_CHANNEL_DIR: CH_DIR }, stdio: ['pipe', 'pipe', 'pipe'] });
  after(() => { child.kill(); rmSync(claudeDir, { recursive: true, force: true }); });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const file = channelFile(child.pid!);
  for (let i = 0; i < 100 && !(existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).connected); i++) await new Promise((r) => setTimeout(r, 50));
  const info: ChannelInfo = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(info.sessionId, 'child-sess');
  assert.equal(info.claudePid, process.pid);
  assert.equal((await channelCall(info.sock, { op: 'say', text: 'hello' })).ok, true);
  await new Promise((r) => setTimeout(r, 50));
  child.stdin.end();
  assert.equal(await exited, 0);
  const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(msgs[0].id, 1);
  assert.equal(msgs[1].method, 'notifications/claude/channel');
  assert.equal(existsSync(info.sock), false);
  assert.equal(existsSync(file), false);
  rmSync(claudeDir, { recursive: true, force: true });
});

test('channel: s sends the failure brief through a live channel only; other copies, no channel or a failed send fall back to copy', { timeout: 15_000 }, async () => {
  const sent: Array<[string, unknown]> = [];
  const call = async (sock: string, cmd: any) => { sent.push([sock, cmd]); return sock === '/bad' ? { ok: false, error: 'channel unreachable (ENOENT)' } : { ok: true }; };
  assert.deepEqual(await briefViaChannel('brief', 'job e2e-3 failed', { sock: '/ok' }, call), { sent: true, error: null });
  assert.deepEqual(sent, [['/ok', { op: 'say', text: 'job e2e-3 failed' }]]);
  assert.deepEqual(await briefViaChannel('brief', 'x', { sock: '/bad' }, call), { sent: false, error: 'channel unreachable (ENOENT)' });
  assert.deepEqual(await briefViaChannel('brief', 'x', null, call), { sent: false, error: null });
  assert.deepEqual(await briefViaChannel('comments', 'x', { sock: '/ok' }, call), { sent: false, error: null });
  assert.deepEqual(await briefViaChannel('brief', null, { sock: '/ok' }, call), { sent: false, error: null });
  assert.equal(sent.length, 2);
});

test('channel install: prints the entry (installed copy, absolute node) and the alias; writes only with --apply, once', { timeout: 15_000 }, () => {
  const fish = join(mkdtempSync(join(tmpdir(), 'sbch-fish-')), 'config.fish');
  const calls: string[] = [];
  const deps = { addMcp: (j: string) => { calls.push(j); return { code: 0, out: '' }; }, fishConfig: () => fish };
  const log: string[] = [];
  const entry = mcpEntry();
  assert.equal(entry.command, process.execPath);
  assert.ok(entry.command.startsWith('/'));
  assert.deepEqual(entry.args, [join(appDir(), 'bin', 'sb.ts'), 'channel']);
  assert.equal(runChannelInstall([], (s) => log.push(s), (s) => log.push(s), deps), 0);
  assert.ok(log.some((l) => l.includes(JSON.stringify(entry))));
  assert.ok(log.some((l) => l.trim() === FISH_FUNCTION[1].trim()));
  assert.equal(calls.length, 0);
  assert.equal(existsSync(fish), false);
  assert.equal(runChannelInstall(['--apply'], () => {}, () => {}, deps), 0);
  assert.deepEqual(calls.map((c) => JSON.parse(c)), [entry]);
  assert.equal(runChannelInstall(['--apply'], () => {}, () => {}, deps), 0);
  assert.equal(readFileSync(fish, 'utf8').split('\n').filter((l) => l === FISH_FUNCTION[0]).length, 1);
});

test('channel install --apply replaces the old alias (it put the flag before "update") with the function, keeping the rest of config.fish', () => {
  const fish = join(mkdtempSync(join(tmpdir(), 'sbch-fish-')), 'config.fish');
  writeFileSync(fish, 'set -x A 1\n' + FISH_MARKER + '\n' + LEGACY_FISH_ALIAS + '\nset -x B 2\n');
  const deps = { addMcp: () => ({ code: 0, out: '' }), fishConfig: () => fish };
  assert.equal(runChannelInstall(['--apply'], () => {}, () => {}, deps), 0);
  assert.equal(readFileSync(fish, 'utf8'), 'set -x A 1\nset -x B 2\n' + FISH_MARKER + '\n' + FISH_FUNCTION.join('\n') + '\n');
});

test('channelFlagArgs: the flag goes last; off, a subcommand, or a non-interactive call leaves claude alone', () => {
  const flag = DEV_FLAG.split(' ');
  assert.deepEqual(channelFlagArgs([], true, {}), flag);
  assert.deepEqual(channelFlagArgs(['fix the bug', '--resume'], true, {}), flag);
  assert.deepEqual(channelFlagArgs([], false, {}), []);
  for (const v of ['0', 'off', 'false']) assert.deepEqual(channelFlagArgs([], true, { SWITCHBOARD_CHANNEL: v }), []);
  assert.deepEqual(channelFlagArgs([], true, { SWITCHBOARD_CHANNEL: '1' }), flag);
  for (const sub of ['update', 'mcp', 'doctor', 'plugin']) assert.deepEqual(channelFlagArgs([sub, 'list'], true, {}), []);
  for (const a of ['-p', '--print', '--version', '--help']) assert.deepEqual(channelFlagArgs([a, 'x'], true, {}), []);
  const sub: string[] = [];
  runChannelFlag(['--', 'update'], (s) => sub.push(s), true);
  assert.equal(sub.length, 0);
  const plain: string[] = [];
  runChannelFlag(['--'], (s) => plain.push(s), true);
  assert.deepEqual(plain, flag);
});
