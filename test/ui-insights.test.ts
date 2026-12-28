import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.ts';
import type { ReportEvent } from '../src/cost/report.ts';
import { Collector } from '../src/dash/run.ts';
import type { Key } from '../src/dash/keys.ts';
import { strWidth } from '../src/dash/text.ts';
import type { GlTabData } from '../src/dash/gltab.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import { burnWindows, windowQuota, type BurnData } from '../src/insights/burn.ts';
import { buildCi, slowJobs } from '../src/insights/ci.ts';
import { openReadings, type CostData } from '../src/insights/cost.ts';
import { heatmapData } from '../src/insights/heatmap.ts';
import { leadSummary, leadtimeData, leadtimeView } from '../src/insights/leadtime.ts';
import type { ReleasesData } from '../src/insights/releases.ts';
import { sessionLanes, swimSessions, type SwimlaneData } from '../src/insights/swimlane.ts';
import { spansOf } from '../src/insights/events.ts';
import { lastDays } from '../src/insights/charts.ts';
import type { InsightsView } from '../src/insights/types.ts';
import type { Session } from '../src/state/model.ts';
import { finding, insights, type InsightsModel, type InsightsState } from '../src/ui/views/insights.ts';
import type { Source } from '../src/ui/view.ts';

// Monday 28 December 2026, 15:27
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
const NOW = at(28, 15, 27);
const ch = (c: string): Key => ({ t: 'char', ch: c });
const PROJECT = 'shop/till-app';

const session = (n: number, title: string): Session => ({
  id: 'id-' + n, number: n, pid: null, tty: null, cwd: '/r/' + n, project: String(n), name: title, title, state: 'idle', reason: null,
  since: NOW - 60_000, ageMs: 60_000, ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null,
  lastActivityAt: NOW - 60_000, transcriptPath: null, startedAt: null, tab: null, sources: { hook: true, proc: false, agent: false }, healed: null,
});

const ev = (n: number, t: number, state: string): ReportEvent => ({ t, session: 'id-' + n, event: 'hook', state, cwd: '/r/' + n });
// three Tuesday-to-Thursday mornings, Tuesday 22 the busiest
const EVENTS: ReportEvent[] = [
  ev(1, at(22, 10), 'working'), ev(1, at(22, 10, 40), 'working'), ev(1, at(22, 11, 20), 'working'), ev(1, at(22, 12), 'done'),
  ev(2, at(22, 10, 30), 'working'), ev(2, at(22, 11, 10), 'done'),
  ev(1, at(23, 14), 'working'), ev(1, at(23, 14, 30), 'done'), ev(2, at(24, 9), 'working'), ev(2, at(24, 9, 20), 'done'),
  ev(3, at(28, 13), 'working'), ev(3, at(28, 13, 30), 'done'),
].sort((a, b) => a.t - b.t);

const url = (iid: number) => 'https://gitlab.example/shop/till-app/-/merge_requests/' + iid;
const merged = (iid: number, title: string, mergedAt: number): MergedEntry => ({
  projectPath: PROJECT, iid, title, url: url(iid), targetBranch: 'master', sourceBranch: 'b' + iid, confirmed: true, checks: 0, mergedAt, seenAt: mergedAt, stateKnown: true,
});

const leadOf = (mrs: Array<[iid: number, title: string, opened: number, mergedAt: number]>) => leadtimeData({
  now: NOW, days: 7, events: [],
  links: foldLinks(mrs.map(([iid, , opened]) => ({ session: 'gone', project: PROJECT, iid, source: 'created' as const, at: opened }))),
  fleet: [], merged: Object.fromEntries(mrs.map(([iid, title, , end]) => [String(iid), merged(iid, title, end)])),
  fleetEvents: [{ id: 'rel-1', mr: '', type: 'release-deployed', at: at(24, 15), projectPath: PROJECT, env: 'production', version: 'v1.250.0', sha: 'c'.repeat(40) }],
  facts: {}, deploys: [{ project: PROJECT, env: 'production', at: at(24, 15), sha: 'c'.repeat(40), version: 'v1.250.0' }],
});
// start to merge: 5h, 2h, 1h: the median is 2h
const leadtime = leadOf([[11, 'Barcode scanner on iPad', at(23, 9), at(23, 14)], [12, 'Offline receipts', at(24, 9), at(24, 11)], [13, 'Gift cards', at(23, 10), at(23, 11)]]);

const cost: CostData = {
  now: NOW, daysRecorded: 3, dayMs: lastDays(NOW, 7), perDay: [0, 41, 58, 36, 0, 0, 33], today: 33, week: 33, total: 168, quota: null, pending: 0,
  projects: [{ label: 'web-shop', total: 100, byDay: [0, 25, 35, 20, 0, 0, 20] }, { label: 'till-app', total: 68, byDay: [0, 16, 23, 16, 0, 0, 13] }],
};

const jobRun = (name: string, duration: number, pipelineId: number, d = 24) => ({ name, duration, pipelineId, at: at(d, 11), status: 'success' as const });
const ci = buildCi([PROJECT], {
  [PROJECT]: {
    cache: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, status: i === 3 ? 'failed' : 'success', createdAt: at(22 + (i % 3), 10), finishedAt: at(22 + (i % 3), 10, 5), source: 'push' })),
    beyond: [], runs: [],
    jobHistory: {
      runs: [jobRun('scanner.spec', 60, 4), ...[1, 2, 3].flatMap((i) => [jobRun('e2e ' + i + '/3', 600, i), jobRun('lint', 30, i)]), jobRun('rare-job', 9000, 1), jobRun('rare-job', 9000, 2)],
      other: [{ name: 'scanner.spec', duration: 60, pipelineId: 4, at: at(22, 10), status: 'failed' }],
    },
  },
}, NOW, 7);

const releases: ReleasesData = {
  daysRecorded: 6,
  projects: [{ project: PROJECT, label: 'till-app', prod: [2, 4, 10, 16, 18, 21].map((d) => ({ at: at(d, 9), version: 'v1.' + d + '.0', sha: String(d).padStart(40, 'a'), mrs: 3 })).reverse(), staging: [] }],
};

const RESET = at(28, 17, 10) / 1000;
const five = (t: number, pct: number, resetsAt = RESET) => ({ t, five: { pct, resetsAt } });
const quota = [five(at(28, 14, 30), 40), five(at(28, 14, 55), 55), five(at(28, 15, 25), 70)];
const BUCKET = String(at(28, 15, 0));
const burnFile = (id: string, tok: number, usd: number) => ({ session: id, sub: false, cwd: '/r/x', title: id, size: 1, mtimeMs: 1, offset: 1, tail: [], buckets: { [BUCKET]: { tok, usd } } });
const burn: BurnData = { now: NOW, windows: burnWindows(quota, NOW), files: [burnFile('id-1', 3000, 1), burnFile('id-2', 1000, 2), burnFile('closed-one', 500, 0.1)], quota, titles: { 'id-1': 'Refund rounding', 'id-2': 'Online payments' }, pending: 0, daysRecorded: 3 };

const lanes = (id: string) => sessionLanes(EVENTS.filter((e) => e.session === id), null, NOW);
const swim: SwimlaneData = { sessions: swimSessions(EVENTS, NOW, 7, new Map([['id-1', 'Refund rounding'], ['id-2', 'Online payments'], ['id-3', 'Till offline mode']])), lanes, recorded: 4 };

const heat = heatmapData(spansOf(EVENTS, NOW), NOW, 7, 4);

const DATA: Record<InsightsView, unknown> = { heatmap: heat, cost, ci, leadtime, swimlane: swim, releases, burn };
const ORDER: InsightsView[] = ['heatmap', 'cost', 'ci', 'leadtime', 'swimlane', 'releases', 'burn'];
const TITLES = ['When you work', 'What it costs', 'Is CI healthy', 'How fast you ship', 'Who worked in parallel', 'When releases go out', 'Will the limit hold'];

// Ship has !12 open: the two others open in GitLab
const GL = { mrs: [{ mr: { key: 'till!12', projectPath: PROJECT, iid: 12 } }] } as unknown as GlTabData;

function source(data: Partial<Record<InsightsView, unknown>> = DATA, reads: string[] = [], gl: GlTabData | null = GL): Source {
  const col = new Collector();
  col.sessions = [session(1, 'Refund rounding'), session(2, 'Online payments')];
  return { now: NOW, cfg: DEFAULT_CONFIG, col, ctx: { order: [], nav: [], visible: [], gl: [], queue: [] }, gl, peek: () => [], recap: () => null, timeline: () => null, insights: (v, d) => (reads.push(v + ':' + d), data[v] ?? null), log: () => null };
}

const model = insights.model(source());
// the body of a 240x57 window
const W = 240;
const H = 55;
const draw = (s: InsightsState, w = W, h = H, m = model) => insights.draw(m, s, w, h);
const text = (s: InsightsState, w = W, h = H, m = model) => draw(s, w, h, m).cv.plain().join('\n');
const press = (s: InsightsState, k: Key, m = model) => insights.key(m, s, k)!;
/** The state after keys, drawn between each as the shell does. */
function keys(list: Array<Key | string>, from = insights.init(), w = W, h = H, m: InsightsModel = model): InsightsState {
  let s = draw(from, w, h, m).state;
  for (const k of list) s = draw(press(s, typeof k === 'string' ? ch(k) : k, m).state, w, h, m).state;
  return s;
}
const on = (view: InsightsView, w = W, h = H, m = model) => draw(insights.open(m, draw(insights.init(), w, h, m).state, view), w, h, m).state;
const inside = (view: InsightsView, w = W, h = H, m = model) => keys([{ t: 'right' }], on(view, w, h, m), w, h, m);
const act = (s: InsightsState, k: Key, m = model) => press(s, k, m).act;
const viewOf = (s: InsightsState) => ORDER[s.sel];
const hints = (s: InsightsState, w = W, h = H, m = model) => draw(s, w, h, m).hints.map(([k, d]) => k + ' ' + d);

test('the list: seven reports from the first line, one line each with its figure; down reads them all with nothing to open', () => {
  const figures = ['10 to 12', '$33 today', '90% passed', '2h to merge', '2 at once', '4 in 4 weeks', 'full at'];
  const lines = draw(insights.init()).cv.plain();
  TITLES.forEach((t, i) => assert.ok(lines[i].includes(t) && lines[i].includes(figures[i]), t + ' ' + figures[i] + ': ' + lines[i]));
  const said = ['You work most from 10 to 12', '$33 today, $168 in 7 days, at list prices', '9 of 10 default-branch pipelines passed', '2h from start to merge, median of 3', 'Up to 2 sessions open at the same time', '4 releases in 4 weeks, mostly before noon', 'At this pace you reach the limit at'];
  let s = draw(insights.init()).state;
  for (let i = 0; i < 7; i++) {
    assert.equal(viewOf(s), ORDER[i]);
    assert.ok(draw(s).cv.plain()[0].includes(said[i]), ORDER[i] + ': the finding is the first line: ' + draw(s).cv.plain()[0]);
    s = draw(press(s, { t: 'down' }).state).state;
  }
  assert.equal(viewOf(s), 'burn', 'down stops at the last');
  assert.equal(viewOf(keys([{ t: 'up' }, ch('k')], s)), 'swimlane');
});

test('the report takes all the rest of the window, behind a thin line', () => {
  for (const view of ORDER) {
    const lines = draw(on(view)).cv.plain();
    assert.ok(lines.every((l) => l[51] === '│'), view + ': the line between');
    assert.ok(Math.max(...lines.map((l) => strWidth(l))) > W - 4, view + ': something reaches the right edge');
  }
  // the grid's rows grow with the window
  const tall = draw(on('heatmap')).cv.plain().filter((l) => l.includes('████')).length;
  const low = draw(on('heatmap', 240, 30), 240, 30).cv.plain().filter((l) => l.includes('████')).length;
  assert.ok(tall > low + 3, tall + ' ' + low);
});

test('each report shows the real thing at once: nothing waits for d in a large window', () => {
  const has = (view: InsightsView, list: string[]) => { const s = on(view); const t = text(s); for (const x of list) assert.ok(t.includes(x), view + ': ' + x + '\n' + t); assert.equal(s.hidden, false, view); assert.ok(!hints(s).some((h) => h.startsWith('d ')), view); return t; };
  has('heatmap', ['Tu 22', 'work', 'wait', '2.7h', 'total', 'active day', 'a quarter', 'one or more']);
  has('cost', ['$58', 'web-shop', '$100', '60%', 'Tu 22', 'Mo 28', 'this week $33', 'Subscription quota']);
  const jobs = has('ci', ['till-app', '9 of 10 passed', '90%', 'median pipeline 5m', 'Slowest jobs, median run', 'e2e x3', '10m', 'Flaky jobs', 'scanner.spec', 'retried green once', '1 of 2 runs failed', 'job runs since']);
  assert.ok(!jobs.includes('rare-job'), 'two runs give no median');
  has('leadtime', ['2h to merge, median of 3', 'to merge', 'once merged: ', 'Merged, slowest first', '!11', 'Barcode scanner on iPad', '5h', 'v1.250.0', 'from start to merge']);
  has('swimlane', ['Refund rounding', 'Till offline mode', '▆', 'now', 'thinking', 'sub-agents', 'permission prompts']);
  has('releases', ['till-app', 'v1.21.0 live since 21 Dec 09:00', '1.21', 'Mon', 'Fri', 'after previous', 'staging deploys']);
  has('burn', ['5 hours    70%', 'resets 17:10, in 1h43', 'Who burns, by tokens', 'Refund rounding', '67%', 'peak 10m', 'top burst']);
});

test('a small window leaves the secondary parts behind d, and says so', () => {
  const left: Array<[InsightsView, string]> = [['cost', 'Subscription quota'], ['swimlane', 'thinking'], ['burn', 'top burst']];
  for (const [view, what] of left) {
    const s = on(view, 100, 16);
    assert.ok(s.hidden, view);
    assert.ok(!text(s, 100, 16).includes(what), view);
    assert.ok(hints(s, 100, 16).includes('d details'), view + ' ' + hints(s, 100, 16));
    let more = keys(['d'], s, 100, 16);
    assert.ok(hints(more, 100, 16).includes('d hide details'));
    more = keys([{ t: 'right' }], more, 100, 16);
    let seen = text(more, 100, 16);
    for (let i = 0; i < 40; i++) { more = keys([{ t: 'down' }], more, 100, 16); seen += text(more, 100, 16); }
    assert.ok(seen.includes(what), view + ': ' + what);
  }
});

test('a report past the screen: go in, down goes through the rows then to the last line, up comes back', () => {
  let s = inside('ci', 100, 10);
  assert.ok(s.max > 0);
  assert.match(text(s, 100, 10), /↓ \d+ more/);
  for (let i = 0; i < 40; i++) s = keys([{ t: 'down' }], s, 100, 10);
  assert.equal(s.scroll + s.over, s.max);
  assert.match(text(s, 100, 10), /job runs since/);
  assert.equal(viewOf(s), 'ci', 'down never leaves the report');
  for (let i = 0; i < 40; i++) s = keys([{ t: 'up' }], s, 100, 10);
  assert.deepEqual([s.pick, s.scroll, s.over], [0, 0, 0]);
});

test('up first gives back the lines scrolled past the last row, the pick staying where it is', () => {
  // the lanes under the three sessions are far longer than the window
  let s = keys(['d', { t: 'right' }], on('swimlane', 100, 12), 100, 12);
  for (let i = 0; i < 40; i++) s = keys([{ t: 'down' }], s, 100, 12);
  assert.ok(s.over > 3, String(s.over));
  const back = keys([{ t: 'up' }], s, 100, 12);
  assert.deepEqual([back.pick, back.scroll + back.over], [s.pick, s.scroll + s.over - 3]);
});

test('a long line of a classic report is folded, not cut', () => {
  const s = keys(['d'], on('swimlane', 100, 60), 100, 60);
  const t = text(s, 100, 60).replace(/[│\s]+/g, ' ');
  assert.ok(t.includes('sub-agents started'), t);
});

test('right goes into a report with rows, up and down stay inside it, left comes back; without rows right does nothing', () => {
  for (const view of ['heatmap', 'cost', 'releases'] as InsightsView[]) {
    const s = on(view);
    for (const k of [{ t: 'right' }, { t: 'enter' }, ch('l')] as Key[]) {
      const r = press(s, k);
      assert.deepEqual([r.state.inside, r.state.sel, r.act], [false, s.sel, undefined], view);
    }
    assert.ok(!hints(s).some((h) => h.startsWith('→')), view);
  }
  for (const view of ['ci', 'leadtime', 'swimlane', 'burn'] as InsightsView[]) {
    let s = inside(view);
    assert.equal(s.inside, true, view);
    for (let i = 0; i < 12; i++) s = keys([{ t: 'down' }], s);
    assert.deepEqual([viewOf(s), s.inside], [view, true]);
    for (let i = 0; i < 12; i++) s = keys([{ t: 'up' }], s);
    assert.deepEqual([viewOf(s), s.pick], [view, 0]);
    for (const k of [{ t: 'left' }, { t: 'esc' }, ch('h')] as Key[]) assert.equal(press(s, k).state.inside, false, view);
    assert.equal(insights.key(model, s, { t: 'backspace' }), null, 'backspace belongs to the shell');
  }
  assert.equal(insights.key(model, on('cost'), { t: 'esc' }), null, 'nothing to close on the list');
  assert.equal(insights.key(model, on('cost'), { t: 'left' }), null);
  for (const view of ORDER) assert.ok(hints(inside(view)).length <= 4 && hints(on(view)).length <= 4, view);
});

test('lead time rows: slowest first; enter opens Ship when it has it, else GitLab; o, r, y, Y', () => {
  const s = inside('leadtime');
  const link = (k: Key, from = s) => {
    const a = act(from, k)!;
    assert.equal(a.t, 'do');
    return a.t === 'do' && a.action.t === 'gl-link' ? [a.action.kind, a.action.label] : null;
  };
  assert.deepEqual(link({ t: 'enter' }), ['open', '!11']);
  assert.ok(hints(s).includes('enter open !11'));
  assert.deepEqual(link(ch('o')), ['open', '!11']);
  assert.deepEqual(link(ch('r')), ['open', 'v1.250.0']);
  assert.deepEqual(link(ch('y')), ['copy-url', '!11']);
  assert.deepEqual(link(ch('Y')), ['copy-url', 'v1.250.0']);
  const second = keys([{ t: 'down' }], s);
  assert.deepEqual(act(second, { t: 'enter' }), { t: 'go', view: 'ship', open: 'mr:till!12' });
  assert.match(text(second), /!12 · opened 24 Dec 09:00 · merged 24 Dec 11:00 · v1\.250\.0 in production/);
  const cmds = insights.commands(model, second).filter((c) => c.cmd === 'open' || c.cmd === 'copy-url');
  assert.equal(cmds.length, 4);
  // a row with no release says so
  const bare = leadtimeData({ now: NOW, days: 7, events: EVENTS, links: foldLinks([{ session: 'id-1', project: PROJECT, iid: 13, source: 'created', at: at(27, 10) }]), fleet: [], merged: {}, fleetEvents: [], facts: {}, deploys: [] });
  const none = insights.model(source({ leadtime: bare }, [], null));
  const open = inside('leadtime', W, H, none);
  assert.equal(act(open, ch('r'), none)?.t, 'flash');
  assert.equal(act(open, { t: 'enter' }, none)?.t, 'flash');
});

test('the merge requests fill the height, and the picked one stays in sight', () => {
  const many = leadOf(Array.from({ length: 30 }, (_, i) => [100 + i, 'Change number ' + i, at(26, 10), at(27, 10, 59 - i)]));
  const m = insights.model(source({ leadtime: many }, [], null));
  assert.equal(draw(on('leadtime', W, H, m), W, H, m).cv.plain().filter((l) => l.includes('Change number')).length, 30, 'all of them in a tall window');
  let s = inside('leadtime', 100, 28, m);
  assert.match(text(s, 100, 28, m), /↓ \d+ more/);
  for (let i = 0; i < 29; i++) {
    s = keys([{ t: 'down' }], s, 100, 28, m);
    assert.ok(draw(s, 100, 28, m).cv.plain().some((l) => l.includes('▌ !' + (101 + i))), 'row ' + (i + 2) + ' is in sight');
  }
});

test('the bars run from each start, or stand where the clock says with m', () => {
  const bar = (s: InsightsState) => draw(s).cv.plain().find((l) => l.includes('Barcode'))!;
  const s = on('leadtime');
  // from its start to its merge first; with m, five days ago on a seven day clock: well after the left edge
  const clock = bar(s).indexOf('▆');
  const from = bar(keys(['m'], s)).indexOf('▆');
  assert.ok(from > clock + 5, clock + ' ' + from + '\n' + bar(s));
  assert.ok(text(keys(['m'], s)).includes('from each start'));
});

test('jobs open the job history on Ship, sessions open on Board when it still has them', () => {
  let s = inside('ci');
  assert.deepEqual(act(s, { t: 'enter' }), { t: 'go', view: 'ship', open: 'grid:' + PROJECT });
  assert.ok(hints(s).includes('enter job history'));
  const off = insights.model(source(DATA, [], null));
  assert.equal(act(inside('ci', W, H, off), { t: 'enter' }, off)?.t, 'flash');
  s = inside('burn');
  assert.deepEqual(act(s, { t: 'enter' }), { t: 'go', view: 'board', open: 'id-1' });
  assert.deepEqual(act(keys([{ t: 'down' }, { t: 'down' }], s), { t: 'enter' })?.t, 'flash', 'a closed session');
  // the swimlane's newest session is closed, the next ones are open
  const rows = inside('swimlane');
  assert.equal(act(rows, { t: 'enter' })?.t, 'flash');
  const next = act(keys([{ t: 'down' }], rows), { t: 'enter' });
  assert.ok(next?.t === 'go' && next.view === 'board');
});

test('the lanes under the sessions are those of the picked one', () => {
  const s = inside('swimlane');
  assert.ok(text(s).includes(swim.sessions[0].title + ' · '), text(s));
  assert.ok(text(keys([{ t: 'down' }], s)).includes(swim.sessions[1].title + ' · '));
});

test('the burn: m ranks by cost, w looks at another window, and no period is offered', () => {
  let s = on('burn');
  assert.doesNotMatch(text(s), /14d|30d/);
  assert.ok(text(s).includes('(current)') && hints(s).includes('w window'));
  const money = keys(['m'], s);
  assert.ok(text(money).includes('by cost'));
  assert.deepEqual(act(keys([{ t: 'right' }], money), { t: 'enter' }), { t: 'go', view: 'board', open: 'id-2' });
  for (const k of ['p', '+', '-']) assert.deepEqual([press(s, ch(k)).state.days, act(s, ch(k))?.t], [7, 'flash']);
  s = keys(['w'], s);
  assert.equal(s.win, 1);
  assert.ok(text(s).includes('last 24h') && !text(s).includes('of the 5 hour limit used'));
  assert.equal(keys(['w'], s).win, 0);
  assert.equal(keys(['W'], s).win, 0);
});

test('the limit is read from the window still open, not from a session that sat idle', () => {
  const stale = five(at(28, 15, 26), 6, at(20, 12) / 1000);
  const mixed = [...quota, stale];
  const data = { ...burn, quota: mixed, windows: burnWindows(mixed, NOW) };
  const m = insights.model(source({ burn: data }));
  const t = text(on('burn', W, H, m), W, H, m);
  assert.match(t, /At this pace you reach the limit/);
  assert.deepEqual(windowQuota([...quota, five(at(28, 15, 26), 6)], data.windows[0]).map((x) => x.five!.pct), [40, 55, 70, 70]);
  assert.deepEqual(openReadings(mixed, 'five', NOW).map((x) => x.five!.pct), [40, 55, 70]);
});

test('p cycles 7, 14 and 30 days, + and - stop at the ends, a click picks one', () => {
  let s = draw(insights.init()).state;
  assert.equal(press(s, ch('-')).state.days, 7);
  s = keys(['+', '+'], s);
  assert.equal(press(s, ch('=')).state.days, 30);
  assert.equal(press(s, ch('p')).state.days, 7);
  assert.equal(press(insights.init(), ch('p')).state.days, 14);
  assert.ok(hints(s).includes('p 7, 14 or 30 days'));
  const d = draw(insights.init());
  const hit = d.hits.find((h) => h.id === 'period:30')!;
  assert.equal(d.cv.plain()[hit.y].slice(hit.x, hit.x + hit.w).trim(), '30d');
  assert.equal(insights.click(model, d.state, 'period:30')!.state.days, 30);
});

test('a click selects a report and a row; a second click goes in and opens', () => {
  const d = draw(insights.init());
  assert.ok(d.hits.some((h) => h.id === 'report:leadtime'));
  const one = draw(insights.click(model, d.state, 'report:leadtime')!.state);
  assert.deepEqual([viewOf(one.state), one.state.inside], ['leadtime', false]);
  assert.equal(insights.click(model, one.state, 'report:leadtime')!.state.inside, true);
  const row = one.hits.find((h) => h.id.startsWith('row:') && h.id.endsWith('!12'))!;
  assert.match(one.cv.plain()[row.y], /Offline receipts/);
  const picked = insights.click(model, one.state, row.id)!.state;
  assert.deepEqual([picked.inside, picked.pick], [true, 1]);
  assert.deepEqual(insights.click(model, picked, row.id)!.act, { t: 'go', view: 'ship', open: 'mr:till!12' });
  const wheel = press(one.state, { t: 'mouse', kind: 'wheel-down', x: 0, y: 0 });
  assert.equal(viewOf(wheel.state), 'swimlane');
});

test('a narrow screen shows the list or the report', () => {
  const s = draw(insights.init(), 80, 24).state;
  assert.ok(!text(s, 80, 24).includes('You work most'));
  const r = keys([{ t: 'right' }], s, 80, 24);
  assert.ok(text(r, 80, 24).includes('When you work: You work most') && !text(r, 80, 24).includes('What it costs'));
  assert.ok(text(keys([{ t: 'left' }], r, 80, 24), 80, 24).includes('What it costs'));
  assert.equal(insights.open(model, s, 'ci').inside, true);
});

test('every size: nothing throws, every line fits, the finding is never cut at 100 columns', () => {
  for (const [w, h] of [[240, 55], [140, 40], [100, 28], [80, 24], [50, 14], [20, 6], [1, 1]]) {
    for (const view of ORDER) {
      for (const s0 of [on(view, w, h), inside(view, w, h), keys(['d'], inside(view, w, h), w, h)]) {
        const lines = draw(s0, w, h).cv.plain();
        assert.equal(lines.length, h);
        assert.ok(lines.every((l) => strWidth(l) <= w), view + ' ' + w + 'x' + h);
      }
    }
  }
  assert.ok(text(on('burn', 100, 28), 100, 28).replace(/[│\s]+/g, ' ').includes('before the 17:10 reset'));
});

test('text from GitLab and the transcripts puts no control character on the screen', () => {
  const evil = 'a\x1b[2Jb\x07c';
  const lead = leadOf([[11, evil, at(23, 9), at(23, 14)]]);
  const data = {
    ...DATA, leadtime: lead,
    swimlane: { ...swim, sessions: swim.sessions.map((x) => ({ ...x, title: evil })) },
    burn: { ...burn, titles: { 'id-1': evil } },
    cost: { ...cost, projects: [{ ...cost.projects[0], label: evil }] },
    releases: { ...releases, projects: [{ ...releases.projects[0], label: evil }] },
  };
  const m = insights.model(source(data));
  // the escape byte takes no cell anyway: what must not survive is the rest of the sequence
  for (const view of ORDER) assert.doesNotMatch(draw(inside(view, W, H, m), W, H, m).cv.plain().join(''), /[\x00-\x1f\x7f]|\[2J/, view);
});

test('commands: every report with words to find it by, the period, the mode, the details, the window', () => {
  const commands = insights.commands(model, insights.init());
  for (const cmd of ['insights:go', 'insights:view', 'insights:period', 'insights:mode']) assert.ok(commands.some((c) => c.cmd === cmd), cmd);
  const reports = commands.filter((c) => c.cmd === 'insights:view');
  assert.ok(reports.every((c) => c.words && c.words.length > 10));
  assert.deepEqual(reports.map((c) => (c.act.t === 'go' ? viewOf(insights.open(model, insights.init(), c.act.open!)) : null)), ORDER);
  const run = (label: RegExp, s: InsightsState) => { const a = commands.find((c) => label.test(c.label))!.act; return a.t === 'go' ? insights.open(model, s, a.open!) : s; };
  assert.equal(run(/all seven/, inside('ci')).inside, false);
  assert.equal(run(/show 14 days/, on('burn')).days, 14);
  assert.equal(run(/switch working/, insights.init()).mode, 'waiting');
  assert.equal(run(/show the details/, insights.init()).detail, true);
  const w = run(/another limit window/, insights.init());
  assert.deepEqual([viewOf(w), w.win], ['burn', 1]);
  assert.equal(act(on('ci'), ch('m'))?.t, 'flash');
  assert.equal(press(on('ci'), ch('m')).state.mode, 'working');
});

test('a report is read once per model, with its own period limit, and its finding is not worked out again', () => {
  const reads: string[] = [];
  const live = { ...cost };
  const m = insights.model(source({ ...DATA, cost: live }, reads));
  const first = insights.draw(m, insights.init(), W, H).state;
  assert.equal(reads.length, 7);
  live.total = 999;
  const moved = insights.draw(m, press(first, { t: 'down' }, m).state, W, H);
  assert.ok(moved.cv.plain()[0].includes('$168 in 7 days'), 'the finding is the one already said');
  assert.equal(reads.length, 7);
  insights.draw(m, { ...first, days: 30 }, W, H);
  assert.ok(reads.includes('heatmap:14') && reads.includes('cost:30'), reads.join());
  assert.match(insights.draw(m, { ...first, days: 30 }, W, H).cv.plain().join('\n'), /14 days at most/);
});

test('findings say how much data there is when there is too little, and invent nothing', () => {
  const o = { now: NOW, days: 7, mode: 'working' as const };
  assert.equal(finding('heatmap', heatmapData(new Map(), NOW, 7, 1), o), 'Only 1 day recorded so far');
  assert.equal(finding('heatmap', heatmapData(new Map(), NOW, 7, 5), o), 'No work recorded in the last 7 days');
  assert.equal(finding('heatmap', heatmapData(spansOf(EVENTS.filter((e) => e.t > at(28, 0)), NOW), NOW, 7, 5), o), 'You work most from 12 to 14, on 1 day only');
  // the peak is the two hours with the most over every day, not the tallest cell
  const grid = () => Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const spiky = { days: lastDays(NOW, 7), working: grid(), waiting: grid(), recorded: 7 };
  spiky.working[6][9] = 1;
  for (const d of [0, 1, 2]) { spiky.working[d][14] = 0.4; spiky.working[d][15] = 0.4; }
  assert.equal(finding('heatmap', spiky, o), 'You work most from 14 to 16');
  assert.equal(finding('cost', { ...cost, daysRecorded: 0, total: 0, today: 0 }, o), 'No cost recorded in the last 7 days');
  assert.equal(finding('ci', buildCi([], {}, NOW, 7), o), 'No pipeline read yet');
  assert.equal(finding('leadtime', { mrs: [], recorded: 2, now: NOW }, o), 'No merge request in the last 7 days');
  assert.equal(finding('leadtime', leadOf([[11, 'a', at(23, 9), at(23, 14)], [12, 'b', at(24, 9), at(24, 11)]]), o), '2 merged requests, too few for a median');
  assert.equal(finding('releases', { projects: [], daysRecorded: 0 }, o), 'No release recorded in 4 weeks');
  assert.equal(finding('swimlane', swim, o), 'Up to 2 sessions open at the same time');
  assert.equal(finding('burn', { ...burn, quota: [] }, o), 'No quota reading yet');
  assert.equal(finding('burn', { ...burn, quota: [five(at(28, 15, 25), 70)] }, o), '70% used, resets 17:10, no pace yet');
  assert.equal(finding('burn', { ...burn, quota: [five(at(28, 14, 30), 40), five(at(28, 15, 25), 44)] }, o), 'Holds until reset: ends near 51% at 17:10');
  assert.equal(finding('burn', burn, { ...o, now: at(28, 18) }), 'The limit reset, no new reading yet');
});

test('the lead time says one number everywhere, per project, and states no median from fewer than three', () => {
  const other = leadtime.mrs.map((x, i) => ({ ...x, key: 'shop/web!' + i, project: 'shop/web', iid: i, at: { ...x.at, merged: x.at.opened! + 20 * 3600_000 } })).slice(0, 2);
  const data = { ...leadtime, mrs: [...leadtime.mrs, ...other] };
  const [first, second] = leadSummary(data.mrs, NOW);
  assert.deepEqual([first.project, first.median, first.merged, second.median, second.merged], [PROJECT, 2 * 3600_000, 3, null, 2]);
  assert.equal(finding('leadtime', data, { now: NOW, days: 7, mode: 'working' }), 'till-app: 2h from start to merge, median of 3');
  const m = insights.model(source({ leadtime: data }));
  const t = text(on('leadtime', W, H, m), W, H, m);
  assert.ok(t.includes('2h to merge, median of 3') && t.includes('2 merged, too few for a median'), t);
  // the classic report gives the same stage medians, and none for the project with two
  const report = leadtimeView(data, { w: 130, h: 40, now: NOW, days: 7, c: (_c, s) => s, mode: 'working', sel: -1 }).lines.filter((l) => l.startsWith(' median'));
  assert.equal(report.length, 1, report.join('\n'));
  assert.match(report[0], /to merge 2h/);
  assert.match(t, /to merge +▆+ +2h/);
});

test('slow jobs: the median of green runs, shards as one row, three runs at least, inside the window', () => {
  const rows = slowJobs({ runs: [jobRun('e2e 1/2', 100, 1), jobRun('e2e 2/2', 300, 1), jobRun('e2e 1/2', 200, 2), jobRun('two', 900, 1), jobRun('two', 900, 2), jobRun('old', 900, 1, 1), jobRun('old', 900, 2, 1), jobRun('old', 900, 3, 1)] }, at(22, 0));
  assert.deepEqual(rows, [{ name: 'e2e 2', secs: 200, runs: 3 }]);
});

test('nothing read: the list and every report say so, at every size', () => {
  const m = insights.model(source({}));
  for (const [w, h] of [[100, 30], [140, 38], [240, 55]]) {
    assert.ok(text(on('heatmap', w, h, m), w, h, m).includes('not read'));
    for (const view of ORDER) assert.ok(text(on(view, w, h, m), w, h, m).includes('This report has not been read yet.'), view);
    assert.equal(press(on('leadtime', w, h, m), { t: 'right' }, m).state.inside, false);
  }
});

test('lead time: each project has its own list, the open ones apart, and ↑↓ goes through one then the other', () => {
  const mine = leadtime.mrs[0];
  const web = (iid: number, title: string, open: boolean) => ({ ...mine, key: 'shop/web!' + iid, project: 'shop/web', iid, title, open, at: { ...mine.at, merged: open ? null : mine.at.merged, staging: null, prod: null }, rel: { staging: null, prod: null } });
  const m = insights.model(source({ leadtime: { ...leadtime, unknown: 2, mrs: [web(70, 'Web footer', false), ...leadtime.mrs, web(71, 'Web header', true)] } }));
  const lines = draw(on('leadtime', W, H, m), W, H, m).cv.plain();
  const col = (t: string) => { const l = lines.find((x) => x.includes(t)); assert.ok(l, t); return l.indexOf(t); };
  assert.ok(col('!70') > col('!11') + 40, 'side by side');
  assert.equal(col('!70'), col('!71'));
  assert.equal(lines.filter((l) => l.includes('Open now')).length, 1);
  assert.ok(lines.some((l) => l.includes('2 others left out')));
  let s = inside('leadtime', W, H, m);
  const seen: string[] = [];
  for (let i = 0; i < 5; i++) { seen.push(/▌ (!\d+)/.exec(text(s, W, H, m).replaceAll('▌ How', ''))![1]); s = keys([{ t: 'down' }], s, W, H, m); }
  assert.deepEqual(seen, ['!11', '!12', '!13', '!71', '!70']);
});
