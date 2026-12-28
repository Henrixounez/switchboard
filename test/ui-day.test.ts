import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { buildRecap, type Recap, type RecapInput } from '../src/dash/recap.ts';
import { Collector } from '../src/dash/run.ts';
import type { ShipRecord } from '../src/dash/shipping-store.ts';
import { timelineData, type TimelineData } from '../src/dash/timeline.ts';
import { emptyHistory, type GlTabData } from '../src/dash/gltab.ts';
import { visibleWidth } from '../src/dash/text.ts';
import type { Mr } from '../src/gitlab/types.ts';
import type { ReportEvent } from '../src/cost/report.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import type { Session } from '../src/state/model.ts';
import { day, type DayModel, type DayState } from '../src/ui/views/day.ts';
import { ship } from '../src/ui/views/ship.ts';
import { CORD, INK } from '../src/ui/theme.ts';
import type { Source } from '../src/ui/view.ts';
import type { Key } from '../src/dash/keys.ts';

const at = (h: number, m = 0) => new Date(2026, 11, 28, h, m).getTime();
const NOW = at(15, 27);
const ch = (c: string): Key => ({ t: 'char', ch: c });
const PROJECT = 'shop/web-shop';

const session = (n: number, title: string): Session => ({
  id: 'id-' + n, number: n, pid: null, tty: null, cwd: '/r/' + n, project: String(n), name: title, title, state: 'idle', reason: null,
  since: NOW - 60_000, ageMs: 60_000, ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null,
  lastActivityAt: NOW - 60_000, transcriptPath: null, startedAt: null, tab: null, sources: { hook: true, proc: false, agent: false }, healed: null,
});

const ev = (n: number, t: number, state: string): ReportEvent => ({ t, session: 'id-' + n, event: 'hook', state, cwd: '/r/' + n });

const TITLES = ['Refund rounding', 'Online payments', 'Export for accountants', 'Till offline mode'];

const merged: Record<string, MergedEntry> = {
  [PROJECT + '!219']: { projectPath: PROJECT, iid: 219, title: 'Closing titles', url: 'https://gitlab.example/shop/web-shop/-/merge_requests/219', targetBranch: 'master', sourceBranch: 'titles', confirmed: true, checks: 0, mergedAt: at(12, 30), seenAt: at(12, 31), stateKnown: true },
};

interface World { sessions: Session[]; events: ReportEvent[]; ships?: ShipRecord[] }

function world(): World {
  return {
    sessions: TITLES.map((t, i) => session(i + 1, t)),
    events: [
      ev(1, at(12, 0), 'working'), ev(1, at(12, 40), 'needs-you'), ev(1, at(12, 55), 'working'), ev(1, at(13, 30), 'working'), ev(1, at(14, 10), 'done'),
      ev(2, at(11, 0), 'working'), ev(2, at(11, 40), 'done'), ev(2, at(12, 50), 'working'), ev(2, at(13, 30), 'working'), ev(2, at(14, 10), 'done'),
      ev(3, at(10, 0), 'working'), ev(3, at(10, 40), 'needs-you'), ev(3, at(10, 55), 'working'), ev(3, at(11, 30), 'done'),
      ev(4, at(14, 0), 'working'), ev(4, at(14, 40), 'working'),
    ],
    ships: [{ kind: 'ship', session: 'id-3', state: 'shipping', label: '⇡ review', stage: 'review', iid: 228, at: at(11, 40) }],
  };
}

function timeline(w: World): TimelineData {
  const links = foldLinks([{ session: 'id-1', project: PROJECT, iid: 219, source: 'created', at: at(12, 10) }]);
  return timelineData({ events: w.events, now: NOW, sessions: w.sessions, links, fleet: [], merged, master: { [PROJECT]: [{ id: 1, status: 'success', ref: 'master', sha: 'a'.repeat(40), createdAt: at(12, 45), iid: 1, webUrl: '', source: 'push' }] }, ships: w.ships });
}

function recap(w: World): Recap {
  const input: RecapInput = {
    dayStart: at(0), until: NOW, events: w.events, titleOf: (id) => w.sessions.find((s) => s.id === id)?.title ?? null,
    links: foldLinks([{ session: 'id-1', project: PROJECT, iid: 219, source: 'created', at: at(12, 10) }]),
    fleet: [], merged, fleetEvents: [{ id: 'rel-1', mr: '', type: 'release-deployed', at: at(13, 5), projectPath: PROJECT, env: 'production', version: 'v1.250.0' }],
    reviewsForMe: [], resume: [], ships: w.ships, live: [{ id: 'id-4', title: 'Till offline mode', state: 'working', next: 'sync on reconnect' }],
    cost: { totalUsd: 33, bySession: { 'id-1': 3.2 } },
  };
  return buildRecap(input);
}

function source(w: World, o: Partial<Source> = {}): Source {
  const col = new Collector();
  col.sessions = w.sessions;
  const tl = timeline(w);
  const r = recap(w);
  return { now: NOW, cfg: DEFAULT_CONFIG, col, ctx: { order: [], nav: [], visible: [], gl: [], queue: [] }, gl: null, peek: () => [], recap: () => r, timeline: () => tl, insights: () => null, log: () => null, ...o };
}

const model = day.model(source(world()));
/** The view gets the window less the shell's two lines. */
const lines = (s: DayState, w = 240, h = 55, m: DayModel = model) => day.draw(m, s, w, h).cv.plain();
const text = (s: DayState, w = 240, h = 55, m: DayModel = model) => lines(s, w, h, m).join('\n');
const start = (m: DayModel = model, w = 240, h = 55) => day.draw(m, day.init(), w, h).state;
/** A key, then the draw that follows it on screen. */
function press(s: DayState, k: Key | string, m: DayModel = model, w = 240, h = 55) {
  const step = day.key(m, s, typeof k === 'string' ? (k.length === 1 ? ch(k) : ({ t: k } as Key)) : k);
  assert.ok(step, 'the view takes ' + JSON.stringify(k));
  return { state: day.draw(m, step.state, w, h).state, act: step.act };
}
const at_ = (id: string, m: DayModel = model, w = 240, h = 55) => day.draw(m, day.open(m, start(m, w, h), id), w, h).state;
const MERGED = 'mr:' + PROJECT + '!219';
const MASTER = 'master:' + PROJECT;

test('day at 240x57: one screen, headline then the timeline then three columns, starting on the first thing shipped', () => {
  const s = start();
  const l = lines(s);
  assert.equal(s.sel, MERGED);
  assert.match(l[0], /^ Monday 28 December · 2 shipped · 4 sessions · \dh( \d+m)? of work · \$33 · you kept them waiting 30 minutes$/);
  assert.equal(l[1], '');
  assert.match(l[2], /^ Sessions today +what it did +worked +cost .*now$/, 'the chart is a table with headings');
  for (const t of TITLES) assert.ok(l.slice(3, 7).some((x) => x.startsWith(' ' + t)), t);
  assert.ok(l[7].startsWith(' master · web-shop'));
  assert.match(l[8], /▆ open session .*waited for you .*◆ merged/, 'the legend has its own line, under the chart');
  assert.equal(l[9], '', 'one blank line between the timeline and the lists');
  assert.match(l[10], /^ +Shipped 2 ─+ │ +Waiting to ship 1 ─+ │ +For tomorrow 1 ─+$/);
  assert.match(l[11], /│ +!228 /);
  assert.equal(l[11].split('│')[0].trim(), 'web-shop', 'each list says which project');
  assert.match(l[12], /▌ !219 +Closing titles +12:30 │/);
  const all = l.join('\n');
  for (const x of ['web-shop v1.250.0 to production', 'Waiting to ship 1', 'review', 'Opened 1', 'next: sync on reconnect', '▆', '▒', '━', '◆', '!219 merged 12:30', 'ended, waited 15m', '$3.20']) assert.ok(all.includes(x), x);
  assert.match(l.at(-1)! + l.at(-2), /!219 Closing titles · merged at 12:30 · web-shop/);
  assert.ok(day.draw(model, s, 240, 55).cv.lines().join('').includes('38;2;' + [1, 3, 5].map((i) => parseInt(CORD.sky.slice(i, i + 2), 16)).join(';')), 'a live session works in blue, never in a colour that reads as a failure');
});

test('day: every line is exactly the window wide, at any size and wherever the selection stands', () => {
  for (const [w, h] of [[30, 6], [70, 14], [100, 28], [140, 40], [240, 55]]) {
    let s = start(model, w, h);
    const ids = day.commands(model, s).filter((c) => c.quiet).map((c) => (c.act as { open: string }).open);
    for (const id of [...ids, MASTER, 'id-1']) {
      const d = day.draw(model, day.open(model, s, id), w, h);
      assert.equal(d.cv.lines().length, h);
      for (const x of d.cv.lines()) assert.equal(visibleWidth(x), w, id + ' at ' + w);
      assert.ok(d.hints.length <= 5, id + ': ' + d.hints.length + ' hints');
    }
  }
});

test('day: under 131 columns the three lists are one under the other', () => {
  const l = lines(start(model, 100, 40), 100, 40);
  const heads = ['Shipped', 'Waiting to ship', 'For tomorrow'].map((t) => l.findIndex((x) => x.trim().startsWith(t)));
  assert.ok(heads[0] > 0 && heads[0] < heads[1] && heads[1] < heads[2], heads.join());
  assert.ok(!l[heads[0]].includes('│'));
  assert.match(lines(start(model, 140, 40), 140, 40).find((x) => x.includes('Shipped'))!, /Shipped 2 ─+ │ +Waiting to ship 1 ─+ │ +For tomorrow/);
});

test('day: ↑↓ walk the timeline and go on into a column, ←→ go across the three', () => {
  let s = start();
  s = press(s, 'up').state;
  assert.equal(s.sel, MASTER, 'above the first shipped line is the timeline');
  for (let i = 0; i < 9; i++) s = press(s, 'up').state;
  assert.equal(s.sel, 'ses:' + model.sessions[0].id, 'and it stops at the top');
  for (let i = 0; i < 5; i++) s = press(s, 'down').state;
  assert.equal(s.sel, MERGED);
  s = press(s, 'right').state;
  assert.match(s.sel!, /^way:!228/);
  s = press(s, 'right').state;
  assert.match(s.sel!, /^next:/);
  assert.equal(press(s, 'right').state.sel, s.sel, 'no column further right');
  // the way down leads back into the column it came from
  s = press(s, 'up').state;
  assert.equal(s.sel, MASTER);
  s = press(s, 'down').state;
  assert.match(s.sel!, /^next:/);
  assert.match(press(press(s, 'left').state, 'left').state.sel!, /^(mr|rel):/);
});

/** A busy day: 16 sessions, 2 default branches, long lists. */
function busy() {
  const sessions = Array.from({ length: 16 }, (_, i) => session(i + 1, 'Line number ' + (i + 1)));
  const w: World = { sessions, events: sessions.flatMap((_, i) => [ev(i + 1, at(10, i), 'working'), ev(i + 1, at(12, i), 'done')]) };
  const base = timeline(w);
  const master = [PROJECT, 'shop/till-app'].map((project) => ({ project, at: at(12, 45), status: 'success' }));
  const r = recap(w);
  const items = (n: number, from: number, word: string) => Array.from({ length: n }, (_, i) => ({ ref: 'web-shop!' + (from + i), key: PROJECT + '!' + (from + i), title: word + ' ' + i + '.', at: at(11), url: 'https://gitlab.example/x/' + (from + i), session: null }));
  return day.model(source(w, {
    timeline: () => ({ ...base, master }),
    recap: () => ({ ...r, merged: items(6, 100, 'Shipped change'), releases: [], opened: [], mineWaiting: items(40, 200, 'Waiting change').map((m) => ({ ...m, why: 'not approved' })), resume: Array.from({ length: 6 }, (_, i) => ({ title: 'Resume item ' + i + '.', why: 'next: tests', live: false })) }),
  }));
}

test('day: when the window is full every row can still be selected and is then on screen', () => {
  const m = busy();
  for (const [w, h] of [[100, 28], [140, 40], [240, 55]]) {
    let s = day.draw(m, day.open(m, start(m, w, h), 'id-' + 1), w, h).state;
    s = press(s, 'home', m, w, h).state;
    const seen = new Set<string>();
    const check = () => {
      seen.add(s.sel!);
      const name = m.items.find((x) => x.key === s.sel)?.title ?? m.sessions.find((x) => 'ses:' + x.id === s.sel)?.name ?? 'master ·';
      assert.ok(lines(s, w, h, m).some((x) => x.includes('▌') && x.includes(name.slice(0, 14))), name + ' at ' + w + 'x' + h);
    };
    for (;;) { check(); const next = press(s, 'down', m, w, h).state; if (next.sel === s.sel) break; s = next; }
    // the other two columns, when they stand beside
    for (const side of ['right', 'right']) {
      if (s.stacked) break;
      s = press(s, side, m, w, h).state;
      for (let i = 0; i < 50; i++) s = press(s, 'down', m, w, h).state;
      check();
    }
    assert.ok(seen.size >= 16 + 2 + (s.stacked ? 6 + 40 + 6 : 6), seen.size + ' at ' + w);
  }
  // nothing is cut while there is room
  assert.ok(!text(start(m, 240, 80), 240, 80, m).includes('more'));
  const tight = text(start(m, 240, 30), 240, 30, m);
  assert.match(tight, /\+\d+ more/);
  for (let i = 0; i < 6; i++) assert.ok(tight.includes('Shipped change ' + i + '.'), 'the lists keep their rows');
});

test('day sessions: cost and time in their own columns, ended sessions keep their cost, the count is the rows drawn', () => {
  const w = world();
  w.sessions = [w.sessions[3]];
  const r = recap(world());
  const long = 'A very long session name that goes on and on about partial refunds and credit notes in detail';
  const mine = [
    { id: 'id-1', title: long, activeMs: 40 * 60_000, waitedMs: 15 * 60_000, costUsd: 162.4, ended: true },
    { id: 'id-2', title: 'Online payments', activeMs: 20 * 60_000, waitedMs: 0, costUsd: 2.1, ended: true },
    { id: 'id-4', title: 'Till offline mode', activeMs: 60_000, waitedMs: 0, costUsd: null, ended: false },
  ];
  const m = day.model(source(w, { recap: () => ({ ...r, sessions: mine, costUsd: 200 }) }));
  // the third is only known by the timeline
  assert.equal(m.sessions.length, 4);
  for (const [width, h] of [[100, 40], [140, 40], [240, 55]]) {
    const all = lines(start(m, width, h), width, h, m);
    assert.ok(all[0].includes('4 sessions'));
    const head = all.findIndex((x) => x.startsWith(' Sessions today'));
    const end = all[head].indexOf('cost') + 4;
    const rows = all.slice(head + 1, all.findIndex((x) => x.startsWith(' master'))).filter((x) => !x.includes('└'));
    assert.equal(rows.length, 4, 'as many rows as counted');
    assert.deepEqual(rows.map((x) => x.slice(end - 7, end).trim()), ['$162', '$2.10', '-', '-'], 'right-aligned at ' + width);
    assert.deepEqual(rows.map((x) => x.slice(end - 15, end - 8).trim()), ['40m', '20m', '1m', '-']);
    // its merge request is on its row, or on one under it
    assert.ok(all.slice(head + 1, head + 7).join('\n').includes('!219 merged 12:30'), 'at ' + width);
  }
  // the total is the recap's, never the rows added up
  assert.match(lines(start(m), 240, 55, m)[0], /\$200 · you kept them waiting 15 minutes/);
});

test('day: a merge request the row has no room for goes on the row under it', () => {
  const all = lines(start(model, 80, 40), 80, 40);
  const i = all.findIndex((x) => x.startsWith(' Refund rounding'));
  assert.match(all[i + 1], /└ !219 merged 12:30/);
  assert.ok(!all[i].includes('!219'));
});

test('day: enter on a session goes to it on the Board, on the default branch to Ship', () => {
  assert.deepEqual(press(at_('id-2'), 'enter').act, { t: 'go', view: 'board', open: 'id-2' });
  assert.equal(at_('id-2').sel, 'ses:id-2', 'another page opens a session by its id');
  assert.match(text(at_('id-1')), /Refund rounding · \$3\.20 · \dh( \d+m)? of work · !219 merged 12:30/);
  // the stub source has no GitLab
  assert.equal(press(at_(MASTER), 'enter').act?.t, 'flash');
  const withGl = day.model(source(world(), { gl: { mrs: [], lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {} } }));
  assert.deepEqual(press(at_(MASTER, withGl), 'enter', withGl).act, { t: 'go', view: 'ship', open: 'project:' + PROJECT });
  assert.match(text(at_(MASTER)), /master · web-shop · 1 pipeline today: 1 success · last at 12:45/);
  // a session the Board has nothing of
  const events = world().events;
  const gone = day.model(source({ sessions: [], events }, { recap: () => recap({ ...world(), events }) }));
  assert.equal(press(at_('ses:id-1', gone), 'enter', gone).act?.t, 'flash');
});

const mrOf = (iid: number, o: Partial<Mr> = {}): Mr => ({
  key: PROJECT + '!' + iid, iid, projectPath: PROJECT, title: 'Mine ' + iid, webUrl: 'https://gitlab.example/shop/web-shop/-/merge_requests/' + iid, draft: false, sourceBranch: 'b' + iid, targetBranch: 'master',
  diffHeadSha: 'b'.repeat(40), mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: false, approvedBy: [], approvalsRequired: 1, approvalsLeft: 1,
  discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - 60_000, reviewers: ['ana'], labels: [], pipeline: null, train: null, ...o,
});
const URL_ = (n: number) => 'https://gitlab.example/shop/web-shop/-/merge_requests/' + n;
const CASED = 'Shop/Web-Shop';
/** One merged, one of mine still open (Ship knows it), one on its way, a review from a person and two from bots. */
function shipping(o: Partial<Mr> = {}) {
  const gl: GlTabData = {
    // the recap writes its keys in lower case, GitLab does not
    mrs: [{ mr: mrOf(9, { key: CASED + '!9', projectPath: CASED, ...o }), ci: null, agent: null }],
    lines: [{ text: 'todo: !4 web-shop Theirs — review requested by @ana', tone: 'wait', url: URL_(4), ref: { kind: 'todo', id: '77' } }],
    counts: { reviews: 2, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [],
  };
  const r = recap(world());
  const mine = { ref: 'web-shop!9', key: PROJECT + '!9', title: 'Mine', at: at(11), url: URL_(9), session: 'id-4', why: '1 approval left · reviewers ana' };
  const forMe = [{ ref: 'web-shop!4', title: 'Theirs', author: 'ana', url: URL_(4) }, { ref: 'web-shop!5', title: 'Bump the router', author: 'renovate-bot', url: URL_(5) }, { ref: 'web-shop!6', title: 'Lint', author: 'project_11111111_bot_e2cf', url: URL_(6) }];
  const src = source(world(), { gl, recap: () => ({ ...r, releases: [], opened: [], mineWaiting: [mine], waitingToShip: [{ title: 'Export for accountants', ref: '!228', label: 'review', at: at(11) }], forMe }) });
  return { src, m: day.model(src) };
}

test('day: enter opens a merge request in Ship while it is open, in GitLab once merged', () => {
  const { m, src } = shipping();
  const on = (id: string) => at_(id, m);
  assert.deepEqual(press(on(MERGED), 'enter', m).act, { t: 'do', action: { t: 'gl-link', kind: 'open', url: URL_(219), label: '!219' } });
  const mine = on('mr:' + PROJECT + '!9');
  assert.deepEqual(press(mine, 'enter', m).act, { t: 'go', view: 'ship', open: 'mr:' + CASED + '!9' });
  assert.deepEqual(press(mine, 'o', m).act, { t: 'do', action: { t: 'gl-link', kind: 'open', url: URL_(9), label: '!9' } });
  // the arrows move about the page and never open anything
  for (const k of ['left', 'right', 'up', 'down']) assert.ok(!press(mine, k, m).act, k);
  // the ids it sends are ones Ship lands on
  const there = ship.model(src);
  for (const id of ['mr:' + PROJECT + '!9', 'rev:' + URL_(4)]) {
    const act = press(on(id), 'enter', m).act;
    assert.ok(act?.t === 'go' && act.view === 'ship', id);
    const s = ship.open(there, ship.init(), act.open!);
    assert.equal(s.open?.id ?? s.sel, act.open, 'Ship shows ' + act.open);
  }
  // no GitLab data: the link is all there is
  const off = day.model({ ...src, gl: null });
  assert.equal((press(at_('mr:' + PROJECT + '!9', off), 'enter', off).act as { action: { url: string } }).action.url, URL_(9));
});

test('day: what an open line still needs stands on its row and on the bottom line, in colour only when it needs you', () => {
  const item = (o: Partial<Mr>) => shipping(o).m.items.find((i) => i.key === 'mr:' + PROJECT + '!9')!;
  assert.deepEqual(item({}).say, { text: 'waits for ana', color: INK.mut });
  assert.deepEqual(item({ conflicts: true }).say, { text: 'conflicts, needs a rebase', color: CORD.red });
  assert.deepEqual(item({ discussions: { user: 2, resolvable: 2, resolved: 0, unresolved: 2 } }).right, [{ text: '2 threads', color: CORD.sun }]);
  assert.deepEqual(item({ approvalsLeft: 0, approvedBy: ['ana'] }).say, { text: 'approved', color: INK.mut });
  const { m } = shipping();
  const way = m.items.find((i) => i.ref === '!228')!;
  assert.deepEqual([way.group, way.say.text], ['way', 'on its way out: review']);
  assert.ok(text(at_(way.key, m), 240, 55, m).includes('on its way out: review'));
});

test('day: the bots are one line, enter shows them one by one and folds them again', () => {
  const { m } = shipping();
  let s = at_('bots', m);
  const folded = text(s, 240, 55, m);
  assert.ok(folded.includes('Yours, waiting 1') && folded.includes('Asked of you 3') && folded.includes('2 reviews asked by bots') && !folded.includes('Bump the router'));
  s = press(s, 'enter', m).state;
  assert.ok(text(s, 240, 55, m).includes('Bump the router'));
  assert.ok(!text(s, 240, 55, m).includes('11111111'), 'a token name says nothing');
  s = press(press(s, 'down', m).state, 'down', m).state;
  assert.equal(s.sel, 'bot:1');
  assert.equal((press(s, 'enter', m).act as { action: { url: string } }).action.url, URL_(6));
  const back = press(s, 'esc', m).state;
  assert.equal(back.sel, 'bots');
  assert.ok(!text(back, 240, 55, m).includes('Bump the router'));
  assert.equal(day.key(m, back, { t: 'esc' }), null);
});

test('day: what was opened stands under what shipped, its own line, with what needs you beside the time', () => {
  const r = recap(world());
  const o = (n: number) => ({ ref: 'web-shop!' + n, key: PROJECT + '!' + n, title: 'Opened ' + n, at: at(9, n % 60), url: URL_(n), session: 'id-2' });
  const gl: GlTabData = { mrs: [{ mr: mrOf(301, { conflicts: true }), ci: null, agent: null }], lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {} };
  const m = day.model(source(world(), { gl, recap: () => ({ ...r, opened: [o(219), o(301)] }) }));
  const l = lines(start(m), 240, 55, m);
  assert.ok(l.some((x) => x.includes('Opened 2')));
  assert.ok(l.some((x) => /!301 +Opened 301 +conflicts +09:01/.test(x)));
  assert.deepEqual(press(at_('op:' + PROJECT + '!301', m), 'enter', m).act, { t: 'go', view: 'ship', open: 'mr:' + PROJECT + '!301' });
  assert.equal((press(at_('op:' + PROJECT + '!219', m), 'enter', m).act as { t: string }).t, 'do', 'merged since: GitLab');
});

test('day tomorrow: why it is left on the row and whole at the bottom, enter goes to the session', () => {
  const r = recap(world());
  const next = 'compare the two edges, then decide whether more targets are worth it or whether the second plan is needed after all, END';
  const m = day.model(source(world(), { recap: () => ({ ...r, resume: [{ title: 'Refund rounding', why: 'next: ' + next, live: false }, { title: 'Till offline mode', why: 'still open · idle', live: true }] }) }));
  const first = m.items.find((i) => i.title === 'Refund rounding')!;
  const s = at_(first.key, m, 140, 40);
  assert.ok(lines(s, 140, 40, m).some((x) => x.includes('Refund rounding  next: compare')));
  assert.match(lines(s, 140, 40, m).slice(-3).join(' '), /END/, 'the next step is not cut');
  assert.deepEqual(press(s, 'enter', m).act, { t: 'go', view: 'board', open: 'id-1' });
  const live = m.items.find((i) => i.title === 'Till offline mode')!;
  assert.deepEqual(press(at_(live.key, m), 'enter', m).act, { t: 'go', view: 'board', open: 'id-4' });
});

test('day: y copies the stand-up and + - zoom from anywhere; h and l move a zoomed window', () => {
  const copy = { t: 'do', action: { t: 'copy-recap' } };
  for (const id of [MERGED, MASTER, 'id-1']) {
    assert.deepEqual(press(at_(id), 'y').act, copy, id);
    assert.equal(press(at_(id), '+').state.zoom, '4h', id);
  }
  const s = start();
  assert.equal(press(s, 'h').act?.t, 'flash', 'the whole day does not move');
  const four = press(s, '+').state;
  assert.match(lines(four)[0], /4h window, 11:30 to 15:30$/);
  const back = press(four, 'h').state;
  assert.equal(back.sel, MERGED);
  assert.match(lines(back)[0], /4h window, 09:30 to 13:30$/);
  assert.equal(press(back, 'l').state.endAt, null, 'forward again ends at now');
  // the arrows move it too where they have no column to go to
  assert.match(lines(press(press(four, 'up').state, 'left').state)[0], /09:30 to 13:30$/);
  const one = press(four, '=').state;
  assert.equal(one.zoom, '1h');
  assert.equal(press(one, '+').state.zoom, '1h');
  assert.equal(press(back, '-').state.zoom, 'day');
  assert.equal(press(back, '-').state.endAt, null);
  assert.equal(day.key(model, s, ch('z')), null);
});

test('day: ctrl+k has the copy and one quiet command per line of the day, which selects it', () => {
  const cmds = day.commands(model, start());
  assert.deepEqual(cmds.filter((c) => !c.quiet).map((c) => [c.cmd, c.key]), [['copy-recap', 'y'], ['open', 'o']]);
  const quiet = cmds.filter((c) => c.quiet);
  assert.equal(quiet.length, model.items.length);
  assert.equal(new Set(quiet.map((c) => c.label)).size, quiet.length);
  for (const c of quiet) {
    assert.ok(c.act.t === 'go' && c.act.view === 'day');
    assert.equal(day.open(model, start(), c.act.open!).sel, c.act.open);
  }
  assert.match(quiet[0].words!, /shipped merged livre web-shop/);
});

test('day: a click selects a row, a second one opens it', () => {
  const d = day.draw(model, day.init(), 240, 55);
  assert.ok(d.hits.some((h) => h.id === 'ses:id-1') && d.hits.some((h) => h.id === MERGED) && d.hits.some((h) => h.id === MASTER));
  const once = day.click(model, d.state, 'ses:id-1')!;
  assert.equal(once.state.sel, 'ses:id-1');
  assert.deepEqual(day.click(model, once.state, 'ses:id-1')!.act, { t: 'go', view: 'board', open: 'id-1' });
});

test('day: escape sequences from titles never reach the screen', () => {
  const r = recap(world());
  const bad = '\x1b]0;pwned\x07\x1b[31mred';
  const w = world();
  w.sessions[0].title = bad + ' session';
  const src = source(w, { recap: () => ({ ...r, merged: r.merged.map((x) => ({ ...x, title: bad })), resume: [{ title: bad, why: bad, live: false }], forMe: [{ ref: 'web-shop!4', title: bad, author: bad, url: '' }] }) });
  const m = day.model(src);
  let s = start(m);
  const ids = day.commands(m, s).filter((c) => c.quiet).map((c) => (c.act as { open: string }).open);
  for (const id of [...ids, 'id-1']) {
    const out = day.draw(m, day.open(m, s, id), 240, 55).cv.plain().join('');
    assert.ok(!/[\x00-\x1f]|pwned|\[31m/.test(out), id);
  }
});

test('day says what is not read and what is empty, and invents no cost', () => {
  const none = day.model(source(world(), { timeline: () => null, recap: () => null }));
  const all = text(start(none), 240, 55, none);
  for (const x of ['Recap not read yet.', 'Timeline not read yet.', 'Sessions not read yet.', 'not read yet']) assert.ok(all.includes(x), x);
  assert.ok(!all.includes('$'));
  const empty = day.model(source({ sessions: [], events: [] }, { recap: () => buildRecap({ dayStart: at(0), until: NOW, events: [], titleOf: () => null, links: foldLinks([]), fleet: [], merged: {}, fleetEvents: [], reviewsForMe: [], resume: [], live: [], cost: { totalUsd: null, bySession: {} } }), timeline: () => ({ lanes: [], events: [], mrs: [], master: [], dayStart: at(0) }) }));
  const blank = text(start(empty, 100, 28), 100, 28, empty);
  for (const x of ['0 shipped · 0 sessions · no work yet · cost not read', 'No session has worked yet today.', 'nothing merged or released', 'nothing waits', 'nothing left open']) assert.ok(blank.includes(x), x);
});

test('day uses only theme colours for its lanes: an ended line is sand, never a session colour', () => {
  const w = world();
  w.sessions = w.sessions.slice(1);
  const m = day.model(source(w));
  assert.equal(m.lanes.find((l) => l.id === 'id-1')!.color, CORD.sand);
  assert.equal(m.lanes.find((l) => l.id === 'id-2')!.color, CORD.sky);
  assert.notEqual(CORD.sand, INK.ink);
});
