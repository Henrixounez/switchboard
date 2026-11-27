import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { after, before, test } from 'node:test';
import { foldEvents, type EventSummary } from '../src/history/restore.ts';
import { cleanNext, dayLabel, eventTimes, groupByDay, lastWorkday, mrStatus, reopenArgv, reopenEntries, splitPhase, startOfDay, unfinishedSessions, type ResumeEntry, type ResumeInput, type ResumeMr } from '../src/history/resume.ts';
import type { RowLink } from '../src/gitlab/links.ts';
import type { Ship } from '../src/dash/ship.ts';
import { readPrefs, setArchived, setDismissed, setPinned } from '../src/prefs.ts';
import { resumeCollapsed, resumeItems, resumeRow, RESUME_FOLD, BOARD_RES } from '../src/dash/resume-view.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { initialUi, reduceDash, type UiState } from '../src/dash/keys.ts';
import { itemKey, type DashRow } from '../src/dash/view.ts';
import { layoutFrame } from '../src/dash/layout.ts';
import { ResumeReader } from '../src/dash/resume-read.ts';
import { transcriptPathGuess } from '../src/paths.ts';
import { cleanup, tempDir } from './helpers.ts';

const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime(); // November 2026: Fri 27, Mon 30
const MON = at(30, 9, 10);

let state: string;
let claude: string;
before(() => { state = tempDir('sb-resume-'); claude = tempDir('sb-resume-claude-'); process.env.SWITCHBOARD_STATE_DIR = state; process.env.SWITCHBOARD_CLAUDE_DIR = claude; });
after(() => { cleanup(state); cleanup(claude); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; });

// ---------- the last working day ----------

test('last working day: on a Monday after a weekend it is Friday, from its midnight', () => {
  const w = lastWorkday([at(26, 10), at(27, 9), at(27, 18, 2), at(30, 8, 50)], MON);
  assert.equal(w.day, at(27, 0));
  assert.equal(w.sinceMs, at(27, 0));
  assert.equal(new Date(w.day!).getDay(), 5, 'a Friday');
});

test('last working day: after a week off it is the last day with activity (9 days back), whatever the weekday', () => {
  const w = lastWorkday([at(19, 11), at(21, 17), at(20, 9)], MON);
  assert.equal(w.day, at(21, 0), 'Saturday 21 had activity: it counts');
  assert.equal(lastWorkday([at(16, 11)], MON).day, at(16, 0), '14 days back is still in');
});

test('last working day: nothing in the 14 days before today -> the window is today', () => {
  const w = lastWorkday([at(15, 23, 59), at(1, 10)], MON);
  assert.equal(w.day, null);
  assert.equal(w.sinceMs, at(30, 0));
});

test('last working day: activity today only -> no earlier day, the window is today (today\'s ended sessions)', () => {
  const w = lastWorkday([at(30, 8), at(30, 9)], MON);
  assert.deepEqual(w, { day: null, sinceMs: at(30, 0) });
  assert.deepEqual(lastWorkday([], MON), { day: null, sinceMs: at(30, 0) });
});

test('eventTimes reads the t of real-shaped lines and skips garbage; dayLabel names the day', () => {
  const lines = [
    '{"t":1795771050538,"session":"9685c5ed-72e0-4b67-8ca9-8c4ddc0c74d4","event":"SessionEnd","state":"ended","reason":null,"cwd":"/Users/x/delivery/lokki/lokki-caisse"}',
    'not json',
    '{"t":1795771447619,"session":"5c749365-2d4f-42ee-bac6-bf5feee6dd05","event":"Stop","state":"done","reason":null,"cwd":"/Users/x/delivery/switchboard"}',
  ];
  assert.deepEqual(eventTimes(lines), [1795771050538, 1795771447619]);
  assert.equal(dayLabel(at(27, 0), MON), 'Friday 27 Nov');
  assert.equal(dayLabel(at(30, 0), MON), 'Today · Monday 30 Nov');
});

// ---------- events folded ----------

const line = (id: string, t: number, event: string, state: string, cwd = '/w/' + id, reason: unknown = null) => JSON.stringify({ t, session: id, event, state, reason, cwd });

test('foldEvents keeps the last state before SessionEnd (lastState) and the first event time', () => {
  const ev = foldEvents([
    line('A', at(27, 9), 'SessionStart', 'idle'),
    line('A', at(27, 9, 1), 'UserPromptSubmit', 'working'),
    line('A', at(27, 17), 'Notification', 'needs-you', '/w/A', { kind: 'permission', detail: 'Bash: pnpm e2e' }),
    line('A', at(27, 17, 2), 'SessionEnd', 'ended'),
    line('A', at(27, 8), 'SessionStart', 'idle'),
  ]);
  assert.equal(ev[0].lastState, 'needs-you');
  assert.equal(ev[0].lastEvent, 'SessionEnd');
  assert.equal(ev[0].firstAt, at(27, 8), 'an out-of-order earlier line moves firstAt back');
});

// ---------- MR status ----------

const link = (o: Partial<RowLink> = {}): RowLink => ({ key: 'g/p!226', projectPath: 'g/p', iid: 226, title: 'feat: reprise', url: 'https://x/226', urgency: 'rest', state: 'green', glyph: '✓', tone: 'ok', source: 'created', at: at(27, 16), open: true, ...o });
const ship = (staging: string, onProduction: boolean | null = false): Ship => ({ key: 'g/p!226', iid: 226, title: 't', track: [{ g: '✓', tone: 'ok' }, { g: '✓', tone: 'ok' }, { g: '✓', tone: 'ok' }, { g: staging, tone: staging === '✓' ? 'ok' : staging === '✗' ? 'bad' : 'none' }], text: 'merged', onProduction });

test('mrStatus: open, red, merged but not on staging, shipped (staging ✓, production, or no ship track left), unknown', () => {
  assert.equal(mrStatus(link({ urgency: 'red', state: 'red' }), null).status, 'red');
  assert.deepEqual([mrStatus(link({ urgency: 'action', state: 'conflicts' }), null).status, mrStatus(link({ urgency: 'action', state: 'conflicts' }), null).text], ['open', '!226 conflicts']);
  const merged = link({ open: false, urgency: 'merged', state: 'merged 16:02' });
  assert.deepEqual([mrStatus(merged, ship('○')).status, mrStatus(merged, ship('○')).text], ['merged-not-staging', '!226 merged · not on staging']);
  assert.equal(mrStatus(merged, ship('⏸')).status, 'merged-not-staging', 'waiting at the staging gate');
  assert.equal(mrStatus(merged, ship('✓')).status, 'shipped');
  assert.equal(mrStatus(merged, ship('○', true)).status, 'shipped');
  assert.equal(mrStatus(merged, ship('·')).status, 'shipped', 'no release lane: nothing to chase');
  assert.equal(mrStatus(merged, null).status, 'shipped', 'the ship track let it go (a day on production)');
  assert.equal(mrStatus(link({ open: false, urgency: 'rest', state: 'not in the fleet' }), null).status, 'unknown');
});

// ---------- unfinished ----------

const ev = (id: string, o: Partial<EventSummary> = {}): EventSummary => ({ id, cwd: '/w/' + id, firstAt: at(27, 9), lastAt: at(27, 18), lastEvent: 'SessionEnd', lastState: 'done', ...o });
const mr = (status: ResumeMr['status'], iid = 226): ResumeMr => ({ key: 'g/p!' + iid, iid, title: 't', url: null, status, text: '!' + iid + ' ' + status, tone: 'wait' });
const input = (events: EventSummary[], o: Partial<ResumeInput> = {}): ResumeInput => ({
  events, sinceMs: at(27, 0), liveIds: new Set(), archived: new Set(), dismissed: new Set(), restored: {},
  transcriptFor: (id) => '/t/' + id + '.jsonl', dirExists: () => true, titleFor: (id) => '👷 ' + id + ' work',
  handoff: () => null, mrs: () => [], ...o,
});
const ids = (l: ResumeEntry[]) => l.map((e) => e.id);

test('unfinished: each signal alone lists a session (handoff next step, open / red / not-on-staging MR, needs-you / failed / stuck)', () => {
  const out = unfinishedSessions(input([ev('H'), ev('O'), ev('R'), ev('M'), ev('N', { lastState: 'needs-you' }), ev('F', { lastState: 'failed' }), ev('S', { lastState: 'stuck' }), ev('NOTHING')], {
    handoff: (cwd) => (cwd === '/w/H' ? { nextStep: 'Phase: Build\nrun the e2e', mtimeMs: at(27, 17) } : null),
    mrs: (id) => (id === 'O' ? [mr('open')] : id === 'R' ? [mr('red')] : id === 'M' ? [mr('merged-not-staging')] : []),
  }));
  assert.deepEqual(ids(out).sort(), ['F', 'H', 'M', 'N', 'O', 'R', 'S']);
  const by = Object.fromEntries(out.map((e) => [e.id, e]));
  assert.deepEqual(by.H.signals, ['handoff']);
  assert.equal(by.H.next, 'run the e2e', 'the Phase marker is not the next step');
  assert.deepEqual(by.R.signals, ['mr']);
  assert.equal(by.R.mr?.status, 'red');
  assert.deepEqual(by.N.signals, ['state']);
  assert.equal(by.H.title, 'H work');
  assert.equal(by.H.phase, '👷');
});

test('unfinished: a handoff written outside the session (before it started, or long after) is not its next step', () => {
  const h = (mtimeMs: number) => () => ({ nextStep: 'x', mtimeMs });
  assert.equal(unfinishedSessions(input([ev('A')], { handoff: h(at(26, 12)) })).length, 0, 'Thursday\'s handoff');
  assert.equal(unfinishedSessions(input([ev('A')], { handoff: h(at(27, 19)) })).length, 0, 'an hour after it ended');
  assert.equal(unfinishedSessions(input([ev('A')], { handoff: h(at(27, 18, 20)) })).length, 1, 'just after it ended');
  assert.equal(unfinishedSessions(input([ev('A')], { handoff: () => ({ nextStep: null, mtimeMs: at(27, 12) }) })).length, 0, 'no next step section');
});

test('unfinished: exclusions (live, archived, reopened, before the window, folder or transcript gone, fully shipped); dismissed is kept and flagged', () => {
  const all = ['LIVE', 'ARCH', 'REST', 'OLD', 'NODIR', 'NOTX', 'SHIP', 'DISM', 'KEEP'].map((id) => ev(id, { lastState: 'needs-you', ...(id === 'OLD' ? { lastAt: at(26, 18) } : {}) }));
  const out = unfinishedSessions(input(all, {
    liveIds: new Set(['LIVE']), archived: new Set(['ARCH']), restored: { REST: at(28, 9) }, dismissed: new Set(['DISM']),
    dirExists: (cwd) => cwd !== '/w/NODIR', transcriptFor: (id) => (id === 'NOTX' ? null : '/t/' + id),
    mrs: (id) => (id === 'SHIP' ? [mr('shipped'), mr('unknown', 9)] : []),
  }));
  assert.deepEqual(ids(out).sort(), ['DISM', 'KEEP']);
  assert.equal(out.find((e) => e.id === 'DISM')!.dismissed, true);
  // a shipped MR beside one still open: not fully shipped
  assert.equal(unfinishedSessions(input([ev('X')], { mrs: () => [mr('shipped'), mr('open', 9)] }))[0].mr?.iid, 9);
  // reopened before its last event (it ran again after): offered again
  assert.equal(unfinishedSessions(input([ev('X', { lastState: 'failed' })], { restored: { X: at(27, 10) } })).length, 1);
});

test('grouping: newest day first, newest session first inside a day; items: TO RESUME heading, day headings, rows; folded: one line', () => {
  const e = (id: string, endedAt: number) => unfinishedSessions(input([ev(id, { lastAt: endedAt, lastState: 'failed' })], { sinceMs: 0 }))[0];
  const list = [e('fri1', at(27, 11)), e('mon', at(30, 8)), e('fri2', at(27, 17)), e('thu', at(26, 15))];
  const days = groupByDay(list, MON);
  assert.deepEqual(days.map((d) => d.label), ['Today · Monday 30 Nov', 'Friday 27 Nov', 'Thursday 26 Nov']);
  assert.deepEqual(days[1].entries.map((x) => x.id), ['fri2', 'fri1']);
  const items = resumeItems(list, MON, false);
  assert.deepEqual(items.map((it) => (it.kind === 'header' ? 'h:' + it.label.trim() : itemKey(it))), ['h:TO RESUME (4)', 'h:Today · Monday 30 Nov (1)', 'res:mon', 'h:Friday 27 Nov (2)', 'res:fri2', 'res:fri1', 'h:Thursday 26 Nov (1)', 'res:thu']);
  assert.deepEqual(resumeItems(list, MON, true).map(itemKey), [RESUME_FOLD]);
  assert.deepEqual(resumeItems([], MON, false), []);
});

test('collapse rule: the user\'s choice wins; else folded only when live lines + the group exceed the list room', () => {
  assert.equal(resumeCollapsed(undefined, 5, 6, 20), false);
  assert.equal(resumeCollapsed(undefined, 15, 6, 20), true);
  assert.equal(resumeCollapsed(undefined, 15, 6, undefined), false, 'no room known: expanded');
  assert.equal(resumeCollapsed(true, 15, 6, 20), false);
  assert.equal(resumeCollapsed(false, 1, 1, 20), true);
});

test('cleanNext and splitPhase', () => {
  assert.equal(cleanNext('Phase: Harden — run the gates'), 'run the gates');
  assert.equal(cleanNext('Phase: Build'), null);
  assert.equal(cleanNext('ship it'), 'ship it');
  assert.deepEqual(splitPhase('⚔️ Rebase train'), { phase: '⚔️', name: 'Rebase train' });
  assert.deepEqual(splitPhase('Plain'), { phase: null, name: 'Plain' });
});

// ---------- the frame and the keys ----------

const entry = (id: string, o: Partial<ResumeEntry> = {}): ResumeEntry => ({ id, cwd: '/w/' + id, title: id + ' work', phase: '👷', firstAt: at(27, 9), endedAt: at(27, 18), day: at(27, 0), next: 'run the e2e', mrs: [], mr: null, lastState: 'done', exited: true, signals: ['handoff'], dismissed: false, transcriptPath: null, ...o });
const live = (id: string, number: number): DashRow => {
  const r = resumeRow(entry(id), MON);
  return { ...r, s: { ...r.s, number, state: 'idle', since: MON - 60_000, ageMs: 60_000 } };
};
const frame = (ui: UiState, resume: ResumeEntry[], rows: DashRow[] = [live('L1', 1)]) => buildFrame(rows, undefined, ui, MON, null, null, resume);
const ui0 = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), ...o });

test('frame: TO RESUME opens the Agents list, its rows are cursor stops; dismissed rows only with show dismissed; the Board leads with it too', () => {
  const res = [entry('A'), entry('B', { dismissed: true })];
  const f = frame(ui0(), res);
  assert.deepEqual(f.av.nav.slice(0, 2), ['res:A', 'L1']);
  assert.equal(f.av.items[0].kind, 'header');
  assert.deepEqual(f.ctx.resumePending?.map((e) => e.id), ['A']);
  assert.deepEqual(frame(ui0({ showDismissed: true }), res).av.nav.slice(0, 3), ['res:A', 'res:B', 'L1']);
  assert.equal(f.ctx.board?.keys[0], BOARD_RES + 'A');
  assert.deepEqual(frame(ui0({ listRoom: 3 }), res).av.nav[0], RESUME_FOLD, 'too little room: folded');
  // resumeSection off: the runner passes nothing, the list is the live one
  assert.deepEqual(frame(ui0(), []).av.nav, ['L1']);
  const lines = layoutFrame({ items: f.av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: MON, peek: [], ctx: f.ctx, actionsPanel: false } as never, { ...ui0(), selectedId: 'res:A' }, { cols: 140, rows: 20 }, false).lines.join('\n');
  assert.match(lines, /TO RESUME \(1\)/);
  assert.match(lines, /Friday 27 Nov \(1\)/);
  assert.match(lines, /R reopen \(claude --resume A… in a new Terminal tab\)/);
  assert.match(lines, /next: run the e2e/);
});

test('keys: R and x act on a TO RESUME row only; R elsewhere keeps adding a reviewer, x elsewhere refuses', () => {
  const res = [entry('A'), entry('B', { dismissed: true })];
  const ctx = frame(ui0({ showDismissed: true }), res).ctx;
  const R = (sel: string) => reduceDash(ui0({ selectedId: sel, showDismissed: true }), { t: 'char', ch: 'R' }, ctx, MON);
  const X = (sel: string) => reduceDash(ui0({ selectedId: sel, showDismissed: true }), { t: 'char', ch: 'x' }, ctx, MON);
  assert.deepEqual(R('res:A').action, { t: 'resume', ids: ['A'] });
  assert.equal(R('L1').action, null, 'a live row: no reopen');
  assert.doesNotMatch(R('L1').ui.flash ?? '', /reopen/);
  assert.deepEqual(X('res:A').action, { t: 'dismiss', id: 'A', on: true });
  assert.deepEqual(X('res:B').action, { t: 'dismiss', id: 'B', on: false }, 'x on a dismissed row brings it back');
  assert.equal(X('L1').action, null);
  assert.match(X('L1').ui.flash ?? '', /TO RESUME row only/);
  // never on enter: enter on a TO RESUME row only says how
  const ent = reduceDash(ui0({ selectedId: 'res:A' }), { t: 'enter' }, ctx, MON);
  assert.equal(ent.action, null);
  assert.match(ent.ui.flash ?? '', /R reopens/);
  // the Board: R on its TO RESUME line reopens the same session
  const b = reduceDash(ui0({ tab: 'board', boardSel: BOARD_RES + 'A', showDismissed: true }), { t: 'char', ch: 'R' }, ctx, MON);
  assert.deepEqual(b.action, { t: 'resume', ids: ['A'] });
  assert.equal(b.ui.tab, 'board');
});

test('keys: ← folds the group, → / enter on the folded line expand it', () => {
  const ctx = frame(ui0(), [entry('A')]).ctx;
  const l = reduceDash(ui0({ selectedId: 'res:A' }), { t: 'left' }, ctx, MON);
  assert.deepEqual([l.ui.resumeOpen, l.ui.selectedId], [false, RESUME_FOLD]);
  const fctx = frame(ui0({ resumeOpen: false }), [entry('A')]).ctx;
  assert.equal(reduceDash(ui0({ resumeOpen: false, selectedId: RESUME_FOLD }), { t: 'right' }, fctx, MON).ui.resumeOpen, true);
  assert.equal(reduceDash(ui0({ resumeOpen: false, selectedId: RESUME_FOLD }), { t: 'enter' }, fctx, MON).ui.resumeOpen, true);
});

test('? menu: "reopen all unfinished" asks y/N with the count, y reopens every one not dismissed, anything else nothing', () => {
  const res = [entry('A'), entry('B'), entry('C', { dismissed: true })];
  const ctx = frame(ui0(), res).ctx;
  const open = reduceDash(ui0({ selectedId: 'L1' }), { t: 'char', ch: '?' }, ctx, MON);
  const m = reduceDash({ ...open.ui, menu: { q: 'reopen all', cmd: 'resume-all' } }, { t: 'enter' }, ctx, MON);
  assert.equal(m.action, null, 'nothing reopens before the y');
  assert.match(m.ui.confirm?.text ?? '', /reopen all 2 unfinished sessions/);
  assert.deepEqual(reduceDash(m.ui, { t: 'char', ch: 'y' }, ctx, MON).action, { t: 'resume', ids: ['A', 'B'] });
  assert.equal(reduceDash(m.ui, { t: 'char', ch: 'n' }, ctx, MON).action, null);
  const none = frame(ui0(), [entry('C', { dismissed: true })]).ctx;
  assert.equal(reduceDash({ ...ui0(), menu: { q: '', cmd: 'resume-all' } }, { t: 'enter' }, none, MON).ui.confirm ?? null, null, 'no entry when nothing is pending');
});

// ---------- reopening ----------

test('reopen: argv array (claude --resume <id>), in the session folder, one after the other; marks the opened ones; flash', async () => {
  assert.deepEqual(reopenArgv('/opt/homebrew/bin/claude', 'a1b2'), ['/opt/homebrew/bin/claude', '--resume', 'a1b2']);
  const calls: Array<[string, string[]]> = [];
  const marked: string[][] = [];
  const r = await reopenEntries([entry('A'), entry('B')], {
    open: async (cwd, argv) => { calls.push([cwd, argv]); return argv[2] === 'B' ? { ok: false, detail: 'osascript failed' } : { ok: true, detail: 'opened a new Terminal tab in ' + cwd }; },
    claude: 'claude', mark: (ids) => marked.push(ids), now: () => MON,
  });
  assert.deepEqual(calls, [['/w/A', ['claude', '--resume', 'A']], ['/w/B', ['claude', '--resume', 'B']]]);
  assert.ok(calls.every(([, argv]) => Array.isArray(argv) && argv.length === 3), 'never one shell string');
  assert.deepEqual(marked, [['A']]);
  assert.deepEqual(r.opened, ['A']);
  assert.match(r.flash, /reopened 1 of 2 sessions in a new Terminal tab · failed: B work: osascript failed/);
  const w = await reopenEntries([entry('A')], { open: async (cwd) => ({ ok: true, detail: 'opened a Terminal window in ' + cwd + ' (new tabs need Accessibility: …)' }), claude: 'c', mark: () => {}, now: () => MON });
  assert.match(w.flash, /new Terminal window \(new tabs need Accessibility: sb doctor says how\)/);
  const f = await reopenEntries([entry('A')], { open: async () => ({ ok: false, detail: 'denied' }), claude: 'c', mark: () => assert.fail('nothing opened, nothing marked'), now: () => MON });
  assert.match(f.flash, /could not reopen A work: denied/);
});

// ---------- dismiss persistence ----------

test('dismiss: stored in prefs.json by session id, toggles off, pins and archives untouched', () => {
  setPinned('p1');
  setArchived('a1');
  setDismissed('d1');
  setDismissed('d2');
  assert.deepEqual(readPrefs(), { pinned: ['p1'], archived: ['a1'], dismissed: ['d1', 'd2'] });
  setDismissed('d1', false);
  setPinned('p2');
  assert.deepEqual(readPrefs(), { pinned: ['p1', 'p2'], archived: ['a1'], dismissed: ['d2'] });
  setDismissed('d2', false);
  setPinned('p1', false); setPinned('p2', false); setArchived('a1', false);
});

// ---------- the reader on a temp state dir ----------

test('ResumeReader: events.jsonl + transcripts + handoff in a temp home; a session that turns live leaves at once', () => {
  const cwd = join(state, 'w', 'lokki-caisse', '.claude', 'worktrees', 'reprise');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  const ho = join(cwd, '.claude', 'HANDOFF.md');
  writeFileSync(ho, '## Scope\nx\n## Next step\nPhase: Build\nrun the e2e on the resale flow\n');
  utimesSync(ho, at(27, 17, 50) / 1000, at(27, 17, 50) / 1000);
  const ids2 = { a: 'a1b2c3d4-0000-4000-8000-00000000000a', b: 'a1b2c3d4-0000-4000-8000-00000000000b' };
  for (const id of Object.values(ids2)) {
    const p = transcriptPathGuess(cwd, id);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ type: 'custom-title', customTitle: '👷 Reprise occasion', sessionId: id }) + '\n');
  }
  writeFileSync(join(state, 'events.jsonl'), [
    line(ids2.a, at(27, 9), 'SessionStart', 'idle', cwd), line(ids2.a, at(27, 9, 1), 'UserPromptSubmit', 'working', cwd), line(ids2.a, at(27, 18), 'Stop', 'done', cwd), line(ids2.a, at(27, 18, 2), 'SessionEnd', 'ended', cwd),
    line(ids2.b, at(26, 9), 'SessionStart', 'idle', cwd), line(ids2.b, at(26, 10), 'Notification', 'needs-you', cwd), line(ids2.b, at(26, 10, 1), 'SessionEnd', 'ended', cwd),
  ].join('\n') + '\n');
  const rd = new ResumeReader(10_000);
  const got = rd.read(MON, { liveIds: new Set(), mrs: () => [], handoffPath: '.claude/HANDOFF.md' });
  assert.equal(rd.workday.day, at(27, 0));
  assert.deepEqual(got.map((e) => [e.id, e.title, e.phase, e.next]), [[ids2.a, 'Reprise occasion', '👷', 'run the e2e on the resale flow']], 'Thursday\'s session is outside the window');
  assert.deepEqual(rd.read(MON + 1000, { liveIds: new Set([ids2.a]), mrs: () => [], handoffPath: '.claude/HANDOFF.md' }), [], 'reopened and live: gone without waiting for the next read');
});
