import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, isSubagentCwd } from '../src/state/machine.ts';

const ev = (name: string, payload: Record<string, unknown>, now = 1000) => ({ name, payload: { session_id: 's1', ...payload }, now }) as any;

test('a sub-agent event never moves the session cwd (observed: an isolated worker made the parent session show in .claude/worktrees/agent-…)', () => {
  let r = applyEvent(null, ev('SessionStart', { cwd: '/repo', source: 'startup' }));
  assert.equal(r.cwd, '/repo');
  r = applyEvent(r, ev('PostToolUse', { cwd: '/repo/.claude/worktrees/agent-a2d98792842120751', tool_name: 'Bash' }, 2000));
  assert.equal(r.cwd, '/repo', 'worker worktree path');
  r = applyEvent(r, ev('PostToolUse', { cwd: '/elsewhere', agent_id: 'abc', tool_name: 'Bash' }, 3000));
  assert.equal(r.cwd, '/repo', 'payload names a sub-agent');
  r = applyEvent(r, ev('UserPromptSubmit', { cwd: '/repo/.claude/worktrees/release-notes', prompt: 'go' }, 4000));
  assert.equal(r.cwd, '/repo/.claude/worktrees/release-notes', 'the session itself entering a worktree still moves it');
  assert.equal(isSubagentCwd({ cwd: '/x/.claude/worktrees/agent-deadbeef/src' }), true);
  assert.equal(isSubagentCwd({ cwd: '/x/.claude/worktrees/agent-notes' }), false, 'a named worktree that merely starts with agent-');
});
