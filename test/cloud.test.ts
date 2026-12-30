import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { alertCloud } from '../src/cloud/alerts.ts';
import { namesFile, renameCloud } from '../src/cloud/rename.ts';
import { abortCloud, CLOUD_ARGS, cloudFile, readCloud, refreshCloud, runCloudList, STALE_MS } from '../src/cloud/feed.ts';
import { cloudMr, parseCloudList, type CloudEntry } from '../src/cloud/sessions.ts';
import { cloudConfig, DEFAULT_CONFIG, resolveConfig } from '../src/config.ts';
import { configFile } from '../src/paths.ts';
import { Collector, runDashboard, type DashIo } from '../src/dash/run.ts';
import { diffFrame, fitTerminal } from '../src/dash/screen.ts';
import { layoutItems } from '../src/dash/view.ts';
import { stripSgr } from '../src/dash/text.ts';
import { focusSession } from '../src/focus.ts';
import { FLEET_QUERY } from '../src/gitlab/api.ts';
import { writeFleetCache } from '../src/gitlab/cache.ts';
import { namedSession, parseFleet } from '../src/gitlab/parse.ts';
import { readLinks } from '../src/gitlab/links.ts';
import { ciEntries } from '../src/gitlab/rows.ts';
import type { Mr } from '../src/gitlab/types.ts';
import { gitInfo } from '../src/project/git.ts';
import { nextTarget, orderSessions, reconcile, type Snapshot } from '../src/reconcile.ts';
import { renameSession, suggestForSession } from '../src/rename-run.ts';
import { formatList } from '../src/render.ts';
import { runTeardownCli } from '../src/teardown/cli.ts';
import { planTeardown } from '../src/teardown/teardown.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-cloud-'); process.env.SWITCHBOARD_STATE_DIR = dir; process.env.SWITCHBOARD_CLAUDE_DIR = dir; process.env.SWITCHBOARD_CONFIG_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; delete process.env.SWITCHBOARD_CONFIG_DIR; });

const NOW = Date.parse('2026-12-30T12:00:00Z');
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** A row of the real answer: its field names and types, nothing else. */
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id, title: 'Fix the refund', updated_at: at(1), last_event_at: at(3), created_at: at(60), status: 'idle', environment_kind: 'anthropic_cloud',
  lifecycle_status: 'active', worker_status: 'idle', unread: false, origin: 'web_claude_ai',
  summary: { status_category: 'completed', status_detail: 'MR opened', needs_action: '' },
  current_branch: 'claude/refund', branch: 'claude/start', repository: { owner: 'lokki-app', name: 'lokki-caisse' }, ...o,
});
const answer = (...sessions: unknown[]) => ({ status: 'ok', sessions, truncated: false });
const entries = (...sessions: unknown[]): CloudEntry[] => { const r = parseCloudList(answer(...sessions)); assert.ok(r.ok); return r.sessions; };
const snapshot = (cloud: CloudEntry[]): Snapshot => ({ now: NOW, hooks: [], procs: [], agents: [], alivePids: new Set(), deadPids: new Set(), ttyByPid: new Map(), transcriptMtimes: new Map(), tabs: [], cloud });
const sessionsOf = (...rows: unknown[]) => reconcile(snapshot(entries(...rows)), DEFAULT_CONFIG);
const only = (o: Record<string, unknown> = {}) => sessionsOf(row('session_A1', o))[0];
const adapter: TerminalAdapter = { name: 'fake', listTabs: async () => [], focusTab: async () => { throw new Error('no tab to focus'); }, setTitle: async () => true, frontmostTty: async () => null };

test('parse: only live cloud rows with a safe id are kept; a bridge one is a local session', () => {
  const got = entries(row('session_A1'), row('cse_B2'), row('session_C3', { environment_kind: 'bridge' }), row('session_D4', { lifecycle_status: 'archived' }), row('session_E5/../x'), row('file:///etc/passwd'), null);
  assert.deepEqual(got.map((s) => s.id), ['session_A1', 'cse_B2']);
  assert.equal(got[0].branch, 'claude/refund', 'current_branch first');
  assert.equal(entries(row('session_A1', { current_branch: undefined }))[0].branch, 'claude/start');
});

test('parse: every string of the service is sanitized and one line', () => {
  const evil = 'a\x1b]52;c;aGk=\x07b\x1b[31m\nc' + String.fromCodePoint(0x202e);
  const [s] = entries(row('session_A1', { title: evil, summary: { status_category: 'need_input', status_detail: evil, needs_action: evil }, current_branch: evil, repository: { owner: evil, name: evil } }));
  for (const v of [s.title, s.detail, s.needs, s.branch, s.repo!.owner, s.repo!.name]) assert.equal(v, 'ab c');
});

test('parse: a status other than ok is a reason, never an empty list', () => {
  assert.deepEqual(parseCloudList({ status: 'unavailable', reason: 'not signed in' }), { ok: false, reason: 'unavailable: not signed in' });
  assert.deepEqual(parseCloudList(undefined), { ok: false, reason: 'unreadable answer' });
});

test('state: the worker first, then the summary; a silent session is never stuck or ended', () => {
  const sum = (status_category: string, needs_action = '') => ({ summary: { status_category, status_detail: 'detail', needs_action } });
  const state = (o: Record<string, unknown>) => only(o).state;
  assert.equal(state({ worker_status: 'requires_action', ...sum('completed') }), 'needs-you');
  assert.equal(state({ worker_status: 'running', ...sum('need_input') }), 'working');
  for (const c of ['need_input', 'blocked', 'waiting']) assert.equal(state(sum(c)), 'needs-you', c);
  assert.equal(state(sum('failed')), 'failed');
  for (const c of ['review_ready', 'completed']) assert.equal(state(sum(c)), 'done', c);
  assert.equal(state({ summary: undefined }), 'idle');
  assert.equal(state({ worker_status: 'running', last_event_at: at(60 * 24 * 30) }), 'working');
  assert.equal(only(sum('need_input', 'pick a plan')).reason?.detail, 'pick a plan');
  assert.equal(only(sum('need_input')).reason?.detail, 'detail');
  assert.equal(only(sum('completed')).lastMessage, 'detail');
  assert.equal(only({ unread: true }).unseen, true);
  assert.equal(only().unseen, false);
  assert.equal(only().since, NOW - 180_000);
});

test('row: its own record, apart from the local ones; sb list marks it', () => {
  const s = sessionsOf(row('cse_B2'))[0];
  assert.deepEqual([s.pid, s.tty, s.tab, s.cwd, s.project, s.title], [null, null, null, '', 'lokki-caisse', 'Fix the refund']);
  assert.deepEqual(s.cloud, { phase: null, url: 'https://claude.ai/code/session_B2', branch: 'claude/refund', repo: 'lokki-app/lokki-caisse' });
  assert.equal(only({ repository: undefined }).project, 'cloud');
  const line = formatList([s]).split('\n')[1];
  assert.match(line, /☁ Fix the refund/);
  assert.doesNotMatch(line, /no tab/);
  assert.equal(nextTarget(sessionsOf(row('session_A1', { worker_status: 'requires_action' })))?.id, 'session_A1');
});

test('open: focusing a cloud row opens its page, never a tab', async () => {
  const opened: string[] = [];
  const s = only();
  assert.equal(await focusSession(s, { adapter, backend: null, open: async (u) => { opened.push(u); return true; } }), true);
  assert.deepEqual(opened, ['claude://code/session_A1'], 'the app took it: no browser');
  const web: string[] = [];
  assert.equal(await focusSession(s, { adapter, backend: null, open: async (u) => { web.push(u); return u.startsWith('https:'); } }), true);
  assert.deepEqual(web, ['claude://code/session_A1', 'https://claude.ai/code/session_A1']);
  assert.equal(await focusSession(s, { adapter, backend: null }), false, 'a test never runs open');
});

const mr = (iid: number, o: Partial<Mr> = {}): Mr => ({
  key: 'lokki-app/lokki-caisse!' + iid, iid, projectPath: 'lokki-app/lokki-caisse', title: 'MR ' + iid, webUrl: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/' + iid, draft: false,
  sourceBranch: 'claude/refund', targetBranch: 'master', diffHeadSha: 'c', mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: true, approvedBy: [], approvalsRequired: 0, approvalsLeft: 0,
  discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW, reviewers: [], labels: [], pipeline: null, train: null, ...o,
});

test('mr: the only open one on a branch that is not a trunk, in the repository of that name', () => {
  const c = { branch: 'claude/refund', repo: 'lokki-app/lokki-caisse' };
  assert.equal(cloudMr(c, [mr(1), mr(2, { sourceBranch: 'other' })])?.iid, 1);
  assert.equal(cloudMr(c, [mr(1), mr(2)]), null, 'two');
  assert.equal(cloudMr(c, [mr(1, { projectPath: 'lokki-app/LokkiApp' })]), null, 'another repository');
  assert.equal(cloudMr(c, [mr(1), mr(2, { projectPath: 'lokki-app/LokkiApp' })])?.iid, 1);
  assert.equal(cloudMr({ ...c, repo: null }, [mr(1, { projectPath: 'lokki-app/LokkiApp' })])?.iid, 1);
  for (const branch of ['master', 'main', 'staging']) assert.equal(cloudMr({ ...c, branch }, [mr(1, { sourceBranch: branch })]), null, branch);
});

const fleetOf = (mrs: Mr[]) => writeFleetCache({ fetchedAt: Date.now(), attemptedAt: Date.now(), nextAt: Date.now(), status: 'ok', fleet: { username: 'me', fetchedAt: Date.now(), mrs } } as never);
const cacheCloud = (sessions: CloudEntry[], o: Record<string, unknown> = {}) => writeFileSync(cloudFile(), JSON.stringify({ attemptedAt: Date.now(), fetchedAt: Date.now(), error: null, truncated: false, sessions, ...o }));

test('mr: the dashboard records it in the ledger as a branch link, and sb list has its CI entry', async () => {
  fleetOf([mr(7)]);
  cacheCloud(entries(row('session_A1')));
  assert.equal(ciEntries(sessionsOf(row('session_A1')), DEFAULT_CONFIG, Date.now()).get('session_A1')?.mr.iid, 7);
  const col = new Collector();
  await col.refresh(adapter, { tint: false, sweep: false, writeList: false });
  assert.deepEqual(readLinks().map((l) => [l.session, l.iid, l.source]), [['session_A1', 7, 'branch']]);
  assert.equal(col.rowLinks.get('session_A1')?.[0].iid, 7);
  assert.equal(col.rows[0].info, null, 'no checkout is looked up for it');
  assert.equal(layoutItems(col.rows, 'project', false).some((i) => i.kind === 'header' && i.label === 'lokki-caisse'), true);
});

test('cache: a failure keeps the rows while they are under 10 min old and says why', async () => {
  const cfg = DEFAULT_CONFIG;
  let now = NOW;
  const deps = { now: () => now };
  await refreshCloud(cfg, { ...deps, run: async () => ({ ok: true, sessions: entries(row('session_A1')), truncated: false }) });
  assert.equal(readCloud(cfg, now).notice, null);
  assert.equal(statSync(cloudFile()).mode & 0o777, 0o600);
  assert.equal(refreshCloud(cfg, { ...deps, run: async () => { throw new Error('not due'); } }), null, 'not before pollSeconds');
  now += 61_000;
  await refreshCloud(cfg, { ...deps, run: async () => ({ ok: false, reason: 'refused inside Claude Code' }) });
  assert.deepEqual([readCloud(cfg, now).sessions.length, readCloud(cfg, now).notice], [1, 'cloud list unavailable: refused inside Claude Code']);
  assert.deepEqual([readCloud(cfg, NOW + STALE_MS).sessions.length, readCloud(cfg, NOW + STALE_MS).notice], [0, 'cloud list unavailable: refused inside Claude Code']);
});

test('cache: with no dashboard the rows expire and it says so; off, or never read, says nothing', () => {
  assert.deepEqual(readCloud(DEFAULT_CONFIG, NOW), { sessions: [], notice: null });
  cacheCloud(entries(row('session_A1')), { fetchedAt: NOW, attemptedAt: NOW });
  assert.deepEqual(readCloud(DEFAULT_CONFIG, NOW + 3_600_000), { sessions: [], notice: 'cloud list unavailable: last read 60m ago (sb dash reads it)' });
  assert.deepEqual(readCloud(resolveConfig({ cloud: { enabled: false } }), NOW), { sessions: [], notice: null });
  cacheCloud([{ ...entries(row('session_A1'))[0], id: 'x; rm' }], { fetchedAt: NOW });
  assert.deepEqual(readCloud(DEFAULT_CONFIG, NOW).sessions, [], 'an id from the file is checked again');
});

test('fetch: one at a time; never the real claude under tests; config bounds', async () => {
  assert.equal(refreshCloud(DEFAULT_CONFIG), null);
  assert.deepEqual(await runCloudList(), { ok: false, reason: 'not started (test run)' });
  assert.equal(existsSync(cloudFile()), false);
  let release = () => {};
  const first = refreshCloud(DEFAULT_CONFIG, { run: () => new Promise((r) => { release = () => r({ ok: true, sessions: [], truncated: false }); }) });
  assert.equal(refreshCloud(DEFAULT_CONFIG, { run: async () => { throw new Error('a second one'); } }), null);
  await Promise.resolve();
  release();
  await first;
  assert.equal(refreshCloud(resolveConfig({ cloud: { enabled: false } }), { run: async () => { throw new Error('off'); } }), null);
  assert.equal(cloudConfig({ cloud: { pollSeconds: 1 } }).pollSeconds, 60);
  assert.equal(cloudConfig({ cloud: { pollSeconds: 3600 } }).pollSeconds, 60);
});

/** A claude that answers the control requests with `reply(request)`; null keeps it silent. */
function fakeClaude(reply: (req: { request_id: string; request: { subtype: string } }) => Record<string, unknown> | null) {
  const seen: { args: string[]; env: Record<string, string>; subtypes: string[]; killed: boolean } = { args: [], env: {}, subtypes: [], killed: false };
  const spawnFn = ((_bin: string, args: string[], o: { env: Record<string, string> }) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), kill: () => { seen.killed = true; setImmediate(() => child.emit('close', null)); return true; } });
    seen.args = args;
    seen.env = o.env;
    child.stdin.on('data', (d) => {
      const req = JSON.parse(String(d));
      seen.subtypes.push(req.request.subtype);
      const r = reply(req);
      if (r) child.stdout.write('not json\n{"type":"system"}\n' + JSON.stringify({ type: 'control_response', response: { request_id: req.request_id, ...r } }) + '\n');
    });
    child.stdin.on('finish', () => setImmediate(() => child.emit('close', 0)));
    return child;
  }) as never;
  return { spawnFn, seen };
}

test('protocol: initialize then list_cloud_sessions; the environment is passed on, hooks off', async () => {
  const f = fakeClaude((q) => ({ subtype: 'success', response: q.request.subtype === 'initialize' ? {} : answer(row('session_A1')) }));
  const r = await runCloudList({ spawnFn: f.spawnFn });
  assert.ok(r.ok && r.sessions.length === 1);
  assert.deepEqual(f.seen.subtypes, ['initialize', 'list_cloud_sessions']);
  assert.deepEqual(f.seen.args, CLOUD_ARGS);
  assert.deepEqual(f.seen.env, { ...process.env, SWITCHBOARD_DISABLE: '1' });
});

test('protocol: a refusal carries its words; a silent child is killed on timeout', async () => {
  const no = fakeClaude((q) => (q.request.subtype === 'initialize' ? { subtype: 'success' } : { subtype: 'error', error: 'not allowed from\x1b[2J a session' }));
  assert.deepEqual(await runCloudList({ spawnFn: no.spawnFn }), { ok: false, reason: 'not allowed from a session' });
  const mute = fakeClaude(() => null);
  const r = await runCloudList({ spawnFn: mute.spawnFn, timeoutMs: 20 });
  assert.equal(mute.seen.killed, true);
  assert.ok(!r.ok && r.reason.startsWith('no answer after'));
});

function screen(run: NonNullable<DashIo['cloud']>) {
  let written = '';
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() { return this; }, resume() { return this; }, pause() { return this; } });
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 120, rows: 30, write(s: string) { written += s; return true; } });
  const done = runDashboard(adapter, { stdin, stdout, quietly: true, cloud: run } as unknown as DashIo);
  const until = async (re: RegExp) => { for (let i = 0; i < 800 && !re.test(stripSgr(written)); i++) await new Promise((r) => setTimeout(r, 10)); assert.match(stripSgr(written), re); };
  return { until, quit: async () => { stdin.emit('data', Buffer.from('\x03')); assert.equal(await done, 0); abortCloud(); } };
}

test('dashboard: its loop fetches, the row shows with the cloud mark', async () => {
  const t = screen(async () => ({ ok: true, sessions: entries(row('session_A1', { title: 'Refund in the cloud' })), truncated: false }));
  try { await t.until(/☁ Refund in the cloud/); } finally { await t.quit(); }
});

test('dashboard, patchbay: cloud sessions under their own heading, the icon column saying the phase its title carries', async () => {
  writeFileSync(configFile(), JSON.stringify({ dashboard: { look: 'patchbay' } }));
  const t = screen(async () => ({ ok: true, sessions: entries(row('session_A1', { title: '👷 Refund in the cloud' })), truncated: false }));
  try { await t.until(/Cloud ─+/); await t.until(/👷 Refund in the cloud/); } finally { await t.quit(); }
});

test('terminal: the space after an emoji Terminal.app does not advance over, there and nowhere else', () => {
  const was = process.env.TERM_PROGRAM;
  try {
    process.env.TERM_PROGRAM = 'Apple_Terminal';
    assert.equal(fitTerminal('☁️ a ⚔️ b 📦 c'), '☁️  a ⚔️  b 📦 c');
    assert.ok(diffFrame(null, ['☁️ a']).includes('☁️  a'));
    process.env.TERM_PROGRAM = 'iTerm.app';
    assert.equal(fitTerminal('☁️ a'), '☁️ a');
  } finally { if (was === undefined) delete process.env.TERM_PROGRAM; else process.env.TERM_PROGRAM = was; }
});

test('dashboard: a refusal shows as unavailable', async () => {
  const t = screen(async () => ({ ok: false, reason: 'refused inside Claude Code' }));
  try { await t.until(/cloud list unavailable: refused inside Claude Code/); } finally { await t.quit(); }
  assert.doesNotMatch(readFileSync(cloudFile(), 'utf8'), /session_/);
});

test('guards: no checkout, no teardown, no rename from sb', async () => {
  const s = only();
  const sessions = async () => [{ ...s, number: 1 }];
  assert.equal(await gitInfo(''), null);
  const plan = await planTeardown(s, DEFAULT_CONFIG, adapter);
  assert.deepEqual([plan.root, plan.tab, plan.services.length], [null, null, 0]);
  assert.match(plan.notes[0], /cloud session/);
  cacheCloud(entries(row('session_A1')));
  const said: string[] = [];
  const code = await runTeardownCli(['session_A1', '--yes'], adapter, DEFAULT_CONFIG, { log: () => {}, err: (m) => said.push(m), ask: async () => true, interactive: false });
  assert.equal(code, 1);
  assert.match(said[0], /cloud session/);
  assert.match((await renameSession(s.id, 'x', { adapter, sessions })).message, /renamed on claude.ai/);
  assert.match((await suggestForSession(s.id, { sessions })).message, /renamed on claude.ai/);
});

test('next: a local session comes first, however long a cloud one has waited', () => {
  const s = (id: string, cloud: boolean, since: number) => ({ id, state: 'needs-you' as const, since, unseen: false, tab: null, ...(cloud ? { cloud: { url: 'u', branch: null, repo: null } } : {}) }) as unknown as Parameters<typeof nextTarget>[0][number];
  assert.equal(nextTarget([s('cloud', true, 1), s('local', false, 2)])?.id, 'local');
  assert.equal(nextTarget([s('cloud', true, 1)])?.id, 'cloud');
});

test('order: cloud rows are numbered after every local one, even a waiting one', () => {
  const s = (id: string, state: string, cloud: boolean) => ({ id, state, since: 1, unseen: false, ...(cloud ? { cloud: { url: 'u', branch: null, repo: null } } : {}) }) as unknown as Parameters<typeof orderSessions>[0][number];
  assert.deepEqual(orderSessions([s('c', 'needs-you', true), s('l', 'idle', false)]).map((x) => [x.id, x.number]), [['l', 1], ['c', 2]]);
});

test('mr: the line its creator writes names the session, a url quoted in the text does not', () => {
  assert.equal(namedSession('## Contexte\n\nSession cloud : https://claude.ai/code/session_A1\n'), 'session_A1');
  assert.equal(namedSession('Session cloud: https://claude.ai/code/session_A1'), 'session_A1');
  assert.equal(namedSession('follow-up of https://claude.ai/code/session_A1 (see there)'), null);
  assert.equal(parseFleet({ data: { currentUser: { username: 'u', authoredMergeRequests: { nodes: [{ iid: '7', project: { fullPath: 'g/p' }, description: 'Session cloud : https://claude.ai/code/session_A1' }] } } } }, NOW)?.mrs[0]?.cloudSession, 'session_A1');
  assert.match(FLEET_QUERY, /iid title description /);
});

test('mr: every open one that names the session is linked in the ledger, without a branch, once', async () => {
  cacheCloud([...entries(row('cse_A1', { current_branch: null, branch: null, repository: undefined }))]);
  fleetOf([mr(1, { cloudSession: 'session_A1' }), mr(2, { sourceBranch: 'follow-up', cloudSession: 'session_A1' }), mr(3, { sourceBranch: 'other', cloudSession: 'session_ZZ' })]);
  const col = new Collector();
  await col.refresh(adapter, { tint: false, sweep: false, writeList: false });
  await col.refresh(adapter, { tint: false, sweep: false, writeList: false });
  assert.deepEqual(col.rowLinks.get('cse_A1')?.map((l) => l.iid).sort(), [1, 2]);
  assert.deepEqual(readLinks().map((l) => [l.iid, l.source]).sort(), [[1, 'created'], [2, 'created']]);
});

test('alerts: what now waits, finished or failed speaks once; what went back to work loses its banner', async () => {
  const posted: Array<[string, string]> = [], removed: string[] = [];
  const backend = { name: 'x', post: async () => ({}), remove: async (g: string) => { removed.push(g); } } as never;
  const run = (prev: CloudEntry[], next: CloudEntry[], quiet = false) => alertCloud(prev, next, { cfg: DEFAULT_CONFIG, backend, quiet, now: NOW, post: async (o) => { posted.push([o.kind, o.group]); } });
  const at_ = (id: string, o: Record<string, unknown> = {}) => entries(row(id, o))[0];
  const working = { worker_status: 'running' };
  await run([at_('session_A', working), at_('session_B', working)], [at_('session_A', { unread: true }), at_('session_B', { worker_status: 'requires_action' })]);
  assert.deepEqual(posted, [['done', 'session_A'], ['needs-you', 'session_B']]);
  posted.length = 0;
  // the same states again, one already read on claude.ai, a new finished one: nothing
  await run([at_('session_A', { unread: true }), at_('session_C', working)], [at_('session_A', { unread: true }), at_('session_C'), at_('session_D', { unread: true })]);
  assert.deepEqual([posted, removed], [[], []]);
  await run([at_('session_B', { worker_status: 'requires_action' })], [at_('session_B', working), at_('session_E', { worker_status: 'requires_action' })]);
  assert.deepEqual([removed, posted], [['session_B'], [['needs-you', 'session_E']]]);
});

test('alerts: compared only with an answer read a moment ago', async () => {
  const seen: number[] = [];
  const ask = (now: number) => refreshCloud(DEFAULT_CONFIG, { run: async () => ({ ok: true, sessions: entries(row('session_A1')), truncated: false }), now: () => now, changed: () => { seen.push(now - NOW); } });
  await ask(NOW);
  await ask(NOW + 61_000);
  await ask(NOW + 61_000 + STALE_MS + 1000);
  assert.deepEqual(seen, [61_000]);
});

test('names: the phase its merge request says is written once, and a name changed by hand stays until the phase moves', async () => {
  const sent: Array<[string, string]> = [];
  const send = async (id: string, title: string) => { sent.push([id, title]); return { ok: true as const }; };
  const link = (o: Record<string, unknown> = {}) => new Map([['session_N1', [{ key: 'g/p!1', open: true, urgency: 'running', url: 'u', ...o } as never]]]);
  const listed = (title: string) => cacheCloud(entries(row('session_N1', { title }), row('session_N2', { title: '👷 No merge request' })));
  const pass = (links: ReturnType<typeof link>, now = Date.now(), how = send) => renameCloud(DEFAULT_CONFIG, links, [], { send: how, now });
  rmSync(namesFile(), { force: true });
  listed('👷 Fix - Plurals');
  await pass(link());
  await pass(link());
  assert.deepEqual(sent, [['session_N1', '📦 Fix - Plurals']]);
  listed('🧪 Fix - Plurals');
  await pass(link());
  assert.equal(sent.length, 1, 'changed by hand: left alone');
  await pass(link({ urgency: 'red' }));
  assert.deepEqual(sent[1], ['session_N1', '🚨 Fix - Plurals']);
  listed('✅ Fix - Plurals');
  await pass(link({ open: false, urgency: 'merged' }));
  assert.equal(sent.length, 2, 'already says it: nothing to write');
});

test('names: a refused rename waits before it is asked again, and the setting turns it off', async () => {
  let asked = 0;
  const refuse = async () => { asked++; return { ok: false as const, reason: 'failed' }; };
  const links = new Map([['session_N1', [{ key: 'g/p!1', open: true, urgency: 'rest', url: 'u' } as never]]]);
  rmSync(namesFile(), { force: true });
  cacheCloud(entries(row('session_N1', { title: 'Plurals' })));
  const now = Date.now();
  await renameCloud({ ...DEFAULT_CONFIG, cloud: { ...cloudConfig(DEFAULT_CONFIG), rename: false } }, links, [], { send: refuse, now });
  assert.equal(asked, 0);
  await renameCloud(DEFAULT_CONFIG, links, [], { send: refuse, now });
  await renameCloud(DEFAULT_CONFIG, links, [], { send: refuse, now: now + 60_000 });
  assert.equal(asked, 1);
  await renameCloud(DEFAULT_CONFIG, links, [], { send: refuse, now: now + 6 * 60_000 });
  assert.equal(asked, 2);
});
