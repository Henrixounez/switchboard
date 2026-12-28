import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ReportEvent } from '../src/cost/report.ts';
import { eventsFile } from '../src/paths.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { appendLinks } from '../src/gitlab/links.ts';
import { updateMerged } from '../src/gitlab/lot3-cache.ts';
import type { RunCli } from '../src/project/forge.ts';
import { addDays, dayStart, fmtSpan, hbar, lastDays, median, notEnough, shade, spark } from '../src/insights/charts.ts';
import { spansOf, spansOfSession, WORKING_CAP_MS } from '../src/insights/events.ts';
import { heatmapData, heatmapView, hourRange, readHeatmap } from '../src/insights/heatmap.ts';
import { agentSpans, busyCells, countPrompts, parseTranscript, sessionLanes, swimlaneView, swimSessions, type SwimlaneData } from '../src/insights/swimlane.ts';
import { allocate, leadtimeData, leadtimeView, notesFacts, refreshLeadtime, segmentMedians, segments, type LtMr, type Ms } from '../src/insights/leadtime.ts';
import { readCache, writeCache } from '../src/insights/store.ts';
import { insightsFrame, insightsView, periodOf } from '../src/insights/index.ts';
import { readMarks, refreshDue, refreshInsights, READ_TTL_MS } from '../src/insights/refresh.ts';
import { INSIGHTS_DEFAULT, PERIODS, type InsightsUi, type ViewOpts } from '../src/insights/types.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, toCtx, type UiState } from '../src/dash/keys.ts';
import { insightsKey } from '../src/dash/insights-keys.ts';
import { renderDashboard, layoutFrame } from '../src/dash/layout.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { renderOnce } from '../src/dash/run.ts';

const H = 3600_000;
const M = 60_000;
const DAY = dayStart(Date.parse('2026-11-27T12:00:00'));
const NOW = DAY + 16.5 * H;
const at = (h: number, m = 0, d = 0) => addDays(DAY, d) + h * H + m * M;
const plain = (_c: string, s: string) => s;
const ev = (t: number, session: string, event: string, state: string, reason: string | null = null, cwd = '/Users/me/delivery/lokki-caisse'): ReportEvent => ({ t, session, event, state, reason, cwd });
const opts = (o: Partial<ViewOpts> = {}): ViewOpts => ({ w: 120, h: 40, now: NOW, days: 7, c: plain, mode: 'working', sel: 0, ...o });
const writeEvents = (list: ReportEvent[]) => { mkdirSync(dirname(eventsFile()), { recursive: true }); writeFileSync(eventsFile(), list.map((e) => JSON.stringify(e)).join('\n') + '\n'); };
const widths = (lines: string[]) => Math.max(0, ...lines.map(visibleWidth));

/* ---------- chart primitives ---------- */

test('charts: spark scales between 0 and the max, null is a dot; shade needs something to show; hbar uses eighths; spans read as two units', () => {
  assert.equal(spark([0, 1, 2, 4, 8]), '▁▂▃▅█');
  assert.equal(spark([null, 2, null, 4]), '·▄·█'.replace('▄', spark([2], { lo: 0, hi: 4 })));
  assert.equal(spark([null, null]), '··');
  assert.equal(shade(0, 4), ' ');
  assert.equal(shade(0.01, 4), '░');
  assert.equal(shade(4, 4), '█');
  assert.equal(shade(2, 4), '▒');
  assert.equal(hbar(0.5, 4), '██');
  assert.equal(hbar(0.625, 4), '██▌');
  assert.equal(fmtSpan(90_000), '2m');
  assert.equal(fmtSpan(3 * H + 20 * M), '3h20');
  assert.equal(fmtSpan(28 * H), '1d4h');
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(notEnough(1), 'not enough data yet (1 day recorded)');
  assert.equal(notEnough(3, 'a heatmap'), 'not enough data yet for a heatmap (3 days recorded)');
  const days = lastDays(NOW, 3);
  assert.deepEqual(days, [addDays(NOW, -2), addDays(NOW, -1), DAY]);
});

/* ---------- events -> spans ---------- */

test('spans: working is capped at 45 minutes (the rest is "other"), a wait is its own state, "ended" stops everything', () => {
  const list = [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(12), 's', 'Stop', 'done'), ev(at(13), 's', 'Notification', 'needs-you', 'permission'), ev(at(13, 20), 's', 'PostToolUse', 'working'), ev(at(13, 30), 's', 'SessionEnd', 'ended')];
  const s = spansOfSession(list, NOW);
  assert.deepEqual(s.filter((x) => x.state === 'working').map((x) => x.to - x.from), [WORKING_CAP_MS, 10 * M]);
  assert.deepEqual(s.filter((x) => x.state === 'waiting'), [{ from: at(13), to: at(13, 20), state: 'waiting' }]);
  assert.equal(s[s.length - 1].to, at(13, 30), 'nothing after the end');
  assert.equal(spansOf(list, NOW).get('s')?.length, s.length);
});

/* ---------- the week heatmap ---------- */

test('heatmap: concurrency per hour is session-hours of working, across hour and day boundaries; waiting is its own grid', () => {
  const list = [
    ev(at(9, 30), 'a', 'UserPromptSubmit', 'working'), ev(at(10, 30), 'a', 'Stop', 'done'),
    ev(at(10), 'b', 'UserPromptSubmit', 'working'), ev(at(11), 'b', 'Stop', 'done'),
    ev(at(11), 'a', 'Notification', 'needs-you', 'permission'), ev(at(11, 30), 'a', 'PostToolUse', 'working'),
    ev(at(23, 50, -1), 'c', 'UserPromptSubmit', 'working'), ev(at(0, 10), 'c', 'Stop', 'done'),
  ];
  const d = heatmapData(spansOf(list, NOW), NOW, 3, 3);
  const today = d.days.length - 1;
  assert.equal(d.working[today][9], 0.5, 'a: half of 09h');
  assert.equal(d.working[today][10], 1, 'a 10:00-10:15 (0.25, capped at 45 minutes from 09:30) plus b 10:00-10:45 (0.75)');
  assert.equal(d.waiting[today][11], 0.5, 'a waited 11:00-11:30');
  assert.equal(d.working[today - 1][23], 10 / 60, 'c worked the last 10 minutes of yesterday');
  assert.equal(d.working[today][0], 10 / 60, 'and the first 10 of today');
  assert.deepEqual(hourRange(d), [0, 23], 'the hour range widens to the activity');
});

test('heatmap view: one row per day, shaded cells, per-day totals; m shows waiting; with nothing recorded it says so', () => {
  const list = [ev(at(9, 30), 'a', 'UserPromptSubmit', 'working'), ev(at(10, 30), 'a', 'Stop', 'done'), ev(at(11), 'a', 'Notification', 'needs-you', 'permission'), ev(at(11, 30), 'a', 'PostToolUse', 'working'), ev(at(12), 'a', 'Stop', 'done'), ev(at(10, 0, -1), 'a', 'UserPromptSubmit', 'working'), ev(at(10, 40, -1), 'a', 'Stop', 'done')];
  const d = heatmapData(spansOf(list, NOW), NOW, 7, 2);
  for (const w of [120, 200]) {
    const out = heatmapView(d, opts({ w }));
    assert.ok(widths(out.lines) <= w, 'fits ' + w + ': ' + widths(out.lines));
    assert.equal(out.lines.filter((l) => /^ (Mo|Tu|We|Th|Fr|Sa|Su) \d\d/.test(l)).length, 7, 'a row per day');
    assert.ok(out.lines.some((l) => /[░▒▓█]/.test(l)), 'shaded cells');
    assert.match(out.lines.at(-1)!, /total .*working/);
    assert.match(out.legend, /rows = days, columns = hours/);
  }
  const waiting = heatmapView(d, opts({ mode: 'waiting' }));
  assert.match(waiting.legend, /waited on you/);
  const today = waiting.lines.find((l) => l.startsWith(' Fr 27'))!;
  assert.match(today, /░|▒|▓|█/, 'the wait shows');
  const few = heatmapView(heatmapData(spansOf([ev(at(9), 'a', 'UserPromptSubmit', 'working')], NOW), NOW, 7, 1), opts());
  assert.match(few.lines.join('\n'), /[░▒▓█][\s\S]*1 active day/, 'one recorded day is drawn');
  const none = heatmapView(heatmapData(spansOf([], NOW), NOW, 7, 0), opts());
  assert.match(none.lines.join('\n'), /not enough data yet for a heatmap \(0 days recorded\)/);
});

test('heatmap view: the shade scale starts at one session at once, so a half-busy hour is ▒ and not full', () => {
  const list = [ev(at(9, 30), 'a', 'UserPromptSubmit', 'working'), ev(at(10), 'a', 'Stop', 'done'), ev(at(9, 30, -1), 'a', 'UserPromptSubmit', 'working'), ev(at(10, 0, -1), 'a', 'Stop', 'done')];
  const out = heatmapView(heatmapData(spansOf(list, NOW), NOW, 7, 2), opts());
  const row = out.lines.find((l) => l.startsWith(' Fr 27'))!;
  const cells = row.slice(0, 8 + 15 * 5); // before the per-day bar, which is full for the busiest day
  assert.ok(cells.includes('▒') && !cells.includes('█'), row);
});

test('heatmap reader: events.jsonl on disk, the period capped at 14 days', () => {
  writeEvents([ev(at(9), 'a', 'UserPromptSubmit', 'working'), ev(at(10), 'a', 'Stop', 'done'), ev(at(9, 0, -1), 'a', 'UserPromptSubmit', 'working'), ev(at(9, 30, -1), 'a', 'Stop', 'done')]);
  const d = readHeatmap({ now: NOW, days: 30, sessions: [], links: foldLinks([]), pinned: [] });
  assert.equal(d.days.length, 14);
  assert.equal(d.recorded, 2);
  assert.equal(d.working[13][9], 0.75, 'working counts 45 minutes at most without a new event');
  assert.equal(d.working[12][9], 0.5);
});

/* ---------- swimlanes ---------- */

const TRANSCRIPT = [
  { type: 'user', timestamp: new Date(at(9)).toISOString(), message: { role: 'user', content: 'go' } },
  { type: 'assistant', timestamp: new Date(at(9, 0)).toISOString().replace(/\.\d+Z/, '.000Z'), message: { content: [{ type: 'thinking' }] } },
  { type: 'assistant', timestamp: new Date(at(9, 2)).toISOString(), message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] } },
  { type: 'user', timestamp: new Date(at(9, 5)).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
  { type: 'assistant', timestamp: new Date(at(9, 6)).toISOString(), isSidechain: true, message: { content: [{ type: 'tool_use', id: 't2', name: 'Edit' }] } },
  { type: 'assistant', timestamp: new Date(at(9, 7)).toISOString(), message: { content: [{ type: 'text', text: 'done' }] } },
].map((j) => JSON.stringify(j)).join('\n');

test('swimlane: a transcript gives thinking spans and tool spans by kind (a sub-agent line is not the session\'s)', () => {
  const t = parseTranscript(TRANSCRIPT);
  assert.deepEqual(t.tools.get('Bash'), [[at(9, 2), at(9, 5)]], 'a tool runs from its call to its result');
  assert.equal(t.tools.has('Edit'), false, 'sidechain lines are skipped');
  assert.deepEqual(t.think, [[at(9), at(9, 2)], [at(9, 5), at(9, 7)]].filter((x) => x[1] > x[0]), 'generation time runs from the line before');
});

test('swimlane: prompts count transitions into needs-you by kind, sub-agent spans pair start and stop, a lost stop is capped', () => {
  const list = [
    ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 5), 's', 'PermissionRequest', 'needs-you', 'permission'), ev(at(9, 6), 's', 'Notification', 'needs-you', 'permission'),
    ev(at(9, 10), 's', 'PostToolUse', 'working'), ev(at(9, 20), 's', 'PreToolUse', 'needs-you', 'question'), ev(at(9, 25), 's', 'PostToolUse', 'working'),
    ev(at(9, 1), 's', 'SubagentStart', 'working'), ev(at(9, 2), 's', 'SubagentStart', 'working'), ev(at(9, 4), 's', 'SubagentStop', 'working'),
  ];
  assert.deepEqual(countPrompts(list), { permission: 1, other: 1 });
  const a = agentSpans(list, at(12));
  assert.equal(a.max, 2);
  assert.deepEqual(a.spans, [[at(9, 1), at(9, 4)], [at(9, 2), at(9, 2) + 45 * M]]);
  const lanes = sessionLanes(list, parseTranscript(TRANSCRIPT), at(10));
  assert.equal(lanes.permission, 1);
  assert.equal(lanes.waiting.length, 2, 'two needs-you stretches (permission, question)');
  assert.ok(lanes.tools.has('Bash'));
  assert.equal(lanes.hasTranscript, true);
});

test('swimlane: a session left open for days shows its last burst, and the session list is the recent ones, newest first', () => {
  const list = [ev(at(9, 0, -3), 's', 'UserPromptSubmit', 'working'), ev(at(9, 30, -3), 's', 'Stop', 'done'), ev(at(15), 's', 'UserPromptSubmit', 'working'), ev(at(15, 30), 's', 'Stop', 'done')];
  const l = sessionLanes(list, null, NOW);
  assert.equal(l.from, at(15));
  assert.equal(l.trimmedFrom, at(9, 0, -3));
  const all = [...list, ev(at(8), 'old', 'UserPromptSubmit', 'working', null, '/x/y/.claude/worktrees/agent-1'), ev(at(8, 10), 'old', 'Stop', 'done', null, '/x/y/.claude/worktrees/agent-1'), ev(at(9, 0, -20), 'ancient', 'Stop', 'done')];
  const s = swimSessions(all, NOW, 7, new Map([['s', 'My session']]));
  assert.equal(swimSessions(all, NOW, 7, new Map(), new Set(), () => 'From transcript')[0].title, 'From transcript', 'an ended session is named by its transcript title');
  assert.deepEqual(s.map((x) => x.id), ['s', 'old']);
  assert.equal(s[0].title, 'My session');
  assert.match(s[1].title, /^y old$/, 'a worktree is named after its project');
  assert.deepEqual(busyCells([[0, 50]], 0, 100, 4), [1, 1, 0, 0]);
  assert.deepEqual(busyCells([[10, 20]], 0, 100, 4), [0.4, 0, 0, 0]);
});

test('swimlane view: the session list, one lane each, the counts; ↑↓ pick through opts.sel; fits 120 and 200', () => {
  const list = [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(9, 5), 's', 'PermissionRequest', 'needs-you', 'permission'), ev(at(9, 20), 's', 'PostToolUse', 'working'), ev(at(10), 's', 'Stop', 'done')];
  const lanes = sessionLanes(list, parseTranscript(TRANSCRIPT), NOW);
  const data: SwimlaneData = { sessions: swimSessions(list, NOW, 7, new Map([['s', 'Fix the fees']])), lanes: () => lanes, recorded: 3 };
  for (const w of [120, 200]) {
    const out = swimlaneView(data, opts({ w }));
    assert.ok(widths(out.lines) <= w, 'fits ' + w);
    const text = out.lines.join('\n');
    for (const lane of ['thinking', 'Bash', 'waiting', 'sub-agents']) assert.ok(text.includes(lane), lane);
    assert.match(text, /permission prompts 1 .*average wait 15m/);
    assert.equal(out.count, 1);
  }
  const none = swimlaneView({ sessions: [], lanes: () => null, recorded: 1 }, opts());
  assert.match(none.lines.join(''), /not enough data yet for swimlanes \(1 day recorded\)/);
});

/* ---------- the MR lead-time flow ---------- */

const full = (o: Partial<Record<Ms, number | null>>): LtMr => ({ key: 'g/p!1', project: 'g/p', iid: 1, title: 't', session: 's', open: false, needsReview: false, at: { start: null, opened: null, green: null, review: null, merged: null, staging: null, prod: null, ...o } });

test('lead time: a stretch is named by the milestone that ends it; a missing milestone joins the next stretch; time never runs backwards', () => {
  const m = full({ start: at(9), opened: at(10), green: at(10, 30), merged: at(12), prod: at(14) });
  assert.deepEqual(segments(m, NOW).map((s) => [s.ms, s.to - s.from]), [['opened', H], ['green', 30 * M], ['merged', 90 * M], ['prod', 2 * H]]);
  const back = full({ opened: at(10), green: at(9), merged: at(11) });
  assert.deepEqual(segments(back, NOW).filter((s) => !s.pending).map((s) => [s.ms, s.to - s.from]), [['green', 0], ['merged', H]], 'a green before the MR opened is clamped onto it');
});

test('lead time: an unfinished MR ends in a pending stretch toward the next milestone (review when approvals are missing, else the merge queue)', () => {
  const open = full({ start: at(9), opened: at(10), green: at(10, 20) });
  open.open = true;
  assert.deepEqual(segments(open, at(12)).map((s) => [s.ms, s.pending]), [['opened', false], ['green', false], ['merged', true]]);
  assert.equal(segments({ ...open, needsReview: true }, at(12)).at(-1)!.ms, 'review');
  const landed = full({ opened: at(10), merged: at(11) });
  assert.equal(segments(landed, at(12)).at(-1)!.ms, 'staging', 'merged, not deployed yet: stuck before staging');
});

test('lead time: medians per stretch over the MRs that have it, and the bar allocation keeps one cell per stretch and the longest fills the bar', () => {
  const a = full({ opened: at(9), green: at(9, 30), merged: at(10) });
  const b = full({ opened: at(9), green: at(10), merged: at(10, 20) });
  const med = segmentMedians([a, b], NOW);
  assert.deepEqual(med.map((x) => [x.ms, x.median, x.n]), [['green', 45 * M, 2], ['merged', 25 * M, 2]]);
  const segs = segments(b, NOW).filter((s) => !s.pending);
  const cells = allocate(segs, segs.reduce((x, s) => x + s.to - s.from, 0), 40);
  assert.equal(cells.reduce((x, y) => x + y, 0), 40);
  assert.ok(cells.every((c) => c >= 1));
  const sliver = full({ opened: at(9), green: at(9) + 1000, merged: at(10) });
  const sc = allocate(segments(sliver, NOW).filter((s) => !s.pending), H, 40);
  assert.equal(sc.length, 2);
  assert.ok(sc[0] >= 1 && sc[0] + sc[1] === 40, 'a stretch of one second still keeps a cell: ' + sc);
  const tiny = allocate(segments(a, NOW).filter((s) => !s.pending), 10 * H, 40);
  assert.ok(tiny.every((c) => c >= 1) && tiny.reduce((x, y) => x + y, 0) < 40, 'a short MR gets a short bar');
});

test('lead time data: milestones come from the ledger, the watcher events, merged.json and the deploys; deploys count only after the merge, in the same project', () => {
  const links = foldLinks([{ session: 's1', project: 'g/p', iid: 7, source: 'created', at: at(10) }, { session: 's1', project: 'g/p', iid: 6, source: 'created', at: at(9, 30) }]);
  const events = [ev(at(8), 's1', 'SessionStart', 'idle'), ev(at(8, 5), 's1', 'UserPromptSubmit', 'working')];
  const d = leadtimeData({
    now: NOW, days: 7, events, links,
    fleet: [],
    merged: { 'g/p!7': { iid: 7, projectPath: 'g/p', sourceBranch: 'b', targetBranch: 'master', title: 'feat: seven', url: '', mergedAt: at(12), seenAt: at(12), confirmed: true, checks: 1 } },
    fleetEvents: [
      { id: '1', at: at(10, 1), type: 'mr-opened', mr: 'g/p!7' },
      { id: '2', at: at(10, 25), type: 'pipeline-succeeded', mr: 'g/p!7' },
      { id: '3', at: at(10, 5), type: 'pipeline-succeeded', mr: 'g/p!7' },
      { id: '4', at: at(11), type: 'approval-changed', mr: 'g/p!7', approved: true },
    ],
    facts: {},
    deploys: [{ project: 'g/p', env: 'staging', at: at(11, 30), sha: null }, { project: 'g/p', env: 'staging', at: at(12, 30), sha: null }, { project: 'other/p', env: 'production', at: at(13), sha: null }, { project: 'G/P', env: 'production', at: at(15), sha: null }],
  });
  assert.deepEqual(d.mrs.map((x) => x.iid), [7, 6], 'both MRs of the session, the newest first');
  const m = d.mrs.find((x) => x.iid === 7)!;
  assert.equal(m.title, 'feat: seven');
  assert.equal(m.at.start, at(9, 30), 'the session start is the MR it opened just before this one');
  const late = leadtimeData({ now: NOW, days: 7, events: [ev(at(12), 's1', 'SessionStart', 'idle')], links: foldLinks([{ session: 's1', project: 'g/p', iid: 5, source: 'created', at: at(9) }]), fleet: [], merged: {}, fleetEvents: [{ id: 'o', at: at(9), type: 'mr-opened', mr: 'g/p!5' }], facts: {}, deploys: [] });
  assert.equal(late.mrs[0].at.start, null, 'a session that began after the MR opened does not move its start');
  assert.equal(segments(late.mrs[0], NOW)[0].from, at(9), 'the bar begins at the opening');
  const left = leadtimeData({ now: NOW, days: 7, events: [], links: foldLinks([{ session: 's1', project: 'g/p', iid: 5, source: 'created', at: at(9) }]), fleet: [], merged: {}, fleetEvents: [{ id: 'l', at: at(10), type: 'mr-left', mr: 'g/p!5', iid: 5, projectPath: 'g/p', title: 'feat: five' }], facts: {}, deploys: [] });
  assert.equal(left.mrs[0].title, 'feat: five', 'an MR no longer in the fleet or the merged cache keeps the title its fleet events carried');
  assert.equal(m.at.opened, at(10), 'the earlier of the ledger and the event');
  assert.equal(m.at.green, at(10, 5), 'the first green pipeline');
  assert.equal(m.at.review, at(11));
  assert.equal(m.at.merged, at(12));
  assert.equal(m.at.staging, at(12, 30), 'a staging deploy before the merge does not count');
  assert.equal(m.at.prod, at(15), 'the project path is case-insensitive, and another project does not count');
});

test('lead time calendar view: the x-axis is the clock (an older MR starts further left), releases are ▲ marks on a lane with a guide down the rows, the rows name their release', () => {
  const rel = { at: at(14), version: 'v2.0.0', sha: 'abc' };
  const early = { ...full({ opened: at(9), green: at(9, 30), merged: at(10), staging: at(11), prod: at(14) }), key: 'g/p!1', iid: 1, title: 'early', rel: { staging: null, prod: rel } };
  const late = { ...full({ opened: at(13), green: at(13, 30), merged: at(14, 30) }), key: 'g/p!2', iid: 2, title: 'late', rel: { staging: null, prod: null } };
  const old = { ...full({ opened: at(7), green: at(7, 20), merged: at(7, 40), staging: at(7, 50), prod: at(8) }), key: 'g/p!3', iid: 3, title: 'old', rel: { staging: null, prod: { at: at(8), version: 'v1.0.0', sha: 'old' } } };
  const out = leadtimeView({ mrs: [late, early, old], recorded: 5, now: NOW }, opts({ w: 130, days: 1 }));
  const text = out.lines.join('\n');
  const row = (t: string) => out.lines.find((l) => l.includes(t))!;
  assert.ok(row('early').indexOf('▒') < row('late').indexOf('▒'), 'the older MR starts further left');
  assert.match(row('early'), /▲v2\.0\.0/, 'the row names its release');
  const lane = out.lines.find((l) => l.includes('▲v2.0.0') && !l.includes('!'))!;
  assert.equal(lane.lastIndexOf('▲'), row('old').indexOf('┊'), 'a lane of release marks, a guide runs down from the latest one');
  assert.match(text, /\bnow\b/, 'the ruler ends at now');
  const edge = leadtimeView({ mrs: [{ ...early, rel: { staging: null, prod: { at: NOW - 1000, version: 'v9.9.9', sha: 'zz' } }, at: { ...early.at, prod: NOW - 1000 } }], recorded: 5, now: NOW }, opts({ w: 130, days: 1 })).lines.join('\n');
  assert.match(edge, /v9\.9\.9 *▲/, 'a release at the right edge is named to the left of its mark');
  assert.ok(widths(out.lines) <= 130, 'fits');
});

test('lead time pick: the picked row is marked and explained under itself, its MR and release links come with the page, ↑↓ pick, enter / o / r / y open or copy, a missing link says so', () => {
  const mkm = (iid: number, prod: { at: number; version: string | null; sha: string | null } | null, url: string | null) => ({
    ...full({ opened: at(9), green: at(9, 30), merged: at(10), staging: at(11), prod: prod?.at ?? null }), key: 'g/p!' + iid, iid, title: 'title number ' + iid, url, projectUrl: 'https://gl.example/g/p', rel: { staging: null, prod },
  });
  const mrs = [mkm(1, { at: at(14), version: 'v2.0.0', sha: 'abc' }, 'https://gl.example/g/p/-/merge_requests/1'), mkm(2, null, null)];
  for (const mode of ['working', 'waiting'] as const) {
    // the proportional view lists what is not on staging first, so MR 2 comes before MR 1 there
    const pickMr1 = mode === 'working' ? 0 : 1;
    const out = leadtimeView({ mrs, recorded: 5, now: NOW }, opts({ w: 130, sel: pickMr1, mode }));
    assert.equal(out.count, 2);
    assert.ok(out.lines[out.selLine!].includes('▸'), mode + ': the picked row has the marker');
    assert.ok(out.lines.filter((l) => l.includes('▸')).length === 1, 'only one');
    assert.match(out.lines[out.selLine! + 1], /↳ title number 1 .*opened .*merged .*▲v2\.0\.0 .*enter \/ o MR · r release/, 'the line under it says what it is');
    const l1 = { mr: { url: 'https://gl.example/g/p/-/merge_requests/1', label: '!1' }, release: { url: 'https://gl.example/g/p/-/tags/v2.0.0', label: 'v2.0.0' } };
    assert.deepEqual(out.links, mode === 'working' ? [l1, { mr: null, release: null }] : [{ mr: null, release: null }, l1]);
    const second = leadtimeView({ mrs, recorded: 5, now: NOW }, opts({ w: 130, sel: 9, mode }));
    assert.ok(second.lines[second.selLine!].includes('▸') && second.lines[second.selLine!].includes(mode === 'working' ? '!2' : '!1'), 'a pick past the end lands on the last row');
  }
  const ui = { ...initialUi('state'), tab: 'insights', insights: { ...INSIGHTS_DEFAULT, view: 'leadtime', sel: 0 } } as UiState;
  const ctx = { ...toCtx([]), insightsLinks: [{ mr: { url: 'u-mr', label: '!1' }, release: { url: 'u-rel', label: 'v2' } }, { mr: null, release: null }] };
  assert.deepEqual(insightsKey(ui, { t: 'enter' }, ctx, 0, reduceDash)!.action, { t: 'gl-link', kind: 'open', url: 'u-mr', label: '!1' });
  assert.deepEqual(insightsKey(ui, { t: 'char', ch: 'r' }, ctx, 0, reduceDash)!.action, { t: 'gl-link', kind: 'open', url: 'u-rel', label: 'v2' });
  assert.deepEqual(insightsKey(ui, { t: 'char', ch: 'y' }, ctx, 0, reduceDash)!.action, { t: 'gl-link', kind: 'copy-url', url: 'u-mr', label: '!1' });
  assert.equal(insightsKey(ui, { t: 'down' }, ctx, 0, reduceDash)!.ui.insights!.sel, 1, '↓ picks the next row');
  const none = insightsKey({ ...ui, insights: { ...ui.insights!, sel: 1 } }, { t: 'enter' }, ctx, 0, reduceDash)!;
  assert.equal(none.action, null);
  assert.match(none.ui.flash ?? '', /no merge request link/);
  const other = insightsKey({ ...ui, insights: { ...ui.insights!, view: 'ci' } }, { t: 'char', ch: 'r' }, ctx, 0, reduceDash)!;
  assert.equal(other.action, null, 'r only opens on the lead-time view');
});

test('frame: on the lead-time page the picked row scrolls into view (and the page scrolls back up to the first one)', () => {
  const mrs = Array.from({ length: 28 }, (_, k) => ({ ...full({ opened: at(9), green: at(9, 30), merged: at(10), staging: at(11), prod: at(12) }), key: 'g/p!' + (100 + k), iid: 100 + k, title: 'row number ' + (100 + k) }));
  const input = { items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx, insights: { mrs, recorded: 5, now: NOW } };
  const lowUi = { ...initialUi(), tab: 'insights', insights: { ...INSIGHTS_DEFAULT, view: 'leadtime', sel: 24 } } as UiState;
  const low = layoutFrame(input, lowUi, { cols: 120, rows: 22 }, false);
  assert.ok(low.listOff > 0, 'the page scrolled');
  assert.ok(low.lines.some((l) => l.includes('▸') && l.includes('!124')), 'the picked row is on screen');
  assert.ok(!low.lines.some((l) => l.includes('!100 ')), 'the first rows scrolled off');
  const top = layoutFrame(input, { ...lowUi, listOff: low.listOff, insights: { ...lowUi.insights!, sel: 0 } }, { cols: 120, rows: 22 }, false);
  assert.equal(top.listOff, 0, 'picking the first row scrolls back up');
  assert.ok(top.lines.some((l) => l.includes('▸') && l.includes('!100')));
});

test('lead time data: a merge request gets its page from the fleet or merged.json, else from the GitLab address those hold', () => {
  const links = foldLinks([{ session: 's1', project: 'g/p', iid: 7, source: 'created', at: at(10) }, { session: 's1', project: 'g/p', iid: 6, source: 'created', at: at(9, 30) }]);
  const d = leadtimeData({
    now: NOW, days: 7, events: [], links, fleet: [],
    merged: { 'g/p!7': { iid: 7, projectPath: 'g/p', sourceBranch: 'b', targetBranch: 'master', title: 'seven', url: 'https://gl.example/g/p/-/merge_requests/7', mergedAt: at(12), seenAt: at(12), confirmed: true, checks: 1 } },
    fleetEvents: [], facts: {}, deploys: [],
  });
  assert.equal(d.mrs.find((m) => m.iid === 7)!.url, 'https://gl.example/g/p/-/merge_requests/7');
  assert.equal(d.mrs.find((m) => m.iid === 6)!.url, 'https://gl.example/g/p/-/merge_requests/6', 'built from the known address');
  assert.equal(d.mrs.find((m) => m.iid === 6)!.projectUrl, 'https://gl.example/g/p');
});

test('lead time proportional view (m): split by project, then by the release each MR rode out in (staging △ and production ▲ blocks, version and date)', () => {
  const rel = (v: string | null, h: number) => ({ at: at(h), version: v, sha: v ? 'sha-' + v : null });
  const mk = (project: string, iid: number, prod: ReturnType<typeof rel> | null, stg: ReturnType<typeof rel> | null, merged: number | null) => ({
    ...full({ opened: at(9), green: at(9, 30), merged, staging: stg?.at ?? null, prod: prod?.at ?? null }), key: project + '!' + iid, project, iid, title: 'mr ' + iid, open: merged === null, rel: { staging: stg, prod },
  });
  const mrs = [
    mk('g/api', 12, null, null, null),
    mk('g/api', 11, null, rel('v1.9.0', 13), at(12)),
    mk('g/api', 10, rel('v1.8.0', 15), rel('v1.8.0', 13), at(11)),
    mk('g/api', 9, rel('v1.8.0', 15), rel('v1.7.0', 10), at(10)),
    mk('g/app', 5, rel(null, 17), null, at(16)),
  ];
  const text = leadtimeView({ mrs, recorded: 5, now: NOW }, opts({ mode: 'waiting' })).lines.join('\n');
  const at_ = (re: RegExp) => text.search(re);
  assert.ok(at_(/api\b.*3?\d? merge requests?/) >= 0 && at_(/\bapp\b.*1 merge request/) > at_(/\bapi\b/), 'one block per project');
  assert.match(text, /not on staging yet · 1/);
  assert.match(text, /△ v1\.9\.0 +on staging \w{3} \d\d \w{3} 13:00 · 1 MR\b/);
  assert.match(text, /▲ v1\.8\.0 +in production .*· 2 MRs/, 'two MRs share one production release');
  assert.match(text, /▲ release +in production/, 'a release nobody gave a version to is still named');
  assert.ok(at_(/not on staging yet/) < at_(/△ v1\.9\.0/) && at_(/△ v1\.9\.0/) < at_(/▲ v1\.8\.0/), 'oldest stage first');
  assert.match(text, /median +api /, 'a median line per project when there are several');
});

test('lead time view: a bar per MR, glyphs per stretch, the median footer says where the time goes; fits 120 and 200; empty degrades', () => {
  const mrs = [
    full({ start: at(9), opened: at(10), green: at(10, 30), review: at(14), merged: at(15), staging: at(16), prod: at(18) }),
    { ...full({ opened: at(11), green: at(11, 20), review: at(11, 30), merged: at(12) }), key: 'g/p!2', iid: 2 },
    { ...full({ opened: at(11), green: at(11, 20) }), key: 'g/p!3', iid: 3, open: true },
  ];
  // a stretch's median needs three merge requests: two more of each of the first two
  mrs.push(...[4, 6].map((iid) => ({ ...mrs[0], key: 'g/p!' + iid, iid })), ...[5, 7].map((iid) => ({ ...mrs[1], key: 'g/p!' + iid, iid })));
  for (const w of [120, 200]) {
    const out = leadtimeView({ mrs, recorded: 5, now: NOW }, opts({ w }));
    assert.ok(widths(out.lines) <= w, 'fits ' + w + ': ' + widths(out.lines));
    const text = out.lines.join('\n');
    for (const g of ['░', '▒', '▓', '█', '▞', '▉']) assert.ok(text.includes(g), g + ' drawn');
    assert.match(text, /median .*review 1h50/);
    assert.match(text, /most time lost in: to prod 2h/);
    assert.match(out.legend, /to open.*to green CI.*to review.*to merge.*to staging.*to prod/);
  }
  // with two of each, no median is stated at all
  const two = leadtimeView({ mrs: [mrs[0], mrs[1]], recorded: 5, now: NOW }, opts({ w: 130 })).lines.join('\n');
  assert.ok(!two.includes('median') && !two.includes('most time lost'), two);
  // nobody picked (the new look's details): no row is marked, the links are all still there
  const none0 = leadtimeView({ mrs, recorded: 5, now: NOW }, opts({ w: 130, sel: -1 }));
  assert.ok(!none0.lines.join('\n').includes('▸'));
  assert.equal(none0.links!.length, mrs.length);
  const none = leadtimeView({ mrs: [], recorded: 2, now: NOW }, opts());
  assert.match(none.lines.join(''), /not enough data yet for a lead-time flow \(2 days recorded\)/);
});

test('lead time: notes give the first approval and the first review request (system notes only)', () => {
  const f = notesFacts([
    { system: false, body: 'approved this merge request', created_at: '2026-11-27T08:00:00Z' },
    { system: true, body: 'requested review from @bob', created_at: '2026-11-27T09:00:00Z' },
    { system: true, body: 'approved this merge request', created_at: '2026-11-27T10:00:00Z' },
    { system: true, body: 'approved this merge request', created_at: '2026-11-27T11:00:00Z' },
  ]);
  assert.equal(f.approvedAt, Date.parse('2026-11-27T10:00:00Z'));
  assert.equal(f.reviewAt, Date.parse('2026-11-27T09:00:00Z'));
});

/** A fake glab: answers by path, records the paths it was asked. */
function fakeGlab(answers: Record<string, unknown>, asked: string[]): { run: RunCli } {
  return { run: async (_bin, args) => {
    const path = args[args.length - 1];
    asked.push(path);
    const key = Object.keys(answers).find((k) => path.includes(k));
    return key ? { code: 0, stdout: JSON.stringify(answers[key]), stderr: '' } : { code: 1, stdout: '', stderr: 'HTTP 404' };
  } };
}

test('lead time: a closed, never-merged MR is read once (state alone), then left out instead of sitting as a pending bar for ever', async () => {
  const now = Date.now();
  appendLinks([{ session: 's9', project: 'g/q', iid: 41, source: 'created', at: now - H }]);
  const asked: string[] = [];
  const n = await refreshLeadtime({ glab: fakeGlab({ 'g%2Fq/merge_requests/41': { state: 'closed', created_at: '2026-11-27T09:00:00Z', merged_at: null, closed_at: '2026-11-27T09:10:00Z' } }, asked), now, pinned: [], days: 14, maxReads: 9 });
  assert.equal(n, 1, 'one read: no notes or pipelines for a closed MR');
  const facts = readCache<{ v: 1; mrs: Record<string, { state: string; complete: boolean }> }>('mrs')!.mrs['g/q!41'];
  assert.deepEqual([facts.state, facts.complete], ['closed', true]);
  const d = leadtimeData({ now, days: 7, events: [], links: foldLinks([{ session: 's9', project: 'g/q', iid: 41, source: 'created', at: now - H }]), fleet: [], merged: {}, fleetEvents: [], facts: { 'g/q!41': { fetchedAt: now, openedAt: now - H, mergedAt: null, firstGreenAt: null, reviewAt: null, approvedAt: null, state: 'closed', complete: true } }, deploys: [] });
  assert.equal(d.mrs.length, 0, 'closed: no bar');
  const open = leadtimeData({ now, days: 7, events: [], links: foldLinks([{ session: 's9', project: 'g/q', iid: 41, source: 'created', at: now - H }]), fleet: [], merged: {}, fleetEvents: [], facts: {}, deploys: [] });
  assert.equal(open.mrs.length, 1, 'state unknown: still drawn');
});

test('lead time refresh: per MR the MR, its notes and its pipelines, inside the budget, cached; complete MRs are not read again; a failed read keeps the cache', async () => {
  appendLinks([{ session: 's1', project: 'g/p', iid: 7, source: 'created', at: Date.now() - H }, { session: 's1', project: 'g/p', iid: 8, source: 'created', at: Date.now() - 2 * H }]);
  updateMerged((m) => { m['g/p!7'] = { iid: 7, projectPath: 'g/p', sourceBranch: 'b', targetBranch: 'master', title: 't', url: '', mergedAt: Date.now() - H, seenAt: Date.now() - H, confirmed: true, checks: 1 }; });
  const asked: string[] = [];
  const answers = {
    'merge_requests/7/notes': [{ system: true, body: 'approved this merge request', created_at: '2026-11-27T10:00:00Z' }],
    'merge_requests/7/pipelines': [{ status: 'failed', updated_at: '2026-11-27T09:00:00Z' }, { status: 'success', updated_at: '2026-11-27T09:30:00Z' }],
    'merge_requests/7': { created_at: '2026-11-27T08:00:00Z', merged_at: '2026-11-27T11:00:00Z', state: 'merged' },
    'merge_requests/8': { created_at: '2026-11-27T07:00:00Z', merged_at: null, state: 'opened' },
  };
  const now = Date.now();
  const n = await refreshLeadtime({ glab: fakeGlab(answers, asked), now, pinned: [], days: 14, maxReads: 4 });
  assert.equal(n, 4, 'the budget is spent, not exceeded');
  assert.equal(asked.length, 4);
  assert.ok(asked.every((p) => p.startsWith('projects/g%2Fp/merge_requests/')), 'GET reads of the MR only');
  const c = readCache<{ mrs: Record<string, any> }>('mrs')!;
  assert.equal(c.mrs['g/p!7'].complete, true);
  assert.equal(c.mrs['g/p!7'].approvedAt, Date.parse('2026-11-27T10:00:00Z'));
  assert.equal(c.mrs['g/p!7'].firstGreenAt, Date.parse('2026-11-27T09:30:00Z'));
  assert.equal(c.mrs['g/p!7'].mergedAt, Date.parse('2026-11-27T11:00:00Z'));
  const second: string[] = [];
  const n2 = await refreshLeadtime({ glab: fakeGlab(answers, second), now, pinned: [], days: 14, maxReads: 8 });
  assert.ok(second.every((p) => !p.includes('merge_requests/7')), 'a complete MR is never read again: ' + second.join(','));
  assert.ok(n2 <= 3);
  const before = JSON.stringify(readCache('mrs'));
  await refreshLeadtime({ glab: fakeGlab({}, []), now, pinned: [], days: 14, maxReads: 8 });
  assert.equal(JSON.stringify(readCache('mrs')).includes('g/p!7'), true);
  assert.ok(before.includes('g/p!7'), 'a failed read leaves the cache as it was');
});

/* ---------- the hourly budget ---------- */

test('refresh: a kind runs once an hour, the attempt is recorded even when it fails, force overrides', async () => {
  const now = 1_800_000_000_000;
  assert.equal(refreshDue('ci', now), true);
  assert.equal(refreshDue('heatmap', now), false, 'a local view never reads');
  const asked: string[] = [];
  await refreshInsights('leadtime', { glab: fakeGlab({}, asked), now, pinned: [], days: 14 });
  assert.equal(readMarks().mrs?.at, now);
  assert.equal(refreshDue('leadtime', now + READ_TTL_MS - 1), false);
  assert.equal(refreshDue('leadtime', now + READ_TTL_MS), true);
  assert.equal(await refreshInsights('leadtime', { glab: fakeGlab({}, asked), now: now + 60_000, pinned: [], days: 14 }), 0, 'not due');
  assert.deepEqual([...PERIODS], [7, 14, 30]);
});

/* ---------- keys, frame, mouse, panel ---------- */

const ctx = toCtx([], []);
const press = (ui: UiState, ...keys: Array<string | { t: string }>) => keys.reduce((u, k) => reduceDash(u, typeof k === 'string' ? { t: 'char', ch: k } : (k as never), ctx, NOW).ui, ui);
const onIns = (iu: Partial<InsightsUi> = {}): UiState => ({ ...initialUi(), tab: 'insights', insightsFrom: 'agents', insights: { ...INSIGHTS_DEFAULT, ...iu } });

test('keys: I opens the Insights tab from any tab and I or esc go back; ←→ and [ ] walk the views, + / − the period, m the heatmap mode', () => {
  for (const tab of ['agents', 'board', 'gitlab', 'day'] as const) {
    const u = press({ ...initialUi(), tab }, 'I');
    assert.equal(u.tab, 'insights', 'I from ' + tab);
    assert.equal(u.insightsFrom, tab);
    assert.equal(press(u, 'I').tab, tab, 'I goes back to ' + tab);
    assert.equal(press(u, { t: 'esc' }).tab, tab, 'esc goes back to ' + tab);
  }
  let u = onIns();
  u = press(u, { t: 'right' });
  assert.equal(u.insights!.view, 'leadtime');
  u = press(u, ']', 'l');
  assert.equal(u.insights!.view, 'cost');
  u = press(u, '[', { t: 'left' }, 'h', 'h', 'h');
  assert.equal(u.insights!.view, 'heatmap', 'clamped at the first view');
  assert.equal(press(onIns(), '+').insights!.days, 14);
  assert.equal(press(onIns({ days: 30 }), '+').insights!.days, 30, 'clamped');
  assert.equal(press(onIns({ days: 14 }), '-', '-').insights!.days, 7);
  assert.equal(press(onIns(), 'm').insights!.mode, 'waiting');
  assert.equal(press(onIns({ view: 'cost' }), 'm').insights!.mode, 'working', 'm only flips the heatmap');
  assert.match(press(onIns({ view: 'cost' }), 'm').flash ?? '', /heatmap/);
});

test('keys: on the swimlanes ←→ walk the views like elsewhere and ↑↓ pick the session; elsewhere ↑↓ scroll the page; tab goes on to the Board; space and q behave as on the Day tab', () => {
  const s = onIns({ view: 'swimlane' });
  assert.equal(press(s, { t: 'right' }).insights!.view, 'releases');
  assert.equal(press(s, ']').insights!.view, 'releases');
  assert.notEqual(press(s, { t: 'left' }).insights!.view, 'swimlane', '← goes to the previous view');
  assert.equal(press(s, 'l').insights!.view, 'releases');
  assert.equal(press(s, { t: 'down' }, { t: 'down' }).insights!.sel, 2);
  assert.equal(press(s, { t: 'up' }).insights!.sel, 0, 'never below the first');
  assert.equal(press(onIns(), { t: 'down' }, { t: 'down' }).listOff, 2);
  assert.equal(press(onIns(), { t: 'down' }).insights!.sel, 0, 'sel only moves on the swimlanes');
  assert.equal(press(onIns(), { t: 'tab' }).tab, 'board');
  assert.equal(press({ ...initialUi(), tab: 'day' }, { t: 'tab' }).tab, 'insights', 'the Day tab goes on to Insights');
  assert.equal(reduceDash(onIns(), { t: 'char', ch: 'q' }, ctx, NOW).action?.t, 'quit');
  assert.ok(reduceDash(onIns(), { t: 'char', ch: '?' }, ctx, NOW).ui.menu, '? opens the menu there too');
  assert.match(press(onIns(), 'z').flash ?? '', /^Insights:/);
  assert.equal(insightsKey(onIns(), { t: 'char', ch: '5' }, ctx, NOW, reduceDash), null, 'digits fall through');
});

test('the ? menu and the ACTIONS panel list the Insights keys, and a click on an entry runs it', () => {
  const ui = onIns({ view: 'heatmap' });
  const menu = menuEntries(ui, ctx);
  assert.deepEqual(menu.filter((e) => e.cmd.startsWith('insights:')).map((e) => [e.cmd, e.key]), [['insights:view', ']'], ['insights:period', '+'], ['insights:mode', 'm'], ['insights:go', 'I']]);
  assert.equal(menuEntries(onIns({ view: 'cost' }), ctx).some((e) => e.cmd === 'insights:mode'), false, 'the mode entry is the heatmap\'s');
  assert.ok(menuEntries({ ...initialUi(), tab: 'agents' }, ctx).some((e) => e.cmd === 'insights:go' && e.key === 'I'), 'every tab can open it');
  const panel = panelEntries(ui, ctx);
  assert.deepEqual(panel.filter((e) => e.value.startsWith('cmd:insights:')).map((e) => e.key), [']', '+', 'm', 'I']);
  assert.ok(panel.some((e) => e.key === '↑↓' && e.group === 'Keys'));
  assert.ok(panelEntries({ ...initialUi(), tab: 'gitlab' }, ctx).some((e) => e.value === 'cmd:insights:go' && e.key === 'I'), 'and so can the panel of any other tab');
  const run = (cmd: string, u: UiState) => reduceDash({ ...u, menu: { q: '', cmd: cmd as never } }, { t: 'enter' }, ctx, NOW).ui;
  assert.equal(run('insights:view', ui).insights!.view, 'leadtime');
  assert.equal(run('insights:period', ui).insights!.days, 14);
  assert.equal(run('insights:mode', ui).insights!.mode, 'waiting');
  assert.equal(run('insights:go', ui).tab, 'agents');
  assert.equal(run('insights:go', { ...initialUi(), tab: 'gitlab' }).tab, 'insights');
  assert.deepEqual(itemKeys(onIns({ view: 'swimlane' }), ctx).map((k) => k.key), ['↑↓', '←→', '+/−', 'I']);
  assert.deepEqual(itemKeys(ui, ctx).map((k) => k.key), ['←→', '+/−', 'm', 'I']);
});

test('frame: the Insights tab draws its strip, legend and view full width; the strip and period are clickable; the page fits the width at 80, 120 and 251', () => {
  writeEvents([ev(at(9), 'a', 'UserPromptSubmit', 'working'), ev(at(10), 'a', 'Stop', 'done'), ev(at(9, 0, -1), 'a', 'UserPromptSubmit', 'working'), ev(at(9, 30, -1), 'a', 'Stop', 'done')]);
  const data = readHeatmap({ now: NOW, days: 7, sessions: [], links: foldLinks([]), pinned: [] });
  for (const cols of [80, 120, 251]) {
    const ui = onIns();
    const input = { items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx, insights: data };
    const { lines, geo } = layoutFrame(input, ui, { cols, rows: 40 }, false);
    assert.ok(lines.every((l) => visibleWidth(l) <= cols), 'fits ' + cols);
    assert.match(lines[geo.tabRow], /Board.*Agents.*GitLab.*Day.* Insights/);
    assert.match(lines[geo.bodyY], /Heatmap.*Lead time.*CI.*Cost.*Swimlanes.*Releases.*Burn/, 'the sub-view strip heads the page');
    assert.ok(geo.insights, 'the geometry carries the strip');
    assert.ok(lines.slice(geo.bodyY).some((l) => /^ (Mo|Tu|We|Th|Fr|Sa|Su) \d\d/.test(l)), 'the view is drawn');
    assert.equal(geo.listW, cols, 'full width');
    // a click on the Cost name switches to it, a click on 30d the period
    const cost = geo.insights!.strip.find((s) => s.view === 'cost')!;
    const r = reduceMouse(ui, { kind: 'press', x: cost.x0, y: geo.bodyY } as never, ctx, geo, NOW);
    assert.equal(r.ui.insights!.view, 'cost');
    const p30 = geo.insights!.periods.find((p) => p.days === 30);
    if (p30) assert.equal(reduceMouse(ui, { kind: 'press', x: p30.x0, y: geo.bodyY } as never, ctx, geo, NOW).ui.insights!.days, 30);
    // a click on the Insights tab name from another tab goes there, and back through the tab row
    const tab = geo.tabs.find((t) => t.tab === 'insights')!;
    assert.equal(reduceMouse({ ...initialUi(), tab: 'agents' }, { kind: 'press', x: tab.x0, y: geo.tabRow } as never, ctx, geo, NOW).ui.tab, 'insights');
  }
  const color = renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx, insights: data }, onIns(), { cols: 120, rows: 30 }, true);
  assert.ok(color.some((l) => l.includes('\x1b[')), 'colour is on glyphs');
});

test('insights frame: the legend is one line, an unread view (null data) degrades, the period is clamped per view', () => {
  const f = insightsFrame(null, INSIGHTS_DEFAULT, { w: 120, h: 30, now: NOW, c: plain });
  assert.equal(f.lines.length >= 4, true);
  assert.match(f.lines[3], /not enough data yet \(0 days recorded\)/);
  assert.equal(periodOf('heatmap', 30), 14);
  assert.equal(periodOf('cost', 30), 30);
  const out = insightsView('swimlane', null, opts());
  assert.match(out.lines.join(''), /not enough data/);
  assert.equal(f.strip.length, 7);
});

test('sb dash --once --tab insights: the whole path (collector, frame, tab) draws the chosen sub-view over the data read from disk, at the chosen period, with a fake terminal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW }); // the runner reads the clock: the events are of that day
  writeEvents([ev(at(9), 'a', 'UserPromptSubmit', 'working'), ev(at(10), 'a', 'Stop', 'done'), ev(at(9, 0, -1), 'a', 'UserPromptSubmit', 'working'), ev(at(9, 30, -1), 'a', 'Stop', 'done')]);
  const adapter = { name: 'fake', listTabs: async () => [], focusTab: async () => true, setTitle: async () => {}, frontmostTty: async () => null } as never;
  const lines = await renderOnce(adapter, { cols: 140, rows: 30, tab: 'insights', insights: { view: 'heatmap', days: 14 } });
  const tabs = lines.findIndex((l) => /Board.*Agents.*GitLab.*Day.*Insights/.test(l));
  assert.ok(tabs >= 0, 'the tab bar');
  assert.match(lines[tabs + 1], /Heatmap.*Lead time.*CI.*Cost.*Swimlanes.*Releases.*7d.*14d.*30d/, 'the strip sits under the tab bar');
  assert.ok(lines.every((l) => visibleWidth(l) <= 140));
  assert.equal(lines.slice(tabs + 2).filter((l) => /^ (Mo|Tu|We|Th|Fr|Sa|Su) \d\d/.test(l)).length, 14, 'the heatmap read the events through the runner: a row per day of the period');
});

test('every legend is one line that fits 120 columns', () => {
  const list = [ev(at(9), 's', 'UserPromptSubmit', 'working'), ev(at(10), 's', 'Stop', 'done')];
  const hm = heatmapData(spansOf(list, NOW), NOW, 7, 3);
  const sw: SwimlaneData = { sessions: swimSessions(list, NOW, 7, new Map()), lanes: () => sessionLanes(list, null, NOW), recorded: 3 };
  const lt = leadtimeView({ mrs: [], recorded: 2, now: NOW }, opts());
  for (const l of [heatmapView(hm, opts()).legend, heatmapView(hm, opts({ mode: 'waiting' })).legend, swimlaneView(sw, opts()).legend, lt.legend]) assert.ok(visibleWidth(l) <= 118, visibleWidth(l) + ': ' + l);
});

test('lead time: "open" is what GitLab lists as open; a merge time comes from the branch cache too, else the request is left out and counted', () => {
  const now = NOW;
  const link = (iid: number, ago: number) => ({ session: 's', project: 'g/p', iid, source: 'created' as const, at: now - ago * 3600_000 });
  const base = { now, days: 7, events: [], links: foldLinks([link(1, 50), link(2, 50), link(3, 1)]), fleet: [], merged: {}, fleetEvents: [], facts: {}, deploys: [] };
  const seen = (d: ReturnType<typeof leadtimeData>) => d.mrs.map((m) => m.iid + (m.open ? ' open' : ' merged')).sort();
  assert.deepEqual(seen(leadtimeData(base)), ['1 open', '2 open', '3 open'], 'the open ones were never read: nothing to compare with');
  const d = leadtimeData({ ...base, fleetAt: now - 2 * 3600_000, ended: new Map([['g/p!1', now - 48 * 3600_000]]) });
  assert.deepEqual(seen(d), ['1 merged', '3 open'], '1 merged, 2 unknown, 3 newer than the list');
  assert.equal(d.unknown, 1);
});

test('lead time refresh: a finished request cached without its title is read once more, for the title alone', async () => {
  const now = Date.now();
  appendLinks([{ session: 's5', project: 'g/t', iid: 5, source: 'created', at: now - H }]);
  writeCache('mrs', { v: 1, mrs: { 'g/t!5': { fetchedAt: 1, openedAt: now - H, mergedAt: now, firstGreenAt: 7, reviewAt: null, approvedAt: null, state: 'merged', complete: true } } });
  const run = async (asked: string[]) => { await refreshLeadtime({ glab: fakeGlab({ 'g%2Ft/merge_requests/5': { title: 'Refund rounding', state: 'merged' } }, asked), now, pinned: [], days: 14, maxReads: 20 }); return asked.filter((p) => p.includes('g%2Ft')).length; };
  assert.equal(await run([]), 1);
  const f = readCache<{ mrs: Record<string, { title: string; firstGreenAt: number }> }>('mrs')!.mrs['g/t!5'];
  assert.deepEqual([f.title, f.firstGreenAt], ['Refund rounding', 7]);
  assert.equal(await run([]), 0, 'never again');
});
