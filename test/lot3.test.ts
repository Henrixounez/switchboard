import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { autoTitle, mergeHookOutput, readNameSource, sessionStartTitleOutput } from '../src/autoname.ts';
import { formatHit, formatInfo, positionals } from '../src/cli-lot3.ts';
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.ts';
import { expandArgv, planNew, slugifyName } from '../src/newfeature.ts';
import { readPrefs, setArchived, setPinned } from '../src/prefs.ts';
import { reconcile } from '../src/reconcile.ts';
import type { HookRecord } from '../src/state/model.ts';
import { readRecord, writeRecord } from '../src/state/store.ts';
import { cleanSummary, summaryInput, lastAssistantText, maybeSummarize, runSummarize, summaryArgs, summaryDue, turnSeconds } from '../src/summary.ts';
import { cleanup, tempDir, run } from './helpers.ts';

let state: string;
before(() => { state = tempDir('sb-l3-'); process.env.SWITCHBOARD_STATE_DIR = state; });
after(() => { cleanup(state); delete process.env.SWITCHBOARD_STATE_DIR; });

test('config defaults: lot 3 keys exist and a user config deep-merges per project', () => {
  assert.equal(DEFAULT_CONFIG.summaries, false);
  assert.equal(DEFAULT_CONFIG.handoff?.staleHours, 12);
  const c = resolveConfig({ projects: { '/p': { handoff: { staleHours: 2 } } }, forge: { cacheSeconds: 5 } });
  assert.equal(c.projects?.['/p'].handoff?.staleHours, 2);
  assert.equal(c.forge?.cacheSeconds, 5);
  assert.equal(c.forge?.authBackoffMinutes, 10, 'untouched defaults survive');
  assert.equal(c.stuckMinutes, 45);
});

test('slugifyName: accents, spaces, 51 characters, no trailing dash; expandArgv substitutes only known keys', () => {
  assert.equal(slugifyName('Reprise occasion'), 'reprise-occasion');
  assert.equal(slugifyName('  Café  — remise/ligne  '), 'cafe-remise-ligne');
  assert.equal(slugifyName('---'), '');
  const long = slugifyName('a'.repeat(50) + ' bbbb');
  assert.equal(long.length <= 51 && !long.endsWith('-'), true);
  assert.deepEqual(expandArgv(['pnpm', '{name}', '--base', '{base}', '{unknown}'], { name: 'x', base: 'origin/master' }), ['pnpm', 'x', '--base', 'origin/master', '{unknown}']);
});

test('planNew: the configured worktree command (lokki-style) or the plain git fallback with a note', () => {
  const lokki = planNew('Reprise occasion', '/m', { worktree: { command: ['pnpm', 'worktree', '{name}', '--base', 'origin/master'], dir: '{root}/.claude/worktrees/{name}' } });
  assert.ok(!('error' in lokki));
  if ('error' in lokki) return;
  assert.deepEqual(lokki.command, ['pnpm', 'worktree', 'reprise-occasion', '--base', 'origin/master']);
  assert.equal(lokki.dir, '/m/.claude/worktrees/reprise-occasion');
  assert.equal(lokki.plain, false);
  const plain = planNew('Foo bar', '/m', null);
  if ('error' in plain) throw new Error('unexpected');
  assert.deepEqual(plain.command, ['git', 'worktree', 'add', '-b', 'feat/foo-bar', '/m/.claude/worktrees/foo-bar', 'HEAD']);
  assert.equal(plain.plain, true);
  assert.match(plain.note!, /no worktree command configured/);
  assert.deepEqual(planNew('???', '/m', null), { error: 'the feature name has no usable letters or digits' });
  const noDir = planNew('x', '/m', { worktree: { command: ['make', 'wt', '{name}'] } });
  if ('error' in noDir) throw new Error('unexpected');
  assert.equal(noDir.dir, null, 'without a dir template the worktree is found by diffing git worktree list');
});

test('prefs: pin and archive through the shared prefs file', () => {
  setPinned('id-1');
  setArchived('id-2');
  assert.deepEqual(readPrefs(), { pinned: ['id-1'], archived: ['id-2'], dismissed: [] });
  setPinned('id-1', false);
  setArchived('id-2', false);
  assert.deepEqual(readPrefs(), { pinned: [], archived: [], dismissed: [] });
});

// ---- summary ----
test('cleanSummary keeps the first line, strips quotes and bullets, caps length', () => {
  assert.equal(cleanSummary('\n- "Renamed the script and ran the tests."\nextra'), 'Renamed the script and ran the tests.');
  assert.equal(cleanSummary('   \n  '), null);
  assert.equal(cleanSummary('x'.repeat(300))!.length, 140);
});

test('summaryArgs: headless haiku, no persistence, every hook off, no tools (documented flags)', () => {
  const a = summaryArgs();
  assert.deepEqual(a.slice(0, 4), ['-p', '--model', 'haiku', '--no-session-persistence']);
  assert.equal(a[a.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.equal(a.at(-1), '', 'no prompt argument: the text and the instruction both arrive on stdin');
  assert.match(summaryInput('MSG'), /<<<MESSAGE\nMSG\nMESSAGE>>>[\s\S]*Output only that line/);
});

const T0 = 1_700_000_000_000;
const EV = [
  JSON.stringify({ t: T0, session: 's1', event: 'UserPromptSubmit' }),
  JSON.stringify({ t: T0 + 5000, session: 's2', event: 'UserPromptSubmit' }),
  JSON.stringify({ t: T0 + 70_000, session: 's1', event: 'Stop' }),
];
test('turnSeconds and summaryDue: only a finished turn longer than the threshold, once per message, only when enabled', () => {
  assert.equal(turnSeconds('s1', T0 + 70_000, EV), 70);
  assert.equal(turnSeconds('s1', T0 - 1, EV), null);
  assert.equal(turnSeconds('nope', T0, EV), null);
  const rec = { sessionId: 's1', lastEvent: 'Stop', lastEventAt: T0 + 70_000, lastMessage: 'done it', summaryFor: null };
  const on = { summaries: true, summaryMinTurnSeconds: 60 };
  assert.equal(summaryDue(rec, on, EV), true);
  assert.equal(summaryDue(rec, { ...on, summaryMinTurnSeconds: 120 }, EV), false, 'a 70 s turn is under a 120 s threshold');
  assert.equal(summaryDue(rec, { ...on, summaries: false }, EV), false, 'off by default');
  assert.equal(summaryDue({ ...rec, lastEvent: 'Notification' }, on, EV), false);
  assert.equal(summaryDue({ ...rec, summaryFor: 'done it' }, on, EV), false, 'already summarized');
  assert.equal(summaryDue({ ...rec, lastMessage: null }, on, EV), false);
  const hook = { ...rec } as unknown as HookRecord;
  const prevNoSpawn = process.env.SWITCHBOARD_NO_SPAWN;
  process.env.SWITCHBOARD_NO_SPAWN = '1';
  assert.equal(maybeSummarize(hook, resolveConfig({ summaries: true }), EV), false, 'never spawns under SWITCHBOARD_NO_SPAWN');
  if (prevNoSpawn === undefined) delete process.env.SWITCHBOARD_NO_SPAWN; else process.env.SWITCHBOARD_NO_SPAWN = prevNoSpawn;
});

test('runSummarize stores the summary on the record for that message; a moved-on turn drops it; a failing model call stores nothing', async () => {
  const transcript = join(state, 't.jsonl');
  writeFileSync(transcript, [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Did a long thing, all green.' }] } }), ''].join('\n'));
  const base = run([['SessionStart', { transcript_path: transcript }], ['UserPromptSubmit'], ['Stop', { last_assistant_message: 'Did a long thing, all green.' }]]);
  writeRecord(base);
  assert.equal(lastAssistantText(transcript), 'Did a long thing, all green.');
  const seen: string[] = [];
  const ok = await runSummarize('s1', async (stdin) => { seen.push(stdin); return '  - "Long thing done, green."\n'; });
  assert.deepEqual(seen, [summaryInput('Did a long thing, all green.')]);
  assert.equal(ok.ok, true);
  const rec = readRecord('s1')!;
  assert.equal(rec.summary, 'Long thing done, green.');
  assert.equal(rec.summaryFor, 'Did a long thing, all green.');
  assert.equal(rec.state, 'done', 'the rest of the record is untouched');

  writeRecord({ ...base, summary: undefined, summaryFor: undefined });
  const moved = await runSummarize('s1', async () => { writeRecord({ ...base, lastMessage: 'a newer message' }); return 'stale summary'; });
  assert.equal(moved.ok, false);
  assert.equal(readRecord('s1')!.summary, undefined);

  writeRecord(base);
  assert.equal((await runSummarize('s1', async () => null)).ok, false);
  assert.equal((await runSummarize('missing', async () => 'x')).ok, false);
});

test('reconcile shows the summary only while it describes the current last message', () => {
  const rec = (over: Partial<HookRecord>) => ({ ...run([['SessionStart'], ['Stop', { last_assistant_message: 'msg' }]]), ...over });
  const snap = (h: HookRecord) => ({ now: T0 + 10_000, hooks: [h], procs: [], agents: [], alivePids: new Set<number>(), deadPids: new Set<number>(), ttyByPid: new Map(), transcriptMtimes: new Map(), tabs: [] });
  assert.equal(reconcile(snap(rec({ summary: 'S', summaryFor: 'msg' })) as any)[0].summary, 'S');
  assert.equal(reconcile(snap(rec({ summary: 'S', summaryFor: 'older' })) as any)[0].summary, null);
  assert.equal(reconcile(snap(rec({})) as any)[0].summary, null);
});

// ---- auto-naming ----
test('autoTitle: worktree name, else branch without its type prefix, nothing on a trunk or a detached HEAD', () => {
  assert.equal(autoTitle({ worktree: 'reprise-occasion', branch: 'feat/reprise-occasion' }), 'reprise-occasion');
  assert.equal(autoTitle({ worktree: null, branch: 'feat/dev-tui' }), 'dev-tui');
  assert.equal(autoTitle({ worktree: null, branch: 'fix/refund-bug' }), 'refund-bug');
  assert.equal(autoTitle({ worktree: null, branch: 'master' }), null);
  assert.equal(autoTitle({ worktree: null, branch: 'HEAD@abc1234' }), null);
  assert.equal(autoTitle(null), null);
});

test('sessionStartTitleOutput follows the documented SessionStart shape and stays silent when a title exists', () => {
  const g = { worktree: 'film-hebdo-w47', branch: 'feat/film-hebdo-w47' };
  const cfg = { autoName: true };
  const out = JSON.parse(sessionStartTitleOutput({ source: 'startup' }, g, cfg)!);
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'SessionStart', sessionTitle: 'film-hebdo-w47' } });
  assert.ok(sessionStartTitleOutput({ source: 'resume' }, g, cfg));
  assert.ok(sessionStartTitleOutput({ source: 'fork' }, g, cfg));
  assert.equal(sessionStartTitleOutput({ source: 'clear' }, g, cfg), null, 'the docs apply sessionTitle to startup, resume and fork only');
  assert.equal(sessionStartTitleOutput({ source: 'compact' }, g, cfg), null);
  assert.equal(sessionStartTitleOutput({ source: 'startup', session_title: '👷 Feat - mine' }, g, cfg), null, 'a custom title is never overwritten');
  assert.equal(sessionStartTitleOutput({ source: 'startup' }, g, cfg, 'user'), null, 'nameSource user');
  assert.equal(sessionStartTitleOutput({ source: 'startup' }, g, { autoName: false }), null);
  assert.equal(sessionStartTitleOutput({ source: 'startup' }, { worktree: null, branch: 'master' }, cfg), null);
});

test('mergeHookOutput joins a terminalSequence and a sessionTitle into one JSON document', () => {
  const m = JSON.parse(mergeHookOutput('{"terminalSequence":"x"}', '{"hookSpecificOutput":{"hookEventName":"SessionStart","sessionTitle":"t"}}')!);
  assert.deepEqual(m, { terminalSequence: 'x', hookSpecificOutput: { hookEventName: 'SessionStart', sessionTitle: 't' } });
  assert.equal(mergeHookOutput(null, 'b'), 'b');
  assert.equal(mergeHookOutput('a', null), 'a');
  assert.equal(mergeHookOutput(null, null), null);
  assert.equal(mergeHookOutput('not json', '{}'), 'not json');
});

test('readNameSource reads the real session-file field', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-claude-'));
  const prev = process.env.SWITCHBOARD_CLAUDE_DIR;
  process.env.SWITCHBOARD_CLAUDE_DIR = dir;
  try {
    require_mkdir(join(dir, 'sessions'));
    writeFileSync(join(dir, 'sessions', '45875.json'), '{"pid":45875,"sessionId":"x","name":"n","nameSource":"user","status":"idle"}');
    assert.equal(readNameSource(45875), 'user');
    assert.equal(readNameSource(1), null);
    assert.equal(readNameSource(null), null);
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_CLAUDE_DIR; else process.env.SWITCHBOARD_CLAUDE_DIR = prev;
    cleanup(dir);
  }
});
import { mkdirSync } from 'node:fs';
function require_mkdir(p: string) { mkdirSync(p, { recursive: true }); }

// ---- CLI formatting ----
test('positionals drops flags and the values of value flags', () => {
  assert.deepEqual(positionals(['foo', '--project', '/p', 'bar', '--dry-run'], ['--project']), ['foo', 'bar']);
  assert.deepEqual(positionals(['--since', '7d', 'a', 'b'], ['--since', '--limit']), ['a', 'b']);
});

test('formatInfo prints every section and says why a review is missing', () => {
  const base = { repoRoot: '/r', branch: 'feat/x', worktree: 'x' };
  const s = { title: 'T', state: 'idle' as const, cwd: '/r' };
  const full = formatInfo(s, {
    ...base,
    devStack: { ports: { api: 3335, till: 1422 }, running: true, startedBy: 'this-session' },
    review: { kind: 'mr', number: 218, url: 'u', pipeline: 'failed', review: 'changes', conflicts: true },
    reviewStatus: 'fresh', reviewFetchedAt: 1000,
    handoff: { path: '/r/.claude/HANDOFF.md', nextStep: 'do x', ageMs: 3 * 86_400_000, stale: true },
    collision: { otherSessionIds: ['abcdef123456'], sharedFiles: ['a.ts'] },
    actions: [{ key: 'copy', label: 'copy path', command: ['pbcopy'] }],
  }, 61_000);
  for (const needle of ['worktree x', 'api :3335 · till :1422', 'running, started by this session', '!218', 'pipeline failed', 'CONFLICTS', '3d ago', 'STALE', 'next: do x', 'COLLISION', 'abcdef12', 'a.ts', 'copy (copy path)']) assert.ok(full.includes(needle), needle);
  assert.match(formatInfo(s, { ...base, review: null, reviewStatus: 'auth-error' }), /refused our credentials/);
  assert.match(formatInfo(s, { ...base, review: null, reviewStatus: 'pending' }), /loading in the background/);
  assert.match(formatInfo(s, { ...base, review: null, reviewStatus: 'none' }), /no open merge/);
  assert.match(formatInfo(s, null), /not inside a git repository/);
  assert.match(formatInfo(s, { ...base, handoff: null }), /handoff   none/);
});

test('formatHit is one bounded row with number, date, name, project and count', () => {
  const row = formatHit({ sessionId: 'i', file: 'f', cwd: '/a/b', project: 'b', name: 'Feat X', role: 'user', at: new Date(2026, 10, 26, 9, 5).getTime(), snippet: 'the snippet', count: 4 }, 0, 200);
  assert.match(row, /^ 1  2026-11-26 09:05  Feat X/);
  assert.match(row, /×4/);
  assert.ok(row.endsWith('the snippet'));
  assert.ok(formatHit({ sessionId: 'i', file: 'f', cwd: null, project: 'b', name: null, role: 'user', at: 0, snippet: 'x'.repeat(500), count: 1 }, 1, 120).length <= 120);
});
