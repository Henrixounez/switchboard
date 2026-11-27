import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeReport, dayBounds, readEvents, type ReportEvent } from '../src/cost/report.ts';
import { buildReportRows } from '../src/cost/cli.ts';
import { readPrefs, setArchived, setPinned, isPinned, isArchived, pinnedIds } from '../src/prefs.ts';
import { cleanup, tempDir } from './helpers.ts';

const MIN = 60_000;
const D0 = new Date(2026, 10, 26, 0, 0, 0).getTime();
const at = (h: number, m = 0) => D0 + h * 3600_000 + m * MIN;
const ev = (t: number, state: string, session = 's1', event = 'X'): ReportEvent => ({ t, session, event, state, reason: null, cwd: '/w/proj' });
const opts = (now: number) => ({ dayStart: D0, dayEnd: D0 + 24 * 3600_000, now });

test('report: day bounds are local and must be a real date', () => {
  const b = dayBounds('2026-11-26')!;
  assert.equal(b.start, D0);
  assert.equal(b.end, new Date(2026, 10, 27).getTime());
  assert.equal(dayBounds('2026-02-30'), null);
  assert.equal(dayBounds('yesterday'), null);
});

test('report: time in each state between events, waiting on the user counted apart', () => {
  const r = computeReport([
    ev(at(9), 'working', 's1', 'UserPromptSubmit'),
    ev(at(9, 10), 'needs-you', 's1', 'PermissionRequest'),
    ev(at(9, 14), 'working', 's1', 'PostToolUse'),
    ev(at(9, 30), 'done', 's1', 'Stop'),
    ev(at(11), 'working', 's1', 'UserPromptSubmit'),
    ev(at(11, 5), 'ended', 's1', 'SessionEnd'),
  ], opts(at(18)));
  assert.equal(r.length, 1);
  assert.equal(r[0].workingMs, (10 + 16 + 5) * MIN);
  assert.equal(r[0].waitingMs, 4 * MIN);
  assert.equal(r[0].otherMs, 90 * MIN, 'done from 09:30 to 11:00');
  assert.equal(r[0].events, 6);
  assert.equal(r[0].firstAt, at(9));
  assert.equal(r[0].lastAt, at(11, 5));
});

test('report: a long silent "working" stretch is capped (Esc fires no Stop hook), a trailing wait is capped too', () => {
  const r = computeReport([ev(at(9), 'working'), ev(at(15), 'done')], opts(at(18)));
  assert.equal(r[0].workingMs, 45 * MIN);
  const w = computeReport([ev(at(9), 'needs-you')], opts(at(23)));
  assert.equal(w[0].waitingMs, 8 * 3600_000);
  const young = computeReport([ev(at(9), 'needs-you')], opts(at(9, 30)));
  assert.equal(young[0].waitingMs, 30 * MIN, 'never past now');
});

test('report: the state at midnight carries over, other days and other sessions do not leak', () => {
  const r = computeReport([
    ev(at(-3), 'needs-you', 'a'),
    ev(at(1), 'working', 'a'),
    ev(at(1, 20), 'done', 'a'),
    ev(at(-5), 'working', 'b'),
    ev(at(30), 'working', 'c'),
  ], opts(at(18)));
  assert.deepEqual(r.map((x) => x.id), ['a']);
  assert.equal(r[0].waitingMs, 1 * 3600_000, '00:00 to 01:00 still waiting');
  assert.equal(r[0].workingMs, 20 * MIN);
});

test('report: sessions with cost but no hook events are listed; cost is the day\'s, not the total', () => {
  const lb = { rows: [{ id: 's1', title: 'T1', cwd: '/w/p', byDay: { '2026-11-26': 2.5, '2026-11-25': 9 } }, { id: 'old', title: null, cwd: '/w/q', byDay: { '2026-11-26': 1 } }, { id: 'quiet', title: 'Q', cwd: null, byDay: { '2026-11-20': 5 } }], todayUsd: 0, totalUsd: 0, unknownModels: [], scanned: 3 } as any;
  const days = computeReport([ev(at(9), 'working')], opts(at(10)));
  const rows = buildReportRows('2026-11-26', at(10), lb, days);
  assert.deepEqual(rows.map((r) => [r.id, r.costUsd, r.title]), [['s1', 2.5, 'T1'], ['old', 1, 'q']]);
  assert.equal(rows[1].events, 0);
});

test('report: events.jsonl lines are read, damaged ones skipped', () => {
  const dir = tempDir();
  try {
    const f = join(dir, 'events.jsonl');
    writeFileSync(f, JSON.stringify({ t: 1, session: 'a', event: 'Stop', state: 'done', reason: null, cwd: '/x' }) + '\nnot json\n{"t":"x"}\n');
    assert.equal(readEvents(f).length, 1);
    assert.deepEqual(readEvents(join(dir, 'none.jsonl')), []);
  } finally { cleanup(dir); }
});

test('prefs: pin and archive are stored as session id lists and toggle off again', () => {
  const dir = tempDir();
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  process.env.SWITCHBOARD_STATE_DIR = dir;
  try {
    assert.deepEqual(readPrefs(), { pinned: [], archived: [], dismissed: [] });
    setPinned('a');
    setPinned('b');
    setPinned('a');
    assert.deepEqual(pinnedIds(), ['b', 'a'], 're-pinning moves it last, no duplicate');
    setArchived('c');
    assert.equal(isPinned('a'), true);
    assert.equal(isArchived('c'), true);
    setPinned('a', false);
    assert.equal(isPinned('a'), false);
    assert.deepEqual(readPrefs(), { pinned: ['b'], archived: ['c'], dismissed: [] });
    writeFileSync(join(dir, 'prefs.json'), '{"pinned": 5}');
    assert.deepEqual(readPrefs(), { pinned: [], archived: [], dismissed: [] }, 'damaged file reads as empty');
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
    cleanup(dir);
  }
});
