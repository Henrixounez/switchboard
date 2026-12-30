/** The Patchbay Board: the list and the detail beside it, the keys inside the detail, the morning screen, and what each key asks of the shell. All names invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './helpers.ts';
import type { ChannelInfo, ChannelPending } from '../src/channel/state.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { attentionQueue } from '../src/dash/cockpit.ts';
import { emptyHistory, mrSig, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import type { GlTarget } from '../src/dash/gltarget.ts';
import type { Key } from '../src/dash/keys.ts';
import type { LaneView } from '../src/dash/lane.ts';
import type { PeekItem } from '../src/dash/peek.ts';
import type { Recap } from '../src/dash/recap.ts';
import { Collector } from '../src/dash/run.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { shipOf } from '../src/dash/ship.ts';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { linkKey, rowLinks } from '../src/gitlab/links.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import type { CiStatus, Job, Mr, Pipeline } from '../src/gitlab/types.ts';
import type { ResumeEntry, ResumeMr } from '../src/history/resume.ts';
import type { Session } from '../src/state/model.ts';
import { Patchbay } from '../src/ui/runner.ts';
import { board, calls, cordOfMr, requestView, seen, type BoardModel, type BoardState } from '../src/ui/views/board.ts';
import { hardWrap } from '../src/ui/views/line.ts';
import type { Act, Source } from '../src/ui/view.ts';

process.env.SWITCHBOARD_CONFIG_DIR = tempDir('sb-ui-board-');
process.env.SWITCHBOARD_STATE_DIR = tempDir('sb-ui-board-');

const NOW = new Date(2026, 11, 28, 15, 27).getTime();
const MIN = 60_000;
const SIZES: Array<[number, number]> = [[100, 30], [140, 38], [200, 55]];
const APP = 'shop/till-app';

// ---------- fixtures, by the real types ----------

const job = (id: number, name: string, stage: string, status: CiStatus, start: number | null, secs: number | null, o: Partial<Job> = {}): Job => ({
  id, name, stage, status, startedAt: start, finishedAt: start !== null && secs !== null ? start + secs * 1000 : null, queuedDuration: 1, duration: secs,
  retried: false, allowFailure: false, manual: status === 'manual', failureReason: status === 'failed' ? 'script_failure' : null, webUrl: 'https://git.example.com/shop/till-app/-/jobs/' + id, ...o,
});
const pipeline = (status: CiStatus, jobs: Job[] = []): Pipeline => ({
  id: 900, iid: 9, status, sha: 'abc12345def', createdAt: NOW - 20 * MIN, startedAt: NOW - 20 * MIN, finishedAt: status === 'success' || status === 'failed' ? NOW - 12 * MIN : null,
  duration: null, queuedDuration: null, downstream: [],
  stages: [...new Set(jobs.map((j) => j.stage))].map((s) => ({ name: s, status, jobs: jobs.filter((j) => j.stage === s) })),
});
const mr = (iid: number, title: string, p: Pipeline | null, o: Partial<Mr> = {}): Mr => ({
  key: APP + '!' + iid, iid, projectPath: APP, title, webUrl: 'https://git.example.com/shop/till-app/-/merge_requests/' + iid, draft: false,
  sourceBranch: 'feat/' + iid, targetBranch: 'master', diffHeadSha: 'abc12345def', mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false,
  approved: false, approvedBy: [], approvalsRequired: 1, approvalsLeft: 1, discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 },
  updatedAt: NOW - 30 * MIN, reviewers: [], labels: [], pipeline: p, train: null, ...o,
});

const session = (n: number, title: string, state: Session['state'], o: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/till-app', project: 'till-app', name: title, title, state, reason: null,
  since: NOW - 4 * MIN, ageMs: 4 * MIN, ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null,
  lastActivityAt: NOW - 2 * MIN, transcriptPath: null, startedAt: NOW - 60 * MIN, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null, ...o,
});
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({
  ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o,
});
/** A row that owns these open merge requests, as the collector joins them. */
const owning = (s: Session, mrs: Mr[], o: Partial<DashRow> = {}): DashRow => {
  const links = rowLinks(mrs.map((m) => ({ session: s.id, project: m.projectPath, iid: m.iid, key: linkKey(m.projectPath, m.iid), source: 'created' as const, at: NOW - 60 * MIN })), mrs, {});
  const ship = links.map((l) => shipOf({ link: l, mr: mrs.find((m) => m.iid === l.iid)!, merged: null, lane: null, masterPipes: null, now: NOW }));
  return row(s, { links, ship, ...o });
};
const glmr = (m: Mr, agent: Session | null = null, o: Partial<GlMr> = {}): GlMr => ({
  mr: m, ci: null, agent: agent ? { id: agent.id, number: agent.number, title: agent.title } : null, ...o,
});

const pending = (command: string, id = 'abcde', raw?: string): ChannelPending => ({
  request_id: id, tool_name: 'Bash', description: 'Migrate the till database', input_preview: raw ?? JSON.stringify({ command, description: 'Migrate the till database' }), at: NOW - 3 * MIN,
});
const channel = (p: ChannelPending | null): ChannelInfo => ({
  v: 1, serverPid: 4242, claudePid: 101, sessionId: 'id-1', sock: '/tmp/x.sock', startedAt: NOW - 60 * MIN, connected: true, provenAt: NOW - 30 * MIN, pending: p,
});

const redEntry = (m: Mr): CiEntry => ({
  view: {
    mrKey: m.key, iid: m.iid, url: m.webUrl, label: '!' + m.iid, tone: 'bad', line: '✗ shard 3', details: [], waitingMs: null, coverage: null,
    red: {
      pipelineId: 900, job: 'shard 3', jobId: 3, stage: 'end to end', failureReason: 'script_failure',
      verdict: { kind: 'fix', retry: false, text: 'fix (script_failure): do not retry', source: 'heuristic' },
      cases: [{ suite: 'e2e', name: 'adds a scanned item', classname: 'scanner.spec.ts', status: 'failed', output: null, masterFails: 2, known: null }],
      alsoOn: [221], retryCmd: null, classifierCmd: null, more: 0, masterJob: true,
    },
  },
  mr: m, root: null, logPath: null,
});

const scanner = mr(226, 'Barcode scanner on iPad', pipeline('failed', [
  job(1, 'api', 'build', 'success', NOW - 20 * MIN, 64), job(2, 'unit', 'test', 'success', NOW - 18 * MIN, 130),
  job(3, 'shard 3', 'end to end', 'failed', NOW - 16 * MIN, 252),
]));
const rounding = mr(228, 'Refund rounding', pipeline('success'));
const payments = mr(231, 'Online payments', pipeline('running', [
  job(11, 'unit', 'test', 'success', NOW - 10 * MIN, 120), job(12, 'e2e', 'test', 'running', NOW - 6 * MIN, null),
]));

const resumeMr = (iid: number, status: ResumeMr['status'], text: string): ResumeMr => ({
  key: APP + '!' + iid, iid, title: 'Closing titles', url: 'https://git.example.com/shop/till-app/-/merge_requests/' + iid, status, text, tone: status === 'red' ? 'bad' : 'wait',
});
const ended = (id: string, title: string, o: Partial<ResumeEntry> = {}): ResumeEntry => ({
  id, cwd: '/w/till-app', title, phase: null, firstAt: NOW - 80 * 3600_000, endedAt: new Date(2026, 11, 25, 17, 52).getTime(), day: new Date(2026, 11, 25).getTime(),
  next: 'rebalance the two largest chunks', mrs: [], mr: null, lastState: 'done', exited: true, signals: ['handoff'], dismissed: false, transcriptPath: null, ...o,
});

const stagingLane = (): LaneView => ({
  project: APP, master: {
    id: 700, iid: 70, status: 'manual', sha: 'fff', ref: 'master', webUrl: 'https://git.example.com/shop/till-app/-/pipelines/700', createdAt: NOW - 60 * MIN, listedAt: NOW,
    jobs: [job(55, 'approve:staging', 'deploy', 'manual', null, null)], jobsAt: NOW, jobsStatus: 'manual',
  },
  tag: null, base: 'https://git.example.com/shop/till-app', owners: {}, tags: [],
  lane: {
    project: APP, fetchedAt: NOW - MIN, complete: true, errors: [], stale: false, master: { sha: 'fff', pipelineStatus: 'manual', gate: { job: 'approve:staging', status: 'manual' } },
    staging: { sha: 'eee' }, production: { sha: 'ddd', tag: 'v1.115' }, notOnStaging: [{ sha: 'a1', title: 'one', mrIid: 219 }, { sha: 'a2', title: 'two' }],
    notOnStagingKnown: true, candidate: null, chainInFlight: [],
  },
});

const todo = (id: number, iid: number, who: string, title: string): SectionLine => ({
  text: 'todo: !' + iid + ' till-app ' + title + ' — review requested by @' + who, url: 'https://git.example.com/shop/till-app/-/merge_requests/' + iid, ref: { kind: 'todo', id: String(id) },
});

const asked = (iid: number, author: string, title: string): Recap['forMe'][number] => ({ ref: 'till-app!' + iid, title, author, url: 'https://git.example.com/shop/till-app/-/merge_requests/' + iid });

const peekItems: PeekItem[] = [
  { k: 'user', text: 'Keep the basket when the bank refuses a card' },
  { k: 'tool', text: 'Read payment.ts' }, { k: 'tool', text: 'Edit payment.ts' },
  { k: 'assistant', text: 'The payment page now keeps the **basket** when the bank refuses a card.\n\n- A second click no longer creates a second payment' },
];

interface World {
  rows: DashRow[];
  gl: GlTabData | null;
  resume: ResumeEntry[];
  recap?: Recap | null;
  known?: Record<string, string>;
}

const glData = (mrs: GlMr[], o: Partial<GlTabData> = {}): GlTabData => ({
  mrs, lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, ...o,
});

function source(w: World): Source {
  const col = new Collector();
  col.rows = w.rows;
  col.resume = w.resume;
  col.cfg = DEFAULT_CONFIG;
  col.health = w.gl ? { master: null, reviews: 0, ageMs: 15_000, stale: 'fresh', auth: false } : null;
  const targets: GlTarget[] = (w.gl?.mrs ?? []).map((g) => ({
    key: 'mr:' + g.mr.key, ref: { kind: 'mr', id: g.mr.key }, url: g.mr.webUrl, text: g.mr.title, sig: mrSig(g.mr),
    mr: { agentId: g.agent?.id ?? null, red: g.mr.pipeline?.status === 'failed', redAt: g.mr.pipeline?.finishedAt ?? 0, snoozed: false, retry: false },
  }));
  return {
    now: NOW, cfg: DEFAULT_CONFIG, col, gl: w.gl,
    ctx: { order: w.rows, nav: w.rows.map((r) => r.s.id), visible: w.rows, gl: targets, queue: attentionQueue(w.rows, w.known ?? {}, targets) },
    peek: (id) => (id === 'id-2' || id === 'id-1' || id === 'old-1' ? peekItems : []),
    recap: () => w.recap ?? null,
    timeline: () => null,
    insights: () => null,
    log: () => null,
  };
}

/** The mockup's morning: two sessions waiting or working, one idle, one failed pipeline with nobody on it. */
function busy(command = 'pnpm db:migrate --filter till-api', raw?: string): World {
  const s1 = session(1, 'Refund rounding', 'needs-you', { reason: { kind: 'permission', detail: command, tool: 'Bash' } });
  const s2 = session(2, 'Online payments', 'working', { summary: 'end-to-end tests, 94 of 231', phase: { id: 'harden', emoji: '🧪', source: 'tool', since: NOW } });
  const s3 = session(3, 'Till offline mode', 'working', { summary: 'editing sync-queue.ts' });
  const s4 = session(5, 'Stock alerts', 'idle', { since: NOW - 3600_000 });
  return {
    rows: [
      owning(s1, [rounding], { channel: channel(pending(command, 'abcde', raw)), costUsd: 3.2, ctxPct: 41 }),
      owning(s2, [payments], {
        costUsd: 14, ctxPct: 63, ctxTokens: 126_000, coldInMs: 4 * MIN,
        info: { repoRoot: '/w/till-app', branch: 'feat/231', worktree: 'online-payments', devStack: { ports: { web: 4010, api: 4020 }, running: true, startedBy: 'this-session' }, handoff: { path: '/w/h.md', nextStep: 'Ask Ana to review.', ageMs: MIN, stale: false } },
      }),
      row(s3, { costUsd: 6.4, ctxPct: 22 }),
      row(s4),
    ],
    gl: glData([glmr(rounding, s1), glmr(payments, s2), glmr(scanner, null, { ci: redEntry(scanner), trace: ['await expect(basket.items).toHaveCount(1)', 'expected 1 item in the basket, received 0'] })], {
      lines: [todo(1, 240, 'ana', 'Offline receipts'), todo(2, 241, 'marc', 'Shorter login'), todo(3, 242, 'project_5_bot_ab12', 'Bump dependencies')],
      counts: { reviews: 3, todos: 0 }, pinned: [APP], lanes: { [APP]: stagingLane() },
    }),
    resume: [],
    recap: { dayStart: NOW, until: NOW, merged: [], releases: [], opened: [], sessions: [], activeMs: 474 * MIN, mineWaiting: [], forMe: [asked(240, 'ana', 'Offline receipts'), asked(241, 'marc', 'Shorter login'), asked(242, 'project_5_bot_ab12', 'Bump dependencies')], resume: [], waitingToShip: [], costUsd: 33 },
  };
}

const morningWorld = (): World => ({
  rows: [],
  gl: glData([], { pinned: [APP], lanes: { [APP]: stagingLane() } }),
  resume: [
    ended('old-1', 'Bundle size guard'),
    ended('old-2', 'Export for accountants', { mr: resumeMr(224, 'open', '!224 open'), mrs: [resumeMr(224, 'open', '!224 open')] }),
    ended('old-3', 'Closing titles', { mr: resumeMr(219, 'merged-not-staging', '!219 merged · not on staging'), mrs: [resumeMr(219, 'merged-not-staging', '!219 merged · not on staging')] }),
    ended('old-4', 'Dismissed idea', { dismissed: true }),
  ],
});

// ---------- helpers ----------

interface Run { m: BoardModel; s: BoardState; w: number; h: number }
const start = (world: World, w = 140, h = 38): Run => {
  const m = board.model(source(world));
  return { m, s: board.draw(m, board.init(), w, h).state, w, h };
};
const screen = (r: Run): string[] => board.draw(r.m, r.s, r.w, r.h).cv.plain();
const text = (r: Run): string => screen(r).join('\n');
const redraw = (r: Run): void => { r.s = board.draw(r.m, r.s, r.w, r.h).state; };
/** Press keys as the shell would: draw after each. Returns the last Act. */
function press(r: Run, ...keys: Array<Key | string>): Act | null {
  let act: Act | null = null;
  for (const k of keys) {
    const step = board.key(r.m, r.s, typeof k === 'string' ? { t: 'char', ch: k } : k);
    act = step?.act ?? null;
    if (step) r.s = step.state;
    redraw(r);
  }
  return act;
}
const select = (r: Run, id: string): void => { r.s = board.open(r.m, r.s, id); redraw(r); };
const down: Key = { t: 'down' };
const enter: Key = { t: 'enter' };
const right: Key = { t: 'right' };
const esc: Key = { t: 'esc' };
const left: Key = { t: 'left' };
const up: Key = { t: 'up' };
/** The list alone, without the line and the detail to its right. */
const listed = (r: Run): string[] => screen(r).map((l) => l.split('│')[0].trimEnd());
const listRow = (r: Run, what: RegExp): string => listed(r).find((l) => what.test(l)) ?? '';
const list = (r: Run): string => listed(r).join('\n');
const action = (a: Act | null) => (a && (a.t === 'do' || a.t === 'confirm') ? a.action : null);
const command = (r: Run, cmd: string) => board.commands(r.m, r.s).find((c) => c.cmd === cmd)!;

// ---------- the board ----------

test('what needs you, the sessions and the releases from the first row on, never wider than the screen', () => {
  for (const [w, h] of SIZES) {
    const r = start(busy(), w, h);
    const out = text(r);
    for (const line of board.draw(r.m, r.s, w, h).cv.lines()) assert.equal(visibleWidth(line), w);
    assert.match(screen(r)[0], /^ {2}Needs you/);
    assert.match(out, /1 [● ‖]*Refund rounding/);
    assert.match(out, /pnpm db:migrate --filter till-api/);
    assert.match(out, /Sessions/);
    assert.match(out, /Online payments/);
    assert.match(list(r), /Releases ─+\n +till-app/);
    assert.doesNotMatch(list(r), /\n\n\n[^\n]*\S[\s\S]*Releases/, 'one blank at most between sections');
    assert.match(screen(r)[h - 1], /GitLab read 15s ago/);
    assert.ok(board.draw(r.m, r.s, w, h).hints.length <= 5);
  }
});

test('one line per session: a table with headings when wide, the six marks when narrower, a sign when narrowest', () => {
  const table = start(busy(), 240, 55);
  assert.match(list(table), /# +session +now +merge request +state +age +cost/);
  assert.match(listRow(table, /Online payments/), /end-to-end tests, 94 of 231 +!231 1 of 2 jobs done +working +4m +\$14$/, 'what it is doing and where its merge request stands, in words');
  assert.match(listRow(table, /Till offline mode/), /editing sync-queue\.ts +no MR yet +working/);
  assert.match(listRow(table, /Stock alerts/), /idle for 1h +no MR yet +idle +1h$/);
  assert.doesNotMatch(list(table), /●◐|··/, 'no marks to decode beside the words');
  const wide = start(busy(), 180, 55);
  assert.match(listRow(wide, /Online payments/), /working +●◐···· +4m +\$14$/);
  const mid = start(busy(), 140, 38);
  assert.match(listRow(mid, /Online payments/), /2 +● +🧪 Online payments +4m$/, 'a sign stands for the word, the marks go first');
  const two = [session(1, 'First', 'working'), session(2, 'Second', 'working')].map((x) => row(x));
  const r = start({ rows: two, gl: null, resume: [] });
  const at = (what: RegExp) => listed(r).findIndex((l) => what.test(l));
  assert.equal(at(/Second/) - at(/First/), 1, 'no blank line between rows');
  assert.doesNotMatch(listRow(r, /First/), /●●|··/, 'no marks without a merge request');
});

test('the detail beside the list is the conversation, and follows the arrows', () => {
  // wide enough for the line of facts to stay whole beside the table
  const r = start(busy(), 300, 55);
  select(r, 'id-2');
  assert.match(text(r), /You: Keep the basket when the bank refuses a card/);
  assert.match(text(r), /⚙ 2 tool calls/);
  assert.match(text(r), /keeps the basket when the bank refuses/);
  assert.doesNotMatch(text(r), /\*\*/);
  assert.match(text(r), /2 · 🧪 Online payments/);
  assert.match(text(r), /Working for 4m · end-to-end tests, 94 of 231 · harden · till-app, worktree online-payments · \$14\.00 · context 63%, 126k tokens/);
  assert.match(text(r), /!231 1 of 2 jobs done ━+/, 'the green bar of the running checks');
  press(r, down);
  assert.equal(r.s.sel, 'line:id-3');
  assert.doesNotMatch(text(r), /context 63%/);
  assert.match(text(r), /editing sync-queue\.ts/);
});

test('nothing is said twice in the figures, and a next step that is cut says so', () => {
  const w = busy();
  w.rows = w.rows.map((x) => (x.s.id === 'id-3'
    ? { ...x, groupLabel: 'sync', s: { ...x.s, backgroundTasks: 5, reason: { kind: 'background' as const, detail: '5 background' } },
      info: { repoRoot: '/w/sync', branch: 'feat/sync', worktree: 'sync', handoff: { path: '/w/h.md', nextStep: 'Then the offline queue. '.repeat(30), ageMs: MIN, stale: false } } }
    : x));
  const r = start(w, 140, 38);
  select(r, 'id-3');
  assert.match(text(r), /5 background tasks/);
  assert.equal(text(r).match(/5 background/g)?.length, 1);
  assert.doesNotMatch(text(r), /worktree sync/);
  assert.match(text(r), /Next: Then the offline queue\.[\s\S]*…$/m);
});

test('a long conversation shows its end; → puts the keys in the detail, ↑ reads back, ← returns', () => {
  const w = busy();
  const src = source(w);
  src.peek = () => [{ k: 'assistant', text: Array.from({ length: 80 }, (_, i) => 'paragraph ' + (i + 1)).join('\n\n') }];
  const m = board.model(src);
  const r: Run = { m, s: board.draw(m, board.open(m, board.init(), 'id-3'), 140, 38).state, w: 140, h: 38 };
  assert.match(text(r), /paragraph 80$/m);
  assert.doesNotMatch(text(r), /paragraph 1$/m);
  assert.match(text(r), /↑ \d+ lines above/);
  press(r, right);
  assert.equal(r.s.open, 'id-3');
  assert.match(list(r), /Till offline mode/, 'the list stays beside it');
  assert.ok(board.draw(r.m, r.s, r.w, r.h).hints.some(([k]) => k === ';'));
  press(r, up, up);
  assert.doesNotMatch(text(r), /paragraph 80$/m);
  assert.match(text(r), /↓ 6 below/);
  for (let i = 0; i < 100; i++) press(r, up);
  assert.match(text(r), /paragraph 1$/m);
  for (let i = 0; i < 100; i++) press(r, down);
  assert.match(text(r), /paragraph 80$/m);
  press(r, up, left);
  assert.equal(r.s.open, null);
  assert.equal(r.s.sel, 'line:id-3');
  assert.match(text(r), /paragraph 80$/m);
});

test('the queue, the gates and people need you; a bot review does not count; space lands on each', () => {
  const r = start(busy(), 200, 55);
  assert.deepEqual(r.m.calls.map((c) => c.type), ['ask', 'gate', 'red', 'reviews']);
  const out = text(r);
  assert.match(out, /2 merges ready/);
  assert.match(out, /checks failed/);
  assert.match(out, /also red on master/);
  assert.match(out, /2 reviews/);
  assert.doesNotMatch(out, /bot_ab12|Bump dependencies/);
  assert.equal(list(r).match(/Refund rounding/g)?.length, 1, 'a session that calls is listed once');
  assert.ok(!board.draw(r.m, r.s, 200, 55).hits.some((h) => h.id === 'line:id-1'));
  select(r, 'call:reviews');
  assert.match(text(r), /from ana, marc/);
  select(r, 'mr:' + APP + '!226');
  assert.equal(r.s.sel, 'call:mr:' + APP + '!226');
  select(r, 'id-3');
  assert.equal(r.s.sel, 'line:id-3');
});

test('the reviews are a list to go into: enter and o open one, y copies it, left comes back', () => {
  const r = start(busy());
  select(r, 'call:reviews');
  assert.equal(press(r, right), null);
  assert.equal(r.s.sel, 'review:0');
  press(r, down);
  const url = 'https://git.example.com/shop/till-app/-/merge_requests/241';
  assert.deepEqual(action(press(r, enter)), { t: 'gl-link', kind: 'open', url, label: 'till-app!241' });
  assert.equal((action(press(r, 'o')) as { url: string }).url, url);
  assert.equal((action(press(r, 'y')) as { kind: string }).kind, 'copy-url');
  press(r, down, down);
  assert.equal(r.s.sel, 'review:1', 'the arrows stay inside');
  press(r, left);
  assert.equal(r.s.sel, 'call:reviews');
});

test('the detail says where each merge request is and what happens next', () => {
  const r = start(busy());
  assert.match(text(r), /waits for a reviewer/);
  select(r, 'id-2');
  assert.match(text(r), /1 of 2 jobs done/);
  select(r, 'mr:' + APP + '!226');
  assert.match(text(r), /Checks failed 12m ago[\s\S]*shard 3[\s\S]*default branch fails this job too/);
  assert.equal(r.m.lines.find((l) => l.id === 'id-2')!.mr!.iid, 231);
});

test('a session that is not a call says more only for what its merge request asks', () => {
  const w = busy();
  const stuck = mr(233, 'Till receipts', pipeline('success'), { conflicts: true });
  const six = session(6, 'Receipts', 'idle');
  w.rows.push(owning(six, [stuck]));
  w.gl = { ...w.gl!, mrs: [...w.gl!.mrs, glmr(stuck, six)] };
  const r = start(w);
  const rows = listed(r);
  const at = rows.findIndex((l) => l.includes('Receipts'));
  assert.match(rows[at] + '\n' + rows[at + 1], /!233 conflicts, needs a rebase/);
  const calm = rows.findIndex((l) => l.includes('Till offline mode'));
  assert.doesNotMatch(rows[calm] + '\n' + rows[calm + 1].replace(/^ +5.*/, ''), /!\d/);
});

test('each release is one line: its version and state; enter shows it in Ship, o opens it, y still copies the gate command', () => {
  const w = busy();
  const r = start(w, 200, 55);
  assert.match(listRow(r, /till-app +prod/), /till-app +prod v1\.115$/, 'what the gate card says is not said again');
  press(r, { t: 'end' });
  assert.equal(r.s.sel, 'rel:' + APP);
  assert.match(text(r), /Waiting for staging \(2\)[\s\S]*!219 +one/);
  assert.deepEqual(press(r, enter), { t: 'go', view: 'ship', open: 'rail:' + APP });
  assert.deepEqual(action(press(r, 'o')), { t: 'gl-link', kind: 'open', url: 'https://git.example.com/shop/till-app/-/pipelines/700', label: 'till-app' });
  assert.equal((action(press(r, 'y')) as { text: string }).text, 'glab api -X POST projects/shop%2Ftill-app/jobs/55/play');

  const lane = stagingLane();
  lane.lane.master.gate = null;
  w.gl = { ...w.gl!, lanes: { [APP]: lane } };
  const calm = start(w, 200, 55);
  assert.match(listRow(calm, /till-app +prod/), /2 to ship$/);
  calm.s = board.open(calm.m, calm.s, 'project:' + APP);
  redraw(calm);
  assert.equal(calm.s.sel, 'rel:' + APP, 'a project another page names lands on its release');
});

test('cord stages of a merged merge request follow the ship track', () => {
  const link = rowLinks([{ session: 'x', project: APP, iid: 219, key: linkKey(APP, 219), source: 'manual', at: NOW }], [], { m: { mrKey: APP + '!219', projectPath: APP, iid: 219, title: 't', webUrl: '', targetBranch: 'master', mergedAt: NOW, commitSha: 'a1', fetchedAt: NOW } as never })[0];
  const ship = (staging: string, onProduction: boolean | null = false) => ({ key: link.key, iid: 219, title: '', text: 'merged ▸ staging', onProduction, track: [{ g: '✓', tone: 'ok' as const }, { g: '✓', tone: 'ok' as const }, { g: '✓', tone: 'ok' as const }, { g: staging, tone: 'wait' as const }] as never });
  const merged = { ...link, open: false, urgency: 'merged' as const };
  const cord = (g: string, prod: boolean | null = false) => { const c = cordOfMr(merged, ship(g, prod), null, { now: NOW }); return [c.at, c.end, c.note]; };
  assert.deepEqual(cord('⏸'), [4, '‖', 'waits for you']);
  assert.deepEqual(cord('✓'), [4, '●', 'on staging']);
  assert.deepEqual(cord('✗'), [4, '✗', 'staging deploy failed']);
  assert.deepEqual(cord('✓', true), [5, '●', 'on production']);
});

test('a allows only the request whose whole command is on screen', () => {
  const r = start(busy());
  assert.equal(r.s.shown, 'abcde');
  assert.deepEqual(action(press(r, 'a')), { t: 'channel-verdict', id: 'id-1', requestId: 'abcde', behavior: 'allow', tool: 'Bash' });
  redraw(r);
  assert.equal((action(press(r, 'd')) as { behavior: string }).behavior, 'deny');
});

test('a does nothing when the command is too long for the screen, was cut, hides characters, or the request changed', () => {
  const long = ('echo ' + 'x'.repeat(70) + ' && ').repeat(40) + 'rm -rf /tmp/scratch';
  const cases: Array<[string, World]> = [
    ['too long', busy(long)],
    ['cut preview', busy('ls', '{"command":"pnpm db:migrate --filter till-api --and-much-mo')],
    ['ellipsis', busy('ls', JSON.stringify({ command: 'pnpm db:migrate …' }))],
    ['hidden characters', busy('ls ‮ -la')],
  ];
  for (const [name, world] of cases) {
    const r = start(world, 100, 30);
    assert.equal(r.s.shown, null, name);
    assert.equal(press(r, 'a')?.t, 'flash', name);
    assert.match(text(r), /[Aa]nswer in its tab|read it in its tab/, name);
    select(r, 'id-1');
    press(r, right);
    assert.equal(press(r, 'a')?.t, 'flash', name + ' (opened)');
  }
  const r = start(busy());
  r.m = board.model(source({ ...busy(), rows: busy().rows.map((x) => (x.s.id === 'id-1' ? { ...x, channel: channel(pending('rm -rf /', 'zzzzz')) } : x)) }));
  const stale = board.key(r.m, r.s, { t: 'char', ch: 'a' })!;
  assert.equal(stale.act?.t, 'flash');
});

test('a needs the selection on the call or its line, and a live channel', () => {
  const r = start(busy());
  select(r, 'id-3');
  assert.equal(press(r, 'a')?.t, 'flash');
  assert.doesNotMatch(text(r), /a allow/);
  const w = busy();
  w.rows = w.rows.map((x) => ({ ...x, channel: null }));
  const none = start(w);
  assert.match(text(none), /Answer in its tab/);
  assert.equal(press(none, 'a')?.t, 'flash');
  assert.equal(press(none, 'r')?.t, 'flash');
});

test('a narrow window shows one side: a answers nothing until the request is opened, nor behind the action list', () => {
  const r = start(busy(), 90, 30);
  assert.equal(r.s.shown, null);
  assert.equal(press(r, 'a')?.t, 'flash');
  press(r, right);
  assert.doesNotMatch(text(r), /Till offline mode/, 'alone on the window');
  assert.equal(r.s.shown, 'abcde');
  press(r, ';');
  assert.equal(r.s.shown, null, 'the action list may cover the request');
  assert.equal(press(r, 'a')?.t, 'flash');
});

test('r writes into the session that has a channel', () => {
  const r = start(busy());
  const ask = press(r, 'r');
  assert.equal(ask?.t, 'ask');
  assert.deepEqual(action((ask as Extract<Act, { t: 'ask' }>).then('use the staging base')), { t: 'channel-say', id: 'id-1', text: 'use the staging base' });
});

test('keys ask for the existing actions', () => {
  const r = start(busy());
  select(r, 'id-2');
  assert.deepEqual(action(press(r, enter)), { t: 'focus', id: 'id-2' });
  assert.deepEqual(action(press(r, 'p')), { t: 'pin', id: 'id-2' });
  assert.deepEqual(press(r, 'm'), { t: 'go', view: 'ship', open: 'mr:' + APP + '!231' });
  assert.deepEqual(action(press(r, 'o')), { t: 'gl-link', kind: 'open', url: payments.webUrl, label: '!231' });
  assert.equal((action(press(r, 'y')) as { kind: string }).kind, 'copy-url');
  const rename = press(r, 'n') as Extract<Act, { t: 'ask' }>;
  assert.equal(rename.value, 'Online payments');
  assert.deepEqual(action(rename.then('Payments')), { t: 'rename', id: 'id-2', name: 'Payments' });
  const phase = press(r, 'e') as Extract<Act, { t: 'pick' }>;
  assert.deepEqual(action(phase.options[0].act), { t: 'phase', id: 'id-2', arg: 'exploring' });
  // no pipeline data was read for !231: the command says so instead of doing nothing
  assert.match((press(r, 'M') as { text: string }).text, /no pipeline data/);
  select(r, 'mr:' + APP + '!226');
  assert.deepEqual(action(press(r, 's')), { t: 'ci', id: 'mr:' + APP + '!226', kind: 'brief' });
  assert.deepEqual(action(press(r, 'Z')), { t: 'snooze', id: 'mr:' + APP + '!226', mode: 'change' });
});

test('every command of the Board is in ctrl+k, and one that cannot run says why', () => {
  const wanted = ['focus', 'phase', 'rename', 'suggest', 'pin', 'archive', 'show-archived', 'group', 'resume', 'resume-all', 'dismiss', 'show-dismissed', 'link-mr', 'unlink-mr', 'jump',
    'ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge', 'snooze:time', 'snooze:change', 'open', 'copy-url',
    'write:draft', 'write:reviewer', 'write:label-add', 'write:label-remove', 'write:resolve'];
  for (const world of [busy(), morningWorld(), { rows: [], gl: null, resume: [] }]) {
    const r = start(world);
    assert.deepEqual(wanted.filter((c) => !board.commands(r.m, r.s).some((x) => x.cmd === c)), []);
  }
  const r = start(busy());
  select(r, 'id-2');
  assert.deepEqual(action(command(r, 'archive').act), { t: 'archive', id: 'id-2' });
  const suggest = command(r, 'suggest').act as Extract<Act, { t: 'ask' }>;
  assert.deepEqual([suggest.session, suggest.asking], ['id-2', true]);
  const link = command(r, 'link-mr').act as Extract<Act, { t: 'ask' }>;
  assert.deepEqual(action(link.then('!240')), { t: 'mr-link', id: 'id-2', text: '!240', off: false });
  const unlink = command(r, 'unlink-mr').act as Extract<Act, { t: 'ask' }>;
  assert.equal(unlink.value, '231');
  assert.equal(command(r, 'ci:retry').act.t, 'flash');
  assert.equal(command(r, 'resume').act.t, 'flash');
});

test('groups, archived sessions and the filter', () => {
  const w = busy();
  w.rows = w.rows.map((x) => (x.s.id === 'id-3' ? { ...x, archived: true } : x));
  const r = start(w, 200, 55);
  assert.doesNotMatch(text(r), /Till offline mode/);
  assert.match(text(r), /1 archived/);
  select(r, 'id-5');
  press(r, down);
  assert.equal(r.s.sel, 'archived');
  press(r, enter);
  assert.match(listRow(r, /Till offline mode/), /archived/);
  r.s = board.open(r.m, r.s, 'cmd:show-archived');
  redraw(r);
  assert.equal(listRow(r, /Till offline mode/), '');
  assert.match(list(r), /Sessions/);
  press(r, 'G');
  assert.doesNotMatch(list(r), /Sessions/);
  assert.match(list(r), /^ {2}till-app$/m);
  assert.equal(press(r, 'g'), null, 'g is the shell\'s');
  for (const ch of ['/', 'f']) assert.equal((press(r, ch) as Extract<Act, { t: 'ask' }>).t, 'ask');
  const ask = press(r, '/') as Extract<Act, { t: 'ask' }>;
  const go = ask.then('stock') as Extract<Act, { t: 'go' }>;
  r.s = board.open(r.m, r.s, go.open!);
  redraw(r);
  assert.match(text(r), /Stock alerts/);
  assert.equal(r.s.sel, 'line:id-5', 'the first match is selected');
  assert.doesNotMatch(list(r), /Online payments|merges ready|reviews/, 'what does not match hides, the calls too');
  press(r, esc);
  assert.match(text(r), /Online payments/);
});

test('after a filter the first match is selected, and Reopen all takes the matches only', () => {
  const r = start(morningWorld(), 140, 55);
  const filter = (q: string) => { r.s = board.open(r.m, r.s, 'filter:' + q); redraw(r); };
  filter('titles');
  assert.equal(r.s.sel, 'call:gate:staging:' + APP, 'the gate holds a match');
  filter('size guard');
  assert.equal(r.s.sel, 'res:old-1');
  assert.equal(press(r, enter)?.t, 'confirm');
  filter('!2');
  assert.match(list(r), /Reopen all 2/);
  const all = command(r, 'resume-all').act as Extract<Act, { t: 'confirm' }>;
  assert.match(all.text, /matching "!2"/);
  assert.deepEqual((action(all) as { ids: string[] }).ids, ['old-2', 'old-3']);
});

test('sessions to resume and merge requests with no session are listed, and fold into a row only when they do not fit', () => {
  const resume = Array.from({ length: 20 }, (_, i) => ended('old-' + i, 'Ended work ' + i));
  const loose = Array.from({ length: 6 }, (_, i) => glmr(mr(300 + i, 'Loose change ' + i, pipeline('success'))));
  const world: World = { rows: [], gl: glData(loose), resume };
  const tall = start(world, 200, 55);
  assert.match(list(tall), /To resume \(20\) ─+ +Reopen all 20/);
  assert.match(list(tall), /Ended work 19[\s\S]*Merge requests with no session \(6\)[\s\S]*Loose change 5/);
  press(tall, { t: 'home' });
  assert.equal(tall.s.sel, 'resume-all');
  assert.equal(press(tall, enter)?.t, 'confirm');

  const middle = start(world, 140, 16);
  assert.doesNotMatch(list(middle), /Ended work/, 'the sessions to resume fold first');
  assert.match(list(middle), /Loose change 5/);
  const short = start(world, 140, 10);
  assert.match(list(short), /To resume \(20\)/);
  assert.doesNotMatch(list(short), /Ended work|Loose change/);
  assert.match(list(short), /6 merge requests with no session/);
  assert.equal(short.s.sel, 'resume');
  press(short, right);
  assert.equal(short.s.sel, 'res:old-0');
  assert.match(text(short), /Ended work 0/);
  assert.equal(press(short, enter)?.t, 'confirm');
  press(short, left);
  assert.equal(short.s.sel, 'resume');
  short.s = board.open(short.m, short.s, 'filter:work 7');
  redraw(short);
  assert.equal(short.s.sel, 'res:old-7');
});

test('ctrl+k finds each session by number, title or branch, and each session to resume', () => {
  const r = start(busy());
  const quiet = board.commands(r.m, r.s).filter((c) => c.quiet);
  const two = quiet.find((c) => c.label === '#2 Online payments')!;
  assert.match(two.words!, /session line till-app feat\/231/);
  assert.deepEqual(two.act, { t: 'go', view: 'board', open: 'id-2' });
  const m = start(morningWorld());
  const old = board.commands(m.m, m.s).filter((c) => c.quiet);
  assert.equal(old.length, 4);
  const gone = old.find((c) => c.label.includes('Dismissed idea'))!;
  m.s = board.open(m.m, m.s, (gone.act as Extract<Act, { t: 'go' }>).open!);
  redraw(m);
  assert.equal(m.s.sel, 'res:old-4');
  assert.match(text(m), /Dismissed idea/);
});

test('many lines with long titles: the selection stays on screen and the counts say what is above and below', () => {
  const rows = Array.from({ length: 60 }, (_, i) => row(session(i + 1, '🧪 Réécriture de la clôture de caisse numéro ' + String(i + 1).padStart(2, '0') + ' avec des accents', 'working')));
  for (const [w, h] of SIZES) {
    const r = start({ rows, gl: null, resume: [] }, w, h);
    assert.match(list(r), /↓ \d+/);
    for (let i = 0; i < 59; i++) press(r, down);
    assert.equal(r.s.sel, 'line:id-60');
    assert.match(listRow(r, /▌/), /60 .*Réécriture/);
    assert.match(list(r), /↑ \d+/);
    assert.doesNotMatch(list(r), /↓ \d+/);
    for (const line of board.draw(r.m, r.s, w, h).cv.lines()) assert.equal(visibleWidth(line), w);
    for (let i = 0; i < 59; i++) press(r, up);
    assert.equal(r.s.sel, 'line:id-1');
    assert.doesNotMatch(list(r), /↑ \d+/);
  }
});

test('a line that starts calling takes the selection with it', () => {
  const calm = busy();
  calm.rows = calm.rows.map((x) => (x.s.id === 'id-1' ? { ...x, s: { ...x.s, state: 'working' as const, reason: null }, channel: null } : x));
  const r = start(calm);
  select(r, 'id-1');
  assert.equal(r.s.sel, 'line:id-1');
  r.m = board.model(source(busy()));
  redraw(r);
  assert.equal(r.s.sel, 'call:id-1');
  assert.equal(seen(r.s), 'id-1');
});

test('the selection moves to a neighbour when its line leaves', () => {
  const r = start(busy());
  select(r, 'id-3');
  r.m = board.model(source({ ...busy(), rows: busy().rows.filter((x) => x.s.id !== 'id-3') }));
  redraw(r);
  assert.ok(r.s.sel);
  assert.notEqual(r.s.sel, 'line:id-3');
});

test('a click selects, a second click opens', () => {
  const r = start(busy());
  const hit = board.draw(r.m, r.s, r.w, r.h).hits.find((h) => h.id === 'line:id-2')!;
  assert.ok(hit);
  r.s = board.click(r.m, r.s, hit.id)!.state;
  assert.equal(r.s.open, null);
  r.s = board.click(r.m, r.s, hit.id)!.state;
  assert.equal(r.s.open, 'id-2');
});

// ---------- the opened line ----------

test('the opened session: conversation, figures, next step; the actions behind ;', () => {
  for (const [w, h] of SIZES) {
    const r = start(busy(), w, h);
    select(r, 'id-2');
    press(r, right);
    const out = text(r);
    for (const line of board.draw(r.m, r.s, w, h).cv.lines()) assert.equal(visibleWidth(line), w);
    assert.match(out, /2 · 🧪 Online payments/);
    assert.match(out, /keeps the basket/);
    assert.match(out, /!231 1 of 2 jobs done/);
    assert.match(out, /63%, 126k tokens/);
    assert.match(out, /\$14\.00/);
    assert.match(out, /:4010 :4020/);
    assert.match(out, /online-payments/);
    assert.match(out, /Next: Ask Ana to review\./);
    assert.doesNotMatch(out, /Go to its tab|Tear down/);
    assert.deepEqual(action(press(r, enter)), { t: 'focus', id: 'id-2' });
    press(r, ';');
    assert.match(text(r), /Go to its tab/);
    press(r, down);
    assert.equal(r.s.action, 1);
    press(r, left);
    assert.equal(r.s.menu, false);
    assert.equal(r.s.open, 'id-2', 'left closes the actions first');
    press(r, esc);
    assert.equal(r.s.open, null);
  }
});

test('the action list has every action and scrolls to the last one; a click runs it', () => {
  const r = start(busy(), 100, 16);
  select(r, 'id-2');
  press(r, right, ';');
  for (let i = 0; i < 40; i++) press(r, down);
  assert.match(text(r), /Tear down its worktree/);
  assert.match(text(r), /↑ \d+/);
  assert.deepEqual(action(press(r, enter)), { t: 'teardown-plan', id: 'id-2' });
  press(r, ';');
  const hit = board.draw(r.m, r.s, r.w, r.h).hits.find((h) => h.id === 'act:0')!;
  assert.ok(hit);
  assert.deepEqual(action(board.click(r.m, r.s, hit.id)!.act ?? null), { t: 'focus', id: 'id-2' });
});

test('the opened request is shown in full and a answers it there', () => {
  const command = 'pnpm db:migrate --filter till-api\nand-then   keep   spaces --with "quotes"';
  const r = start(busy(command));
  select(r, 'id-1');
  press(r, right);
  assert.match(text(r), /It asks to use Bash/);
  assert.match(text(r), /and-then {3}keep {3}spaces --with "quotes"/);
  assert.equal((action(press(r, 'a')) as { requestId: string }).requestId, 'abcde');
});

test('a red merge request with no session: the jobs over time, the saved failure lines and sending it to a session', () => {
  for (const [w, h] of SIZES) {
    const r = start(busy(), w, h);
    select(r, 'mr:' + APP + '!226');
    press(r, right);
    const out = text(r);
    for (const line of board.draw(r.m, r.s, w, h).cv.lines()) assert.equal(visibleWidth(line), w);
    assert.match(out, /!226 Barcode scanner on iPad/);
    assert.match(out, /probably not your change/);
    assert.match(out, /How the pipeline ran/);
    assert.match(out, /✗ shard 3/);
    assert.match(out, /4m 12s/);
    assert.match(out, /▆/);
    assert.match(out, /received 0/);
    assert.match(out, /default branch fails this job too/);
    assert.equal((action(press(r, enter)) as { kind: string }).kind, 'open');
    press(r, ';');
    assert.match(text(r), /Send it to a session/);
    press(r, ';');
    const pick = press(r, 'r') as Extract<Act, { t: 'pick' }>;
    assert.deepEqual(pick.options.map((o) => o.label), ['1 Refund rounding']);
    const ask = pick.options[0].act as Extract<Act, { t: 'ask' }>;
    assert.match(ask.value!, /Checks failed on !226 \(job shard 3\)/);
    assert.deepEqual(action(ask.then(ask.value!)), { t: 'channel-say', id: 'id-1', text: ask.value! });
  }
});

// ---------- morning, resume, gates, off states ----------

test('with nothing live: the morning screen, with reopen behind a yes', () => {
  for (const [w, h] of SIZES) {
    const r = start(morningWorld(), w, h);
    const out = text(r);
    for (const line of board.draw(r.m, r.s, w, h).cv.lines()) assert.equal(visibleWidth(line), w);
    assert.match(out, /Good afternoon\. It is Monday 28 December\./);
    assert.match(out, /You left 3 sessions on Friday\./);
    assert.match(out, /To resume \(3\)/);
    assert.match(out, /Bundle size guard/);
    assert.match(out, /2 merges ready/);
    assert.doesNotMatch(out, /Dismissed idea/);
  }
  const r = start(morningWorld(), 140, 55);
  select(r, 'old-1');
  const act = press(r, enter);
  assert.equal(act?.t, 'confirm');
  assert.deepEqual(action(act), { t: 'resume', ids: ['old-1'] });
  assert.equal(press(r, 'R')?.t, 'confirm');
  assert.deepEqual(action(press(r, 'x')), { t: 'dismiss', id: 'old-1', on: true });
  assert.deepEqual(action(command(r, 'resume-all').act), { t: 'resume', ids: ['old-1', 'old-2', 'old-3'] });
  assert.match(text(r), /Reopen all 3/);
  assert.match(text(r), /Show 1 dismissed/);
  r.s = board.open(r.m, r.s, 'cmd:show-dismissed');
  redraw(r);
  assert.match(text(r), /Dismissed idea/);
  press(r, right);
  assert.match(text(r), /keeps the basket/);
  press(r, ';');
  assert.match(text(r), /Reopen it/);
});

test('a merged merge request short of staging is held by its gate, else folded into one row per project', () => {
  const r = start(morningWorld(), 140, 55);
  assert.doesNotMatch(text(r), /waiting for staging/);
  press(r, right);
  assert.equal(r.s.sel, 'line:mr:' + APP + '!219');
  assert.match(text(r), /Your merges waiting ─[\s\S]*!219/);
  const line = r.m.lines.find((l) => l.id === 'mr:' + APP + '!219')!;
  assert.deepEqual([line.cord.at, line.cord.end, line.cord.note], [4, '‖', 'waits for you']);
  assert.equal(line.sub, 'session ended Friday');
  press(r, right);
  assert.equal(r.s.open, 'mr:' + APP + '!219');

  const w = morningWorld();
  w.gl = glData([], { pinned: [APP] });
  const folded = start(w, 140, 55);
  assert.match(text(folded), /1 merged, waiting for staging/);
  select(folded, 'mr:' + APP + '!219');
  assert.match(text(folded), /!219 +Closing titles/);
});

test('open merge requests with no session are one line each, and red ones are not said twice', () => {
  const w = busy();
  w.gl = { ...w.gl!, mrs: [...w.gl!.mrs, glmr(mr(260, 'Loose one', pipeline('success'), { conflicts: true }))] };
  const r = start(w, 200, 55);
  assert.match(list(r), /Merge requests with no session \(1\) ─+\n +till-app +!260 +Loose one +conflicts, needs a rebase/, 'each says its project');
  assert.equal(list(r).match(/Barcode scanner/g)?.length, 1);
  select(r, 'mr:' + APP + '!260');
  assert.equal(r.s.sel, 'line:mr:' + APP + '!260');
});

test('a merge request with no session shows its pipeline beside the list, green or not', () => {
  const w = busy();
  const green = mr(261, 'Loose two', pipeline('success', [job(21, 'unit', 'test', 'success', NOW - 9 * MIN, 75)]));
  w.gl = { ...w.gl!, mrs: [...w.gl!.mrs, glmr(green)] };
  const r = start(w, 200, 55);
  select(r, 'mr:' + APP + '!261');
  assert.match(text(r), /How the pipeline ran[\s\S]*✓ unit +1m 15s +▆/);
});

test('the gate card copies the play command and nothing runs it', () => {
  const r = start(morningWorld());
  r.s = { ...r.s, sel: 'call:gate:staging:' + APP };
  redraw(r);
  const act = action(press(r, 'y')) as { t: string; text: string };
  assert.equal(act.t, 'copy');
  assert.equal(act.text, 'glab api -X POST projects/shop%2Ftill-app/jobs/55/play');
});

test('GitLab off, nothing read, nothing running: no invented values', () => {
  const r = start({ rows: [row(session(7, 'Solo', 'working'))], gl: null, resume: [] });
  const out = text(r);
  assert.match(out, /GitLab off/);
  assert.match(out, /Nothing needs you\./);
  assert.doesNotMatch(out, /\$|%|today/i);
  select(r, 'id-7');
  press(r, right);
  assert.match(text(r), /not read yet/);
  assert.match(text(r), /Nothing read yet\./);
  assert.match(text(r), /no merge request yet/);
  const empty = start({ rows: [], gl: null, resume: [] });
  assert.match(text(empty), /No session is running\./);
  assert.equal(press(empty, enter), null);
});

test('the status line keeps the warning when the screen is narrow', () => {
  const src = source(busy());
  src.col.warning = 'notifications are blocked for switchboard';
  src.col.quiet = true;
  const m = board.model(src);
  const last = board.draw(m, board.init(), 100, 30).cv.plain()[29];
  assert.match(last, /notifications are blocked/);
  assert.match(last, /quiet mode/);
  assert.match(last, /GitLab read/);
});

// ---------- the pieces ----------

test('wrapping keeps every character', () => {
  const command = 'git  commit -m "a    b" && ' + 'x'.repeat(50);
  assert.equal(hardWrap(command, 16).join(''), command);
  assert.ok(hardWrap(command, 16).every((l) => visibleWidth(l) <= 16));
});

test('a request is whole only when its arguments parse and everything in them shows', () => {
  assert.equal(requestView(pending('ls -la')).complete, true);
  assert.equal(requestView(pending('ls -la')).text, 'ls -la');
  const flagged = requestView(pending('ls', 'abcde', JSON.stringify({ command: 'ls', dangerouslyDisableSandbox: true })));
  assert.match(flagged.text, /dangerouslyDisableSandbox: true/);
  assert.equal(requestView(pending('', 'abcde', '{"command":"ls')).complete, false);
  assert.equal(requestView(pending('ls \x1b[2K')).complete, false);
});

// ---------- corrections from real data ----------

test('reviews come from the recap, which lists them all; without it the card says how many it cannot list', () => {
  const w = busy();
  const names = ['ana', 'marc', 'ines', 'noa', 'eli', 'sam', 'group_2_bot_ff'];
  w.recap = { ...w.recap!, forMe: names.map((n, i) => asked(300 + i, n, 'Change ' + i)) };
  const r = start(w, 200, 55);
  assert.match(text(r), /6 reviews/);
  const card = r.m.calls.find((c) => c.type === 'reviews')!;
  assert.deepEqual(card.reviews.map((x) => x.who), names.slice(0, 6));

  const unread = busy();
  unread.recap = null;
  unread.gl = { ...unread.gl!, lines: [todo(3, 242, 'project_5_bot_ab12', 'Bump dependencies')], counts: { reviews: 22, todos: 0 } };
  const none = start(unread, 200, 55);
  assert.match(text(none), /21 not listed/);
  none.s = board.open(none.m, none.s, 'call:reviews');
  redraw(none);
  assert.deepEqual(press(none, right), { t: 'go', view: 'ship' });
  unread.gl = { ...unread.gl!, lines: [todo(1, 240, 'ana', 'Offline receipts')] };
  const some = start(unread, 200, 55);
  select(some, 'call:reviews');
  assert.match(text(some), /1\+ reviews[\s\S]*21 more not listed/);
});

test('calls are exactly the cards in order, and open() takes each of them', () => {
  const r = start(busy(), 200, 55);
  const list = calls(r.m);
  assert.deepEqual(list.map((c) => c.view), ['board', 'board', 'board', 'board']);
  assert.deepEqual(list.map((c) => c.id), ['id-1', 'call:gate:staging:' + APP, 'mr:' + APP + '!226', 'call:reviews']);
  list.forEach((c, i) => {
    r.s = board.open(r.m, r.s, c.id);
    redraw(r);
    assert.equal(r.s.sel, r.m.calls[i].id);
  });
});

test('seen is what the user stands on, never what the view chose', () => {
  const r = start(busy());
  assert.equal(seen(r.s), null);
  select(r, 'id-2');
  assert.equal(seen(r.s), 'id-2');
  select(r, 'mr:' + APP + '!226');
  assert.equal(seen(r.s), 'mr:' + APP + '!226');
  select(r, 'call:gate:staging:' + APP);
  assert.equal(seen(r.s), null);
  press(r, down);
  assert.equal(seen(r.s), 'mr:' + APP + '!226');
  select(r, 'id-3');
  press(r, right);
  assert.equal(seen(r.s), 'id-3');
  press(r, esc);
  assert.equal(seen(r.s), 'id-3');
  r.m = board.model(source({ ...busy(), rows: busy().rows.filter((x) => x.s.id !== 'id-3') }));
  redraw(r);
  assert.equal(seen(r.s), null);
  const clicked = start(busy());
  clicked.s = board.click(clicked.m, clicked.s, 'line:id-2')!.state;
  assert.equal(seen(clicked.s), 'id-2');
});

test('the filter is asked with an empty line as an answer', () => {
  const r = start(busy());
  assert.equal((press(r, '/') as Extract<Act, { t: 'ask' }>).empty, true);
});

test('a pending call is announced once, under the last message, where the newest is', () => {
  const src = source(busy());
  src.peek = () => [{ k: 'tool', text: 'Read a.ts' }, { k: 'assistant', text: 'Short answer.' }, { k: 'pending', text: 'waiting on Bash: ls' }];
  const m = board.model(src);
  const lines = board.draw(m, board.open(m, board.init(), 'id-2'), 140, 55).cv.plain();
  const at = lines.findIndex((l) => l.includes('Running Bash: ls'));
  assert.ok(at > 0);
  assert.doesNotMatch(lines.join('\n'), /[Ww]aiting on/);
  assert.equal(lines.filter((l) => l.includes('Running Bash')).length, 1);
  assert.match(lines[at - 1], /Short answer\./);
  assert.match(lines[at - 2], /⚙ 1 tool call/);
});

test('a table in a message reads as columns, and escape sequences from a session never reach the screen', () => {
  const src = source(busy());
  src.peek = () => [{ k: 'assistant', text: '| Period | Size |\n| --- | --- |\n| May | 12 \x1b[2J\x1b]0;x\x07k |' }, { k: 'user', text: 'go \x1b[31mnow' }];
  const m = board.model(src);
  const d = board.draw(m, board.open(m, board.init(), 'id-2'), 140, 38).cv;
  const out = d.plain().join('\n');
  assert.match(out, /Period {3}Size/);
  assert.match(out, /May {3}12 k/);
  assert.match(out, /You: go now/);
  assert.doesNotMatch(out, /\x1b|\x07/);
});

test('a merge request with no session loses its conventional prefix only when the title does not fit', () => {
  const titled = (title: string): string => {
    const m = mr(250, title, pipeline('failed', [job(3, 'shard 3', 'end to end', 'failed', NOW - MIN, 30)]));
    return listRow(start({ rows: [], gl: glData([glmr(m, null, { ci: redEntry(m) })]), resume: [] }, 100, 30), /!250/);
  };
  const long = titled('fix(accounting): rounding of daily totals');
  assert.match(long, /rounding of daily/);
  assert.doesNotMatch(long, /fix\(accounting\)/);
  assert.match(titled('fix(tax): rates'), /fix\(tax\): rates/);
});

// ---------- the whole look: ctrl+k and the rename line, as the runner drives them ----------

/** Patchbay over one world, with one line of the Board open. */
function look(id: string, writes = true) {
  const world = busy();
  // as the collector joins them: a session carries the pipeline entry of its merge request, which the edits act on
  world.rows = world.rows.map((x) => (x.s.id === 'id-2' ? { ...x, ci: redEntry(payments) } : x));
  const src = source(world);
  src.col.cfg = { ...DEFAULT_CONFIG, gitlab: { ...DEFAULT_CONFIG.gitlab!, writeActions: writes } };
  const p = new Patchbay({ col: src.col, ctx: () => src.ctx, gl: () => src.gl, peek: src.peek, recap: src.recap, timeline: src.timeline, insights: src.insights, log: () => null }, 'true');
  const shown = (): string => p.draw(NOW, 140, 38, null).map(stripSgr).join('\n');
  shown();
  p.st = { ...p.st, states: { ...p.st.states, board: board.open(board.model({ ...src, cfg: src.col.cfg }), p.st.states.board as BoardState, id) } };
  shown();
  const hit = (...keys: Array<Key | string>) => keys.flatMap((k) => {
    const { actions } = p.key(typeof k === 'string' ? { t: 'char', ch: k } : k, NOW, null);
    shown();
    return actions;
  });
  return { p, shown, hit };
}
const tab: Key = { t: 'tab' };

test('a merge request edit from the Board goes to the line under the cursor, not to what Ship has selected', () => {
  assert.deepEqual(look('id-2').hit('?', ...'toggle draft', enter), [{ t: 'write', id: 'id-2', kind: 'draft', arg: null }]);
  const orphan = 'mr:' + APP + '!226';
  assert.deepEqual(look(orphan).hit('?', ...'toggle draft', enter), [{ t: 'write', id: orphan, kind: 'draft', arg: null }]);
  const off = look('id-2', false);
  assert.deepEqual(off.hit('?', ...'toggle draft', enter), []);
  assert.match(off.shown(), /writeActions/);
});

test('what acts on a selection is offered only on the view that shows it', () => {
  const l = look('id-2');
  l.hit(tab, '?', ...'rename');
  assert.match(l.shown(), /Nothing matches "rename"/);
});

test('tab in the rename line asks Haiku, says it is waiting, and never renames by itself', () => {
  const l = look('id-2');
  assert.deepEqual(l.hit('n', tab), [{ t: 'suggest-name', id: 'id-2' }]);
  assert.match(l.shown(), /asking Haiku/);
  assert.deepEqual(l.hit(enter), [], 'nothing to send yet');
  l.p.suggest('id-3', 'another session', '');
  assert.match(l.shown(), /asking Haiku/);
  l.p.suggest('id-2', 'payment basket', 'haiku suggests: payment basket');
  assert.match(l.shown(), /payment basket/);
  assert.deepEqual(l.hit(enter), [{ t: 'rename', id: 'id-2', name: 'payment basket' }]);
});

test('a name typed while Haiku thinks stays, a failure shows in the line, a closed line stays closed', () => {
  const typed = look('id-2');
  typed.hit('n', tab, 'x');
  typed.p.suggest('id-2', 'payment basket', '');
  assert.deepEqual(typed.hit(enter), [{ t: 'rename', id: 'id-2', name: 'x' }]);
  const failed = look('id-2');
  failed.hit('n', tab);
  failed.p.suggest('id-2', null, 'haiku produced no usable name');
  assert.match(failed.shown(), /haiku produced no usable name/);
  const closed = look('id-2');
  closed.hit('n', tab, esc);
  closed.p.suggest('id-2', 'payment basket', '');
  assert.doesNotMatch(closed.shown(), /payment basket/);
});

test('ctrl+k finds the suggestion by "haiku" and by "rename", and opens the waiting line', () => {
  const l = look('id-2');
  assert.deepEqual(l.hit('?', ...'haiku', enter), [{ t: 'suggest-name', id: 'id-2' }]);
  assert.match(l.shown(), /asking Haiku/);
  const other = look('id-2');
  other.hit('?', ...'rename');
  assert.match(other.shown(), /Suggest a name \(Haiku\)/);
});

test('one icon per name: the phase column wins over an older emoji the name still carries; no phase, the name keeps its own', () => {
  const w = busy();
  w.rows = [row(session(1, '📦 Refactor the till', 'working', { phase: { id: 'conflicts', emoji: '⚔️', source: 'tool', since: NOW } })), row(session(2, '🔥 Hot one', 'working'))];
  const out = list(start(w, 140, 38));
  assert.match(out, /⚔️ +Refactor the till/);
  assert.doesNotMatch(out, /📦/);
  assert.match(out, /🔥 Hot one/);
});

test('cloud sessions: after the local ones under their own heading, the phase from their merge request, their words in "now"', () => {
  const w = busy();
  const cloud = (n: number, title: string, o: Partial<Session> = {}) => session(n, title, 'done', { pid: null, tty: null, cwd: '', lastMessage: 'Plurals fixed, tests pass', cloud: { url: 'u', branch: null, repo: null, phase: '👷' }, ...o });
  w.rows = [row(cloud(1, 'Polish plurals')), row(session(2, 'Local work', 'working', { phase: { id: 'harden', emoji: '🧪', source: 'tool', since: NOW } })), owning(cloud(3, 'Card exit'), [rounding])];
  const r = start(w, 320, 55);
  const out = list(r);
  assert.match(out, /Sessions ─+\n[\s\S]*🧪 +Local work[\s\S]*Cloud ─+\n[\s\S]*Polish plurals/);
  assert.match(out, /👷 +Polish plurals +Plurals fixed, tests pass/);
  assert.match(listRow(r, /Card exit/), /📦|🚨|⚔️|✅/, 'its merge request says the phase');
  assert.match(listRow(r, /Polish plurals/), /not linked/, 'Claude reports no branch: "no MR yet" would be a guess');
  assert.doesNotMatch(listRow(r, /Polish plurals/), /no MR yet/);
  assert.doesNotMatch(out, /☁/);
  const order = board.commands(r.m, r.s).length && [r.s.sel];
  press(r, { t: 'down' });
  assert.notEqual(r.s.sel, order && order[0], 'the arrows walk the list');
});

test('a cloud session says nothing of a tab, a cost or a context', () => {
  const w = busy();
  w.rows = [row(session(1, 'Polish plurals', 'needs-you', { pid: null, tty: null, cwd: '', reason: { kind: 'question', detail: 'Which plural?' }, cloud: { url: 'u', branch: null, repo: null, phase: null } }))];
  const r = start(w, 200, 55);
  press(r, { t: 'right' });
  const out = text(r);
  assert.match(out, /Answer in the Claude app/);
  assert.equal(command(r, 'focus').label, 'Open in the Claude app');
  assert.doesNotMatch(out, /its tab|cost not read|context not read|no MR yet|no merge request yet/);
  assert.match(out, /no merge request linked/);
});
