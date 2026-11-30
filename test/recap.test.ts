import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRecap, dayLines, fmtSpan, recapBoxes, recapLines, recapMarkdown, type RecapInput } from '../src/dash/recap.ts';
import { dayStartOf, type TimelineData } from '../src/dash/timeline.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import type { FleetEvent, Todo, TrainCarInfo } from '../src/gitlab/types.ts';
import type { ResumeEntry } from '../src/history/resume.ts';
import { costOf } from '../src/dash/data.ts';
import { CostIndex, type SessionCost } from '../src/cost/index.ts';
import { boardLines, boardView, trainsHint } from '../src/dash/board.ts';
import { glItems } from '../src/dash/gltab.ts';
import { initialUi, menuEntries } from '../src/dash/keys.ts';
import { dashSettings } from '../src/dash/settings.ts';
import { rowLine, rowCols } from '../src/dash/layout.ts';
import { buildRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { CAISSE, caisseGl, caisseMr, glData } from './glgraph-fixture.ts';
import type { Session } from '../src/state/model.ts';

const NOW = new Date(2026, 10, 30, 17, 0).getTime();
const DAY = dayStartOf(NOW);
const at = (h: number, m = 0) => DAY + h * 3600_000 + m * 60_000;
const plain = (_c: string, s: string) => s;
const merged = (iid: number, mergedAt: number | null, o: Partial<MergedEntry> = {}): MergedEntry => ({ iid, projectPath: CAISSE, sourceBranch: 'b' + iid, targetBranch: 'master', title: 'MR ' + iid, url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/' + iid, mergedAt, seenAt: mergedAt ?? 0, confirmed: true, checks: 1, ...o });
const deployed = (t: number, env: string, version: string): FleetEvent => ({ id: 'rel-' + t + env, at: t, type: 'release-deployed', mr: '', projectPath: CAISSE, env, version, pipelineId: 1, sha: 'a', job: 'deploy', url: 'u' });
const todo = (iid: number): Todo => ({ id: iid, action: 'review_requested', targetType: 'MergeRequest', targetIid: iid, projectPath: CAISSE, title: 'Their MR ' + iid, url: 'https://x/' + iid, state: 'pending', createdAt: at(9), author: 'bob', targetAuthor: 'alice' });
const resumeEntry = (id: string, endedAt: number, o: Partial<ResumeEntry> = {}): ResumeEntry => ({ id, cwd: '/r/' + id, title: 'Left ' + id, phase: null, firstAt: endedAt - 3600_000, endedAt, day: dayStartOf(endedAt), next: 'write the migration', mrs: [], mr: null, lastState: 'idle', exited: true, signals: ['handoff'], dismissed: false, transcriptPath: '/t', ...o });

function input(o: Partial<RecapInput> = {}): RecapInput {
  return {
    dayStart: DAY,
    until: NOW,
    events: [
      { t: at(0, -30), session: 's-a', state: 'working', cwd: '/r/caisse' },
      { t: at(9), session: 's-a', state: 'done', cwd: '/r/caisse' },
      { t: at(10), session: 's-a', state: 'working', cwd: '/r/caisse' },
      { t: at(10, 30), session: 's-a', state: 'needs-you', cwd: '/r/caisse' },
      { t: at(11), session: 's-a', state: 'working', cwd: '/r/caisse' },
      { t: at(11, 20), session: 's-a', state: 'done', cwd: '/r/caisse' },
      { t: at(14), session: 's-b', state: 'working', cwd: '/r/shop' },
      { t: at(14, 10), session: 's-b', state: 'ended', cwd: '/r/shop' },
      { t: at(-30), session: 's-old', state: 'working', cwd: '/r/old' },
    ],
    titleOf: (id) => (id === 's-a' ? 'Absences and fees' : null),
    links: foldLinks([{ session: 's-a', project: CAISSE, iid: 230, source: 'created', at: at(10, 5) }, { session: 's-a', project: CAISSE, iid: 100, source: 'created', at: at(-20) }, { session: 's-b', project: CAISSE, iid: 231, source: 'pushed', at: at(14, 5) }]),
    fleet: [caisseMr(undefined, { iid: 230, key: CAISSE + '!230', title: 'Absences', approvalsLeft: 1, reviewers: ['carol'] }), caisseMr(undefined, { iid: 232, key: CAISSE + '!232', draft: true }), caisseMr(undefined, { iid: 233, key: CAISSE + '!233', approved: true, approvalsLeft: 0 })],
    merged: { a: merged(228, at(15)), b: merged(227, at(-5)), c: merged(226, at(12), { stateKnown: false }) },
    fleetEvents: [deployed(at(16), 'staging', 'v1.2.3'), deployed(at(16, 1), 'staging', 'v1.2.3'), deployed(at(-3), 'production', 'v1.2.2')],
    reviewsForMe: [todo(77)],
    resume: [resumeEntry('r1', at(12)), resumeEntry('r0', at(-10)), resumeEntry('r2', at(13), { dismissed: true })],
    live: [{ id: 's-a', title: 'Absences and fees', state: 'idle', next: 'ship it' }],
    cost: { totalUsd: 12.5, bySession: { 's-a': 8.25, 's-b': 4.25 } },
    ...o,
  };
}

test('recap: shipped is what merged and deployed inside the day (a merge not known merged, an older one, a repeated deploy left out)', () => {
  const r = buildRecap(input());
  assert.deepEqual(r.merged.map((m) => m.ref), ['lokki-caisse!228']);
  assert.deepEqual(r.releases.map((x) => x.env + ' ' + x.version), ['staging v1.2.3']);
  assert.deepEqual(r.opened.map((m) => [m.ref, m.title, m.session]), [['lokki-caisse!230', 'Absences', 's-a']], 'created by a session today; pushed is not opened');
});

test('recap: each session worked today and its working time (carried in from before midnight, waits apart), most active first', () => {
  const r = buildRecap(input());
  assert.deepEqual(r.sessions.map((s) => s.id), ['s-a', 's-b']);
  const a = r.sessions[0];
  // 23:30 working carried in (capped at 45 min: 00:00-00:15 inside the day), 10:00-10:30, 11:00-11:20
  assert.equal(a.activeMs, (15 + 30 + 20) * 60_000);
  assert.equal(a.waitedMs, 30 * 60_000);
  assert.deepEqual([a.title, a.costUsd, a.ended], ['Absences and fees', 8.25, false]);
  assert.deepEqual([r.sessions[1].title, r.sessions[1].ended], ['shop (unnamed)', true]);
  assert.equal(r.activeMs, (65 + 10) * 60_000);
  assert.equal(r.costUsd, 12.5);
});

test('recap: what waits on review (my open, non-draft, unapproved MRs; reviews asked of me) and what to resume tomorrow', () => {
  const r = buildRecap(input());
  assert.deepEqual(r.mineWaiting.map((m) => [m.ref, m.why]), [['lokki-caisse!230', '1 approval left · reviewers carol']]);
  assert.deepEqual(r.forMe, [{ ref: 'lokki-caisse!77', title: 'Their MR 77', author: 'alice', url: 'https://x/77' }]);
  assert.deepEqual(r.resume, [{ title: 'Left r1', why: 'next: write the migration', live: false }, { title: 'Absences and fees', why: 'still open · idle · next: ship it', live: true }], 'ended today with work left (not yesterday, not dismissed), then the live ones');
});

test('recap: a past day ends at its midnight and drops what happened after', () => {
  const r = buildRecap(input({ dayStart: DAY - 86_400_000, until: DAY, live: [] }));
  assert.deepEqual(r.merged.map((m) => m.ref), ['lokki-caisse!227']);
  assert.deepEqual(r.releases.map((x) => x.env), ['production']);
  assert.deepEqual(r.sessions.map((s) => s.id), ['s-a']);
  assert.equal(r.sessions[0].activeMs, 30 * 60_000, 'the stretch from 23:30 counts up to midnight');
});

test('recap markdown: a stand-up with its sections, empty ones left out (shipped says nothing shipped)', () => {
  const md = recapMarkdown(buildRecap(input()), NOW);
  assert.match(md, /^## Stand-up · Monday 30 Nov\n/);
  assert.match(md, /\*\*Shipped\*\*\n- merged lokki-caisse!228 MR 228 \(15:00\)\n- released to staging: lokki-caisse v1\.2\.3 \(16:00\)\n/);
  assert.match(md, /\*\*Worked on · 1h 15m active\*\*\n- Absences and fees · 1h 5m · \$8\.25\n- shop \(unnamed\) · 10m · \$4\.25\n/);
  assert.match(md, /- mine: lokki-caisse!230 Absences · 1 approval left · reviewers carol\n- asked of me: lokki-caisse!77 Their MR 77 \(by alice\)/);
  assert.match(md, /\*\*To resume tomorrow\*\*\n- Left r1 · next: write the migration/);
  assert.match(md, /\*\*Cost\*\*: \$12\.50\n$/);
  const empty = recapMarkdown(buildRecap(input({ merged: {}, fleetEvents: [], links: foldLinks([]), fleet: [], reviewsForMe: [], resume: [], live: [], events: [], cost: { totalUsd: null, bySession: {} } })), NOW);
  assert.equal(empty, '## Stand-up · Monday 30 Nov\n\n**Shipped**\n- nothing merged or released\n');
});

test('recap on the Day tab: under the timeline, every section titled, no line wider than the screen', () => {
  const r = buildRecap(input());
  for (const w of [60, 140]) {
    const l = recapLines(r, w, plain, NOW);
    for (const x of l) assert.ok(visibleWidth(x) <= w, w + ': ' + x);
    for (const h of ['RECAP', 'SHIPPED (2)', 'OPENED (1)', 'SESSIONS (2)', 'WAITING ON REVIEW (2)', 'TO RESUME TOMORROW (2)', 'COST']) assert.ok(l.some((x) => x.includes(h)), w + ': ' + h);
  }
  const d = dayLines(null, r, { w: 120, now: NOW, zoom: 'day', endAt: null, c: plain });
  assert.ok(d.findIndex((x) => x.includes('TODAY')) < d.findIndex((x) => x.includes('RECAP')));
  assert.equal(fmtSpan(30_000), '<1m');
  assert.equal(fmtSpan(125 * 60_000), '2h 5m');
});

test('recap boxes: 3 side by side from 160 columns, 2 from 120, stacked below; every row cut to its box, a resume name kept with one line of what is next', () => {
  const next = 'ship it, then ' + 'a very long sentence about everything else to do tomorrow '.repeat(6);
  const r = buildRecap(input({ live: [{ id: 's-a', title: 'Absences and fees', state: 'idle', next }] }));
  for (const w of [60, 100, 119, 120, 159, 160, 256]) for (const x of recapBoxes(r, w, plain)) assert.ok(visibleWidth(x) <= w, w + ': ' + x);
  const wide = recapBoxes(r, 200, plain);
  assert.ok(/SHIPPED \(2\).*│.*WAITING ON REVIEW \(2\).*│.*TO RESUME TOMORROW \(2\)/.test(wide[0]), wide[0]);
  const two = recapBoxes(r, 130, plain);
  assert.ok(/SHIPPED \(2\).*│.*WAITING ON REVIEW \(2\)/.test(two[0]) && !two[0].includes('TO RESUME') && two.some((x) => x.includes('TO RESUME TOMORROW')), two.join('\n'));
  const stacked = recapBoxes(r, 100, plain);
  assert.ok(!stacked.some((x) => x.includes('│')));
  assert.deepEqual(['SHIPPED', 'OPENED', 'WAITING ON REVIEW', 'TO RESUME TOMORROW'].map((t) => stacked.findIndex((x) => x.includes(t)) > -1), [true, true, true, true]);
  // the resume item: its name whole, then ONE dim line (what is next), cut at the box edge with an ellipsis
  const i = wide.findIndex((x) => x.includes('● Absences and fees'));
  assert.ok(i > 0 && wide[i + 1].includes('still open · idle · next: ship it, then') && wide[i + 1].trimEnd().endsWith('…'), wide[i] + '\n' + wide[i + 1]);
  assert.ok(visibleWidth(wide[i + 1].split('│').pop()!) <= 66, 'inside its box');
  assert.ok(!wide.slice(i + 2).some((x) => x.includes('on and on') || x.includes('everything else to do tomorrow a very')), 'the paragraph is not dumped');
  // a box shows at most 6 items and counts the rest
  const busy = buildRecap(input({ fleet: Array.from({ length: 8 }, (_, i) => caisseMr(undefined, { iid: 300 + i, key: CAISSE + '!' + (300 + i), approvalsLeft: 1, reviewers: [] })) }));
  assert.ok(recapBoxes(busy, 200, plain).some((x) => x.includes('+3 more')), recapBoxes(busy, 200, plain).join('\n'));
  // the empty boxes say so
  const none = recapBoxes(buildRecap(input({ merged: {}, fleetEvents: [], links: foldLinks([]), fleet: [], reviewsForMe: [], resume: [], live: [] })), 200, plain).join('\n');
  assert.match(none, /SHIPPED \(0\)[^\n]*\n nothing merged or released/);
  assert.ok(none.includes('nothing left open') && none.includes('no MR opened by a session'));
});

test('the Day tab: the recap\'s working time and cost sit in the lanes\' right column (no SESSIONS section), the footer sums the day', () => {
  const r = buildRecap(input());
  const tl: TimelineData = {
    lanes: [{ id: 's-a', label: 'Absences and fees' }, { id: 's-b', label: 'shop (unnamed)', endedAt: at(14, 10) }],
    events: [{ t: at(10), session: 's-a', state: 'working' }, { t: at(14), session: 's-b', state: 'working' }],
    mrs: [],
    master: [],
    dayStart: DAY,
  };
  const d = dayLines(tl, r, { w: 200, now: NOW, zoom: 'day', endAt: null, c: plain });
  assert.ok(!d.some((x) => x.includes('SESSIONS')));
  assert.ok(d.some((x) => x.startsWith(' Absences and fees') && x.endsWith('1h 5m  $8.25')), d.join('\n'));
  assert.ok(d.some((x) => x.startsWith(' · shop (unnamed) (ended 14:10)') && x.endsWith('10m  $4.25')));
  assert.equal(d[d.length - 1], ' 1h 15m working · $12.50 today · 2 sessions · y copy stand-up · sb recap --markdown');
  assert.ok(d.some((x) => x.startsWith('── RECAP · Today · Monday 30 Nov ─')));
  const reading = dayLines(tl, null, { w: 120, now: NOW, zoom: 'day', endAt: null, c: plain });
  assert.ok(reading[reading.length - 1].includes('recap: reading') && !reading.some((x) => /work {4}cost/.test(x)));
});

test('cost per session: an unchanged transcript is never read again; a write, a new sub-agent folder or a new day reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-cost-'));
  try {
    const path = join(dir, 'sess.jsonl');
    writeFileSync(path, '{}\n');
    let reads = 0;
    const fake = (_i: CostIndex, id: string): SessionCost => { reads++; return { id, totalUsd: reads } as SessionCost; };
    const idx = new CostIndex();
    assert.equal(costOf(idx, 'memo-1', path, NOW, fake).totalUsd, 1);
    assert.equal(costOf(idx, 'memo-1', path, NOW + 1000, fake).totalUsd, 1, 'same file, same day: the memo');
    writeFileSync(path, '{}\n{}\n');
    utimesSync(path, new Date(NOW), new Date(NOW + 5000));
    assert.equal(costOf(idx, 'memo-1', path, NOW, fake).totalUsd, 2, 'the transcript grew');
    mkdirSync(join(dir, 'sess', 'subagents'), { recursive: true });
    assert.equal(costOf(idx, 'memo-1', path, NOW, fake).totalUsd, 3, 'a sub-agent folder appeared');
    assert.equal(costOf(idx, 'memo-1', path, NOW + 86_400_000, fake).totalUsd, 4, 'a new day: today is another sum');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const sess = (n: number, title: string): Session => ({ id: 'id-' + n, number: n, title, state: 'idle', since: NOW - 240_000, ageMs: 240_000, ageing: 'fresh', cwd: '/r/' + title, project: title } as unknown as Session);

test('cost column: right-aligned "$4.12" closing each row (blank while unread), dropped before the title gets too short', () => {
  const cost = (usd: number) => ({ totalUsd: usd, todayUsd: 1, models: {}, lastAssistantAt: null, lastContextTokens: null, lastTtl: null } as unknown as SessionCost);
  const rows = [buildRow(sess(1, 'alpha'), { sl: null, cost: cost(4.123), info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), buildRow(sess(2, 'beta'), { sl: null, cost: cost(123.4), info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), buildRow(sess(3, 'gamma'), { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW })];
  const cols = rowCols(rows, NOW);
  assert.deepEqual([cols.cost, cols.costW], [true, 5]);
  const l = rows.map((r) => rowLine(r, false, 60, plain, { cols, now: NOW, beside: true }));
  assert.match(l[0], / \$4\.12 $/);
  assert.match(l[1], /  \$123 $/, 'right-aligned');
  assert.match(l[2], / {7}$/, 'no cost read yet: blank');
});

test('trains: a TRAINS entry on the GitLab tab per pinned project or project with a car (selectable, "no car" dim, else the chain with my car); the Board points at it', () => {
  const car = (iid: number, carId: number, user: string): TrainCarInfo => ({ carId, iid, title: 'car ' + iid, user, target: 'master', status: 'fresh', pipelineId: carId, pipelineStatus: 'running', startedAt: NOW - 600_000, createdAt: NOW - 700_000 });
  const empty = glItems(glData([caisseGl()], { pinned: [CAISSE] }), [], NOW);
  const h = empty.findIndex((it) => it.kind === 'header' && it.label === 'TRAINS');
  assert.ok(h > 0);
  const e = empty[h + 1];
  assert.ok(e.kind === 'line' && e.key === 'train:' + CAISSE && e.line.ref?.kind === 'train' && e.line.dim === true, 'one selectable entry per project, dim when empty');
  assert.equal(e.kind === 'line' && e.line.text, 'lokki-caisse  ━▶ master  no car');
  const d = glData([caisseGl()], { pinned: [CAISSE], trains: { [CAISSE]: [car(301, 1, 'bob'), car(227, 2, 'me')] } });
  const busy = glItems(d, [], NOW).filter((it) => it.kind === 'line' && it.line.project === CAISSE && it.line.ref?.kind === 'train').map((it) => (it.kind === 'line' ? it.line.text : ''));
  assert.equal(busy.length, 1, 'the cars are the detail\'s, not list lines');
  assert.match(busy[0], /^lokki-caisse {2}━\[1 ●\]━\[2 ●\]━▶ master {2}!227 \(you\) running 10m/);
  assert.equal(glItems(glData([caisseGl()]), [], NOW).some((it) => it.kind === 'header' && it.label === 'TRAINS'), false, 'no pinned project and no car: no section');
  assert.equal(glItems(glData([caisseGl()], { pinned: [] }), [], NOW).some((it) => it.kind === 'header' && it.label === 'TRAINS'), false, 'an empty pin list: none either');
  assert.ok(glItems(glData([caisseGl()], { pinned: [], trains: { [CAISSE]: [car(227, 1, 'me')] } }), [], NOW).some((it) => it.kind === 'line' && it.key === 'train:' + CAISSE), 'a project with a car is listed even when not pinned');
  assert.deepEqual(trainsHint(d), { text: '⇡ merge train: lokki-caisse 2 cars (yours: !227, #2) — the diagram: GitLab tab → TRAINS', busy: true });
  assert.equal(trainsHint(glData([], { pinned: [CAISSE] }))?.busy, false);
  assert.equal(trainsHint(glData([])), null);
  const b = boardLines(boardView([], d, NOW), null, 140, plain, { now: NOW });
  assert.ok(b.lines.some((x) => x.includes('⇡ merge train: lokki-caisse 2 cars')), b.lines.join('\n'));
});

test('the Day tab: its ? menu holds the recap copy and the global entries, never the actions of the Agents row left selected; it can be the landing tab', () => {
  const row = buildRow(sess(1, 'alpha'), { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW });
  const ctx = { order: [row], nav: ['id-1'], visible: [row], gl: [], queue: [] };
  const day = menuEntries({ ...initialUi(), tab: 'day', selectedId: 'id-1' }, ctx).map((e) => e.cmd);
  assert.equal(day[0], 'copy-recap');
  assert.ok(!day.includes('phase') && !day.includes('focus'), day.join(' '));
  assert.ok(day.includes('settings'));
  assert.ok(menuEntries({ ...initialUi(), selectedId: 'id-1' }, ctx).some((e) => e.cmd === 'phase'), 'the same row on the Agents tab has them');
  assert.equal(dashSettings({ dashboard: { landingTab: 'day' } } as never).landingTab, 'day');
});