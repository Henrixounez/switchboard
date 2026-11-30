import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CODE_MODE_ENV, lineUsesCodeMode, transcriptUsesCodeMode, withCodeMode } from '../src/history/codemode.ts';
import { reopenArgv, reopenEntries, restrictToUnfinished } from '../src/history/resume.ts';
import { launcherScript } from '../src/terminal/open-tab.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir: string;
before(() => { dir = tempDir('sb-codemode-'); });
after(() => cleanup(dir));

const user = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const bash = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } });
const repl = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't2', name: 'REPL', input: { code: 'await $`ls`' } }] } });
const file = (name: string, lines: string[]) => { const p = join(dir, name); writeFileSync(p, lines.join('\n') + '\n'); return p; };

test('a transcript with an assistant tool_use named REPL is Code Mode; Bash-only, mentions and tool_result are not', () => {
  assert.equal(transcriptUsesCodeMode(file('code.jsonl', [user('hi'), repl])), true);
  assert.equal(transcriptUsesCodeMode(file('plain.jsonl', [user('hi'), bash])), false);
  assert.equal(transcriptUsesCodeMode(file('mention.jsonl', [user('what is a "REPL" tool_use?'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'a "REPL" tool_use is ...' }] } })])), false, 'text that names it is not a call');
  const other = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { mode: 'REPL' } }] } });
  assert.equal(lineUsesCodeMode(other), false, 'another tool whose input says REPL');
  assert.equal(lineUsesCodeMode(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_use', name: 'REPL' }] } })), false, 'only the assistant calls tools');
  assert.equal(lineUsesCodeMode('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"REPL"'), false, 'a cut line is no hit, never a throw');
  assert.equal(transcriptUsesCodeMode(null), false);
  assert.equal(transcriptUsesCodeMode(join(dir, 'missing.jsonl')), false);
});

test('the scan stops at the byte cap, finds a hit past one chunk, and handles a final line with no newline', () => {
  const filler = Array.from({ length: 4000 }, (_, i) => user('x'.repeat(200) + i)); // ~0.8 MB before the call
  assert.equal(transcriptUsesCodeMode(file('late.jsonl', [...filler, repl])), true, 'a hit several chunks in');
  assert.equal(transcriptUsesCodeMode(file('capped.jsonl', [...filler, repl]), 100_000), false, 'beyond the cap it is not read');
  const mid = Array.from({ length: 500 }, (_, i) => user('y'.repeat(200) + i)); // ~100 KB, the call just after it
  assert.equal(transcriptUsesCodeMode(file('mid.jsonl', [...mid, repl]), 100_000), false, 'the cap bites inside a chunk too');
  assert.equal(transcriptUsesCodeMode(file('mid2.jsonl', [...mid, repl]), 1_000_000), true);
  const p = join(dir, 'nonl.jsonl');
  writeFileSync(p, user('hi') + '\n' + repl);
  assert.equal(transcriptUsesCodeMode(p), true);
});

test('argv: Code Mode adds env(1) with the env var in front of claude; otherwise unchanged', () => {
  assert.deepEqual(reopenArgv('claude', 'a1'), ['claude', '--resume', 'a1']);
  assert.deepEqual(reopenArgv('claude', 'a1', true), ['env', CODE_MODE_ENV + '=1', 'claude', '--resume', 'a1']);
  assert.equal(CODE_MODE_ENV, 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE');
  assert.deepEqual(withCodeMode(['x'], false), ['x']);
});

test('the launcher really sets the env for the command, and not for a plain session (fake claude, no terminal)', () => {
  const fake = join(dir, 'claude');
  writeFileSync(fake, '#!/bin/sh\necho "mode=${CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:-unset} args=$*"\n');
  chmodSync(fake, 0o755);
  const run = (argv: string[]) => {
    const p = join(dir, 'launch-' + argv.length + '.sh');
    writeFileSync(p, launcherScript(dir, argv));
    const env = { ...process.env, SHELL: '/usr/bin/true' } as Record<string, string>;
    delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
    return execFileSync('/bin/sh', [p], { env }).toString().trim();
  };
  assert.equal(run(reopenArgv(fake, 'S1', true)), 'mode=1 args=--resume S1');
  assert.equal(run(reopenArgv(fake, 'S1', false)), 'mode=unset args=--resume S1');
});

test('reopenEntries asks codeMode per entry transcript and builds the argv from the answer', async () => {
  const calls: Array<[string, string[]]> = [];
  const asked: Array<string | null> = [];
  const e = (id: string, transcriptPath: string | null) => ({ id, cwd: '/w/' + id, title: id, transcriptPath });
  await reopenEntries([e('A', '/t/a.jsonl'), e('B', '/t/b.jsonl'), e('C', null)], {
    open: async (cwd, argv) => { calls.push([cwd, argv]); return { ok: true, detail: 'opened a new Terminal tab in ' + cwd }; },
    claude: 'claude', codeMode: (p) => { asked.push(p); return p === '/t/b.jsonl'; }, mark: () => {}, now: () => 1,
  });
  assert.deepEqual(asked, ['/t/a.jsonl', '/t/b.jsonl', null]);
  assert.deepEqual(calls.map(([, a]) => a), [['claude', '--resume', 'A'], ['env', CODE_MODE_ENV + '=1', 'claude', '--resume', 'B'], ['claude', '--resume', 'C']]);
  const none: string[][] = [];
  await reopenEntries([e('A', '/t/b.jsonl')], { open: async (_c, argv) => { none.push(argv); return { ok: true, detail: '' }; }, claude: 'claude', mark: () => {}, now: () => 1 });
  assert.deepEqual(none, [['claude', '--resume', 'A']], 'no codeMode reader: never Code Mode');
});

test('sb restore list: narrowed to the unfinished rule (dismissed out); --all or an uncomputable rule keep the old list', () => {
  const cands = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
  const entries = [{ id: 'A', dismissed: false }, { id: 'C', dismissed: true }];
  assert.deepEqual(restrictToUnfinished(cands, entries, false).map((c) => c.id), ['A']);
  assert.deepEqual(restrictToUnfinished(cands, entries, true).map((c) => c.id), ['A', 'B', 'C']);
  assert.deepEqual(restrictToUnfinished(cands, null, false).map((c) => c.id), ['A', 'B', 'C']);
  assert.deepEqual(restrictToUnfinished(cands, [], false), [], 'a computed rule that keeps nothing keeps nothing');
});
