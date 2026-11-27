import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { glabRest, headerRefusal } from '../src/gitlab/glab.ts';
import { TRACE_FOLLOW_MIN_MS, fetchTraceFollow, followLines, resetTraceFollow, sgrOnly } from '../src/gitlab/trace-follow.ts';
import type { CliResult } from '../src/project/forge.ts';

// Following a job's log: the Range request, the colour-only sanitizer, the 4 s throttle.
// Fixtures are recorded gitlab.com answers (2026-11-27): trace-206.real.txt is the 500-byte end of a finished job's log (Range: bytes=-500),
// trace-200-running.real.txt a running job's answer (it ignores Range; the log is trimmed), trace-finished.real.txt a whole finished log.

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const raw = (f: string) => readFileSync(FIX + f, 'utf8');
const ESC = '\x1b';
const T = 1_795_700_000_000;
const P = 'lokki-app/lokki-caisse';
const clock = { t: T };

beforeEach(() => {
  resetTraceFollow();
  clock.t = T;
});

function fake(reply: () => string, code = 0) {
  const calls: string[][] = [];
  return { calls, deps: { bin: '/fake/glab', now: () => clock.t, run: async (_b: string, args: string[]): Promise<CliResult> => { calls.push(args); return { code, stdout: reply(), stderr: code ? 'err' : '' }; } } };
}
const http = (status: number, body = '', headers = '') => 'HTTP/2.0 ' + status + ' X\r\n' + headers + '\r\n' + body;

test('glabRest: extra headers go as -H before the path; credentials and injected lines are refused before glab runs', async () => {
  const f = fake(() => http(200, '{}'));
  await glabRest('projects/1/jobs/2/trace', f.deps, 'GET', { Range: 'bytes=-1024' });
  assert.deepEqual(f.calls[0], ['api', '-i', '-X', 'GET', '-H', 'Range: bytes=-1024', 'projects/1/jobs/2/trace']);
  const refused: Array<Record<string, string>> = [{ Authorization: 'x' }, { 'private-token': 'x' }, { Cookie: 'x' }, { 'X-A': 'a\r\nHost: evil' }, { 'bad name': 'x' }];
  for (const h of refused) {
    assert.equal((await glabRest('projects/1', f.deps, 'GET', h)).status, 'refused');
  }
  assert.equal(f.calls.length, 1, 'a refused call never reaches glab');
  assert.equal(headerRefusal({ Range: 'bytes=-5' }), null);
});

/* ---------- sgrOnly ---------- */

test('sgrOnly: the runner\'s colours stay, every other escape goes (recorded log lines)', () => {
  assert.equal(sgrOnly(ESC + '[32;1mJob succeeded' + ESC + '[0;m'), ESC + '[32;1mJob succeeded' + ESC + '[0;m');
  assert.equal(sgrOnly(ESC + '[0K' + ESC + '[36;1mResolving secrets' + ESC + '[0;m' + ESC + '[0;m'), ESC + '[36;1mResolving secrets' + ESC + '[0;m' + ESC + '[0;m', 'erase-line goes, colours stay');
  assert.equal(sgrOnly('plain text'), 'plain text');
  assert.equal(sgrOnly(ESC + '[1;38;5;196mred' + ESC + '[m'), ESC + '[1;38;5;196mred' + ESC + '[m', '256-colour and the bare reset');
  assert.equal(sgrOnly(ESC + '[38:2::255:0:0mtrue colour' + ESC + '[0m'), ESC + '[38:2::255:0:0mtrue colour' + ESC + '[0m', 'colon form');
});

test('sgrOnly: cursor moves, screen clears, OSC (clipboard, title), bidi and zero-width characters, C1 controls are removed', () => {
  assert.equal(sgrOnly('a' + ESC + '[2J' + ESC + '[Hb' + ESC + '[10;20Hc'), 'abc');
  assert.equal(sgrOnly('x' + ESC + ']52;c;ZXZpbA==\x07y'), 'xy', 'OSC 52 clipboard write');
  assert.equal(sgrOnly('x' + ESC + ']0;title' + ESC + '\\y'), 'xy');
  assert.equal(sgrOnly('a\u{202E}b\u{200B}c\u{85}d\x00e\x07f'), 'abcdef');
  assert.equal(sgrOnly(ESC + '[31m' + ESC + '[2Kred' + ESC + '[0m'), ESC + '[31mred' + ESC + '[0m', 'a clear between two colours');
  assert.equal(sgrOnly('save' + ESC + '7 cursor'), 'save cursor', 'ESC 7 (save cursor)');
  assert.doesNotMatch(sgrOnly(ESC + '[' + '1;'.repeat(40) + 'mlong'), /\x1b/, 'an absurd parameter list is not a colour');
  assert.equal(sgrOnly(ESC + '[?25lhidden cursor'), 'hidden cursor');
});

test('sgrOnly: a colour that is still open at the end of the line is closed; a closed one is left alone', () => {
  assert.equal(sgrOnly(ESC + '[31mred, never reset'), ESC + '[31mred, never reset' + ESC + '[0m');
  assert.equal(sgrOnly(ESC + '[31mred' + ESC + '[0m' + ' then ' + ESC + '[1mbold'), ESC + '[31mred' + ESC + '[0m then ' + ESC + '[1mbold' + ESC + '[0m');
  assert.equal(sgrOnly(ESC + '[31mred' + ESC + '[m'), ESC + '[31mred' + ESC + '[m');
  assert.equal(sgrOnly(ESC + '[31mred' + ESC + '[0;m'), ESC + '[31mred' + ESC + '[0;m');
});

test('sgrOnly: a secret is redacted even when colour codes cut through it, and that line loses its colours', () => {
  const tok = 'glpat-' + 'a1B2c3D4e5F6g7H8i9J0';
  assert.equal(sgrOnly('token is ' + tok + ' ok'), 'token is [REDACTED] ok');
  assert.equal(sgrOnly(ESC + '[31mglpat-' + ESC + '[0ma1B2c3D4e5F6g7H8i9J0'), '[REDACTED]', 'split by a colour: still redacted');
  assert.equal(sgrOnly('Authorization: Bearer abc.def-123 trailing'), 'Authorization: Bearer [REDACTED] trailing');
});

/* ---------- followLines ---------- */

test('followLines on a recorded log: section markers and carriage-return rewrites are resolved, colours kept, trailing blanks dropped', () => {
  const { lines, truncated } = followLines(raw('trace-finished.real.txt'), 500, false);
  assert.equal(truncated, false);
  assert.ok(lines.length > 30);
  assert.ok(lines.every((l) => !/section_(start|end):/.test(l)), 'markers are removed');
  assert.ok(lines.every((l) => !l.includes('\r')));
  assert.equal(lines[lines.length - 1], ESC + '[32;1mJob succeeded' + ESC + '[0;m');
  assert.equal(lines[0], 'Running with gitlab-runner 18.4.0 (139a0ac0)' + ESC + '[0;m');
  const tail = followLines(raw('trace-finished.real.txt'), 3, false);
  assert.equal(tail.lines.length, 3);
  assert.equal(tail.truncated, true);
  assert.equal(followLines('a\nb\n\n\n', 10, false).lines.join('|'), 'a|b');
  assert.equal(followLines('half-line\nr1\nr2', 10, true).lines.join('|'), 'r1|r2', 'an end-of-log read starts mid-line: the first line is dropped');
  assert.equal(followLines('50%\r75%\r100%\nnext', 10, false).lines.join('|'), '100%|next');
  assert.equal(followLines('done\rsection_end:1795780999:step_script\nnext', 10, false).lines.join('|'), 'done|next', 'a marker after a rewrite is not the rewrite');
  assert.equal(followLines('section_start:1795780946:prepare_executor[collapsed=true]\r\x1b[0Krun', 10, false).lines.join('|'), 'run');
});

/* ---------- fetchTraceFollow ---------- */

test('fetchTraceFollow: a finished log answers 206; the total comes from Content-Range, the cut first line is dropped, a Range is sent', async () => {
  const f = fake(() => raw('trace-206.real.txt'));
  const r = await fetchTraceFollow(P, 18428966797, f.deps, { maxLines: 50 });
  assert.equal(r.throttled, false);
  assert.deepEqual(f.calls[0].slice(0, 5), ['api', '-i', '-X', 'GET', '-H']);
  assert.equal(f.calls[0][5], 'Range: bytes=-131072');
  assert.equal(f.calls[0][6], 'projects/lokki-app%2Flokki-caisse/jobs/18428966797/trace');
  assert.equal(r.result!.httpStatus, 206);
  assert.equal(r.value!.totalBytes, 6657, 'bytes 6157-6656/6657');
  assert.equal(r.value!.truncated, true, 'only the end of the log was read');
  assert.equal(r.value!.lines[r.value!.lines.length - 1], ESC + '[32;1mJob succeeded' + ESC + '[0;m');
  assert.ok(r.value!.lines.includes('All matched files use the correct format.'));
  assert.ok(r.value!.lines.every((l) => !/section_/.test(l)));
  assert.equal(r.result!.body, null, 'the raw log is not kept');
});

test('fetchTraceFollow: sinceBytes tells whether the log grew; without it, always changed', async () => {
  const f = fake(() => raw('trace-206.real.txt'));
  assert.equal((await fetchTraceFollow(P, 1, f.deps, { sinceBytes: 6657 })).value!.changed, false);
  clock.t += 5000;
  assert.equal((await fetchTraceFollow(P, 1, f.deps, { sinceBytes: 6000 })).value!.changed, true);
  clock.t += 5000;
  assert.equal((await fetchTraceFollow(P, 1, f.deps, {})).value!.changed, true);
});

test('fetchTraceFollow: a running job ignores Range and answers the whole log (200): total is its size, the end is cut to maxLines', async () => {
  const body = raw('trace-200-running.real.txt').split(/\r?\n\r?\n/).slice(1).join('\n\n');
  const f = fake(() => raw('trace-200-running.real.txt'));
  const r = await fetchTraceFollow(P, 18432405243, f.deps, { maxLines: 5 });
  assert.equal(r.result!.httpStatus, 200);
  assert.equal(r.value!.totalBytes, Buffer.byteLength(body));
  assert.equal(r.value!.lines.length, 5);
  assert.equal(r.value!.truncated, true);
  assert.match(r.value!.lines[4], /\S/);
  assert.ok(r.value!.lines.every((l) => !/\x1b\[(?![0-9;:]*m)/.test(l)), 'colours only');
  clock.t += 5000;
  const all = await fetchTraceFollow(P, 18432405243, f.deps, { maxLines: 500 });
  assert.equal(all.value!.truncated, false, 'a short whole log is not truncated');
  assert.match(all.value!.lines[0], /^Running with gitlab-runner/);
});

test('fetchTraceFollow: a whole log bigger than the tail is cut before any cleaning', async () => {
  const big = Array.from({ length: 20000 }, (_, i) => 'line ' + i).join('\n');
  const f = fake(() => http(200, big));
  const r = await fetchTraceFollow(P, 5, f.deps, { maxLines: 3, tailBytes: 4096 });
  assert.deepEqual(r.value!.lines, ['line 19997', 'line 19998', 'line 19999']);
  assert.equal(r.value!.totalBytes, Buffer.byteLength(big));
  clock.t += 5000;
  const wide = await fetchTraceFollow(P, 5, f.deps, { maxLines: 5000, tailBytes: 4096 });
  assert.ok(wide.value!.lines.length > 100 && wide.value!.lines.length < 1000, 'only about tailBytes of the log was cleaned, got ' + wide.value!.lines.length);
  assert.equal(wide.value!.lines[wide.value!.lines.length - 1], 'line 19999');
  assert.equal(wide.value!.truncated, true);
});

test('fetchTraceFollow: a Range on an empty log (416) is an empty log; an error answers no value and no throw', async () => {
  const empty = fake(() => http(416, '{"message":"Requested Range Not Satisfiable"}'), 1);
  const e = await fetchTraceFollow(P, 6, empty.deps, {});
  assert.deepEqual(e.value, { lines: [], totalBytes: 0, changed: true, truncated: false });
  const nf = fake(() => http(404, '{"message":"404 Not Found"}'), 1);
  const r = await fetchTraceFollow(P, 7, nf.deps, {});
  assert.equal(r.value, null);
  assert.equal(r.result!.status, 'not-found');
  assert.equal(r.throttled, false);
  const rl = fake(() => http(429, '', 'Retry-After: 30\r\n'), 1);
  const x = await fetchTraceFollow(P, 8, rl.deps, {});
  assert.equal(x.result!.status, 'rate-limited', 'the caller sees the rate limit and can back off');
  assert.equal(x.result!.holdUntil, T + 30_000);
});

test('fetchTraceFollow: the same job is read at most once every 4 s, failed reads included; another job is not held back', async () => {
  const f = fake(() => raw('trace-206.real.txt'));
  assert.equal(TRACE_FOLLOW_MIN_MS, 4000);
  const first = await fetchTraceFollow(P, 10, f.deps);
  assert.equal(first.throttled, false);
  clock.t += 3999;
  const second = await fetchTraceFollow(P, 10, f.deps);
  assert.equal(second.throttled, true);
  assert.equal(second.retryInMs, 1);
  assert.equal(second.value, null);
  assert.equal(second.result, null);
  assert.equal(f.calls.length, 1, 'a throttled call sends nothing');
  assert.equal((await fetchTraceFollow(P, 11, f.deps)).throttled, false, 'another job');
  clock.t += 1;
  assert.equal((await fetchTraceFollow(P, 10, f.deps)).throttled, false, 'exactly 4 s later');
  assert.equal(f.calls.length, 3);
  const bad = fake(() => http(500, 'x'), 1);
  await fetchTraceFollow(P, 12, bad.deps);
  clock.t += 1000;
  assert.equal((await fetchTraceFollow(P, 12, bad.deps)).throttled, true, 'a failing read does not make the next one come sooner');
});

test('fetchTraceFollow: only GETs; real glab is never spawned under tests', async () => {
  const f = fake(() => raw('trace-206.real.txt'));
  await fetchTraceFollow(P, 20, f.deps);
  for (const c of f.calls) assert.deepEqual(c.slice(0, 4), ['api', '-i', '-X', 'GET']);
  const r = await fetchTraceFollow(P, 21, { bin: '/opt/homebrew/bin/glab' });
  assert.equal(r.result!.status, 'refused');
  assert.equal(r.value, null);
});
