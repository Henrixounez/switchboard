import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAISSE, NOW, caisseGl, glData } from './glgraph-fixture.ts';
import { initialUi, reduceDash, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { AUTO_REST_MS, LOG_CACHE_MAX, LogReader, autoLogStep, type LogJob, type Rest } from '../src/dash/logauto.ts';
import { LOG_FOLLOW_MS, takeKeys } from '../src/dash/logpane.ts';
import type { TraceFollowResult } from '../src/gitlab/trace-follow.ts';

// Auto-show of the log pane (the cursor rests on a job), ← / h closing it, V, and the cache and cadence of the reads behind it.
// Clock and fetch are injected: no timer, no glab.

const KEY = 'mr:' + CAISSE + '!227';
const glUi = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), tab: 'gitlab', glSel: KEY, ...o });
const d = glData([caisseGl()]);
const ctxFor = (ui: UiState): DashCtx => buildFrame([], [], ui, NOW, null, d).ctx;
const A = 'job:gate:mr-proof';
const B = 'job:test:migrations';
const RUN = 'job:test:unit:desktop:coverage';
const rest0: Rest = { key: null, since: 0 };
const step = (ui: UiState, rest: Rest, now: number) => autoLogStep(ui, ctxFor(ui), rest, now);
const press = (ui: UiState, key: Parameters<typeof reduceDash>[1]) => reduceDash(ui, key, { ...ctxFor(ui), log: { lines: ['a', 'b', 'c'], view: 5 } }, NOW).ui;
const ch = (c: string) => ({ t: 'char' as const, ch: c });

test('auto-show: the log opens only once the cursor has rested AUTO_REST_MS on the job, and tells when to look again', () => {
  const ui = glUi({ focus: 'detail', glTree: A });
  const first = step(ui, rest0, 10_000);
  assert.equal(first.ui.glLog ?? null, null, 'nothing at the first sight of the job');
  assert.equal(first.wakeMs, AUTO_REST_MS);
  const almost = step(ui, first.rest, 10_000 + AUTO_REST_MS - 1);
  assert.equal(almost.ui.glLog ?? null, null, 'one ms short: still nothing');
  assert.equal(almost.wakeMs, 1);
  const done = step(ui, almost.rest, 10_000 + AUTO_REST_MS);
  assert.deepEqual([done.ui.glLog!.key, done.ui.glLog!.label, done.ui.glLog!.focus, done.ui.glLog!.auto, done.ui.glLog!.follow, done.wakeMs], [A, 'gate:mr-proof', false, true, false, null]);
});

test('auto-show: moving the cursor restarts the rest, so scrolling through jobs opens nothing; the running job opens following', () => {
  let ui = glUi({ focus: 'detail', glTree: A });
  let r = step(ui, rest0, 0);
  ui = { ...ui, glTree: B };
  r = step(ui, r.rest, 500);
  assert.equal(r.wakeMs, AUTO_REST_MS, 'the rest runs from the move, not from the first job');
  r = step(ui, r.rest, 1000);
  assert.equal(r.ui.glLog ?? null, null, '500 ms after the move is still too soon');
  ui = { ...ui, glTree: RUN };
  r = step(ui, r.rest, 1100);
  r = step(ui, r.rest, 1100 + AUTO_REST_MS);
  assert.deepEqual([r.ui.glLog!.key, r.ui.glLog!.follow], [RUN, true]);
});

test('auto-show: nothing opens from the MR list, and an auto pane closes when the cursor is back on the list (a v pane stays)', () => {
  const list = glUi({ focus: 'list' });
  assert.equal(step(list, step(list, rest0, 0).rest, 5000).ui.glLog ?? null, null, 'list focus: no pane, however long it rests');
  const opened = step(step(glUi({ focus: 'detail', glTree: A }), rest0, 0).ui, { key: A, since: 0 }, AUTO_REST_MS).ui;
  assert.equal(opened.glLog!.auto, true);
  assert.equal(step({ ...opened, focus: 'list' }, rest0, 5000).ui.glLog, null);
  const manual = { ...opened, focus: 'list' as const, glLog: takeKeys(opened.glLog!) };
  assert.equal(step(manual, rest0, 5000).ui.glLog!.key, A);
});

test('auto-show: the pane does not take the keys — arrows move the job cursor, q still quits', () => {
  const ui = step(glUi({ focus: 'detail', glTree: A }), { key: A, since: 0 }, AUTO_REST_MS).ui;
  assert.equal(ui.glLog!.focus, false);
  const down = press(ui, { t: 'down' });
  assert.notEqual(down.glTree, A, '↓ moved the job cursor');
  assert.deepEqual(down.glLog, ui.glLog, 'and left the pane as it was');
  assert.equal(press(ui, { t: 'up' }).glLog!.top, ui.glLog!.top);
  assert.equal(reduceDash(ui, { t: 'char', ch: 'q' }, ctxFor(ui), NOW).action?.t, 'quit');
  // a pane that stays on a job the cursor left is replaced once the cursor rests on the next one
  const moved = step(down, { key: down.glTree!, since: 0 }, AUTO_REST_MS).ui;
  assert.equal(moved.glLog!.key, down.glTree);
});

test('auto-show: v gives the pane the keys (it is then yours), v again closes it; a click does what v does (takeKeys)', () => {
  const ui = step(glUi({ focus: 'detail', glTree: A }), { key: A, since: 0 }, AUTO_REST_MS).ui;
  const keyed = press(ui, ch('v'));
  assert.equal(keyed.glLog!.focus, true);
  assert.equal('auto' in keyed.glLog!, false, 'not an auto pane any more');
  assert.equal(keyed.glLog!.key, A);
  const closed = press(keyed, ch('v'));
  assert.deepEqual([closed.glLog, closed.glLogDismissed], [null, A]);
});

test('← and h close the pane while it has the keys, like esc; esc still closes it', () => {
  const opened = step(glUi({ focus: 'detail', glTree: A }), { key: A, since: 0 }, AUTO_REST_MS).ui;
  const keyed = press(opened, ch('v'));
  for (const k of [{ t: 'left' as const }, ch('h'), { t: 'esc' as const }]) {
    const r = press(keyed, k);
    assert.deepEqual([r.glLog, r.focus, r.glTree], [null, 'detail', A], JSON.stringify(k) + ': closed, the keys are the job cursor\'s again');
  }
  // while a search is typed, h is text and ← does nothing: only esc leaves the prompt
  const typing = press(keyed, ch('/'));
  assert.equal(press(typing, ch('h')).glLog!.search!.q, 'h');
  assert.equal(press(typing, { t: 'left' }).glLog!.search!.editing, true);
  // without the keys, h and ← move the cursor (the pane is not theirs)
  assert.equal(press(opened, ch('h')).glLog!.key, A);
});

test('a closed pane stays closed while the cursor rests on its job, and opens again after the cursor went elsewhere and came back', () => {
  const opened = step(glUi({ focus: 'detail', glTree: A }), { key: A, since: 0 }, AUTO_REST_MS).ui;
  const closed = press(press(opened, ch('v')), { t: 'left' });
  assert.equal(closed.glLogDismissed, A);
  let r = step(closed, { key: A, since: 0 }, 60_000);
  assert.equal(r.ui.glLog ?? null, null, 'no reopen on the same job');
  const away = { ...r.ui, glTree: B };
  r = step(away, r.rest, 61_000);
  assert.equal(r.ui.glLogDismissed, null, 'moving to another job forgets it');
  r = step({ ...r.ui, glTree: A }, r.rest, 62_000);
  r = step({ ...r.ui, glTree: A }, r.rest, 62_000 + AUTO_REST_MS);
  assert.equal(r.ui.glLog!.key, A);
});

test('V switches auto-show off and on for the session (flash), closing only a pane auto-show opened', () => {
  const opened = step(glUi({ focus: 'detail', glTree: A }), { key: A, since: 0 }, AUTO_REST_MS).ui;
  const r = reduceDash(opened, ch('V'), ctxFor(opened), NOW);
  assert.equal(r.ui.glAutoOff, true);
  assert.match(r.ui.flash!, /auto-show off/);
  assert.equal(r.ui.glLog, null, 'its own pane goes');
  const still = step({ ...r.ui, glTree: B }, { key: B, since: 0 }, 60_000);
  assert.equal(still.ui.glLog ?? null, null, 'off: a long rest opens nothing');
  assert.equal(still.wakeMs, null);
  const manual = press(glUi({ focus: 'detail', glTree: A, glAutoOff: true }), ch('v'));
  assert.equal(manual.glLog!.key, A, 'v opens the log whatever V says');
  const mine = press(glUi({ focus: 'detail', glTree: A }), ch('v'));
  const offNow = reduceDash(mine, ch('V'), ctxFor(mine), NOW).ui;
  assert.deepEqual([offNow.glAutoOff, offNow.glLog?.key], [true, A], 'V off does not close a pane you opened');
  const on = reduceDash(r.ui, ch('V'), ctxFor(r.ui), NOW);
  assert.equal(on.ui.glAutoOff, false);
  assert.match(on.ui.flash!, /auto-show on/);
  assert.equal(step({ ...on.ui, glTree: B }, { key: B, since: 0 }, AUTO_REST_MS).ui.glLog!.key, B);
  assert.match(reduceDash({ ...initialUi(), tab: 'agents' }, ch('V'), ctxFor(glUi()), NOW).ui.flash!, /GitLab tab/);
});

// --- LogReader ---------------------------------------------------------------------------------------------------------

function harness() {
  const clock = { now: 1_000_000 };
  const calls: Array<{ job: LogJob; since: number | undefined; settle: (r: TraceFollowResult | Error) => void }> = [];
  let changed = 0;
  const reader = new LogReader({
    now: () => clock.now,
    fetch: (job, since) => new Promise<TraceFollowResult>((resolve, reject) => { calls.push({ job, since, settle: (r) => (r instanceof Error ? reject(r) : resolve(r)) }); }),
    changed: () => { changed++; },
  });
  return { clock, calls, reader, changed: () => changed };
}
const job = (id: number): LogJob => ({ jobId: id, projectPath: 'g/p' });
const ok = (lines: string[], total = 100, changed = true): TraceFollowResult => ({ throttled: false, retryInMs: 0, result: null, value: { lines, totalBytes: total, changed, truncated: false } });
const tick = () => new Promise<void>((r) => setImmediate(r));

test('LogReader: one read when a job is first shown, none while the same pump repeats, and the answer shows', async () => {
  const h = harness();
  h.reader.pump(job(1), false);
  h.reader.pump(job(1), false);
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.reader.data(1)!.loading, true);
  h.calls[0].settle(ok(['hello']));
  await tick();
  assert.deepEqual(h.reader.data(1)!.lines, ['hello']);
  assert.equal(h.changed(), 1);
  h.clock.now += 10 * LOG_FOLLOW_MS;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 1, 'a finished job is not read again, however long it is shown');
});

test('LogReader: a finished job read once comes from the cache when the cursor goes back to it (no fetch)', async () => {
  const h = harness();
  h.reader.pump(job(1), false);
  h.calls[0].settle(ok(['one']));
  await tick();
  h.clock.now += 1000;
  h.reader.pump(job(2), false);
  h.calls[1].settle(ok(['two']));
  await tick();
  h.clock.now += 60_000;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 2, 'job 1 is shown again without a read');
  assert.deepEqual(h.reader.data(1)!.lines, ['one']);
});

test('LogReader: an answer for a job that is no longer shown is dropped (and a later visit reads it afresh)', async () => {
  const h = harness();
  h.reader.pump(job(1), false);
  h.reader.pump(job(2), false);
  assert.equal(h.calls.length, 2);
  h.calls[0].settle(ok(['stale']));
  await tick();
  assert.equal(h.reader.data(1), null, 'dropped, not cached');
  assert.equal(h.changed(), 0, 'and nothing redraws for it');
  h.calls[1].settle(ok(['fresh']));
  await tick();
  assert.deepEqual(h.reader.data(2)!.lines, ['fresh']);
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 3, 'job 1 is read again');
  // a closed pane drops what is still on its way too
  h.reader.release();
  h.calls[2].settle(ok(['late']));
  await tick();
  assert.equal(h.reader.data(1), null);
});

test('LogReader: a running job is read again every LOG_FOLLOW_MS (with the size it already has), not before', async () => {
  const h = harness();
  h.reader.pump(job(1), true);
  h.calls[0].settle(ok(['a'], 50));
  await tick();
  h.clock.now += LOG_FOLLOW_MS - 1;
  h.reader.pump(job(1), true);
  assert.equal(h.calls.length, 1, 'one ms early');
  h.clock.now += 1;
  h.reader.pump(job(1), true);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].since, 50);
  h.reader.pump(job(1), true);
  assert.equal(h.calls.length, 2, 'one read at a time');
  h.calls[1].settle(ok([], 50, false));
  await tick();
  assert.deepEqual(h.reader.data(1)!.lines, ['a'], 'nothing new: the lines stay');
  h.clock.now += LOG_FOLLOW_MS;
  h.reader.pump(job(1), true);
  assert.equal(h.calls.length, 3);
  // it finishes: one last read, then it is cached like any finished job
  h.calls[2].settle(ok(['a', 'b'], 60));
  await tick();
  h.clock.now += LOG_FOLLOW_MS;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 4, 'the last read after the job finished');
  h.calls[3].settle(ok(['a', 'b', 'end'], 70));
  await tick();
  h.clock.now += 10 * LOG_FOLLOW_MS;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 4);
  assert.deepEqual(h.reader.data(1)!.lines, ['a', 'b', 'end']);
});

test('LogReader: a job first read while not live that turns out to run is followed from then on', async () => {
  const h = harness();
  h.reader.pump(job(7), false);
  h.calls[0].settle(ok(['x']));
  await tick();
  h.clock.now += LOG_FOLLOW_MS;
  h.reader.pump(job(7), true);
  assert.equal(h.calls.length, 2);
});

test('LogReader: a throttled answer waits out the throttle and asks again, even for a finished job; a failed read is retried on the next visit', async () => {
  const h = harness();
  h.reader.pump(job(1), false);
  h.calls[0].settle({ throttled: true, retryInMs: 1500, result: null, value: null });
  await tick();
  h.clock.now += 1499;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 1);
  h.clock.now += LOG_FOLLOW_MS;
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 2, 'asked again after the throttle');
  h.calls[1].settle(new Error('boom'));
  await tick();
  assert.match(h.reader.data(1)!.error!, /boom/);
  h.reader.pump(job(2), false);
  h.reader.release();
  h.reader.pump(job(1), false);
  assert.equal(h.calls.length, 4, 'back on the failed job: read again');
});

test('LogReader: the cache keeps LOG_CACHE_MAX jobs, the least recently shown goes first', async () => {
  const h = harness();
  for (let i = 1; i <= LOG_CACHE_MAX + 1; i++) {
    h.reader.pump(job(i), false);
    h.calls[h.calls.length - 1].settle(ok(['j' + i]));
    await tick();
    if (i === LOG_CACHE_MAX) { h.reader.pump(job(1), false); } // show job 1 again: it is now the freshest
  }
  assert.equal(h.reader.size, LOG_CACHE_MAX);
  assert.ok(h.reader.data(1), 'job 1 was shown again, it stays');
  assert.equal(h.reader.data(2), null, 'job 2 was the least recently shown');
  assert.ok(h.reader.data(LOG_CACHE_MAX + 1));
});
