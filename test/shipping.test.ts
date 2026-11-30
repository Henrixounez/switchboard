import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { indexFleet, indexMerged, jobProgress, shippingOf, turnOver, type Shipping, type ShippingInput } from '../src/dash/shipping.ts';
import { lastShips, readShips, recordShipping, shipChanges, shipSpans, type ShipRecord } from '../src/dash/shipping-store.ts';
import { collectShipping, shippingTick } from '../src/dash/shipping-watch.ts';
import { buildRow, layoutItems, rowGlyph, rowState, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS, dashSettings } from '../src/dash/settings.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import { detailPane, headerLine, rowLine, rowCols } from '../src/dash/layout.ts';
import { boardView } from '../src/dash/board.ts';
import { laneCells, timelineLines, timelineData, type TimelineData } from '../src/dash/timeline.ts';
import { buildRecap, recapBoxes, recapLines, recapMarkdown, type RecapInput } from '../src/dash/recap.ts';
import { sessionLanes } from '../src/insights/swimlane.ts';
import { attentionQueue } from '../src/dash/cockpit.ts';
import { Collector } from '../src/dash/run.ts';
import { watchLoop } from '../src/notify/watch.ts';
import { foldLinks, appendLinks, linkKey, rowLinks, type Link } from '../src/gitlab/links.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import { writeFleetCache } from '../src/gitlab/cache.ts';
import { loadConfig } from '../src/config.ts';
import { sessionsDir } from '../src/paths.ts';
import { writeJsonAtomic } from '../src/state/store.ts';
import type { Job, Mr, PipelineRef } from '../src/gitlab/types.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import type { Session } from '../src/state/model.ts';
import { run as foldHook } from './helpers.ts';
import { CAISSE, NOW as FIXNOW, caisseMr, caissePipeline } from './glgraph-fixture.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-ship-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const NOW = new Date(2026, 10, 30, 17, 0).getTime();
const DAY = new Date(2026, 10, 30, 0, 0).getTime();
const at = (h: number, m = 0) => DAY + h * 3600_000 + m * 60_000;
const plain = (_c: string, s: string) => s;

// ---------- fixtures: the real-shaped caisse pipeline (fixtures/gitlab), statuses set here ----------
const RUNNING = (n: string): Job['status'] => (/^test:e2e [56]\/6$/.test(n) ? 'running' : 'success');
const greenPipeline = (status: (n: string) => Job['status'] = () => 'success') => ({ ...caissePipeline(undefined, status), status: status('x') === 'success' ? ('success' as const) : ('running' as const) });
const runningMr = (iid = 235, o: Partial<Mr> = {}): Mr => caisseMr(caissePipeline(undefined, RUNNING), { iid, key: CAISSE + '!' + iid, ...o });
const greenMr = (iid = 235, o: Partial<Mr> = {}): Mr => caisseMr(greenPipeline(), { iid, key: CAISSE + '!' + iid, ...o });
const redMr = (iid = 236): Mr => caisseMr({ ...caissePipeline(), status: 'failed' }, { iid, key: CAISSE + '!' + iid });
const link = (iid: number, source: Link['source'] = 'created', at_ = NOW - 3600_000): Link => ({ session: 's1', project: CAISSE, iid, key: linkKey(CAISSE, iid), source, at: at_ });
const mergedEntry = (iid: number, sha: string | null): MergedEntry => ({ iid, projectPath: CAISSE, sourceBranch: 'b' + iid, targetBranch: 'master', title: 'MR ' + iid, url: 'https://x/' + iid, mergedAt: NOW - 600_000, seenAt: NOW - 590_000, confirmed: false, checks: 1, commitSha: sha });
const masterPipe = (sha: string, status: PipelineRef['status']): PipelineRef => ({ id: 1, iid: 1, status, sha, ref: 'master', createdAt: NOW - 300_000, webUrl: 'https://x/p/1' });

/** One session's shipping, from its links, the open MRs, the merged ones and the master pipelines. */
function ship(o: Partial<Omit<ShippingInput, 'links' | 'fleet' | 'merged' | 'master'>> & { mrs?: Mr[]; links?: Link[]; merged?: MergedEntry[]; master?: PipelineRef[] } = {}): Shipping | null {
  const { mrs = [], links: ls, merged: ms = [], master, ...rest } = o;
  const merged = Object.fromEntries(ms.map((m, i) => ['m' + i, m]));
  const links = rowLinks(ls ?? mrs.map((m) => link(m.iid)), mrs, merged);
  return shippingOf({ state: 'done', workers: 0, backgroundTasks: 0, now: NOW, ...rest, links, fleet: indexFleet(mrs), merged: indexMerged(merged), master: () => master ?? null });
}

// ---------- the derived state ----------

test('shipping: a done session whose MR runs CI is shipping, with the job progress of the real pipeline', () => {
  const mr = runningMr();
  const p = jobProgress(mr.pipeline)!;
  assert.equal(p.total, 28);
  assert.equal(p.done, 28 - 2, 'two e2e shards still running');
  const s = ship({ mrs: [mr] })!;
  assert.equal(s.stage, 'ci');
  assert.equal(s.label, '⇡ CI ' + p.done + '/' + p.total);
  assert.equal(s.short, '⇡ CI');
  assert.equal(s.detail, '!235 CI running ' + p.done + '/' + p.total);
  assert.equal(s.bg, false);
  const pend = ship({ mrs: [{ ...mr, pipeline: { ...mr.pipeline!, status: 'pending' } }] })!;
  assert.match(pend.detail, /^!235 CI pending/);
});

test('shipping: idle counts too; working, needs-you, failed, stuck and a running subagent do not', () => {
  const mrs = [runningMr()];
  assert.equal(ship({ mrs, state: 'idle' })?.stage, 'ci');
  for (const state of ['working', 'needs-you', 'failed', 'stuck', 'ended'] as const) assert.equal(ship({ mrs, state }), null, state);
  assert.equal(ship({ mrs, workers: 1 }), null, 'a subagent runs: the session works');
  assert.equal(turnOver({ state: 'done', workers: 0, backgroundTasks: 0 }), true);
});

test('shipping: a green open MR waits for review; approved says it waits for the merge; a draft or a conflict is not in flight', () => {
  const s = ship({ mrs: [greenMr()] })!;
  assert.equal(s.stage, 'review');
  assert.equal(s.label, '⇡ review');
  assert.equal(s.detail, '!235 green, waiting for approval');
  assert.equal(ship({ mrs: [greenMr(235, { approved: true })] })!.detail, '!235 green, approved, waiting to merge');
  assert.equal(ship({ mrs: [greenMr(235, { draft: true })] }), null, 'a draft is not waiting for a review');
  assert.equal(ship({ mrs: [greenMr(235, { conflicts: true })] }), null, 'conflicts need you');
  assert.equal(ship({ mrs: [greenMr(235, { mergeStatus: 'conflict' })] }), null);
});

test('shipping: an MR on the merge train, the position in the label', () => {
  const car = { position: 2, carId: 9, status: 'fresh', pipelineId: 1, pipelineStatus: 'running' as const };
  const s = ship({ mrs: [runningMr(235, { train: car })] })!;
  assert.equal(s.stage, 'train');
  assert.equal(s.label, '⇡ train 2');
  assert.equal(s.detail, '!235 on the merge train #2');
});

test('shipping: merged with its master pipeline running; a master pipeline parked on a manual gate does not count', () => {
  const sha = 'f0caaff3aaaa';
  const base = { mrs: [] as Mr[], links: [link(228)], merged: [mergedEntry(228, sha)] };
  const s = ship({ ...base, master: [masterPipe(sha, 'running')] })!;
  assert.equal(s.stage, 'master');
  assert.equal(s.label, '⇡ master');
  assert.equal(s.detail, '!228 merged, master pipeline running');
  assert.equal(ship({ ...base, master: [masterPipe(sha, 'manual')] }), null, 'approve:staging can wait days');
  assert.equal(ship({ ...base, master: [masterPipe(sha, 'success')] }), null);
  assert.equal(ship({ ...base, master: [masterPipe('other', 'running')] }), null, "another commit's pipeline is not this MR's");
  assert.equal(ship({ ...base, merged: [mergedEntry(228, null)], master: [masterPipe(sha, 'running')] }), null, 'no merge commit known: nothing to match');
});

test('shipping: a red pipeline on an owned open MR keeps the session as it is, whatever else is in flight', () => {
  assert.equal(ship({ mrs: [redMr()] }), null);
  assert.equal(ship({ mrs: [redMr(), runningMr(235)], backgroundTasks: 1, state: 'working', reasonKind: 'background' }), null, 'even with a watcher armed');
  // a pipeline still running with a job already failed is red too
  const mr = runningMr(235);
  const failed = caisseMr(caissePipeline(undefined, (n) => (n === 'test:e2e 3/6' ? 'failed' : RUNNING(n))), { iid: 235, key: CAISSE + '!235' });
  assert.equal(ship({ mrs: [failed] }), null);
  assert.ok(ship({ mrs: [mr] }));
});

test('shipping: the most advanced MR names the stage; the others are counted', () => {
  const car = { position: 1, carId: 9, status: 'fresh', pipelineId: 1, pipelineStatus: 'running' as const };
  const s = ship({ mrs: [runningMr(235), greenMr(236), runningMr(237, { train: car })] })!;
  assert.equal(s.stage, 'train');
  assert.equal(s.iid, 237);
  assert.match(s.detail, /^!237 on the merge train #1 \(\+2 more MRs\)$/);
  assert.match(ship({ mrs: [runningMr(235), greenMr(236)] })!.detail, /^!236 green.*\(\+1 more MR\)$/);
});

test('shipping: a background watcher adds the flag; a done session with one shows as working (effectiveState) and still counts; before the fleet knows the pipeline too', () => {
  const s = ship({ mrs: [runningMr()], backgroundTasks: 1, state: 'working', reasonKind: 'background' })!;
  assert.equal(s.bg, true);
  assert.match(s.label, /^⇡ CI \d+\/\d+ · bg watcher$/);
  assert.match(s.detail, /^!235 CI running \d+\/\d+ · bg watcher armed$/);
  assert.equal(s.short, '⇡ CI · bg watcher');
  // working for another reason (a hook says working, no background reason): not over
  assert.equal(ship({ mrs: [runningMr()], backgroundTasks: 1, state: 'working', reasonKind: null }), null);
  // the MR is in the fleet but has no pipeline yet: only the armed watcher makes it shipping
  const noPipe = caisseMr(undefined, { iid: 235, key: CAISSE + '!235', pipeline: null });
  assert.equal(ship({ mrs: [noPipe] }), null);
  const early = ship({ mrs: [noPipe], backgroundTasks: 1 })!;
  assert.equal(early.detail, '!235 CI starting · bg watcher armed');
  // an MR the fleet has never listed (just created by this session): only with a watcher, only when the link is recent
  assert.equal(ship({ mrs: [], links: [link(240, 'created', NOW - 60_000)], backgroundTasks: 1 })?.detail, '!240 CI starting · bg watcher armed');
  assert.equal(ship({ mrs: [], links: [link(240, 'created', NOW - 60_000)] }), null);
  assert.equal(ship({ mrs: [], links: [link(240, 'created', NOW - 7 * 3600_000)], backgroundTasks: 1 }), null, 'an old ledger line is not a fresh MR');
  assert.equal(ship({ mrs: [], links: [link(240, 'branch', NOW - 60_000)], backgroundTasks: 1 }), null);
});

test('shipping: no link, no shipping', () => {
  assert.equal(ship({ mrs: [], links: [] }), null);
});

// ---------- the list, header, detail, board ----------

const sess = (n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
  sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
});
const mrLinks = (mrs: Mr[], s = 's1') => rowLinks(mrs.map((m) => ({ ...link(m.iid), session: s })), mrs, {});
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });
const shippingRow = (n: number, title: string, state: Session['state'] = 'done', extra: Partial<Session> = {}) => {
  const mr = runningMr(200 + n);
  const links = mrLinks([mr], 'id-' + n);
  const shipping = shippingOf({ state, workers: 0, backgroundTasks: extra.backgroundTasks ?? 0, links, fleet: indexFleet([mr]), merged: new Map(), master: () => null, now: NOW });
  return row(sess(n, title, state, extra), { links, shipping });
};

test('the list: a SHIPPING group between WORKING and DONE, the ⇡ glyph, the label first in the detail', () => {
  const rows = [row(sess(1, 'asks', 'needs-you')), row(sess(2, 'busy', 'working')), shippingRow(3, 'Tests Refactor'), row(sess(4, 'finished', 'done')), shippingRow(5, 'parked', 'idle', { backgroundTasks: 1 }), row(sess(6, 'nothing', 'idle'))];
  const items = layoutItems(rows, 'state', false);
  assert.deepEqual(items.filter((i) => i.kind === 'header').map((i) => (i as { label: string }).label), ['NEEDS YOU', 'WORKING', 'SHIPPING', 'DONE', 'IDLE']);
  const at = items.findIndex((i) => i.kind === 'header' && i.label === 'SHIPPING');
  assert.deepEqual(items.slice(at + 1, at + 3).map((i) => (i.kind === 'row' ? i.row.s.number : -1)), [3, 5], 'both done and idle shipping sessions, in session order');
  assert.equal(rowState(rows[2]), 'shipping');
  assert.equal(rowState(rows[3]), 'done', 'Session.state itself is never shipping');
  assert.equal(rowGlyph(rows[2]), '⇡');
  const cols = rowCols(rows, NOW);
  const line = rowLine(rows[2], false, 100, plain, { cols, now: NOW });
  assert.match(line, /⇡/);
  assert.match(line, /⇡ CI \d+\/\d+/, line);
  assert.ok(!/✓/.test(line.slice(0, 12)), 'not the done glyph');
  const ansi = rowLine(rows[2], false, 100, (code, s) => '<' + code + '>' + s + '</>', { cols, now: NOW });
  assert.match(ansi, /<36>⇡/, 'cyan');
  // by project the group is not split, but the urgency orders the groups: shipping after working
  assert.equal(layoutItems(rows, 'project', false).some((i) => i.kind === 'header' && i.label === 'SHIPPING'), false);
});

test('the header counts: ●2 working ⇡1 shipping ✓1 done; no ⇡ when none', () => {
  const base = { pending: false, health: null, quota: { five: null, seven: null }, now: NOW, queue: 0 };
  const rows = [row(sess(1, 'a', 'working')), row(sess(2, 'b', 'working')), shippingRow(3, 'c'), row(sess(4, 'd', 'done'))];
  const h = headerLine({ ...base, rows }, 200, plain);
  assert.match(h, /●2 working ⇡1 shipping ✓1 done/, h);
  assert.ok(!/⇡/.test(headerLine({ ...base, rows: rows.filter((r) => !r.shipping) }, 200, plain)));
  assert.match(headerLine({ ...base, rows: rows.filter((r) => !r.shipping) }, 200, plain), /●2 working ✓1 done/);
});

test('the detail pane: "⇡ shipping · !235 CI running 7/12 · bg watcher armed"', () => {
  const r = shippingRow(3, 'Tests Refactor', 'done', { backgroundTasks: 1 });
  const lines = detailPane(r, [], 120, 20, plain);
  const state = lines.find((l) => l.includes('shipping'))!;
  assert.match(state, /⇡ shipping · !203 CI running \d+\/\d+ · bg watcher armed/, state);
  const plainRow = detailPane(row(sess(4, 'x', 'done')), [], 120, 20, plain);
  assert.ok(!plainRow.some((l) => l.includes('shipping')));
});

test('the board: a shipping session is a ⇡ row between working and done', () => {
  const rows = [shippingRow(3, 'Tests Refactor'), row(sess(2, 'busy', 'working'), { links: mrLinks([runningMr(300)], 'id-2') })];
  const b = boardView(rows, null, NOW);
  assert.deepEqual(b.rows.map((r) => r.state), ['working', 'shipping']);
  const s = b.rows[1];
  assert.equal(s.glyph, '⇡');
  assert.match(s.now, /^shipping: CI \d+\/\d+/);
});

test('the attention queue keeps a red pipeline of a done session (it is not shipping)', () => {
  const ci = (iid: number): CiEntry => ({ view: { mrKey: CAISSE + '!' + iid, iid, url: 'u', label: '!' + iid, tone: 'bad', line: '✗ e2e', details: [], red: null, waitingMs: null, coverage: null }, mr: { iid, key: CAISSE + '!' + iid, projectPath: CAISSE, webUrl: 'u', train: null, pipeline: { status: 'failed', finishedAt: NOW, createdAt: null } } as unknown as CiEntry['mr'], root: null, logPath: null, snoozed: null });
  const red = redMr(236);
  const links = mrLinks([red], 'id-7');
  const r = row(sess(7, 'Red done', 'done'), { links, ci: ci(236), shipping: shippingOf({ state: 'done', workers: 0, backgroundTasks: 0, links, fleet: indexFleet([red]), merged: new Map(), master: () => null, now: NOW }) });
  assert.equal(r.shipping, null);
  assert.equal(rowState(r), 'done');
  assert.deepEqual(attentionQueue([r], {}, []).map((e) => e.kind + ':' + e.id), ['red-mr:id-7']);
});

// ---------- settings ----------

test('dashboard.shippingState: on by default, in the settings screen, off by config', () => {
  assert.equal(DASH_DEFAULTS.shippingState, true);
  assert.equal(dashSettings(undefined).shippingState, true);
  assert.equal(dashSettings({ dashboard: { shippingState: false } } as never).shippingState, false);
  assert.equal(dashSettings({ dashboard: { shippingState: 'no' } } as never).shippingState, true, 'a wrong type is unset');
  const d = SETTINGS.find((x) => x.id === 'dashboard.shippingState')!;
  assert.equal(d.kind, 'bool');
  assert.equal(d.def, true);
});

// ---------- the record ----------

const S = (stage: Shipping['stage'], extra: Partial<Shipping> = {}): Shipping => ({ stage, key: 'k', iid: 235, label: '⇡ ' + stage + ' 3/9', short: '⇡ ' + stage, detail: 'd', bg: false, ...extra });

test('record: only a change is written; a stage change counts, job progress and the watcher flag do not', () => {
  const none = new Map<string, ShipRecord>();
  let w = shipChanges(none, new Map([['a', S('ci')], ['b', null]]), 1000);
  assert.deepEqual(w, [{ kind: 'ship', session: 'a', state: 'shipping', label: '⇡ ci', at: 1000, stage: 'ci', iid: 235 }], 'the record keeps the label without the job progress; a never-recorded session that is not shipping writes nothing');
  const last = lastShips(w);
  assert.deepEqual(shipChanges(last, new Map([['a', S('ci', { label: '⇡ ci 9/12', bg: true })]]), 2000), [], 'same stage: nothing');
  w = shipChanges(last, new Map([['a', S('review')]]), 3000);
  assert.deepEqual(w.map((r) => r.state + ':' + r.stage), ['shipping:review']);
  const off = shipChanges(lastShips([...lastShips(w).values()]), new Map([['a', null]]), 4000);
  assert.deepEqual(off, [{ kind: 'ship', session: 'a', state: 'off', label: '', at: 4000 }]);
  assert.deepEqual(shipChanges(lastShips(off), new Map([['a', null]]), 5000), [], 'off stays off');
  // a session that left the list while shipping is closed
  assert.deepEqual(shipChanges(last, new Map(), 6000).map((r) => r.session + ':' + r.state), ['a:off']);
});

test('record: recordShipping appends to ships.jsonl, not events.jsonl, and a second identical call writes nothing', () => {
  const m = new Map<string, Shipping | null>([['s1', S('ci')]]);
  assert.equal(recordShipping(m, 1000).length, 1);
  assert.equal(recordShipping(m, 2000).length, 0);
  const file = join(dir, 'ships.jsonl');
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
  assert.equal(existsSync(join(dir, 'events.jsonl')), false, 'events.jsonl stays hook-only');
  assert.equal(recordShipping(new Map([['s1', null]]), 3000).length, 1);
  assert.deepEqual(readShips().map((r) => r.state), ['shipping', 'off']);
  // garbage lines are skipped
  const rs = readShips(file);
  assert.equal(rs.length, 2);
});

test('record: stretches end at the next record, at a new turn of the session, or at now', () => {
  const recs: ShipRecord[] = [
    { kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI', at: at(9), stage: 'ci' },
    { kind: 'ship', session: 's1', state: 'shipping', label: '⇡ review', at: at(10), stage: 'review' },
    { kind: 'ship', session: 's1', state: 'off', label: '', at: at(11) },
    { kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI', at: at(13), stage: 'ci' },
    { kind: 'ship', session: 's2', state: 'shipping', label: '⇡ CI', at: at(9), stage: 'ci' },
  ];
  const ev = [{ t: at(13, 30), state: 'working' }, { t: at(14), state: 'done' }];
  const spans = shipSpans(recs, ev, 's1', NOW);
  assert.deepEqual(spans.map((s) => [s.from, s.to, s.stage]), [[at(9), at(10), 'ci'], [at(10), at(11), 'review'], [at(13), at(13, 30), 'ci']]);
  assert.deepEqual(shipSpans(recs, [], 's2', NOW).map((s) => [s.from, s.to]), [[at(9), NOW]], 'still shipping: to now');
});

// ---------- the Day timeline ----------

test('the timeline draws ▞ over the done and idle parts only, with its own legend entry', () => {
  const events = [
    { t: at(9), session: 's1', state: 'working' }, { t: at(10), session: 's1', state: 'done' }, { t: at(12), session: 's1', state: 'working' }, { t: at(12, 30), session: 's1', state: 'done' },
  ];
  const win = { start: at(9), end: at(13) };
  const spans = [{ from: at(10), to: at(13), stage: 'ci', label: '⇡ CI' }];
  const cells = laneCells(events, 's1', win, 8, at(13), spans);
  // 8 cells of 30 minutes: working 09-10 and 12-12:30 stays ▓ even inside the span, the done stretches 10-12 and 12:30-13 are ▞
  assert.equal(cells.map((c) => c.g).join(''), '▓▓▞▞▞▞▓▞');
  assert.equal(laneCells(events, 's1', win, 8, at(13)).map((c) => c.g).join(''), '▓▓░░░░▓░', 'without the span: done ░');
  assert.equal(cells.find((c) => c.g === '▞')!.code, '36');
  const d: TimelineData = { lanes: [{ id: 's1', label: 'Tests Refactor' }], events, mrs: [], master: [], dayStart: DAY, ships: [{ kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI', at: at(10), stage: 'ci' }] };
  const lines = timelineLines(d, { w: 140, h: 20, now: at(13), zoom: 'day', c: plain });
  const text = lines.join('\n');
  assert.match(text, /▞ shipping \(MR in CI\/review\/train\)/);
  assert.match(lines.find((l) => l.includes('Tests Refactor'))!, /▞/);
  assert.ok(!/▞/.test(timelineLines({ ...d, ships: undefined }, { w: 140, h: 20, now: at(13), zoom: 'day', c: plain }).join('\n')), 'no records, no ▞, no legend entry');
  assert.match(timelineLines(d, { w: 140, h: 20, now: at(13), zoom: 'day', c: plain, ascii: true }).find((l) => l.includes('Tests Refactor'))!, /\//, 'ascii fallback');
});

test('timelineData keeps the records of the lanes only', () => {
  const recs: ShipRecord[] = [
    { kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI', at: at(10), stage: 'ci' },
    { kind: 'ship', session: 'gone', state: 'shipping', label: '⇡ CI', at: at(10), stage: 'ci' },
  ];
  const d = timelineData({ events: [{ t: at(9), session: 's1', event: 'Stop', state: 'done' }], now: at(13), sessions: [{ id: 's1', number: 1, title: 'x', name: 'x' }], links: foldLinks([]), fleet: [], merged: {}, master: {}, ships: recs });
  assert.deepEqual(d.ships?.map((r) => r.session), ['s1']);
});

// ---------- the recap ----------

const recapInput = (o: Partial<RecapInput> = {}): RecapInput => ({
  dayStart: DAY, until: NOW, events: [{ t: at(9), session: 's1', state: 'working', cwd: '/r' }, { t: at(10), session: 's1', state: 'done', cwd: '/r' }],
  titleOf: (id) => (id === 's1' ? 'Tests Refactor' : null), links: foldLinks([]), fleet: [], merged: {}, fleetEvents: [], reviewsForMe: [], resume: [], live: [], cost: { totalUsd: null, bySession: {} }, ...o,
});

test('the recap: WAITING TO SHIP says "!235 CI · Tests Refactor", in the boxes, the lines and the markdown', () => {
  const ships: ShipRecord[] = [{ kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI · bg watcher', at: at(10, 5), stage: 'ci', iid: 235 }];
  const r = buildRecap(recapInput({ ships }));
  assert.deepEqual(r.waitingToShip.map((x) => x.ref + '|' + x.label + '|' + x.title), ['!235|CI|Tests Refactor'], 'the watcher flag is the dashboard\'s detail, not the recap\'s');
  for (const w of [80, 130, 170]) assert.match(recapBoxes(r, w, plain).join('\n'), /WAITING TO SHIP \(1\)[\s\S]*⇡ !235 CI · Tests Refactor/, 'width ' + w);
  assert.match(recapLines(r, 120, plain, NOW).join('\n'), /WAITING TO SHIP \(1\)[\s\S]*!235 CI/);
  assert.match(recapMarkdown(r, NOW), /\*\*Waiting to ship\*\*\n- !235 CI · Tests Refactor/);
  // nothing waits: no box, no line
  const none = buildRecap(recapInput());
  assert.deepEqual(none.waitingToShip, []);
  assert.ok(!recapBoxes(none, 170, plain).join('\n').includes('WAITING TO SHIP'));
  // closed by an off record, or by a new turn of the session, or recorded after the window
  assert.equal(buildRecap(recapInput({ ships: [...ships, { kind: 'ship', session: 's1', state: 'off', label: '', at: at(11) }] })).waitingToShip.length, 0);
  assert.equal(buildRecap(recapInput({ ships, events: [...recapInput().events, { t: at(12), session: 's1', state: 'working', cwd: '/r' }] })).waitingToShip.length, 0);
  assert.equal(buildRecap(recapInput({ ships, until: at(10) })).waitingToShip.length, 0, 'a past day sees what was recorded by its end only');
});

// ---------- Insights swimlanes ----------

test('the swimlane has a shipping lane from the records', () => {
  const list = [{ t: at(9), session: 's1', event: 'UserPromptSubmit', state: 'working' }, { t: at(10), session: 's1', event: 'Stop', state: 'done' }];
  const recs: ShipRecord[] = [{ kind: 'ship', session: 's1', state: 'shipping', label: '⇡ CI', at: at(10, 10), stage: 'ci' }, { kind: 'ship', session: 's1', state: 'off', label: '', at: at(11) }];
  const l = sessionLanes(list, null, at(12), true, recs);
  assert.deepEqual(l.shipping, [[at(10, 10), at(11)]]);
  assert.deepEqual(sessionLanes(list, null, at(12), true).shipping, []);
});

// ---------- the dashboard collector (the whole path, caches on disk) ----------

function world(opts: { mr?: Mr; hookState?: 'done' | 'idle' | 'working'; bg?: number } = {}) {
  const mr = opts.mr ?? runningMr(235);
  writeFleetCache({ fetchedAt: NOW, status: 'ok', attemptedAt: NOW, nextAt: NOW + 60_000, holdUntil: null, consecutiveErrors: 0, fleet: { username: 'me', fetchedAt: NOW, mrs: [mr] } });
  appendLinks([{ session: 's1', project: CAISSE, iid: mr.iid, source: 'created', at: NOW - 3600_000 }]);
  const rec = foldHook([['SessionStart'], ['UserPromptSubmit'], ...(opts.hookState === 'working' ? [] : [['Stop', { background_tasks: Array.from({ length: opts.bg ?? 0 }, (_, i) => ({ id: 't' + i, type: 'bash', status: 'running' })) }] as [string, Record<string, unknown>]])]);
  writeJsonAtomic(join(sessionsDir(), 's1.json'), rec);
  return { mr, rec };
}

test('Collector.enrich derives the row state and records it; --once (recordsShips false) records nothing; the setting off removes both', () => {
  world();
  const col = new Collector();
  col.cfg = loadConfig();
  col.sessions = [sess(1, 'Tests Refactor', 'done', { id: 's1' })];
  col.rowLinks = new Map([['s1', rowLinks([link(235)], [runningMr(235)], {})]]);
  col.recordsShips = false;
  col.enrich(NOW);
  assert.equal(col.rows[0].shipping?.stage, 'ci');
  assert.equal(existsSync(join(dir, 'ships.jsonl')), false, '--once never writes');
  col.recordsShips = true;
  col.enrich(NOW);
  assert.deepEqual(readShips().map((r) => r.state + ':' + r.stage), ['shipping:ci']);
  col.enrich(NOW + 1000);
  assert.equal(readShips().length, 1, 'only a change');
  // the MR went green: a new stage; then the session works again: off
  writeFleetCache({ fetchedAt: NOW, status: 'ok', attemptedAt: NOW, nextAt: NOW, holdUntil: null, consecutiveErrors: 0, fleet: { username: 'me', fetchedAt: NOW, mrs: [greenMr(235)] } });
  col.rowLinks = new Map([['s1', rowLinks([link(235)], [greenMr(235)], {})]]);
  col.enrich(NOW + 2000);
  // off by setting: neither the state nor a record (the session still shipping on disk is not closed by a switched-off dashboard)
  const off = new Collector();
  off.cfg = { ...loadConfig(), dashboard: { shippingState: false } } as never;
  off.sessions = [sess(1, 'Tests Refactor', 'done', { id: 's1' })];
  off.rowLinks = new Map([['s1', rowLinks([link(235)], [greenMr(235)], {})]]);
  off.enrich(NOW + 2500);
  assert.equal(off.rows[0].shipping, undefined);
  assert.equal(readShips().length, 2);
  col.sessions = [sess(1, 'Tests Refactor', 'working', { id: 's1' })];
  col.enrich(NOW + 3000);
  assert.deepEqual(readShips().map((r) => r.state + ':' + (r.stage ?? '')), ['shipping:ci', 'shipping:review', 'off:']);
});

test('the Day tab reads: the timeline and the recap take the records of ships.jsonl', async () => {
  const { readTimeline } = await import('../src/dash/timeline-read.ts');
  const { readRecap } = await import('../src/dash/recap-read.ts');
  const { CostIndex } = await import('../src/cost/index.ts');
  const { appendEvent } = await import('../src/state/store.ts');
  appendEvent({ t: at(9), session: 's1', event: 'UserPromptSubmit', state: 'working', cwd: '/r/x' });
  appendEvent({ t: at(10), session: 's1', event: 'Stop', state: 'done', cwd: '/r/x' });
  recordShipping(new Map([['s1', S('ci', { short: '⇡ CI' })]]), at(10, 5));
  const tl = readTimeline({ now: NOW, seq: 1, sessions: [{ id: 's1', number: 1, title: 'Tests Refactor', name: 'Tests Refactor' }], links: foldLinks([]) });
  assert.deepEqual(tl.ships?.map((r) => r.session + ':' + r.state), ['s1:shipping']);
  const rc = readRecap({ now: NOW, cfg: loadConfig(), sessions: [{ id: 's1', title: 'Tests Refactor', state: 'done' }], links: foldLinks([]), resume: [], idx: new CostIndex() });
  assert.deepEqual(rc.waitingToShip.map((x) => x.ref + ' ' + x.label + ' · ' + x.title), ['!235 CI · Tests Refactor']);
});

test('Collector.enrich: a done session with a background watcher shows as working (effectiveState) yet is shipping; a red MR is not', () => {
  world({ bg: 1 });
  const col = new Collector();
  col.cfg = loadConfig();
  col.recordsShips = false;
  const s = sess(1, 'Tests Refactor', 'working', { id: 's1', backgroundTasks: 1, reason: { kind: 'background', detail: '1 background' } });
  col.sessions = [s];
  col.rowLinks = new Map([['s1', rowLinks([link(235)], [runningMr(235)], {})]]);
  col.enrich(NOW);
  assert.match(col.rows[0].shipping!.label, /· bg watcher$/);
  assert.equal(rowState(col.rows[0]), 'shipping');
  writeFleetCache({ fetchedAt: NOW, status: 'ok', attemptedAt: NOW, nextAt: NOW, holdUntil: null, consecutiveErrors: 0, fleet: { username: 'me', fetchedAt: NOW, mrs: [redMr(235)] } });
  col.rowLinks = new Map([['s1', rowLinks([link(235)], [redMr(235)], {})]]);
  col.enrich(NOW);
  assert.equal(col.rows[0].shipping, null);
});

// ---------- the watcher ----------

test('collectShipping reads the hook records, the ledger and the fleet cache (the watcher\'s view)', () => {
  world({ bg: 1 });
  const m = collectShipping(NOW);
  assert.equal(m.get('s1')?.stage, 'ci');
  assert.equal(m.get('s1')?.bg, true);
  // no fleet read yet: nothing is derived (every MR would look gone)
  cleanup(dir);
  dir = tempDir('sb-ship-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
  writeJsonAtomic(join(sessionsDir(), 's1.json'), foldHook([['SessionStart'], ['UserPromptSubmit'], ['Stop']]));
  assert.equal(collectShipping(NOW).size, 0);
});

test('shippingTick records through injected deps; an empty read writes nothing; the setting off skips everything', () => {
  const calls: string[] = [];
  const cur = new Map<string, Shipping | null>([['s1', S('ci')]]);
  const deps = { collect: () => { calls.push('collect'); return cur; }, record: (c: ReadonlyMap<string, Shipping | null>) => { calls.push('record:' + c.size); return []; } };
  shippingTick(loadConfig(), NOW, deps);
  assert.deepEqual(calls, ['collect', 'record:1']);
  calls.length = 0;
  shippingTick(loadConfig(), NOW, { ...deps, collect: () => new Map() });
  assert.deepEqual(calls, [], 'an empty read closes nothing');
  shippingTick({ ...loadConfig(), dashboard: { shippingState: false } } as never, NOW, deps);
  assert.deepEqual(calls, []);
});

test('the watcher loop derives the shipping state beside the sweep and once more before it exits', async () => {
  let n = 0;
  const adapter = { listTabs: async () => [] } as never;
  await watchLoop({ adapter, backend: null, shipping: () => { n++; } }, { idleExit: false, intervalMs: 1, maxIterations: 3 });
  assert.ok(n >= 2, 'the first iteration (throttled afterwards) and the exit: ' + n);
  n = 0;
  await watchLoop({ adapter, backend: null, shipping: () => { n++; throw new Error('boom'); } }, { idleExit: true, intervalMs: 1, idleExitAfterMs: 0, maxIterations: 5 });
  assert.ok(n >= 1, 'a failing recorder never stops the watcher');
});
