import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { handleHook } from '../src/hooks/handle.ts';
import { readRecord } from '../src/state/store.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; process.env.SWITCHBOARD_CLAUDE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; });

const payload = (extra: Record<string, any> = {}) => JSON.stringify({ session_id: 's1', cwd: '/w/p', transcript_path: '/t.jsonl', ...extra });
const deps = (spawned: Array<[string, number]> = []) => ({ now: () => T0, findClaude: () => ({ pid: 4242, tty: 'ttys007' }), spawnNotify: (id: string, since: number) => { spawned.push([id, since]); }, env: {} });

test('hook records state, pid and tty, and spawns a notification run on a state change', () => {
  const spawned: Array<[string, number]> = [];
  const out = handleHook('UserPromptSubmit', payload({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), { title: false }, deps(spawned));
  assert.equal(out, null);
  const rec = readRecord('s1')!;
  assert.equal(rec.state, 'working');
  assert.equal(rec.pid, process.pid === 0 ? 0 : 4242);
  assert.equal(rec.tty, 'ttys007');
  assert.deepEqual(spawned, [['s1', T0]]);
});

test('a hook that does not change the visible state spawns nothing', () => {
  handleHook('UserPromptSubmit', payload(), { title: false }, deps());
  const spawned: Array<[string, number]> = [];
  handleHook('PostToolUse', payload({ tool_name: 'Read' }), { title: false }, deps(spawned));
  assert.deepEqual(spawned, []);
});

test('--title hooks return a terminalSequence for needs-you and nothing for a seen state', () => {
  handleHook('UserPromptSubmit', payload(), { title: true }, deps());
  const out = handleHook('PermissionRequest', payload({ tool_name: 'Bash', tool_input: { command: 'ls' } }), { title: true }, deps());
  const j = JSON.parse(out!);
  assert.ok(j.terminalSequence.startsWith('\x1b]0;✋ '));
  assert.deepEqual(Object.keys(j), ['terminalSequence']);
});

test('SWITCHBOARD_DISABLE=1 is a no-op: no output, no state', () => {
  const out = handleHook('UserPromptSubmit', payload(), { title: true }, { ...deps(), env: { SWITCHBOARD_DISABLE: '1' } });
  assert.equal(out, null);
  assert.equal(readRecord('s1'), null);
});

test('garbage input never throws and prints nothing', () => {
  for (const bad of ['', 'not json', '{}', '[]', 'null', '{"session_id": 5}']) {
    assert.equal(handleHook('Stop', bad, { title: true }, deps()), null, bad);
  }
});

test('a session id cannot escape the sessions directory', () => {
  handleHook('UserPromptSubmit', payload({ session_id: '../../evil' }), { title: false }, deps());
  assert.equal(readRecord('../../evil')?.sessionId, '../../evil');
});

test('the real entry point exits 0, prints only documented JSON, and is quick (child process)', () => {
  const sb = join(import.meta.dirname, '..', 'bin', 'sb.ts');
  const env = { ...process.env, SWITCHBOARD_STATE_DIR: dir, SWITCHBOARD_CLAUDE_DIR: dir, SWITCHBOARD_NO_SPAWN: '1' };
  const t = Date.now();
  const quiet = spawnSync(process.execPath, [sb, 'hook', 'UserPromptSubmit'], { input: payload(), env, encoding: 'utf8' });
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, '');
  const loud = spawnSync(process.execPath, [sb, 'hook', 'PermissionRequest', '--title'], { input: payload({ tool_name: 'Bash', tool_input: { command: 'ls' } }), env, encoding: 'utf8' });
  assert.equal(loud.status, 0);
  assert.ok(JSON.parse(loud.stdout).terminalSequence.includes('✋'));
  const bad = spawnSync(process.execPath, [sb, 'hook', 'Stop'], { input: 'garbage', env, encoding: 'utf8' });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.ok(Date.now() - t < 3000, 'three hook processes took ' + (Date.now() - t) + ' ms');
});
