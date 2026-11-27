import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reduceList } from '../src/history/listpicker.ts';
import { foldEvents, parseSelection, parseSince, restoreCandidates } from '../src/history/restore.ts';
import { lineMatcher, messageTexts, scanTranscript, searchTranscripts, snippetAround } from '../src/history/search.ts';
import { launcherScript, safeForTerminal, shq } from '../src/terminal/open-tab.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname + 'transcript.search.real.jsonl';
const lines = () => readFileSync(FIX, 'utf8').split('\n').filter(Boolean);
const objs = () => lines().map((l) => JSON.parse(l));

test('messageTexts takes typed and written text only: not tool results, thinking or command noise', () => {
  const [, userStr, userArr, toolResult, thinking, asst] = objs();
  assert.deepEqual(messageTexts(userStr), ['please rename the worktree script and run the tests']);
  assert.deepEqual(messageTexts(userArr), ['where does the worktree skill live?']);
  assert.deepEqual(messageTexts(toolResult), []);
  assert.deepEqual(messageTexts(thinking), []);
  assert.deepEqual(messageTexts(asst), ['I renamed the worktree script and ran the tests: all green.']);
  assert.deepEqual(messageTexts({ message: { content: '<command-name>/model</command-name>' } }), []);
  assert.deepEqual(messageTexts({ message: { content: '<local-command-caveat>x</local-command-caveat>' } }), []);
  assert.deepEqual(messageTexts({}), []);
  assert.deepEqual(messageTexts({ message: { content: [{ type: 'tool_result', text: 'worktree' }, { type: 'text', text: 'kept' }] } }), ['kept'], 'only text blocks count');
});

test('lineMatcher is case-insensitive, escapes regex characters and also finds the JSON-escaped form', () => {
  assert.ok(lineMatcher('Worktree').test('a worktree b'));
  assert.ok(lineMatcher('a.b').test('xa.by'));
  assert.ok(!lineMatcher('a.b').test('xaxby'));
  assert.ok(lineMatcher('say "hi"').test(JSON.stringify({ t: 'say "hi" now' })), 'quotes appear escaped in the raw line');
  assert.ok(lineMatcher('two\nlines').test(JSON.stringify('two\nlines')));
});

test('snippetAround flattens whitespace and marks the cut', () => {
  const text = 'x'.repeat(200) + ' the NEEDLE here\n and more ' + 'y'.repeat(200);
  const s = snippetAround(text, text.indexOf('NEEDLE'), 6, 60);
  assert.ok(s.startsWith('…'));
  assert.ok(s.includes('NEEDLE here and more'));
  assert.ok(!s.includes('\n'));
  assert.equal(snippetAround('short NEEDLE', 6, 6), 'short NEEDLE');
});

test('scanTranscript on real line shapes: counts user + assistant text only, name from custom-title, newest snippet', async () => {
  const r = await scanTranscript(FIX, lineMatcher('worktree'));
  assert.equal(r.hits, 3, 'string user, array-text user, assistant text; the tool result and thinking do not count');
  assert.equal(r.name, '👷 Feat - Multi-agent screen', 'custom-title beats ai-title');
  assert.equal(r.cwd, '/Users/claude/lokki/lokki-caisse');
  const hitLines = objs().filter((o) => ['user', 'assistant'].includes(o.type) && messageTexts(o).some((t) => /worktree/i.test(t)));
  const newest = hitLines.reduce((a, b) => (Date.parse(b.timestamp) >= Date.parse(a.timestamp) ? b : a));
  assert.equal(r.last?.role, newest.type, 'the snippet comes from the newest matching message');
  assert.equal(r.last?.at, Date.parse(newest.timestamp));
  assert.match(r.last!.snippet, /worktree/);
  assert.equal((await scanTranscript(FIX, lineMatcher('no such phrase xyzzy'))).hits, 0);
  assert.equal((await scanTranscript(FIX, lineMatcher('thinking'))).hits, 0, 'thinking blocks are not searchable');
});

test('scanTranscript: ai-title is the fallback name, sidechains and partial lines are skipped', async () => {
  const dir = tempDir('sb-scan-');
  try {
    const [ai, user] = lines();
    const side = { ...JSON.parse(user), isSidechain: true };
    const f = join(dir, 'x.jsonl');
    writeFileSync(f, [ai, JSON.stringify(side), '{"type":"user","message":{"content":"worktree cut', user].join('\n'));
    const r = await scanTranscript(f, lineMatcher('worktree'));
    assert.equal(r.name, 'Managing multiple Claude CLI sessions');
    assert.equal(r.hits, 1);
  } finally { cleanup(dir); }
});

test('searchTranscripts walks <projects>/<slug>/<id>.jsonl, newest first, --since filters by mtime', async () => {
  const dir = tempDir('sb-proj-');
  try {
    mkdirSync(join(dir, '-a-b'));
    mkdirSync(join(dir, '-c-d'));
    copyFileSync(FIX, join(dir, '-a-b', 'aaaa.jsonl'));
    copyFileSync(FIX, join(dir, '-c-d', 'bbbb.jsonl'));
    writeFileSync(join(dir, '-c-d', 'cccc.jsonl'), '{"type":"user","message":{"content":"nothing here"}}\n');
    const r = await searchTranscripts('worktree', { dir });
    assert.deepEqual(r.hits.map((h) => h.sessionId).sort(), ['aaaa', 'bbbb']);
    assert.equal(r.files, 3);
    assert.equal(r.hits[0].project, 'lokki-caisse');
    assert.equal(r.hits[0].count, 3);
    assert.equal((await searchTranscripts('worktree', { dir, limit: 1 })).hits.length, 1);
    assert.equal((await searchTranscripts('worktree', { dir, sinceMs: Date.now() + 60_000 })).hits.length, 0);
    assert.equal((await searchTranscripts('worktree', { dir: join(dir, 'missing') })).hits.length, 0);
  } finally { cleanup(dir); }
});

test('parseSince: yesterday, today, hours, days, dates, junk', () => {
  const now = new Date(2026, 10, 26, 14, 30).getTime();
  assert.equal(parseSince('today', now), new Date(2026, 10, 26).getTime());
  assert.equal(parseSince('yesterday', now), new Date(2026, 10, 25).getTime());
  assert.equal(parseSince('6h', now), now - 6 * 3600_000);
  assert.equal(parseSince('2d', now), now - 2 * 86_400_000);
  assert.equal(parseSince('2026-11-01', now), Date.parse('2026-11-01'));
  assert.equal(parseSince('soon', now), null);
});

// real events.jsonl rows (shape written by the hooks)
const EVENTS = [
  '{"t":1795700000000,"session":"A","event":"SessionStart","state":"idle","reason":null,"cwd":"/w/a"}',
  '{"t":1795700100000,"session":"A","event":"Stop","state":"done","reason":null,"cwd":"/w/a"}',
  '{"t":1795700050000,"session":"B","event":"PostToolUse","state":"idle","reason":null,"cwd":"/w/b"}',
  '{"t":1795700200000,"session":"B","event":"SessionEnd","state":"ended","reason":null,"cwd":"/w/b"}',
  '{"t":1795600000000,"session":"OLD","event":"Stop","state":"done","reason":null,"cwd":"/w/old"}',
  'garbage',
  '{"t":1795700300000,"session":"LIVE","event":"Stop","state":"done","reason":null,"cwd":"/w/live"}',
  '{"t":1795700310000,"session":"ARCH","event":"Stop","state":"done","reason":null,"cwd":"/w/arch"}',
  '{"t":1795700320000,"session":"DONE","event":"Stop","state":"done","reason":null,"cwd":"/w/done"}',
  '{"t":1795700330000,"session":"NOTX","event":"Stop","state":"done","reason":null,"cwd":"/w/notx"}',
  '{"t":1795700340000,"session":"GONE","event":"Stop","state":"done","reason":null,"cwd":"/w/gone"}',
];

test('foldEvents keeps the newest event per session and skips garbage', () => {
  const f = foldEvents(EVENTS);
  const a = f.find((e) => e.id === 'A')!;
  assert.deepEqual([a.lastEvent, a.lastAt, a.firstAt, a.cwd], ['Stop', 1795700100000, 1795700000000, '/w/a']);
  assert.equal(f.find((e) => e.id === 'B')!.lastEvent, 'SessionEnd');
  assert.equal(f.length, 8);
});

test('restoreCandidates: since, live, archived, restored, no transcript, missing directory; newest first; exited flag', () => {
  const out = restoreCandidates({
    events: foldEvents(EVENTS),
    sinceMs: 1795650000000,
    liveIds: new Set(['LIVE']),
    archived: new Set(['ARCH']),
    restored: { DONE: 1795700320000, A: 1795700000000 },
    hasTranscript: (id) => id !== 'NOTX',
    dirExists: (cwd) => cwd !== '/w/gone',
    titleFor: (id) => (id === 'B' ? 'Feat B' : null),
  });
  assert.deepEqual(out.map((c) => c.id), ['B', 'A']);
  assert.equal(out[0].title, 'Feat B');
  assert.equal(out[0].exited, true);
  assert.equal(out[1].title, 'a', 'cwd basename when the transcript has no title');
  assert.equal(out[1].exited, false, 'A was restored before its last event, so it is offered again');
});

test('parseSelection accepts 1-based numbers, commas or spaces, and rejects anything out of range', () => {
  assert.deepEqual(parseSelection('1,3 3', 3), [1, 3]);
  assert.equal(parseSelection('0', 3), null);
  assert.equal(parseSelection('4', 3), null);
  assert.equal(parseSelection('x', 3), null);
  assert.equal(parseSelection('', 3), null);
});

test('reduceList: arrows clamp, enter selects, digits jump within range, q cancels', () => {
  const st = { cursor: 0 };
  assert.deepEqual(reduceList(3, st, { t: 'up' }), { kind: 'continue', state: { cursor: 0 } });
  assert.deepEqual(reduceList(3, { cursor: 2 }, { t: 'down' }), { kind: 'continue', state: { cursor: 2 } });
  assert.deepEqual(reduceList(3, { cursor: 1 }, { t: 'enter' }), { kind: 'select', index: 1 });
  assert.deepEqual(reduceList(0, st, { t: 'enter' }), { kind: 'continue', state: st });
  assert.deepEqual(reduceList(3, st, { t: 'char', ch: '3' }), { kind: 'select', index: 2 });
  assert.deepEqual(reduceList(3, st, { t: 'char', ch: '4' }), { kind: 'continue', state: st });
  assert.deepEqual(reduceList(3, st, { t: 'char', ch: 'q' }), { kind: 'cancel' });
  assert.deepEqual(reduceList(3, st, { t: 'cancel' }), { kind: 'cancel' });
});

test('shq round-trips through a real /bin/sh whatever the string holds', () => {
  for (const s of ["plain", "it's", 'a "quoted" $HOME `x` \\ b', 'two words', '']) {
    assert.equal(execFileSync('/bin/sh', ['-c', 'printf %s ' + shq(s)], { encoding: 'utf8' }), s);
  }
});

test('launcherScript really cd\'s, runs argv as given, removes itself and hands over to the shell', () => {
  const dir = mkdtempSync(join(tmpdir(), "sb it's "));
  try {
    const script = join(dir, 'l.sh');
    writeFileSync(script, launcherScript(dir, ['printf', '%s|%s', "it's", 'a b']), { mode: 0o700 });
    // SHELL=/usr/bin/true stands in for the login shell the launcher execs at the end
    const out = execFileSync('/bin/sh', [script], { encoding: 'utf8', env: { ...process.env, SHELL: '/usr/bin/true' } });
    assert.equal(out, "it's|a b");
    assert.equal(existsSync(script), false, 'the launcher deletes itself');
    writeFileSync(script, launcherScript('/definitely/not/here', ['echo', 'ran']));
    let failed = false;
    try { execFileSync('/bin/sh', [script], { stdio: 'pipe', env: { ...process.env, SHELL: '/usr/bin/true' } }); } catch { failed = true; }
    assert.equal(failed, true, 'a vanished cwd stops before running claude');
  } finally { cleanup(dir); }
  assert.equal(safeForTerminal('/Users/claude/.local/state/switchboard/launch/a1-b2.sh'), true);
  assert.equal(safeForTerminal("/a b/it's.sh"), false);
});
