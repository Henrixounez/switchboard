import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desk, servicesAt, servicesRoot, shortNote, type DeskModel, type DeskState } from '../src/ui/views/desk.ts';
import { finderItems } from '../src/ui/finder.ts';
import { filtered, LABELS } from '../src/ui/views/settings-page.ts';
import { DEFAULT_CONFIG, resolveConfig, type Config } from '../src/config.ts';
import { SETTINGS, settingDefs } from '../src/dash/config-edit.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { Collector } from '../src/dash/run.ts';
import { buildRow } from '../src/dash/view.ts';
import type { DashCtx, Key } from '../src/dash/keys.ts';
import type { Recap } from '../src/dash/recap.ts';
import type { ServicesView } from '../src/dash/services-pane.ts';
import type { SlackView } from '../src/dash/status-pane.ts';
import { visibleWidth } from '../src/dash/text.ts';
import type { InboxEntry } from '../src/notify/inbox.ts';
import type { SvcRow } from '../src/services/status.ts';
import type { Session } from '../src/state/model.ts';
import type { UpdateState } from '../src/update/state.ts';
import { STATUS_DURATIONS, endsAt } from '../src/slack/actions.ts';
import { packIds, suggest } from '../src/slack/packs.ts';
import type { Act, Source, Step } from '../src/ui/view.ts';

const NOW = new Date(2026, 11, 28, 15, 27).getTime();
const HOUR = 3600_000;
const SIZES: Array<[number, number]> = [[100, 30], [140, 38], [200, 55]];

function session(n: number, title: string): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/work/till-app', project: 'till-app', name: title, title, state: 'working', reason: null,
    since: NOW - HOUR, ageMs: HOUR, ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW,
    transcriptPath: null, startedAt: NOW - 2 * HOUR, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null,
  };
}

const row = (n: number, title: string, root: string | null, costToday: number | null = null) => ({
  ...buildRow(session(n, title), { sl: null, cost: null, info: root ? { repoRoot: root, branch: 'main', worktree: null } : null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }),
  costToday,
});

const svc = (name: string, state: SvcRow['state'], port: number | null): SvcRow => ({ name, state, command: 'yarn dev:' + name, portName: port ? name : null, port, pid: state === 'up' ? 4242 : null, startedAt: state === 'up' ? NOW - HOUR : null, busyPid: null });

const SERVICES: ServicesView = {
  root: '/work/till-app', label: 'till-app', configured: true, tailName: 'till-api',
  rows: [svc('till-api', 'up', 4010), svc('till-web', 'up', 4020), svc('postgres', 'up', 5432), svc('mailbox', 'off', 1025), svc('printer-sim', 'exited', null)],
  tail: ['boot', '\x1b[32mGET /health 200 in 4 ms\x1b[0m'],
};

const SLACK: SlackView = { enabled: true, roll: 0, current: { text: 'Negotiating peace with the merge train', code: 'train2', until: NOW + 2 * HOUR }, dnd: null, fresh: [], language: 'en', token: 'yes' };

const note = (i: number, title: string, read: boolean, more: Partial<InboxEntry> = {}): InboxEntry => ({ id: 'n' + i, at: NOW - i * 60_000, kind: 'done', title, body: 'Body of ' + title, read, ...more });
const INBOX = [note(1, 'Refund rounding asks to run', false, { session: 'id-1' }), note(2, '!226 failed, also red on master', false, { url: 'https://example.test/226' }), note(3, 'web-shop v1.250 is in production', true)];

const RECAP: Recap = {
  dayStart: NOW - 8 * HOUR, until: NOW, merged: [], releases: [], opened: [], activeMs: HOUR, mineWaiting: [], forMe: [], resume: [], waitingToShip: [], costUsd: 33,
  sessions: [
    { id: 'id-2', title: 'Export for accountants', activeMs: HOUR, waitedMs: 0, costUsd: 9.1, ended: false },
    { id: 'id-1', title: 'Online payments', activeMs: HOUR, waitedMs: 0, costUsd: 14, ended: false },
    { id: 'gone', title: 'Till offline mode', activeMs: HOUR, waitedMs: 0, costUsd: 6.4, ended: true },
  ],
};

const UPDATE: UpdateState = { checkedAt: NOW - HOUR, behind: 3, ahead: 0, subjects: ['feat(desk): one', 'fix(desk): two', 'chore: three'] };

const CFG: Config = resolveConfig({
  projects: { '/work/till-app': { services: { 'till-api': { command: 'yarn dev:api' } } } },
  dashboard: { tabTint: true, celebrate: true },
  gitlab: { writeActions: false },
});

interface World { cfg?: Config; col?: Partial<Collector>; ctx?: Partial<DashCtx>; recap?: Recap | null }

function source(o: World = {}): Source {
  const col = new Collector();
  col.cfg = o.cfg ?? CFG;
  col.rows = [row(1, '🧪 Arrondi des remboursements à la caisse, côté Ana et Marc (été)', '/work/till-app'), row(2, 'Export for accountants', '/work/web-shop')];
  col.quota = {
    five: { pct: 82, resetsAt: (NOW + 2 * HOUR) / 1000, ratePerHour: 20, hitAt: NOW + HOUR, endPct: 100, fullAt: NOW + HOUR },
    seven: { pct: 34, resetsAt: (NOW + 90 * HOUR) / 1000, ratePerHour: 1, hitAt: null, endPct: 70, fullAt: null },
  };
  col.defs = settingDefs([{ key: '~/work/till-app', projectPath: 'invented/till-app' }]);
  Object.assign(col, o.col);
  const ctx: DashCtx = {
    order: [], nav: [], visible: [], gl: [], queue: [], slack: SLACK, services: SERVICES, inbox: INBOX,
    caffeinate: { state: { pid: 7, flags: '-ims', startedAt: NOW - 20 * 60_000, until: NOW + 100 * 60_000, by: 'manual' } },
    update: { mode: 'notify', state: UPDATE, busy: false, reload: false },
    ...o.ctx,
  };
  const recap = o.recap === undefined ? RECAP : o.recap;
  return { now: NOW, cfg: col.cfg, col, ctx, gl: null, peek: () => [], recap: () => recap, timeline: () => null, insights: () => null, log: () => null };
}

const model = (o: World = {}): DeskModel => desk.model(source(o));
/** The state inside a tool, as the g menu leaves it. */
const inTool = (m: DeskModel, id: string, s: DeskState = desk.init()): DeskState => desk.open(m, s, id);
const slack = (m: DeskModel, s: DeskState = desk.init()): DeskState => inTool(m, 'slack', s);
const screen = (m: DeskModel, s: DeskState, w = 140, h = 38): string => desk.draw(m, s, w, h).cv.plain().join('\n');
const char = (ch: string): Key => ({ t: 'char', ch });

/** Plays keys and returns the last step; a key the view has no use for fails the test. */
function press(m: DeskModel, s: DeskState, ...keys: Array<Key['t'] | [string]>): Step<DeskState> {
  let step: Step<DeskState> = { state: s };
  for (const k of keys) {
    const next = desk.key(m, step.state, Array.isArray(k) ? char(k[0]) : ({ t: k } as Key));
    assert.ok(next, 'no use for ' + String(k));
    step = next;
  }
  return step;
}

/** Puts the cursor on a row of the detail by clicking it once, as drawn at 200x55. */
function on(m: DeskModel, s: DeskState, target: string): DeskState {
  const d = desk.draw(m, s, 200, 55);
  const hit = d.hits.find((h) => h.id.startsWith('i:') && h.id.endsWith(':' + target));
  assert.ok(hit, 'not on screen: ' + target + ' in ' + d.hits.map((h) => h.id).join(' '));
  const step = desk.click(m, d.state, hit.id);
  assert.ok(step);
  return step.state;
}

const action = (act: Act | null | undefined) => {
  assert.equal(act?.t, 'do', JSON.stringify(act));
  return (act as Extract<Act, { t: 'do' }>).action;
};
const enterOn = (m: DeskModel, s: DeskState, target: string): Act | null | undefined => press(m, on(m, s, target), 'enter').act;

const EMPTY: World = {
  col: { rows: [], quota: { five: null, seven: null }, defs: SETTINGS },
  ctx: { slack: undefined, services: undefined, inbox: [], caffeinate: { state: null }, update: { mode: 'off', state: null, busy: false, reload: false } },
  recap: null,
};

test('list: the seven tools with their state on one line each, the detail of the selected one beside it, at every size', () => {
  const m = model();
  for (const [w, h] of SIZES) {
    const d = desk.draw(m, desk.init(), w, h);
    const out = d.cv.plain().join('\n');
    for (const re of [/Keep awake +1h40 left/, /Slack status +set until 17:27/, /Services +3 of 5 running/, /Inbox +2 new/, /Claude usage +5h 82%/, /This dashboard +update ready/, /Settings/]) assert.ok(re.test(out), w + 'x' + h + ' misses ' + re + '\n' + out);
    assert.ok(out.includes('Awake until 17:07, 1h40 left'), out);
    assert.ok(!out.includes('Negotiating') && !out.includes('till-api') && !out.includes('Refund'), 'only the selected tool is detailed\n' + out);
    for (const line of d.cv.lines()) assert.equal(visibleWidth(line), w);
    for (const hit of d.hits) assert.ok(hit.x >= 0 && hit.y >= 0 && hit.x + hit.w <= w && hit.y + hit.h <= h, JSON.stringify(hit));
  }
});

test('list: nothing read, nothing on and nothing running is said in words, never invented', () => {
  const m = model(EMPTY);
  for (const [w, h] of SIZES) {
    let s = desk.init();
    let all = '';
    for (let i = 0; i < 7; i++) {
      all += screen(m, s, w, h) + '\n';
      s = press(m, s, 'down').state;
    }
    for (const word of ['Off: the Mac', 'Not read yet', 'no checkout', 'No line works', 'nothing new', 'No notification yet', 'Limits not read yet', "Today's cost is not read yet", 'checks off']) assert.ok(all.includes(word), word + '\n' + all);
    assert.ok(!all.includes('$0') && !/\b0%/.test(all), all);
  }
});

test('arrows: up and down pick a tool, → or enter goes in, ← comes back; nothing else to close', () => {
  const m = model();
  let s = desk.init();
  s = press(m, s, 'down').state;
  assert.deepEqual([s.tool, s.inside], ['slack', false]);
  assert.ok(screen(m, s).includes('Negotiating peace'), 'the detail follows the selection');
  for (const k of ['left', 'esc', 'tab'] as const) assert.equal(desk.key(m, s, { t: k }), null, k);
  for (const k of ['right', 'enter'] as const) {
    const at = press(m, s, k);
    assert.deepEqual([at.state.inside, at.act], [true, undefined], k);
    assert.equal(press(m, at.state, 'left').state.inside, false);
    assert.equal(press(m, at.state, 'esc').state.inside, false);
  }
  assert.equal(press(m, s, 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down').state.tool, 'settings', 'the list does not wrap');
  assert.equal(press(m, s, ['j']).state.tool, 'services');
});

test('→ only goes deeper: it never starts, stops, sets or switches anything, whatever row it is on', () => {
  const m = model();
  for (const id of ['keep', 'slack', 'services', 'inbox', 'usage', 'dash', 'settings']) {
    let s = inTool(m, id);
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      s = desk.draw(m, s, 140, 38).state;
      seen.add(JSON.stringify([s.sel, s.settings.at]));
      const act = desk.key(m, s, { t: 'right' })?.act;
      assert.ok(!act || act.t === 'pick' || (act.t === 'do' && act.action.t === 'slack' && act.action.op === 'check'), id + ' ' + JSON.stringify(act));
      s = desk.key(m, s, { t: 'down' })?.state ?? s;
    }
    assert.ok(seen.size > 1 || id === 'usage', id);
  }
});

test('keep awake: a duration starts it, the screen switch restarts a run for what is left, stop stops and only shows when on', () => {
  const m = model();
  const s = inTool(m, 'keep');
  assert.deepEqual(action(enterOn(m, s, 'd:14400')), { t: 'caffeinate', op: 'start', display: false, seconds: 14400 });
  assert.deepEqual(action(enterOn(m, s, 'd:null')), { t: 'caffeinate', op: 'start', display: false, seconds: null });
  assert.deepEqual(action(enterOn(m, s, 'screen')), { t: 'caffeinate', op: 'start', display: true, seconds: 100 * 60 });
  assert.deepEqual(action(enterOn(m, s, 'stop')), { t: 'caffeinate', op: 'stop' });
  assert.deepEqual(action(enterOn(m, s, 'set:caffeinate.whileWorking')), { t: 'setting', id: 'caffeinate.whileWorking', value: true });
  assert.deepEqual(action(press(m, desk.init(), ['K']).act), { t: 'caffeinate', op: 'stop' });
  assert.deepEqual(action(press(m, s, ['K']).act), { t: 'caffeinate', op: 'stop' });

  const off = model({ ctx: { caffeinate: { state: null } } });
  const picked = press(off, on(off, s, 'screen'), 'enter');
  assert.equal(picked.act, undefined, 'off: the screen switch only chooses for the next run');
  assert.deepEqual(action(enterOn(off, picked.state, 'd:3600')), { t: 'caffeinate', op: 'start', display: true, seconds: 3600 });
  assert.ok(!screen(off, s).includes('Stop now'), 'nothing to stop, nothing offered');
  assert.deepEqual(action(press(off, desk.init(), ['K']).act), { t: 'caffeinate', op: 'start', display: false, seconds: null });
  const running = model({ ctx: { caffeinate: { state: { pid: 7, flags: '-ims', startedAt: NOW - HOUR, until: NOW + HOUR, by: 'manual' } } } });
  assert.ok(/2 hours +✓ running/.test(screen(running, s)), 'the running duration is marked, not by colour alone');
});

test('keep awake: the screen of an automatic run is the setting, and shows as it is', () => {
  const m = model({ ctx: { caffeinate: { state: { pid: 7, flags: '-dims', startedAt: NOW, until: null, by: 'auto' } } } });
  const s = inTool(m, 'keep');
  assert.ok(/Keep the screen on too +on/.test(screen(m, s, 200, 55)));
  assert.deepEqual(action(enterOn(m, s, 'screen')), { t: 'setting', id: 'caffeinate.display', value: true });
});

test('slack: what Slack says comes first and every choice is under it, on one screen', () => {
  const m = model();
  const item = suggest(packIds(NOW)[0], NOW, 0, [], 'en')[0];
  const out = screen(m, { ...desk.init(), tool: 'slack' }, 140, 38);
  assert.ok(out.split('\n')[0].includes('Negotiating peace with the merge train   until 17:27'), out);
  for (const word of ['Clear', item.text, 'Pack', 'Lasts', 'Other lines', 'Write my own', 'Fresh lines', 'Search every line', 'Pause notifications', 'Language', 'Token', 'Check the connection']) assert.ok(out.includes(word), word + '\n' + out);
  assert.ok(out.indexOf('Clear') < out.indexOf(item.text));
  const s = slack(m);
  assert.deepEqual(action(press(m, s, 'enter').act), { t: 'slack', op: 'set', code: item.code, text: item.text, until: endsAt('auto', item.minutes, NOW) }, 'g t, enter sets a status');
  assert.deepEqual(action(enterOn(m, s, 'clear')), { t: 'slack', op: 'clear' });
  assert.equal(press(m, s, 'left').state.inside, false);
});

test('slack: enter sets a suggestion with the chosen duration; refused while off or without a token', () => {
  const m = model();
  const s = slack(m);
  const item = suggest(packIds(NOW)[0], NOW, 0, [], 'en')[1];
  const target = 's:1:' + item.text;
  assert.deepEqual(action(enterOn(m, s, target)), { t: 'slack', op: 'set', code: item.code, text: item.text, until: endsAt('auto', item.minutes, NOW) });
  const long = press(m, s, ['t'], ['t']).state;
  assert.equal(STATUS_DURATIONS[long.dur].label, '1h');
  assert.deepEqual(action(enterOn(m, long, target)), { t: 'slack', op: 'set', code: item.code, text: item.text, until: NOW + HOUR });

  const off = model({ ctx: { slack: { ...SLACK, enabled: false } } });
  assert.equal(enterOn(off, s, target)?.t, 'flash');
  const bare = model({ ctx: { slack: { ...SLACK, token: 'no' } } });
  assert.equal(enterOn(bare, s, target)?.t, 'flash');
  assert.ok(screen(bare, inTool(bare, 'slack')).includes('No token yet') && /Slack status +no token/.test(screen(bare, desk.init())));
  assert.equal(enterOn(off, inTool(off, 'slack'), 'on')?.t, 'confirm', 'turning Slack on asks first');
  assert.equal(enterOn(off, s, 'on')?.t, 'confirm');
});

test('slack: pack and duration are chosen from a short list, which comes back to the same row', () => {
  const m = model();
  const s = slack(m);
  const at = on(m, s, 'pack');
  const pick = press(m, at, 'right').act as Extract<Act, { t: 'pick' }>;
  assert.equal(pick.t, 'pick');
  assert.equal(pick.options.length, packIds(NOW).length);
  const go = pick.options[2].act as Extract<Act, { t: 'go' }>;
  const next = desk.open(m, at, go.open!);
  assert.deepEqual([next.pack, next.inside], [2, true]);
  assert.equal(desk.draw(m, next, 140, 38).state.sel.slack.id, 'pack');
  const dur = press(m, on(m, s, 'dur'), 'enter').act as Extract<Act, { t: 'pick' }>;
  assert.deepEqual(dur.options.map((o) => o.label.replace(' (now)', '')), STATUS_DURATIONS.map((d) => d.label));
  assert.equal(desk.open(m, s, (dur.options[2].act as Extract<Act, { t: 'go' }>).open!).dur, 2);
});

test('slack: roll, clear, fresh (only on request), check, language, pause setting, search and edit', () => {
  const m = model();
  const s = slack(m);
  const rolled = press(m, s, ['r']);
  assert.deepEqual(action(rolled.act), { t: 'slack', op: 'roll', roll: 1 });
  assert.equal(rolled.state.roll, 1);
  assert.deepEqual(action(press(m, s, ['c']).act), { t: 'slack', op: 'clear' });
  assert.deepEqual(action(press(m, s, ['v']).act), { t: 'slack', op: 'verify' });
  assert.deepEqual(action(press(m, s, ['L']).act), { t: 'setting', id: 'slack.language', value: 'fr' });
  assert.deepEqual(action(enterOn(m, s, 'lang')), { t: 'setting', id: 'slack.language', value: 'fr' });
  assert.deepEqual(action(enterOn(m, s, 'set:slack.dnd')), { t: 'setting', id: 'slack.dnd', value: false });
  assert.deepEqual(action(enterOn(m, s, 'verify')), { t: 'slack', op: 'verify' });
  const fresh = press(m, s, ['f']);
  assert.deepEqual(action(fresh.act), { t: 'slack', op: 'fresh', pack: 'mix' });
  assert.ok(screen(m, fresh.state).includes('asks Haiku'));
  const fromList = press(m, { ...desk.init(), tool: 'slack' }, ['r']);
  assert.equal(fromList.state.inside, false, 'the lines are already on screen');
  const other = suggest('mix', NOW, 1, [], 'en')[1];
  assert.ok(screen(m, fromList.state, 200, 55).includes(other.text));
  // nothing but f and its row asks the model
  for (const k of [{ t: 'down' }, { t: 'right' }, { t: 'enter' }, char('r'), char('t')] as Key[]) assert.ok(!JSON.stringify(desk.key(m, s, k)?.act ?? null).includes('fresh'));

  const searching = press(m, s, ['/']).act;
  assert.equal(searching?.t, 'ask');
  const go = (searching as Extract<Act, { t: 'ask' }>).then('coffee');
  assert.deepEqual(go, { t: 'go', view: 'desk', open: 'slack:q:coffee' });
  const found = desk.open(m, s, 'slack:q:coffee');
  assert.ok(screen(m, found, 200, 55).includes('Search: coffee'));
  const cleared = press(m, found, 'esc').state;
  assert.deepEqual([cleared.query, cleared.inside], ['', true]);

  const item = suggest('mix', NOW, 0, [], 'en')[0];
  const edit = press(m, on(m, s, 's:0:' + item.text), ['e']).act as Extract<Act, { t: 'ask' }>;
  assert.equal(edit.value, ':' + item.code + ': ' + item.text);
  assert.equal(press(m, on(m, s, 'clear'), ['e']).act?.t, 'flash');
});

test('slack: a long line is shown whole while it is selected', () => {
  const long = 'Negotiating a lasting peace between the merge train and the people who keep pushing to it on a Friday';
  const m = model({ ctx: { slack: { ...SLACK, fresh: [{ code: 'train2', glyph: '🚆', text: long, pack: 'fresh' }] } } });
  const s = desk.open(m, slack(m), 'slack:pack:fresh');
  const out = screen(m, on(m, s, 's:0:' + long), 100, 30);
  assert.ok(out.includes('on a Friday'), out);
  assert.ok(!screen(m, on(m, s, 'roll'), 100, 30).includes('on a Friday'));
});

test('slack: writing your own keeps the emoji code and duration, refuses a line over 100 characters', () => {
  const m = model();
  const s = press(m, inTool(m, 'slack'), ['t'], ['t']).state;
  const ask = press(m, s, ['w']).act as Extract<Act, { t: 'ask' }>;
  assert.equal(ask.t, 'ask');
  assert.deepEqual(ask.then(':rocket: Shipping the till'), { t: 'do', action: { t: 'slack', op: 'say', code: 'rocket', text: 'Shipping the till', dur: 2 } });
  assert.deepEqual(ask.then('Lunch'), { t: 'do', action: { t: 'slack', op: 'say', code: 'speech_balloon', text: 'Lunch', dur: 2 } });
  assert.equal(ask.then('')?.t, 'flash');
  const again = ask.then('x'.repeat(101)) as Extract<Act, { t: 'ask' }>;
  assert.equal(again.t, 'ask');
  assert.ok(again.label.includes('101'));
});

test('slack: the token is asked as a secret and never shown back', () => {
  const m = model({ ctx: { slack: { ...SLACK, token: 'no' } } });
  const ask = press(m, inTool(m, 'slack'), ['p']).act as Extract<Act, { t: 'ask' }>;
  assert.equal(ask.secret, true);
  const bad = ask.then('hunter2') as Extract<Act, { t: 'flash' }>;
  assert.equal(bad.t, 'flash');
  assert.ok(!bad.text.includes('hunter2'));
  assert.deepEqual(ask.then('xoxp-invented'), { t: 'do', action: { t: 'slack', op: 'token', token: 'xoxp-invented' } });
});

test('slack: an unknown token is looked for once the cursor is on Slack', () => {
  const m = model({ ctx: { slack: { ...SLACK, token: 'unknown' } } });
  const step = press(m, desk.init(), 'down');
  assert.equal(step.state.tool, 'slack');
  assert.deepEqual(action(step.act), { t: 'slack', op: 'check' });
});

test('services: enter stops what runs and starts what does not; restart and start all', () => {
  const m = model();
  const s = inTool(m, 'services');
  const root = '/work/till-app';
  assert.equal(servicesRoot(m, s), root);
  assert.deepEqual(action(enterOn(m, s, 'svc:till-api')), { t: 'service', op: 'stop', root, name: 'till-api' });
  assert.deepEqual(action(enterOn(m, s, 'svc:mailbox')), { t: 'service', op: 'start', root, name: 'mailbox' });
  const at = on(m, s, 'svc:postgres');
  assert.equal(servicesAt(m, at), 2);
  assert.deepEqual(action(press(m, at, ['r']).act), { t: 'service', op: 'restart', root, name: 'postgres' });
  assert.deepEqual(action(enterOn(m, at, 'restart')), { t: 'service', op: 'restart', root, name: 'postgres' });
  assert.deepEqual(action(press(m, s, ['A']).act), { t: 'service', op: 'start-all', root });
  assert.deepEqual(action(enterOn(m, s, 'start-all')), { t: 'service', op: 'start-all', root });
  const out = screen(m, s, 200, 55);
  for (const word of ['Log of till-api', 'GET /health 200', 'pid 4242', 'yarn dev:till-api', 'exited', 'stopped', 'up :4010']) assert.ok(out.includes(word), word + '\n' + out);
  assert.ok(!screen(m, s, 100, 30).includes('pid 4242'), 'narrow: the pid goes, the state stays');
});

test('services: stopping all asks first, from X, from its row and from the finder', () => {
  const m = model();
  const s = inTool(m, 'services');
  const want = { t: 'service', op: 'stop-all', root: '/work/till-app' };
  for (const act of [press(m, s, ['X']).act, press(m, { ...desk.init(), tool: 'services' }, ['X']).act, enterOn(m, s, 'stop-all'), desk.commands(m, s).find((c) => c.label === 'Stop all services of till-app')!.act]) {
    assert.equal(act?.t, 'confirm', JSON.stringify(act));
    assert.deepEqual((act as Extract<Act, { t: 'confirm' }>).action, want);
  }
});

test('services: the log is the selected service\'s own, and only when it has lines', () => {
  const m = model();
  const s = inTool(m, 'services');
  assert.ok(!screen(m, on(m, s, 'svc:postgres')).includes('Log of'), 'what was read is another service\'s log');
  const quietLog = model({ ctx: { services: { ...SERVICES, tail: ['', '  '] } } });
  assert.ok(!screen(quietLog, s).includes('Log of'));
});

test('services: a taken port names who holds it, whatever the width', () => {
  const m = model({ ctx: { services: { ...SERVICES, rows: [{ ...svc('till-api', 'busy', 4010), busyPid: 991 }] } } });
  for (const [w, h] of SIZES) assert.ok(screen(m, inTool(m, 'services'), w, h).includes('held by pid 991'), w + 'x' + h);
});

test('services: another checkout is picked from the sessions, and one not read yet says so', () => {
  const m = model();
  const s = inTool(m, 'services');
  const pick = enterOn(m, s, 'checkout') as Extract<Act, { t: 'pick' }>;
  assert.equal(pick.t, 'pick');
  assert.deepEqual(pick.options.map((o) => o.label), ['till-app', 'web-shop']);
  assert.deepEqual(pick.options[1].act, { t: 'go', view: 'desk', open: 'services:root:/work/web-shop' });
  const other = desk.open(m, s, 'services:root:/work/web-shop');
  assert.equal(servicesRoot(m, other), '/work/web-shop');
  assert.deepEqual([other.tool, other.inside], ['services', true]);
  assert.ok(screen(m, other).includes('Not read yet'));
  assert.equal(press(m, other, ['A']).act?.t, 'flash');
  assert.equal(servicesRoot(model(EMPTY), s), null);
});

test('inbox: the unseen first, the read ones right under them; mark all read, quiet mode', () => {
  const m = model();
  const s = inTool(m, 'inbox');
  const out = screen(m, s, 200, 55);
  assert.ok(out.indexOf('Refund rounding asks') < out.indexOf('Read, 1') && out.indexOf('Read, 1') < out.indexOf('web-shop v1.250'), out);
  assert.ok(/Quiet mode +off/.test(out), out);
  assert.deepEqual(action(press(m, s, ['a']).act), { t: 'inbox-read-all' });
  assert.deepEqual(action(enterOn(m, s, 'read-all')), { t: 'inbox-read-all' });
  assert.deepEqual(action(enterOn(m, s, 'quiet')), { t: 'quiet' });
  assert.equal(press(model({ ctx: { inbox: [] } }), s, ['a']).act?.t, 'flash');
  assert.ok(/Quiet mode +on/.test(screen(model({ col: { quiet: true } }), s)));
  assert.deepEqual(action(press(m, press(m, on(m, s, 'n:n3'), 'enter').state, 'enter').act), { t: 'inbox-open', id: 'n3', session: null, url: null });
});

test('inbox: a small window folds the read ones behind one row, which → unfolds', () => {
  const m = model();
  const small = desk.draw(m, inTool(m, 'inbox'), 100, 18).state;
  const out = screen(m, small, 100, 18);
  assert.ok(/Read ones, 1/.test(out) && !out.includes('web-shop v1.250'), out);
  let at = small;
  for (let i = 0; i < 4; i++) at = press(m, at, 'down').state;
  const open = press(m, at, 'right');
  assert.equal(open.act, undefined);
  assert.ok(screen(m, open.state, 100, 18).includes('web-shop v1.250'));
  assert.ok(!screen(m, desk.draw(m, open.state, 140, 38).state, 140, 38).includes('Read ones'), 'a taller window lists them again');
});

test('inbox: → or enter shows the whole text, enter again goes to its line, ← folds it first', () => {
  const m = model();
  const s = inTool(m, 'inbox');
  for (const k of ['right', 'enter'] as const) {
    const shown = press(m, s, k);
    assert.equal(shown.act, undefined, k + ' only shows');
    assert.ok(screen(m, shown.state).includes('Body of Refund rounding'), k);
    assert.deepEqual(action(press(m, shown.state, 'enter').act), { t: 'inbox-open', id: 'n1', session: 'id-1', url: null });
    const folded = press(m, shown.state, 'left').state;
    assert.deepEqual([folded.reading, folded.inside], [null, true]);
    assert.equal(press(m, shown.state, 'down').state.reading, null, 'leaving it folds it');
  }
  for (const state of [s, press(m, s, 'enter').state]) assert.equal(screen(m, state).split('Body of Refund rounding').length - 1, 1, 'the body is said once, on the line or under it');
  const long = model({ ctx: { inbox: [note(1, 'Short', false, { body: 'word '.repeat(80) + 'the very end' })] } });
  const at = inTool(long, 'inbox');
  assert.ok(!screen(long, at).includes('the very end'));
  assert.ok(screen(long, press(long, at, 'enter').state).includes('the very end'), 'enter shows what the line cannot hold');
  const second = press(m, on(m, s, 'n:n2'), 'enter').state;
  assert.deepEqual(action(press(m, second, 'enter').act), { t: 'inbox-open', id: 'n2', session: null, url: 'https://example.test/226' });
});

test('inbox: a long list scrolls to keep the cursor in sight and the cursor follows its notification', () => {
  const many = Array.from({ length: 40 }, (_, i) => note(i + 1, 'Notice number ' + (i + 1), false));
  const m = model({ ctx: { inbox: many } });
  const s = inTool(m, 'inbox');
  for (const [w, h] of SIZES) {
    let at = s;
    for (let i = 0; i < 30; i++) at = press(m, at, 'down').state;
    const out = screen(m, at, w, h);
    // the cursor starts on the first notification, below the quiet mode row
    assert.ok(out.includes('Notice number 31'), w + 'x' + h + '\n' + out);
    if (h < 40) assert.ok(/↑ \d+/.test(out), out);
  }
  const two = press(m, desk.draw(m, s, 140, 38).state, 'down', 'down').state;
  const later = model({ ctx: { inbox: [note(99, 'Brand new', false), ...many] } });
  assert.deepEqual(action(press(later, press(later, two, 'enter').state, 'enter').act), { t: 'inbox-open', id: 'n3', session: null, url: null });
});

test('inbox: what happened comes first, without the session emoji; shown whole it keeps the whole title', () => {
  assert.equal(shortNote('merged', '📦 Investigate - Monthly closing · !369 merged ✅'), '!369 merged · Monthly closing');
  assert.equal(shortNote('done', '🔍 Feat - online-payments is done'), 'Done · online-payments');
  assert.equal(shortNote('needs-you', '👷‍♀️ Till offline mode needs you'), 'Needs you · Till offline mode');
  assert.equal(shortNote('release-failed', 'till-app build failed'), 'till-app build failed', 'only a session note is turned round');
  const m = model({ ctx: { inbox: [note(1, '📦 Investigate - Export for the accountants of the shop · !226 merged ✅', false)] } });
  const s = inTool(m, 'inbox');
  const short = screen(m, s, 140, 38);
  const line = short.split('\n').find((l) => l.includes('!226 merged · Export for'))!;
  assert.ok(line && line.indexOf('!226 merged · Export') < (line + '📦').indexOf('📦'), short);
  assert.ok(screen(m, press(m, s, 'enter').state, 200, 55).includes('📦 Investigate - Export for the accountants of the shop · !226 merged ✅'));
});

test('commands: usage opens its tool, and the selected one leads the list', () => {
  const m = model();
  const list = desk.commands(m, desk.init());
  const usage = finderItems(list, 'weekly')[0];
  assert.deepEqual(usage.act, { t: 'go', view: 'desk', open: 'usage' });
  assert.equal(finderItems(list, 'coffee')[0].cmd, 'caffeinate');
  const onInbox = desk.commands(m, { ...desk.init(), tool: 'inbox' }).slice(0, 8);
  assert.deepEqual(onInbox.slice(0, 3).map((c) => c.cmd), ['inbox', 'inbox', 'quiet']);
  for (const cmd of ['caffeinate', 'slackstatus', 'services', 'update']) assert.ok(onInbox.some((c) => c.cmd === cmd), cmd + ' is within the first eight');
  assert.equal(desk.commands(m, desk.init()).length, list.length);
});

test('commands: every setting is found by typing, in French too, and lands on it', () => {
  const m = model();
  const list = desk.commands(m, desk.init());
  const quietOnes = list.filter((c) => c.quiet);
  assert.equal(quietOnes.length, m.settings.defs.length);
  assert.equal(new Set(list.map((c) => c.label)).size, list.length, 'the shell drops a second command with the same label');
  assert.ok(!finderItems(list, '').some((c) => c.quiet), 'not listed until something is typed');
  for (const [typed, id] of [['theme', 'dashboard.look'], ['son', 'notifications.volume'], ['notifications.bell', 'notifications.bell'], ['autoName', 'autoName']]) {
    const hit = finderItems(list, typed).find((c) => c.quiet && c.act.t === 'go' && c.act.open === 'settings:filter:' + id);
    assert.ok(hit, typed + ' finds ' + id);
    const s = desk.open(m, desk.init(), 'settings:filter:' + id);
    assert.deepEqual([s.tool, s.inside, desk.draw(m, s, 140, 38).state.settings.at], ['settings', true, id]);
  }
});

test('commands: a project pin whose path starts another\'s still lands on itself', () => {
  const m = model({ col: { defs: settingDefs([{ key: 'a', projectPath: 'invented/app-web' }, { key: 'b', projectPath: 'invented/app' }]) } });
  const s = desk.open(m, desk.init(), 'settings:filter:pin:invented/app');
  assert.equal(desk.draw(m, s, 140, 38).state.settings.at, 'pin:invented/app');
});

test('search and filter prompts take an empty line, which clears them', () => {
  const m = model();
  const asks = [press(m, inTool(m, 'slack'), ['/']).act, press(m, inTool(m, 'settings'), ['/']).act] as Array<Extract<Act, { t: 'ask' }>>;
  for (const ask of asks) {
    assert.equal(ask.empty, true);
    const go = ask.then('') as Extract<Act, { t: 'go' }>;
    const was = { ...desk.init(), query: 'coffee', settings: { at: null, row: 0, off: 0, filter: 'tint' } };
    const next = desk.open(m, was, go.open!);
    assert.equal(go.open!.startsWith('slack') ? next.query : next.settings.filter, '');
  }
});

test('usage: both limits with a bar, percentage, reset and projection, then the cost of each session', () => {
  const m = model();
  const s = { ...desk.init(), tool: 'usage' as const };
  const out = screen(m, s, 240, 52);
  for (const word of ['At this pace: 5h limit hit at 16:27', '82% used, back at 17:27', '34% used, resets Friday', 'about 70% by then', '━━━', '$33.00 today']) assert.ok(out.includes(word), word + '\n' + out);
  assert.ok(out.split('\n').some((l) => l.includes('82% used') && l.includes('by then')), 'on one line where there is room\n' + out);
  assert.ok(out.indexOf('Online payments') < out.indexOf('Till offline mode') && /\$14\.00 +Online payments/.test(out) && /Till offline mode +ended/.test(out), out);
  const inside = press(m, s, 'right').state;
  assert.deepEqual(action(press(m, inside, 'enter').act), { t: 'focus', id: 'id-1' });
  assert.equal(enterOn(m, inside, 'c:gone')?.t, 'flash');

  const old = model({ col: { quota: { five: { pct: 90, resetsAt: (NOW - HOUR) / 1000, ratePerHour: null, hitAt: null, endPct: null, fullAt: null }, seven: null } } });
  const stale = screen(old, s);
  assert.ok(stale.includes('has reset since') && !stale.includes('90%') && stale.includes('Week: not read yet'), stale);

  const partial = model({ recap: null, col: { rows: [row(1, 'Till offline mode', null, 2.5)] } });
  const page = screen(partial, inTool(partial, 'usage'), 140, 38);
  assert.ok(page.includes('open lines only') && page.includes('$2.50'), page);
});

test('dashboard: install asks first, check and reload run, clean-up is one row', () => {
  const m = model();
  const s = inTool(m, 'dash');
  const install = enterOn(m, s, 'install') as Extract<Act, { t: 'confirm' }>;
  assert.equal(install.t, 'confirm');
  assert.ok(install.text.includes('3 new commits'));
  assert.deepEqual(install.action, { t: 'update-apply' });
  assert.deepEqual(action(enterOn(m, s, 'check')), { t: 'update-check' });
  assert.deepEqual(action(press(m, s, ['c']).act), { t: 'update-check' });
  assert.deepEqual(action(enterOn(m, s, 'reload')), { t: 'update-reload' });
  assert.deepEqual(action(enterOn(m, s, 'set:dashboard.tabTint')), { t: 'setting', id: 'dashboard.tabTint', value: false });
  assert.deepEqual(action(enterOn(m, s, 'set:dashboard.celebrate')), { t: 'setting', id: 'dashboard.celebrate', value: false });
  const write = enterOn(m, s, 'set:gitlab.writeActions') as Extract<Act, { t: 'confirm' }>;
  assert.equal(write.t, 'confirm');
  assert.deepEqual(write.action, { t: 'setting', id: 'gitlab.writeActions', value: true });
  const clean = enterOn(m, s, 'clean') as Extract<Act, { t: 'pick' }>;
  assert.deepEqual(clean.options[0].act, { t: 'do', action: { t: 'tidy-scan' } });
  assert.equal(clean.options[1].act.t, 'pick');

  const blocked = model({ ctx: { update: { mode: 'auto', state: { ...UPDATE, blocked: 'uncommitted changes' }, busy: false, reload: false } } });
  const why = enterOn(blocked, s, 'install') as Extract<Act, { t: 'flash' }>;
  assert.equal(why.t, 'flash');
  assert.ok(why.text.includes('uncommitted changes'));
  const swapped = model({ ctx: { update: { mode: 'notify', state: UPDATE, busy: false, reload: true } } });
  assert.deepEqual(action(press(swapped, desk.init(), ['U']).act), { t: 'update-reload' });
  assert.ok(screen(swapped, s).includes('Updated under this window') && !screen(swapped, s).includes('Install 3'));
  const out = screen(m, s, 140, 38);
  for (const word of ['An update is ready', 'Checked 1h ago', 'Install 3 new commits', 'feat(desk): one']) assert.ok(out.includes(word), word + '\n' + out);
  assert.ok(screen(blocked, s, 200, 55).includes("Can't install by itself: uncommitted changes"), 'why it waits is said before trying');
  assert.equal(press(m, s, ['y']).act?.t, 'confirm');
});

test('teardown: finished lines first; a working one is never the one already chosen', () => {
  const options = (m: DeskModel) => {
    const clean = enterOn(m, inTool(m, 'dash'), 'clean') as Extract<Act, { t: 'pick' }>;
    return clean.options[1].act as Extract<Act, { t: 'pick' }>;
  };
  const done = { ...row(2, 'Export for accountants', '/work/web-shop') };
  done.s = { ...done.s, state: 'done' };
  const some = options(model({ col: { rows: [row(1, 'Till offline mode', null), done] } }));
  assert.deepEqual(some.options.map((o) => o.act), [{ t: 'do', action: { t: 'teardown-plan', id: 'id-2' } }, { t: 'do', action: { t: 'teardown-plan', id: 'id-1' } }]);
  const none = options(model());
  assert.ok(none.title.includes('No line is finished'), none.title);
  assert.equal(none.options[0].act.t, 'flash', 'enter straight away tears nothing down');
  assert.equal(none.options.length, 3, 'the working lines can still be chosen by hand');
  assert.equal(desk.commands(model(EMPTY), desk.init()).find((c) => c.cmd === 'teardown')!.act.t, 'flash');
});

test('direct keys and ids land inside their tool, so that the next arrow acts there', () => {
  const m = model();
  for (const [ch, tool] of [['Y', 'slack'], ['S', 'services'], ['N', 'inbox'], ['U', 'dash'], [',', 'settings']] as const) {
    const s = press(m, desk.init(), [ch]).state;
    assert.deepEqual([s.tool, s.inside], [tool, true], ch);
  }
  for (const [id, tool] of [['keep', 'keep'], ['caffeinate', 'keep'], ['slack', 'slack'], ['slackstatus', 'slack'], ['services', 'services'], ['inbox', 'inbox'], ['usage', 'usage'], ['dash', 'dash'], ['update', 'dash'], ['settings', 'settings']]) {
    const s = desk.open(m, slack(m), id);
    assert.deepEqual([s.tool, s.inside], [tool, true], id);
  }
});

test('hints: a handful, for what is selected', () => {
  const m = model();
  const states = [desk.init(), ...['keep', 'slack', 'services', 'inbox', 'usage', 'dash', 'settings'].map((id) => inTool(m, id)), on(m, slack(m), 'clear')];
  for (const s of states) {
    const hints = desk.draw(m, s, 140, 38).hints;
    assert.ok(hints.length >= 2 && hints.length <= 5, JSON.stringify(hints));
    assert.ok(!hints.some(([k]) => /[\[\]{}\\|@#]|pg|home|end/.test(k)), JSON.stringify(hints));
  }
});

test('settings: all curated settings and the project pins, under plain names, reachable by scrolling', () => {
  const m = model();
  const all = SETTINGS.length + 1;
  assert.ok(SETTINGS.length >= 40);
  for (const d of SETTINGS) assert.ok(LABELS[d.id], 'no plain name for ' + d.id);
  assert.equal(m.settings.defs.length, all);
  let s = inTool(m, 'settings');
  const seen = new Set<string>();
  for (let i = 0; i < all; i++) {
    const d = desk.draw(m, s, 100, 30);
    seen.add(d.state.settings.at!);
    s = desk.key(m, d.state, { t: 'down' })!.state;
  }
  assert.equal(seen.size, all, 'every setting is reachable at the smallest size');
  assert.ok(seen.has('pin:invented/till-app'));
  for (const [w, h] of SIZES) {
    const out = screen(m, inTool(m, 'settings'), w, h);
    assert.ok(out.includes('Names') && out.includes('Name unnamed lines') && out.includes('default on'), out);
    assert.ok(!out.includes('—'));
    assert.ok(/This dashboard +update ready/.test(out), 'the list of tools stays beside it\n' + out);
  }
});

test('settings: enter switches, cycles, asks or confirms; r resets; / filters and esc clears', () => {
  const m = model();
  const open = inTool(m, 'settings');
  const at = (id: string): DeskState => ({ ...open, settings: { ...open.settings, at: id } });
  assert.deepEqual(action(press(m, at('autoNameHaiku'), 'enter').act), { t: 'setting', id: 'autoNameHaiku', value: false });
  assert.deepEqual(action(press(m, at('dashboard.grouping'), 'enter').act), { t: 'setting', id: 'dashboard.grouping', value: 'project' });
  assert.deepEqual(action(press(m, at('dashboard.tabTint'), 'enter').act), { t: 'setting', id: 'dashboard.tabTint', value: false });
  assert.deepEqual(action(press(m, at('dashboard.celebrate'), 'enter').act), { t: 'setting', id: 'dashboard.celebrate', value: false });
  assert.deepEqual(action(press(m, at('pin:invented/till-app'), 'enter').act), { t: 'setting', id: 'pin:invented/till-app', value: true });
  const write = press(m, at('gitlab.writeActions'), 'enter').act as Extract<Act, { t: 'confirm' }>;
  assert.equal(write.t, 'confirm');
  assert.deepEqual(write.action, { t: 'setting', id: 'gitlab.writeActions', value: true });
  const ask = press(m, at('dashboard.refreshMs'), 'enter').act as Extract<Act, { t: 'ask' }>;
  assert.equal(ask.value, '1000');
  assert.deepEqual(ask.then('2000'), { t: 'do', action: { t: 'setting', id: 'dashboard.refreshMs', value: 2000 } });
  const refused = ask.then('3') as Extract<Act, { t: 'ask' }>;
  assert.ok(refused.t === 'ask' && refused.label.includes('between 250 and 60000'), JSON.stringify(refused));
  assert.deepEqual(action(press(m, at('dashboard.refreshMs'), ['r']).act), { t: 'setting', id: 'dashboard.refreshMs', value: DASH_DEFAULTS.refreshMs, reset: true });
  assert.equal(desk.key(m, at('autoNameHaiku'), { t: 'right' }), null, '→ changes nothing');

  const typed = press(m, open, ['/']).act as Extract<Act, { t: 'ask' }>;
  const go = typed.then('terminal tint') as Extract<Act, { t: 'go' }>;
  const narrowed = desk.open(m, open, go.open!);
  assert.deepEqual(filtered(m.settings.defs, narrowed.settings.filter).map((d) => d.id), ['dashboard.tabTint']);
  assert.ok(screen(m, narrowed).includes('1 of ' + (SETTINGS.length + 1)));
  const cleared = press(m, narrowed, 'esc').state;
  assert.equal(cleared.settings.filter, '');
  assert.equal(cleared.inside, true);
  assert.equal(press(m, cleared, 'esc').state.inside, false);
  assert.equal(press(m, cleared, 'left').state.inside, false);
  assert.ok(screen(m, desk.open(m, open, 'settings:filter:zzzz')).includes('No setting matches'));
});

test('mouse: the first click selects, a click on the selection goes in or acts', () => {
  const m = model();
  const click = (s: DeskState, id: string): Step<DeskState> => {
    const d = desk.draw(m, s, 140, 38);
    assert.ok(d.hits.some((h) => h.id === id), id + ' in ' + d.hits.map((h) => h.id).join(' '));
    return desk.click(m, d.state, id)!;
  };
  const picked = click(desk.init(), 't:inbox').state;
  assert.deepEqual([picked.tool, picked.inside], ['inbox', false]);
  assert.equal(click(picked, 't:inbox').state.inside, true);
  const first = click(picked, 'i:quiet');
  assert.deepEqual([first.state.inside, first.act], [true, undefined]);
  assert.deepEqual(action(click(first.state, 'i:quiet').act), { t: 'quiet' });
  const set = click({ ...desk.init(), tool: 'settings' }, 's:autoNameHaiku');
  assert.deepEqual([set.state.inside, set.act], [true, null]);
  assert.deepEqual(action(click(set.state, 's:autoNameHaiku').act), { t: 'setting', id: 'autoNameHaiku', value: false });
  assert.equal(click(set.state, 'back').state.inside, false);
});

test('dense: content starts on the first line, the tools sit one under the other and the tool takes the rest', () => {
  const m = model();
  const out = screen(m, desk.init(), 240, 52).split('\n');
  for (const [i, name] of ['Keep awake', 'Slack status', 'Services', 'Inbox', 'Claude usage', 'This dashboard', 'Settings'].entries()) assert.ok(out[i].includes(name), i + ' ' + name + '\n' + out.join('\n'));
  assert.ok(out[0].includes('Awake until 17:07') && out.every((l) => l[47] === '│'), 'the list is narrow and a thin line parts it from the tool');
  const settings = screen(m, inTool(m, 'settings'), 240, 52);
  assert.ok(settings.split('\n').some((l) => l.includes('Name unnamed lines') && l.includes(m.settings.defs.find((d) => d.id === 'autoName')!.desc.slice(0, 30))), settings);
  const inbox = screen(m, inTool(m, 'inbox'), 240, 52);
  assert.ok(inbox.split('\n').some((l) => l.includes('Refund rounding asks') && l.includes('Body of Refund')), inbox);
  const log = screen(m, inTool(m, 'services'), 240, 52).split('\n');
  assert.ok(log.findIndex((l) => l.includes('Log of till-api')) < 16, 'the log starts right under the services and has the rest');
});

test('a narrow screen shows the list or the tool, and the title leads back', () => {
  const m = model();
  assert.ok(!screen(m, desk.init(), 90, 30).includes('Awake until'));
  const d = desk.draw(m, inTool(m, 'keep'), 90, 30);
  const out = d.cv.plain().join('\n');
  assert.ok(out.includes('Awake until') && !out.includes('This dashboard'), out);
  assert.equal(desk.click(m, d.state, 'back')!.state.inside, false);
});

test('commands: the nine commands of the Desk are all there, with the useful direct ones', () => {
  const m = model();
  const list = desk.commands(m, desk.init());
  for (const cmd of ['quiet', 'settings', 'inbox', 'update', 'caffeinate', 'tidy', 'services', 'teardown', 'slackstatus']) assert.ok(list.some((c) => c.cmd === cmd), cmd);
  const two = list.find((c) => c.label === 'Keep the Mac awake for 2 hours')!;
  assert.deepEqual(two.act, { t: 'do', action: { t: 'caffeinate', op: 'start', display: false, seconds: 7200 } });
  assert.equal(list.find((c) => c.label === 'Install the switchboard update')!.act.t, 'confirm');
  for (const c of list) if (c.act.t === 'go') assert.equal(desk.open(m, desk.init(), c.act.open!).inside, true, c.label);
});

test('escape sequences and line breaks from sessions, notifications and logs never reach the screen', () => {
  const bad = 'x\x1b[31mred\x1b]0;title\x07\nsecond';
  const m = model({
    col: { rows: [row(1, bad, '/work/till-app', 3)] }, recap: null,
    ctx: {
      inbox: [note(1, bad, false, { body: bad })],
      services: { ...SERVICES, rows: [{ ...svc('till-api', 'up', 4010), command: bad }], tail: [bad] },
      slack: { ...SLACK, current: { text: bad, code: 'train2', until: null } },
      update: { mode: 'notify', state: { ...UPDATE, subjects: [bad], lastApply: { at: NOW, ok: true, message: bad } as never }, busy: false, reload: false },
    },
  });
  const states = ['slack', 'services', 'inbox', 'usage', 'dash'].map((id) => inTool(m, id));
  states.push(press(m, inTool(m, 'inbox'), 'enter').state);
  // the canvas drops control bytes by itself: what would betray a missing clean is the rest of the sequence left as text
  for (const s of states) assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]|\[31m|\]0;/.test(screen(m, s, 200, 55)), s.tool + ' ' + JSON.stringify(screen(m, s, 200, 55)));
});

test('any size the shell may hand over draws without spilling', () => {
  const m = model();
  for (const id of ['keep', 'slack', 'services', 'inbox', 'usage', 'dash', 'settings']) {
    for (const s of [{ ...desk.init(), tool: id as DeskState['tool'] }, inTool(m, id)]) {
      for (const [w, h] of [[70, 11], [90, 20], [90, 66], [100, 25], [220, 24], [240, 52]]) {
        const d = desk.draw(m, s, w, h);
        for (const line of d.cv.lines()) assert.equal(visibleWidth(line), w, id + ' ' + w + 'x' + h);
        for (const hit of d.hits) assert.ok(hit.y < h && hit.x + hit.w <= w, id + ' ' + w + 'x' + h + ' ' + hit.id);
      }
    }
  }
});

test('inbox: what a session wrote reads as words, not as markdown', () => {
  const m = model({ ctx: { inbox: [note(1, 'Done', false, { body: '**Merged** through [!226](https://example.test/226), see `main`. **Cut sho…' })] } });
  const all = screen(m, inTool(m, 'inbox'));
  assert.ok(all.includes('Merged through !226, see main. Cut sho…'), all);
});
