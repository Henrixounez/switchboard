import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTranscript, readTr, trMemoOf, trTuning } from '../src/insights/swimlane.ts';
import { cleanup, tempDir, T0 } from './helpers.ts';

const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const asst = (min: number, block: object) => ({ type: 'assistant', timestamp: iso(min), message: { content: [block] } });
const use = (min: number, id: string, name: string, pad = '') => asst(min, { type: 'tool_use', id, name, input: { note: pad } });
const result = (min: number, id: string) => ({ type: 'user', timestamp: iso(min), message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
const line = (j: object) => JSON.stringify(j);

/** Minute by minute: a thought, a tool call, its result (accents in the text so a chunk edge can fall inside a character). */
function session(n: number, pad = ''): object[] {
  const out: object[] = [];
  for (let i = 0; i < n; i++) {
    out.push(asst(i * 3, { type: 'text', text: 'réfléchi ' + i + pad }));
    out.push(use(i * 3 + 1, 't' + i, i % 2 ? 'Bash' : 'Edit', pad));
    out.push(result(i * 3 + 2, 't' + i));
  }
  return out;
}
const text = (js: object[]) => js.map(line).join('\n') + '\n';

function withDir(fn: (dir: string) => void): void {
  const dir = tempDir('sb-swread-');
  const chunk = trTuning.chunkBytes;
  const probe = trTuning.probeBytes;
  try { fn(dir); } finally { trTuning.chunkBytes = chunk; trTuning.probeBytes = probe; cleanup(dir); }
}

test('readTr: a file read in two appends gives the Tr of the whole text (a tool open across the appends still closes)', () => withDir((dir) => {
  const js = session(20);
  const cut = 32; // between a tool_use and its tool_result
  const p = join(dir, 'a.jsonl');
  writeFileSync(p, text(js.slice(0, cut)));
  const first = readTr(p);
  assert.equal(first.tools.get('Edit')?.length, 5, 'the call still open has no span yet');
  appendFileSync(p, text(js.slice(cut)));
  const t = readTr(p);
  assert.deepEqual(t, parseTranscript(text(js)));
  assert.equal(trMemoOf(p)?.offset, statSync(p).size);
}));

test('readTr: an unterminated last line waits for its newline', () => withDir((dir) => {
  const js = session(3);
  const p = join(dir, 'b.jsonl');
  const done = text(js.slice(0, 7));
  const last = line(js[7]);
  writeFileSync(p, done + last.slice(0, 30));
  assert.equal(readTr(p).tools.get('Edit')?.length, 1, 'the call on the unterminated line has not started');
  assert.equal(trMemoOf(p)?.offset, Buffer.byteLength(done), 'the offset stops after the last newline');
  appendFileSync(p, last.slice(30));
  assert.equal(readTr(p).tools.get('Edit')?.length, 1, 'still no newline: the line is not consumed');
  assert.equal(trMemoOf(p)?.offset, Buffer.byteLength(done));
  appendFileSync(p, '\n' + text(js.slice(8)));
  assert.deepEqual(readTr(p), parseTranscript(text(js)));
}));

test('readTr: a line split across a chunk boundary is parsed whole, whatever the chunk size', () => withDir((dir) => {
  const js = session(12, ' ça éè '.repeat(5));
  const whole = text(js);
  const want = parseTranscript(whole);
  assert.ok(want.tools.size === 2 && want.think.length > 5);
  const lens = [...whole.split('\n')].map((l) => Buffer.byteLength(l) + 1);
  for (const chunk of [1, 7, 64, 101, 333, Math.max(...lens) + 1]) {
    trTuning.chunkBytes = chunk;
    const p = join(dir, 'c' + chunk + '.jsonl');
    writeFileSync(p, whole);
    assert.deepEqual(readTr(p), want, 'chunk of ' + chunk + ' bytes');
    assert.equal(trMemoOf(p)?.offset, Buffer.byteLength(whole));
  }
}));

test('readTr: a file that shrinks starts over', () => withDir((dir) => {
  const p = join(dir, 'd.jsonl');
  writeFileSync(p, text(session(10)));
  assert.equal(readTr(p).tools.get('Bash')?.length, 5);
  const small = session(2).map((j: any) => ({ ...j, timestamp: iso(500) })); // other content, shorter
  writeFileSync(p, text(small));
  assert.deepEqual(readTr(p), parseTranscript(text(small)));
  assert.equal(trMemoOf(p)?.offset, statSync(p).size);
  assert.equal(trMemoOf(p)?.startOffset, 0);
}));

test('readTr: an unchanged file is not read again', () => withDir((dir) => {
  const p = join(dir, 'e.jsonl');
  writeFileSync(p, text(session(5)));
  const a = readTr(p);
  const before = trTuning.bytesRead;
  assert.equal(readTr(p), a);
  assert.equal(trTuning.bytesRead, before);
}));

test('readTr: with sinceMs the older part of the file is not read and its spans are absent', () => withDir((dir) => {
  trTuning.probeBytes = 1024;
  const js = session(200, 'x'.repeat(150));
  const whole = text(js);
  const p = join(dir, 'f.jsonl');
  writeFileSync(p, whole);
  const since = T0 + 450 * 60_000; // session minute 450 = block 150
  const before = trTuning.bytesRead;
  const t = readTr(p, since);
  const read = trTuning.bytesRead - before;
  const full = parseTranscript(whole);
  const m = trMemoOf(p)!;
  assert.ok(m.startOffset > 0 && m.startOffset < Buffer.byteLength(whole) * 0.8, 'it started in the middle: ' + m.startOffset);
  assert.ok(read < Buffer.byteLength(whole) * 0.6, 'bytes read ' + read + ' of ' + Buffer.byteLength(whole));
  const bytes = Buffer.from(whole);
  assert.equal(bytes[m.startOffset - 1], 10, 'on a line boundary');
  const startTs = Date.parse(JSON.parse(bytes.toString('utf8', m.startOffset, bytes.indexOf(10, m.startOffset))).timestamp);
  assert.ok(startTs <= since && startTs >= since - 15 * 60_000, 'it starts a few lines before the cut');
  for (const [k, v] of t.tools) assert.ok(v.every(([a]) => a >= startTs - 60_000), k + ' has no span older than the cut');
  const recent = (iv: [number, number][]) => iv.filter(([a]) => a >= since);
  assert.deepEqual(recent(t.think), recent(full.think));
  for (const k of full.tools.keys()) assert.deepEqual(recent(t.tools.get(k) ?? []), recent(full.tools.get(k)!), k);
  assert.ok((t.tools.get('Bash')?.length ?? 0) < (full.tools.get('Bash')?.length ?? 0) / 2, 'the old calls are absent');
}));

test('readTr: the search lands before the cut when lines without a timestamp sit at the probe points', () => withDir((dir) => {
  trTuning.probeBytes = 700;
  const summary = { type: 'summary', summary: 'Compacted ' + 'y'.repeat(200), leafUuid: 'u' };
  const js: object[] = [];
  const base = session(120, 'z'.repeat(60));
  base.forEach((j, i) => { js.push(j); if (i % 7 >= 2 && i % 7 <= 6) js.push(summary); if (i % 11 === 0) js.push(summary, summary, summary, summary); });
  js.unshift(summary, summary);
  const whole = text(js);
  const bytes = Buffer.from(whole);
  const full = parseTranscript(whole);
  const starts = new Map<number, number>(); // byte offset of each line with a time -> its time
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(10, at);
    const j = JSON.parse(bytes.toString('utf8', at, end));
    if (j.timestamp) starts.set(at, Date.parse(j.timestamp));
    at = end + 1;
  }
  let moved = 0;
  for (let min = 3; min < 360; min += 9) {
    const since = T0 + min * 60_000 + 1;
    const p = join(dir, 'g' + min + '.jsonl');
    writeFileSync(p, whole);
    const t = readTr(p, since);
    const { startOffset } = trMemoOf(p)!;
    const firstNeeded = Math.min(...[...starts].filter(([, ts]) => ts >= since).map(([o]) => o));
    assert.ok(startOffset <= firstNeeded, 'min ' + min + ': start ' + startOffset + ' is after the first line needed ' + firstNeeded);
    assert.ok(startOffset === 0 || bytes[startOffset - 1] === 10, 'on a line boundary');
    if (startOffset > 0) { moved++; assert.ok([...starts].filter(([o, ts]) => o < startOffset && ts >= since).length === 0, 'nothing needed is skipped'); }
    const recent = (iv: [number, number][]) => iv.filter(([a]) => a >= since);
    assert.deepEqual(recent(t.think), recent(full.think), 'think at ' + min);
    for (const k of full.tools.keys()) assert.deepEqual(recent(t.tools.get(k) ?? []), recent(full.tools.get(k)!), k + ' at ' + min);
  }
  assert.ok(moved > 20, 'the search skipped something in most cases');
}));

test('readTr: an unreadable path gives an empty Tr', () => {
  assert.deepEqual(readTr('/nonexistent/x.jsonl', 5), { think: [], tools: new Map() });
});
