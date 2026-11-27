import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.ts';
import { decide, type DecideInput } from '../src/notify/decide.ts';
import { runNotify } from '../src/notify/run.ts';
import { sweepSeen } from '../src/notify/watch.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import { shq, TerminalNotifierBackend } from '../src/notify/backend.ts';
import { glyphFor, hasDoneMarker, stripOurGlyph, titleSequence } from '../src/title.ts';
import { readShown, writeRuntime, readRecent } from '../src/state/runtime.ts';
import { readRecord, writeRecord } from '../src/state/store.ts';
import { markSeen } from '../src/state/machine.ts';
import type { TabInfo } from '../src/reconcile.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; process.env.SWITCHBOARD_CLAUDE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; });

const base: DecideInput = { state: 'needs-you', reason: { kind: 'permission', detail: 'pnpm db-reset' }, unseen: false, since: 5, title: 'Reprise occasion', lastMessage: null, tabFrontmost: false, quiet: false, cfg: DEFAULT_CONFIG, shown: null };

test('needs-you posts with a sound and the reason in the body', () => {
  const d = decide(base);
  assert.equal(d.action, 'post');
  if (d.action !== 'post') return;
  assert.equal(d.kind, 'needs-you');
  assert.match(d.title, /Reprise occasion needs you/);
  assert.match(d.message, /permission: pnpm db-reset/);
  assert.equal(d.sound, 'Sosumi');
});

test('done and failed use distinct sounds; seen done stays silent', () => {
  const done = decide({ ...base, state: 'done', reason: null, unseen: true, lastMessage: 'M1-B built\nmore' });
  const failed = decide({ ...base, state: 'failed', reason: { kind: 'error', detail: 'rate_limit' }, unseen: true });
  assert.ok(done.action === 'post' && failed.action === 'post');
  if (done.action === 'post' && failed.action === 'post') {
    assert.equal(done.message, 'M1-B built');
    assert.notEqual(done.sound, failed.sound);
    assert.notEqual(done.sound, 'Sosumi');
  }
  assert.equal(decide({ ...base, state: 'done', unseen: false }).action, 'none');
});

test('suppressed when the session tab is frontmost, and an existing alert is removed', () => {
  assert.equal(decide({ ...base, tabFrontmost: true }).action, 'none');
  const shown = { kind: 'needs-you' as const, since: 5, backend: 'x', postedAt: 1 };
  assert.equal(decide({ ...base, tabFrontmost: true, shown }).action, 'remove');
});

test('when the state stops applying the alert is removed (cleared on update)', () => {
  const shown = { kind: 'needs-you' as const, since: 5, backend: 'x', postedAt: 1 };
  assert.equal(decide({ ...base, state: 'working', reason: null, shown }).action, 'remove');
  assert.equal(decide({ ...base, state: 'working', reason: null }).action, 'none');
});

test('an identical alert is not re-posted; a changed one replaces it', () => {
  const shown = { kind: 'needs-you' as const, since: 5, backend: 'x', postedAt: 1 };
  assert.equal(decide({ ...base, shown }).action, 'none');
  assert.equal(decide({ ...base, since: 9, shown }).action, 'post');
  assert.equal(decide({ ...base, state: 'done', unseen: true, since: 9, shown }).action, 'post');
});

test('quiet mode lets only needs-you through', () => {
  assert.equal(decide({ ...base, quiet: true }).action, 'post');
  assert.equal(decide({ ...base, state: 'done', unseen: true, quiet: true }).action, 'none');
  assert.equal(decide({ ...base, state: 'failed', unseen: true, quiet: true }).action, 'none');
  const loud = resolveConfig({ quietAllows: ['needs-you', 'failed'] });
  assert.equal(decide({ ...base, state: 'failed', unseen: true, quiet: true, cfg: loud }).action, 'post');
});

test('persistent needs-you is a config option', () => {
  const d = decide({ ...base, cfg: resolveConfig({ notifications: { persistentNeedsYou: true } }) });
  assert.ok(d.action === 'post' && d.persistent);
  assert.ok(decide(base).action === 'post' && !(decide(base) as any).persistent);
});

test('disabled notifications post nothing', () => {
  assert.equal(decide({ ...base, cfg: resolveConfig({ notifications: { enabled: false } }) }).action, 'none');
});

test('config merge keeps defaults for keys the user did not set', () => {
  const c = resolveConfig({ stuckMinutes: 10, notifications: { sounds: { done: 'Hero' } } });
  assert.equal(c.stuckMinutes, 10);
  assert.equal(c.notifications.sounds.done, 'Hero');
  assert.equal(c.notifications.sounds.failed, 'Basso');
  assert.equal(c.ageing.agingMinutes, 5);
});

test('title markers: ✋ needs you, ◐ working, • done unseen, ✗ failed unseen, plain when seen or idle', () => {
  assert.equal(glyphFor('needs-you', false), '✋');
  assert.equal(glyphFor('working', false), '◐');
  assert.equal(glyphFor('done', true), '•');
  assert.equal(glyphFor('failed', true), '✗');
  assert.equal(glyphFor('failed', false), null);
  assert.equal(glyphFor('done', false), null);
  assert.equal(glyphFor('idle', false), null);
  assert.equal(stripOurGlyph('• 👷 Feat X'), '👷 Feat X');
  assert.equal(stripOurGlyph('✅ Feat X'), 'Feat X', 'the pre-phase glyphs are still recognised');
  assert.equal(stripOurGlyph('◐ 👷 Feat X'), '👷 Feat X', 'our ◐ is the one in front of a phase emoji');
  assert.equal(stripOurGlyph('◐ Feat X'), '◐ Feat X', "Claude's own working glyph is not ours");
  assert.equal(hasDoneMarker('• 🔍 x'), true);
  assert.equal(hasDoneMarker('✅ x'), true);
  assert.equal(hasDoneMarker('◐ x'), false);
});

test('titleSequence is a single OSC 0 + BEL and carries no control characters from the name', () => {
  const rec = run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }]]);
  const seq = titleSequence(rec, 'Feat\x1b[31m X')!;
  assert.ok(seq.startsWith('\x1b]0;✋ '));
  assert.ok(seq.endsWith('\x07'));
  assert.equal(seq.slice(1).includes('\x1b'), false);
  assert.equal(titleSequence(markSeen(run([['UserPromptSubmit'], ['Stop', {}]]), T0 + 99_000), 'x'), null);
  assert.ok(titleSequence(run([['UserPromptSubmit'], ['Stop', {}]]), 'x')!.includes('• x'));
});

test('terminal-notifier backend: group, execute-click and remove arguments', async () => {
  const calls: string[][] = [];
  // run must return 0: any other exit falls back to the REAL osascript backend and posts a visible notification
  const b = new TerminalNotifierBackend('/bin/tn', (_bin, args) => { calls.push(args); return 0; }, { name: 'osascript', async post() { throw new Error('fallback must not run'); }, async remove() {} });
  await b.post({ group: 'sess-1', title: 'T', message: 'M', persistent: false });
  await b.remove('sess-1');
  assert.deepEqual(calls[0].slice(0, 6), ['-title', 'T', '-message', 'M', '-group', 'sess-1']);
  assert.equal(calls[0][6], '-execute');
  assert.match(calls[0][7], /'focus' 'sess-1'$/);
  assert.deepEqual(calls[1], ['-remove', 'sess-1']);
  assert.equal(shq("it's"), "'it'\\''s'");
});

test('terminal-notifier exit 3 (notifications off) falls back instead of dropping the alert', async () => {
  const fb: PostArgs[] = [];
  const b = new TerminalNotifierBackend('/bin/tn', () => 3, { name: 'osascript', async post(a) { fb.push(a); return {}; }, async remove() {} });
  await b.post({ group: 'g', title: 'T', message: 'M', persistent: false });
  assert.equal(fb.length, 1);
  const ok = new TerminalNotifierBackend('/bin/tn', () => 0, { name: 'osascript', async post(a) { fb.push(a); return {}; }, async remove() {} });
  await ok.post({ group: 'g', title: 'T', message: 'M', persistent: false });
  assert.equal(fb.length, 1);
});

/* ---------- runNotify / sweepSeen with fakes ---------- */

class FakeBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  posts: PostArgs[] = [];
  removes: string[] = [];
  async post(a: PostArgs) { this.posts.push(a); return {}; }
  async remove(g: string) { this.removes.push(g); }
}
function adapter(tabs: TabInfo[]): TerminalAdapter & { titles: string[][]; focused: string[] } {
  return {
    name: 'fake', titles: [], focused: [],
    async listTabs() { return tabs; },
    async focusTab(t: string) { this.focused.push(t); return true; },
    async setTitle(t: string, title: string) { this.titles.push([t, title]); return true; },
    async frontmostTty() { return null; },
  };
}
const tabOf = (over: Partial<TabInfo> = {}): TabInfo => ({ windowId: 1, tabIndex: 1, tty: 'ttys002', title: '✳ x', selected: true, windowFrontmost: false, appFrontmost: true, ...over });
const seed = (events: Parameters<typeof run>[0]) => { const r = { ...run(events), pid: 1, tty: 'ttys002' }; writeRecord(r); return r; };
const deps = (b: FakeBackend, a: TerminalAdapter, sounds: Array<string | null> = []) => ({ adapter: a, backend: b, cfg: resolveConfig({ notifications: { settleSeconds: 0 } }), sleep: async () => {}, sound: (n: string | null) => { sounds.push(n); } });

test('runNotify posts once for needs-you, replaces on change, and clears when the session resumes', async () => {
  const b = new FakeBackend(); const a = adapter([tabOf()]); const sounds: Array<string | null> = [];
  const r = seed([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm x' } }]]);
  await runNotify('s1', r.since, deps(b, a, sounds));
  assert.equal(b.posts.length, 1);
  assert.equal(b.posts[0].group, 's1');
  assert.equal(sounds.length, 1);
  assert.equal(readShown().s1.kind, 'needs-you');
  await runNotify('s1', r.since, deps(b, a, sounds));
  assert.equal(b.posts.length, 1, 'same state is not re-posted');
  const resumed = { ...run([['UserPromptSubmit']]), pid: 1, tty: 'ttys002' };
  writeRecord(resumed);
  await runNotify('s1', resumed.since, deps(b, a, sounds));
  assert.deepEqual(b.removes, ['s1']);
  assert.deepEqual(readShown(), {});
});

test('runNotify stays silent when the session tab is frontmost', async () => {
  const b = new FakeBackend(); const a = adapter([tabOf({ windowFrontmost: true })]);
  const r = seed([['UserPromptSubmit'], ['Stop', { last_assistant_message: 'done!' }]]);
  await runNotify('s1', r.since, deps(b, a));
  assert.equal(b.posts.length, 0);
});

test('runNotify honours quiet mode and skips a run superseded by a newer transition', async () => {
  const b = new FakeBackend(); const a = adapter([tabOf()]);
  const r = seed([['UserPromptSubmit'], ['Stop', {}]]);
  writeRuntime({ quiet: true });
  await runNotify('s1', r.since, deps(b, a));
  assert.equal(b.posts.length, 0);
  writeRuntime({ quiet: false });
  await runNotify('s1', r.since - 1, deps(b, a));
  assert.equal(b.posts.length, 0, 'expectedSince no longer matches');
  await runNotify('s1', r.since, deps(b, a));
  assert.equal(b.posts.length, 1);
});

test('runNotify does not alert for done while background work runs', async () => {
  const b = new FakeBackend(); const a = adapter([tabOf()]);
  const r = seed([['UserPromptSubmit'], ['Stop', { background_tasks: [{ type: 'shell', status: 'running' }] }]]);
  await runNotify('s1', r.since, deps(b, a));
  assert.equal(b.posts.length, 0);
});

test('sweepSeen: frontmost tab marks the session seen, removes its alert, drops our glyph, records recent', async () => {
  const b = new FakeBackend(); const a = adapter([tabOf({ windowFrontmost: true, title: '✅ Feat X' })]);
  const r = seed([['UserPromptSubmit'], ['Stop', {}]]);
  await runNotify('s1', r.since, deps(b, adapter([tabOf()])));
  assert.equal(b.posts.length, 1);
  const handled = await sweepSeen({ adapter: a, backend: b });
  assert.deepEqual(handled, ['s1']);
  assert.ok(readRecord('s1')!.seenAt! > 0);
  assert.deepEqual(b.removes, ['s1']);
  assert.deepEqual(a.titles, [['ttys002', '✳ Feat X']]);
  assert.equal(readRecent()[0].id, 's1');
  assert.deepEqual(await sweepSeen({ adapter: adapter([tabOf({ windowFrontmost: true, title: '✳ Feat X' })]), backend: b }), []);
});

test('sweepSeen does nothing when Terminal is not the frontmost app', async () => {
  const b = new FakeBackend();
  seed([['UserPromptSubmit'], ['Stop', {}]]);
  assert.deepEqual(await sweepSeen({ adapter: adapter([tabOf({ windowFrontmost: true, appFrontmost: false })]), backend: b }), []);
});

test('playSound never spawns afplay under the test runner', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync: has, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { playSound } = await import('../src/notify/sound.ts');
  const bin = mkdtempSync(join(tmpdir(), 'sb-sound-'));
  const fake = join(bin, 'afplay');
  writeFileSync(fake, '#!/bin/sh\n/usr/bin/touch "$0.ran"\n');
  chmodSync(fake, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = bin; // the real afplay can never be found
  try {
    playSound('Glass');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(has(fake + '.ran'), false);
  } finally {
    process.env.PATH = oldPath;
    rmSync(bin, { recursive: true, force: true });
  }
});
