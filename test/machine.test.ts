import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, countBackgroundTasks, effectiveState, isUnseen, markSeen } from '../src/state/machine.ts';
import { ev, run, T0 } from './helpers.ts';

test('SessionStart creates an idle record', () => {
  const r = run([['SessionStart', { source: 'startup' }]]);
  assert.equal(r.state, 'idle');
  assert.equal(r.sessionId, 's1');
});

test('UserPromptSubmit -> working, Stop -> done with the last message', () => {
  const r = run([['SessionStart'], ['UserPromptSubmit', { prompt: 'x' }], ['Stop', { last_assistant_message: 'All built.', background_tasks: [] }]]);
  assert.equal(r.state, 'done');
  assert.equal(r.lastMessage, 'All built.');
  assert.equal(isUnseen(r), true);
});

test('time in state: since only moves when the state changes', () => {
  const a = run([['UserPromptSubmit', {}, T0 + 1000]]);
  const b = applyEvent(a, ev('PostToolUse', { tool_name: 'Read' }, T0 + 9000));
  assert.equal(b.since, T0 + 1000);
  assert.equal(b.lastEventAt, T0 + 9000);
});

test('PermissionRequest -> needs-you permission naming the command; PostToolUse of that tool clears it', () => {
  const r = run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm tool db-reset' } }]]);
  assert.equal(r.state, 'needs-you');
  assert.equal(r.reason?.kind, 'permission');
  assert.match(r.reason!.detail, /db-reset/);
  const after = applyEvent(r, ev('PostToolUse', { tool_name: 'Bash' }, T0 + 99_000));
  assert.equal(after.state, 'working');
  assert.equal(after.reason, null);
});

test('a parallel tool finishing does not clear a pending prompt for another tool', () => {
  const r = run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm x' } }], ['PostToolUse', { tool_name: 'Read' }]]);
  assert.equal(r.state, 'needs-you');
});

test('PreToolUse AskUserQuestion -> question, ExitPlanMode -> plan', () => {
  const q = run([['UserPromptSubmit'], ['PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Owner-only or not?' }] } }]]);
  assert.equal(q.reason?.kind, 'question');
  assert.match(q.reason!.detail, /Owner-only/);
  const p = run([['UserPromptSubmit'], ['PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: 'Step 1' } }]]);
  assert.equal(p.reason?.kind, 'plan');
  assert.equal(applyEvent(p, ev('PostToolUse', { tool_name: 'ExitPlanMode' })).state, 'working');
});

test('PermissionRequest for AskUserQuestion keeps the richer PreToolUse reason', () => {
  const r = run([['UserPromptSubmit'], ['PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?' }] } }], ['PermissionRequest', { tool_name: 'AskUserQuestion' }]]);
  assert.equal(r.reason?.kind, 'question');
});

test('Notification types: permission_prompt, elicitation, auth; idle_prompt does not invent a need', () => {
  const base = run([['UserPromptSubmit']]);
  assert.equal(applyEvent(base, ev('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' })).reason?.kind, 'permission');
  const el = applyEvent(base, ev('Notification', { notification_type: 'elicitation_dialog', message: 'Server asks' }));
  assert.equal(el.reason?.kind, 'elicitation');
  assert.equal(applyEvent(el, ev('Notification', { notification_type: 'elicitation_response' })).state, 'working');
  assert.equal(applyEvent(base, ev('Notification', { notification_type: 'auth_storage_failure' })).reason?.kind, 'auth');
  assert.equal(applyEvent(run([['Stop']]), ev('Notification', { notification_type: 'idle_prompt' })).state, 'done');
});

test('permission_prompt Notification after PermissionRequest keeps the command detail', () => {
  const r = run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'git push' } }], ['Notification', { notification_type: 'permission_prompt', message: 'needs permission' }]]);
  assert.match(r.reason!.detail, /git push/);
});

test('idle_prompt on a record still "working" heals the missing Stop (Esc)', () => {
  const r = run([['UserPromptSubmit'], ['Notification', { notification_type: 'idle_prompt' }]]);
  assert.equal(r.state, 'idle');
  assert.equal(r.reason?.kind, 'interrupted');
  assert.equal(r.healedBy, 'idle_prompt');
});

test('idle_prompt does not heal while workers run', () => {
  const r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['Notification', { notification_type: 'idle_prompt' }]]);
  assert.equal(r.state, 'working');
});

test('StopFailure -> failed with the error kind', () => {
  const r = run([['UserPromptSubmit'], ['StopFailure', { error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' }]]);
  assert.equal(r.state, 'failed');
  assert.match(r.reason!.detail, /^rate_limit/);
  assert.equal(isUnseen(r), true);
});

test('workers: SubagentStart/Stop are counted by id, idempotently', () => {
  let r = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'a1' }], ['SubagentStart', { agent_id: 'a1' }], ['SubagentStart', { agent_id: 'a2' }]]);
  assert.equal(r.workerIds.length, 2);
  r = applyEvent(r, ev('SubagentStop', { agent_id: 'a1' }, T0 + 50_000));
  assert.deepEqual(r.workerIds, ['a2']);
});

test('done with live workers or background tasks is effectively working', () => {
  const withBg = run([['UserPromptSubmit'], ['Stop', { background_tasks: [{ id: 't', type: 'shell', status: 'running' }] }]]);
  assert.equal(withBg.state, 'done');
  assert.equal(effectiveState(withBg).state, 'working');
  assert.equal(isUnseen(withBg), false);
  const withWorker = run([['UserPromptSubmit'], ['Stop', {}], ['SubagentStart', { agent_id: 'a' }]]);
  assert.equal(effectiveState(withWorker).state, 'working');
});

test('a Monitor task does not keep the session working; finished tasks do not count', () => {
  assert.equal(countBackgroundTasks([{ type: 'monitor', status: 'running' }, { type: 'shell', status: 'completed' }]), 0);
  assert.equal(countBackgroundTasks([{ type: 'shell', status: 'running' }, { type: 'subagent', status: 'running' }]), 2);
});

test('markSeen clears unseen; a new turn makes the next done unseen again', () => {
  let r = run([['UserPromptSubmit'], ['Stop', {}]]);
  r = markSeen(r, T0 + 60_000);
  assert.equal(isUnseen(r), false);
  r = applyEvent(r, ev('UserPromptSubmit', {}, T0 + 70_000));
  r = applyEvent(r, ev('Stop', {}, T0 + 80_000));
  assert.equal(isUnseen(r), true);
});

test('SessionEnd ends the session and later non-start events are ignored', () => {
  const r = run([['UserPromptSubmit'], ['SessionEnd', { reason: 'prompt_input_exit' }], ['UserPromptSubmit']]);
  assert.equal(r.state, 'ended');
  assert.equal(r.endReason, 'prompt_input_exit');
});

test('SessionStart after SessionEnd (resume) revives the record', () => {
  const r = run([['SessionEnd'], ['SessionStart', { source: 'resume' }]]);
  assert.equal(r.state, 'idle');
});

test('PreCompact counts compactions without changing state', () => {
  const r = run([['UserPromptSubmit'], ['PreCompact', { trigger: 'auto' }]]);
  assert.equal(r.compactions, 1);
  assert.equal(r.state, 'working');
});

test('applyEvent never mutates its input', () => {
  const a = run([['UserPromptSubmit'], ['SubagentStart', { agent_id: 'x' }]]);
  const snapshot = JSON.stringify(a);
  applyEvent(a, ev('SubagentStop', { agent_id: 'x' }, T0 + 99_000));
  assert.equal(JSON.stringify(a), snapshot);
});
