import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { nextTarget, orderSessions, reconcile, titleGlyph, type ProcFile, type Snapshot, type TabInfo } from '../src/reconcile.ts';
import type { HookRecord } from '../src/state/model.ts';
import { ev, run, T0 } from './helpers.ts';

const NOW = T0 + 10 * 60_000;

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return { now: NOW, hooks: [], procs: [], agents: [], alivePids: new Set([100]), deadPids: new Set(), ttyByPid: new Map([[100, 'ttys002']]), transcriptMtimes: new Map(), tabs: [], ...over };
}
const proc = (over: Partial<ProcFile> = {}): ProcFile => ({ pid: 100, sessionId: 's1', cwd: '/work/proj', name: 'Feat - X', status: 'busy', statusUpdatedAt: T0, updatedAt: T0, ...over });
const tab = (over: Partial<TabInfo> = {}): TabInfo => ({ windowId: 1, tabIndex: 1, tty: 'ttys002', title: '◐ Feat - X', selected: true, windowFrontmost: false, appFrontmost: true, ...over });
const withPid = (r: HookRecord): HookRecord => ({ ...r, pid: 100, tty: 'ttys002' });
const one = (s: Snapshot) => reconcile(s, DEFAULT_CONFIG)[0];

test('hook-less session derives its state from the process file', () => {
  const s = one(snap({ procs: [proc({ status: 'busy' })] }));
  assert.equal(s.state, 'working');
  assert.equal(s.title, 'Feat - X');
  assert.equal(s.project, 'proj');
  assert.deepEqual(s.sources, { hook: false, proc: true, agent: false });
});

test('waiting + agents waitingFor gives the needs-you reason', () => {
  const s = one(snap({ procs: [proc({ status: 'waiting' })], agents: [{ sessionId: 's1', waitingFor: 'permission prompt' }] }));
  assert.equal(s.state, 'needs-you');
  assert.equal(s.reason?.kind, 'permission');
});

test('heal: Esc leaves the hook at "working"; the process file says idle afterwards', () => {
  const hook = withPid(run([['UserPromptSubmit']]));
  const s = one(snap({ hooks: [hook], procs: [proc({ status: 'idle', statusUpdatedAt: hook.since + 20_000 })] }));
  assert.equal(s.state, 'idle');
  assert.equal(s.healed, 'proc-idle');
  assert.equal(s.reason?.kind, 'interrupted');
});

test('no heal when the process is still busy', () => {
  const hook = withPid(run([['UserPromptSubmit']]));
  const s = one(snap({ hooks: [hook], procs: [proc({ status: 'busy', statusUpdatedAt: hook.since })] }));
  assert.equal(s.state, 'working');
  assert.equal(s.healed, null);
});

test('heal: no process file, tab shows the idle glyph, hook quiet for longer than the grace', () => {
  const hook = withPid(run([['UserPromptSubmit']]));
  const s = one(snap({ hooks: [hook], tabs: [tab({ title: '✳ Feat - X' })] }));
  assert.equal(s.state, 'idle');
  assert.equal(s.healed, 'tab-idle');
});

test('tab idle glyph is ignored inside the grace period', () => {
  const hook = withPid(run([['UserPromptSubmit', {}, NOW - 2000]]));
  const s = one(snap({ hooks: [hook], tabs: [tab({ title: '✳ Feat - X' })] }));
  assert.equal(s.state, 'working');
});

test('heal: needs-you resolved without PostToolUse (process went busy again)', () => {
  const hook = withPid(run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }]]));
  const s = one(snap({ hooks: [hook], procs: [proc({ status: 'busy', statusUpdatedAt: hook.since + 30_000 })] }));
  assert.equal(s.state, 'working');
  assert.equal(s.healed, 'proc-busy');
});

test('heal: hook says done but the process is busy again (missed UserPromptSubmit)', () => {
  const hook = withPid(run([['UserPromptSubmit'], ['Stop', {}]]));
  const s = one(snap({ hooks: [hook], procs: [proc({ status: 'busy', statusUpdatedAt: hook.since + 60_000 })] }));
  assert.equal(s.state, 'working');
  assert.equal(s.unseen, false);
});

test('heal: a dead pid ends the session even without SessionEnd', () => {
  const hook = withPid(run([['UserPromptSubmit']]));
  const s = one(snap({ hooks: [hook], alivePids: new Set(), deadPids: new Set([100]) }));
  assert.equal(s.state, 'ended');
  assert.equal(s.reason?.kind, 'process-gone');
});

test('stuck: working with nothing running and no activity past the threshold', () => {
  const hook = withPid(run([['UserPromptSubmit', {}, T0]]));
  const s = one(snap({ now: T0 + 50 * 60_000, hooks: [hook], procs: [proc({ status: 'busy', statusUpdatedAt: T0, updatedAt: T0 })] }));
  assert.equal(s.state, 'stuck');
  assert.equal(s.stuck, true);
  assert.match(s.reason!.detail, /50 min/);
});

test('stuck threshold is configurable and workers or fresh transcript writes prevent it', () => {
  const hook = withPid(run([['UserPromptSubmit', {}, T0]]));
  const base = { now: T0 + 50 * 60_000, hooks: [hook], procs: [proc({ statusUpdatedAt: T0, updatedAt: T0 })] };
  assert.equal(reconcile(snap(base), { ...DEFAULT_CONFIG, stuckMinutes: 90 })[0].state, 'working');
  const live = withPid(run([['UserPromptSubmit', {}, T0], ['SubagentStart', { agent_id: 'a' }, T0 + 1000]]));
  assert.equal(one(snap({ ...base, hooks: [live] })).state, 'working');
  assert.equal(one(snap({ ...base, transcriptMtimes: new Map([['s1', base.now - 1000]]) })).state, 'working');
});

test('ageing grows with time in needs-you; working never ages', () => {
  const hook = withPid(run([['UserPromptSubmit', {}, T0], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }, T0 + 1000]]));
  assert.equal(one(snap({ now: T0 + 2 * 60_000, hooks: [hook] })).ageing, 'fresh');
  assert.equal(one(snap({ now: T0 + 10 * 60_000, hooks: [hook] })).ageing, 'aging');
  assert.equal(one(snap({ now: T0 + 60 * 60_000, hooks: [hook] })).ageing, 'stale');
  const w = withPid(run([['UserPromptSubmit', {}, T0]]));
  assert.equal(one(snap({ now: T0 + 60_000, hooks: [w], procs: [proc({ statusUpdatedAt: T0 + 59_000, updatedAt: T0 + 59_000 })] })).ageing, 'fresh');
});

test('workers, last message and unseen come through; a frontmost tab counts as seen', () => {
  const hook = withPid(run([['UserPromptSubmit'], ['Stop', { last_assistant_message: 'M1-B built', background_tasks: [] }]]));
  const s = one(snap({ hooks: [hook] }));
  assert.equal(s.state, 'done');
  assert.equal(s.unseen, true);
  assert.equal(s.lastMessage, 'M1-B built');
  const front = one(snap({ hooks: [hook], tabs: [tab({ windowFrontmost: true })] }));
  assert.equal(front.unseen, false);
  assert.equal(front.tab?.frontmost, true);
});

test('done with a worker still alive shows as working with workers counted', () => {
  const hook = withPid(run([['UserPromptSubmit'], ['Stop', {}], ['SubagentStart', { agent_id: 'a' }]]));
  const s = one(snap({ hooks: [hook] }));
  assert.equal(s.state, 'working');
  assert.equal(s.workers, 1);
});

test('tab is matched by tty', () => {
  const hook = withPid(run([['UserPromptSubmit']]));
  assert.equal(one(snap({ hooks: [hook], tabs: [tab({ tty: 'ttys009' })] })).tab, null);
  assert.equal(one(snap({ hooks: [hook], tabs: [tab()] })).tab?.windowId, 1);
});

test('titleGlyph reads Claude glyphs and ignores ours', () => {
  assert.equal(titleGlyph('◐ x'), 'working');
  assert.equal(titleGlyph('◑ x'), 'working');
  assert.equal(titleGlyph('✳ x'), 'idle');
  assert.equal(titleGlyph('✋ x'), null);
  assert.equal(titleGlyph(null), null);
});

test('ordering: needs-you oldest first, then working, unseen done, seen done, idle; numbers are 1-based', () => {
  const mk = (id: string, state: string, since: number, unseen = false): any => ({ id, state, since, unseen, tab: null, number: 0 });
  const out = orderSessions([mk('a', 'done', 5, false), mk('b', 'working', 1), mk('c', 'needs-you', 9), mk('d', 'needs-you', 3), mk('e', 'done', 7, true), mk('f', 'idle', 0)]);
  assert.deepEqual(out.map((s) => s.id), ['d', 'c', 'b', 'e', 'a', 'f']);
  assert.deepEqual(out.map((s) => s.number), [1, 2, 3, 4, 5, 6]);
});

test('nextTarget: oldest needs-you first, then unseen done; skips the tab already in front and ended', () => {
  const mk = (id: string, state: string, since: number, unseen = false, front = false): any => ({ id, state, since, unseen, tab: front ? { frontmost: true } : null });
  assert.equal(nextTarget([mk('a', 'done', 1, true), mk('b', 'needs-you', 9), mk('c', 'needs-you', 4)])!.id, 'c');
  assert.equal(nextTarget([mk('a', 'done', 5, true), mk('b', 'done', 2, true), mk('w', 'working', 1)])!.id, 'b');
  assert.equal(nextTarget([mk('c', 'needs-you', 4, false, true), mk('a', 'done', 1, true)])!.id, 'a');
  assert.equal(nextTarget([mk('x', 'ended', 1), mk('w', 'working', 1)]), null);
  void ev;
});
