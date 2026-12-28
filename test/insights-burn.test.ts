import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TranscriptGroup } from '../src/cost/index.ts';
import type { QuotaSnap } from '../src/cost/quota.ts';
import { addDays, dayStart } from '../src/insights/charts.ts';
import { advanceBurn, BUCKET_MS, bucketOf, burnCells, burnView, burnWindows, FIVE_H, ingestBurnLine, indexBurn, quotaCells, readBurn, resetBurnMemo, stackColumn, type BurnData, type BurnFile } from '../src/insights/burn.ts';
import { claimIndexer, indexerRunning, releaseIndexer, runIndex } from '../src/insights/burn-index.ts';
import { readCache } from '../src/insights/store.ts';
import { insightsFrame } from '../src/insights/index.ts';
import { INSIGHTS_DEFAULT, type InsightsUi, type ViewOpts } from '../src/insights/types.ts';
import { initialUi, reduceDash, toCtx, type UiState } from '../src/dash/keys.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { visibleWidth } from '../src/dash/text.ts';

const H = 3600_000;
const M = 60_000;
const DAY = dayStart(Date.parse('2026-11-27T12:00:00'));
const NOW = DAY + 12 * H;
const at = (h: number, m = 0, d = 0) => addDays(DAY, d) + h * H + m * M;
const plain = (_c: string, s: string) => s;
const opts = (o: Partial<ViewOpts> = {}): ViewOpts => ({ w: 120, h: 40, now: NOW, days: 7, c: plain, mode: 'working', sel: 0, ...o });
const widths = (lines: string[]) => Math.max(0, ...lines.map(visibleWidth));

/** A transcript line as Claude Code writes it: one per content block, each repeating the message's usage. */
const msg = (t: number, id: string, o: { input?: number; output?: number; write?: number; read?: number; model?: string } = {}) => JSON.stringify({
  type: 'assistant', timestamp: new Date(t).toISOString(),
  message: { id, model: o.model ?? 'claude-opus-4-5', content: [{ type: 'text' }], usage: { input_tokens: o.input ?? 10, output_tokens: o.output ?? 100, cache_read_input_tokens: o.read ?? 50_000, cache_creation_input_tokens: o.write ?? 1000, cache_creation: { ephemeral_5m_input_tokens: o.write ?? 1000, ephemeral_1h_input_tokens: 0 } } },
});
const blank = (session = 's', sub = false): BurnFile => ({ session, sub, cwd: null, title: null, size: 0, mtimeMs: 0, offset: 0, tail: [], buckets: {} });

test('burn: a message counts once however many content blocks repeat it, fresh tokens exclude cache reads, old and synthetic lines are skipped', () => {
  const f = blank();
  const seen = new Set<string>();
  const horizon = at(0, 0, -2);
  ingestBurnLine(f, msg(at(10, 1), 'm1'), seen, horizon);
  ingestBurnLine(f, msg(at(10, 2), 'm1'), seen, horizon);
  ingestBurnLine(f, msg(at(10, 3), 'm2', { input: 5, output: 20, write: 100 }), seen, horizon);
  ingestBurnLine(f, msg(at(10, 4), 'm3', { model: '<synthetic>' }), seen, horizon);
  ingestBurnLine(f, msg(at(9, 0, -5), 'm4'), seen, horizon);
  ingestBurnLine(f, '{"type":"user","timestamp":"2026-11-27T10:00:00Z"}', seen, horizon);
  const b = f.buckets[String(bucketOf(at(10, 1)))];
  assert.equal(b.tok, 10 + 100 + 1000 + (5 + 20 + 100), 'm1 once plus m2: input + output + cache writes, no cache reads');
  assert.ok(b.usd > 0, 'cost counts every kind');
  assert.equal(Object.keys(f.buckets).length, 1);
  ingestBurnLine(f, '{"type":"custom-title","customTitle":"Fix fees"}', seen, horizon);
  ingestBurnLine(f, '{"type":"ai-title","aiTitle":"ignored once a custom title exists"}', seen, horizon);
  ingestBurnLine(f, '{"type":"user","cwd":"/Users/me/delivery/lokki"}', seen, horizon);
  assert.equal(f.title, 'Fix fees');
  assert.equal(f.cwd, '/Users/me/delivery/lokki');
});

test('burn: a file is read from where it stopped, a half-written last line waits, a deadline stops early, a shrunk file starts again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-burn-'));
  const p = join(dir, 's.jsonl');
  const horizon = at(0, 0, -2);
  writeFileSync(p, msg(at(10), 'a') + '\n' + msg(at(10, 6), 'b').slice(0, 40));
  const f1 = advanceBurn(p, null, () => blank(), horizon, Date.now() + 5000)!;
  assert.equal(Object.values(f1.buckets).reduce((x, b) => x + b.tok, 0), 1110, 'only the whole line');
  assert.equal(f1.offset, msg(at(10), 'a').length + 1);
  writeFileSync(p, msg(at(10), 'a') + '\n' + msg(at(10, 6), 'b') + '\n' + msg(at(10, 6), 'b') + '\n');
  const f2 = advanceBurn(p, f1, () => blank(), horizon, Date.now() + 5000)!;
  assert.equal(Object.values(f2.buckets).reduce((x, b) => x + b.tok, 0), 2220, 'the rest was read, the repeated block of b once');
  assert.equal(f2.offset, f2.size);
  assert.equal(advanceBurn(p, f2, () => blank(), horizon, Date.now() + 5000)!.offset, f2.size, 'nothing new: nothing read');
  const late = advanceBurn(p, null, () => blank(), horizon, Date.now() - 1)!;
  assert.equal(late.offset, 0, 'past its deadline a read stops before the first block');
  writeFileSync(p, msg(at(11), 'z') + '\n');
  const f3 = advanceBurn(p, f2, () => blank(), horizon, Date.now() + 5000)!;
  assert.equal(Object.values(f3.buckets).reduce((x, b) => x + b.tok, 0), 1110, 'a file that shrank is read again from the start');
  assert.equal(advanceBurn(join(dir, 'missing.jsonl'), null, () => blank(), horizon, Date.now() + 5000), null);
});

const snap = (t: number, pct: number, resetsAt: number): QuotaSnap => ({ t, five: { pct, resetsAt: resetsAt / 1000 }, seven: { pct: 1, resetsAt: (resetsAt + 5 * 86400_000) / 1000 } });

test('burn windows: one per 5h reset the samples name, the current first, a synthetic last 5h when the reset passed, the last 24h at the end', () => {
  const reset = at(15);
  const w = burnWindows([snap(at(11), 10, reset), snap(at(11, 30), 12, reset), snap(at(7), 80, at(10)), snap(at(8), 90, at(10))], NOW);
  assert.deepEqual(w.map((x) => [x.start, x.end, x.kind]), [[at(10), at(15), 'quota'], [at(5), at(10), 'quota'], [NOW - 24 * H, NOW, '24h']]);
  assert.match(w[0].label, /10:00–15:00 \(current\)/);
  const none = burnWindows([snap(at(2), 50, at(5))], NOW);
  assert.deepEqual(none.map((x) => x.kind), ['last5h', 'quota', '24h'], 'the last reset is over: the window we are in is only known as the last 5h');
  assert.equal(none[0].end, NOW);
  assert.equal(burnWindows([], NOW).length, 2);
});

test('burn cells: tokens land in the cell of their bucket per session, sub-agents fold into their session and are counted, the busiest 10 minutes is the burst', () => {
  const win = { start: at(9), end: at(14) };
  const b = (min: number, tok: number, usd = tok / 1000) => [String(at(9) + min * M), { tok, usd }] as const;
  const files: BurnFile[] = [
    { ...blank('s1'), title: 'Upgrades', buckets: Object.fromEntries([b(0, 100), b(5, 100), b(120, 5000), b(125, 3000)]) },
    { ...blank('s1', true), buckets: Object.fromEntries([b(120, 7000)]) },
    { ...blank('s1', true), buckets: Object.fromEntries([b(125, 1000)]) },
    { ...blank('s2'), cwd: '/Users/me/delivery/fees', buckets: Object.fromEntries([b(60, 900)]) },
    { ...blank('old'), buckets: { [String(at(2))]: { tok: 99999, usd: 9 } } },
  ];
  const c = burnCells({ files, titles: { s2: 'Fees' } }, win, 60, false);
  assert.equal(c.n, 60);
  assert.equal(c.cellMs, BUCKET_MS);
  assert.equal(c.cells[0].get('s1'), 100);
  assert.equal(c.cells[24].get('s1'), 12000, 'the main and the sub-agent file of the 11:00 bucket');
  assert.deepEqual(c.sessions.map((s) => [s.id, s.title, s.tokens, s.subs]), [['s1', 'Upgrades', 16200, 2], ['s2', 'Fees', 900, 0]]);
  assert.equal(c.totalTok, 17100, 'a bucket outside the window does not count');
  assert.equal(c.sessions[0].peak, 16000, 'the best two buckets in a row');
  assert.deepEqual(c.burst && [c.burst.from, c.burst.tok, c.burst.session, c.burst.subs], [at(11), 16000, 's1', 2]);
  const wide = burnCells({ files, titles: {} }, { start: at(0), end: at(24) }, 40, true);
  assert.equal(wide.cellMs, 5 * M * Math.ceil(24 * H / 40 / (5 * M)), 'a 24h window uses wider cells');
  assert.equal(burnCells({ files, titles: {} }, { start: at(0), end: at(24) }, 40, true).sessions.find((s) => s.id === 's2')!.title, 'fees ' + 's2'.slice(0, 4), 'no title: the directory and the id');
});

test('burn: the quota cells carry the latest sample forward inside the window and stay empty before the first sample and after now', () => {
  const win = { label: '', start: at(9), end: at(14), kind: 'quota' as const };
  const q = [snap(at(9, 40), 5, at(14)), snap(at(10, 10), 20, at(14)), snap(at(8), 99, at(9))];
  const cells = quotaCells(q, win, 8, 30 * M, at(11, 45));
  assert.deepEqual(cells, [null, 5, 20, 20, 20, 20, null, null], 'nothing before the first sample, each sample carried on until the next, and the future is empty (a sample of the previous window is not used)');
});

test('burn: a stacked column draws the segments bottom-up with partial blocks on top, the biggest column fills the rows', () => {
  const col = stackColumn([{ v: 8, code: 'a' }, { v: 8, code: 'b' }], 16, 2);
  assert.deepEqual(col, [{ g: '█', code: 'a' }, { g: '█', code: 'b' }]);
  const half = stackColumn([{ v: 4, code: 'a' }], 16, 2);
  assert.deepEqual(half, [{ g: '▄', code: 'a' }, null]);
  assert.deepEqual(stackColumn([], 16, 2), [null, null]);
  assert.equal(stackColumn([{ v: 0.001, code: 'a' }], 16, 2)[0]!.g, '▁', 'a trace is never invisible');
});

const DATA = (): BurnData => {
  const b = (min: number, tok: number) => [String(at(9) + min * M), { tok, usd: tok / 100_000 }] as const;
  return {
    now: NOW,
    windows: burnWindows([snap(at(9), 0, at(14)), snap(at(10), 12, at(14)), snap(at(11), 30, at(14))], NOW),
    files: [{ ...blank('s1'), title: '📦 Upgrades', buckets: Object.fromEntries([b(0, 100000), b(60, 400000), b(120, 900000), b(125, 800000)]) }, { ...blank('s1', true), buckets: Object.fromEntries([b(120, 500000)]) }, { ...blank('s2'), title: 'Fees', buckets: Object.fromEntries([b(30, 200000)]) }],
    quota: [snap(at(9), 0, at(14)), snap(at(10), 12, at(14)), snap(at(11), 30, at(14))],
    titles: {}, pending: 0, daysRecorded: 2,
  };
};

test('burn view: quota chart, stacked burn, the annotated top burst and the table; fits 120 and 200; m switches to cost; ↑↓ pick the window', () => {
  for (const w of [120, 200]) {
    const out = burnView(DATA(), opts({ w }));
    assert.ok(widths(out.lines) <= w, 'fits ' + w + ': ' + widths(out.lines));
    const text = out.lines.join('\n');
    assert.match(text, /09:00–14:00 \(current\)/);
    assert.match(text, /reset 14:00/, 'the reset time is marked');
    assert.match(text, /quota 30% \(from 0%\)/);
    assert.match(text, /top burst 11:00–11:10 · 2\.2M tok · mostly 📦 Upgrades \(1 sub-agent\)/);
    assert.match(text, /hungriest sessions/);
    assert.match(text, /📦 Upgrades +2\.7M +\$27\.00 +93% +1 /);
    assert.ok(/[▁-█]/.test(text) && text.includes('▲'));
    assert.equal(out.count, 2, 'the current window and the last 24h to pick from');
    assert.match(out.legend, /fresh tokens/);
    assert.ok(visibleWidth(out.legend) <= 118, 'the legend is one short line');
  }
  const rulerW = (w: number) => visibleWidth(burnView(DATA(), opts({ w })).lines.find((l) => /^ +09:00 /.test(l))!.trimEnd());
  assert.ok(rulerW(120) < 80 && rulerW(200) >= 100, 'a cell is drawn wider when the width allows: ' + rulerW(120) + ' / ' + rulerW(200));
  const usd = burnView(DATA(), opts({ mode: 'waiting' }));
  assert.match(usd.legend, /cost at list prices/);
  assert.match(usd.lines.join('\n'), /\$\d+\.\d\d/);
  const second = burnView(DATA(), opts({ sel: 1 }));
  assert.match(second.lines.join('\n'), /last 24h/);
  assert.equal(burnView(DATA(), opts({ sel: 9 })).lines.join('\n').includes('hungriest sessions · last 24h'), true, 'a pick past the end is the last window');
});

test('burn view: nothing burned in the window degrades with how many days are recorded, and says when transcripts are still being read', () => {
  const none = burnView({ ...DATA(), files: [], daysRecorded: 1, pending: 3 }, opts());
  assert.match(none.lines.join(''), /not enough data yet for a burn chart \(1 day recorded\) · nothing burned in .*indexing transcripts: 3 files left/);
  const part = burnView({ ...DATA(), pending: 2 }, opts());
  assert.match(part.lines.join('\n'), /indexing transcripts: 2 files left \(the figures grow/);
});

test('burn view: the current window shows where the 5h pace ends; an earlier window shows none', () => {
  const q = [snap(at(11, 15), 10, at(14)), snap(at(11, 45), 20, at(14))];
  const data = { ...DATA(), quota: q, windows: burnWindows(q, NOW) };
  const text = burnView(data, opts({ w: 140 })).lines.join('\n');
  assert.match(text, /5h pace 20%\/h → ends ~60% \(40% left\) · 100% ~16:00 after reset/);
  const hot = [snap(at(11, 15), 40, at(14)), snap(at(11, 45), 60, at(14))];
  assert.match(burnView({ ...data, quota: hot, windows: burnWindows(hot, NOW) }, opts({ w: 140 })).lines.join('\n'), /5h pace 40%\/h → 100% ~13:00, before reset/);
  assert.doesNotMatch(burnView(data, opts({ w: 140, sel: 1 })).lines.join('\n'), /pace/);
});

test('burn reader: the view only reads the index (nothing parsed, nothing written); the indexer reads and saves it, and a file far behind it is "indexing"', () => {
  const REAL = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'sb-burn-i-'));
  const main = join(dir, 'view1.jsonl');
  writeFileSync(main, msg(REAL - 20 * M, 'a') + '\n');
  const groups = (): TranscriptGroup[] => [{ id: 'view1', main, subs: [] }];
  const dd = { now: REAL, days: 7, sessions: [], links: foldLinks([]), pinned: [] };
  const look = (): BurnData => { resetBurnMemo(); return readBurn(dd, { groups, quota: () => [] }); };
  const cached = () => readCache<{ files: Record<string, BurnFile> }>('burn')?.files[main];
  const cold = look();
  assert.equal(cold.files.length, 0, 'the view parses nothing');
  assert.equal(cached(), undefined, 'and writes nothing');
  assert.equal(cold.pending, 0, 'a few bytes behind is not worth a note');
  assert.equal(indexBurn(REAL, { groups, quota: () => [] }).pending, 0);
  assert.equal(cached()!.offset, statSync(main).size, 'the indexer saved it');
  assert.equal(look().files.length, 1, 'the view now shows the indexed file');
  // a transcript that grew by more than a megabyte since the last pass shows as "indexing" in the view, which still shows what was indexed
  appendFileSync(main, ('x'.repeat(1000) + '\n').repeat(1100));
  const behind = look();
  assert.equal(behind.pending, 1);
  assert.equal(behind.files.length, 1);
  assert.equal(indexBurn(REAL, { groups, quota: () => [] }).pending, 0);
  assert.equal(look().pending, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('burn indexer: one at a time (a live holder keeps the claim, a dead one is swept), released when done', () => {
  assert.equal(claimIndexer(111, () => true), true);
  assert.equal(indexerRunning(), false, 'pid 111 is not a live process here');
  assert.equal(claimIndexer(222, () => true), false, 'a live holder keeps it');
  assert.equal(claimIndexer(222, () => false), true, 'a dead holder is swept');
  releaseIndexer(111);
  assert.equal(claimIndexer(333, () => true), false, 'releasing someone else\'s claim does nothing');
  releaseIndexer(222);
  assert.equal(claimIndexer(333, () => true), true);
  releaseIndexer(333);
  assert.equal(runIndex(Date.now(), 444), 0, 'nothing to read: done, and the claim is gone');
  // runIndex asks the system whether the holder lives, so the holder is this very process
  assert.equal(claimIndexer(process.pid, () => true), true);
  assert.equal(runIndex(Date.now(), 444), null, 'another indexer runs');
  releaseIndexer(process.pid);
});

test('burn reader: transcripts through injected groups, cached per file on disk with the byte offset, quota from the injected samples; a new line is read, not the whole file again', () => {
  resetBurnMemo();
  const REAL = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'sb-burn-r-'));
  mkdirSync(join(dir, 's1'), { recursive: true });
  const main = join(dir, 's1.jsonl');
  const sub = join(dir, 's1', 'agent-1.jsonl');
  const old = join(dir, 'old.jsonl');
  writeFileSync(main, '{"type":"custom-title","customTitle":"Upgrades","cwd":"/x/y"}\n' + msg(REAL - 20 * M, 'a') + '\n');
  writeFileSync(sub, msg(REAL - 15 * M, 'b') + '\n');
  writeFileSync(old, msg(REAL - 20 * M, 'c') + '\n');
  utimesSync(old, new Date(REAL - 5 * 86400_000), new Date(REAL - 5 * 86400_000));
  const groups = (): TranscriptGroup[] => [{ id: 's1', main, subs: [sub] }, { id: 'old', main: old, subs: [] }];
  const deps = { groups, quota: () => [snap(REAL - H, 20, REAL + 2 * H)], budgetMs: 5000 };
  const d = readBurn({ now: Date.now(), days: 7, sessions: [{ id: 's1', title: 'Upgrades!' }], links: foldLinks([]), pinned: [] }, deps);
  assert.equal(d.files.length, 2, 'the file untouched for two days is not read');
  assert.equal(d.files.filter((f) => f.sub).length, 1);
  assert.equal(d.pending, 0);
  assert.equal(d.titles.s1, 'Upgrades!');
  assert.equal(d.windows[0].kind, 'quota');
  const cache = readCache<{ files: Record<string, BurnFile> }>('burn')!;
  assert.deepEqual(Object.keys(cache.files).sort(), [main, sub].sort());
  assert.equal(cache.files[main].offset, statSync(main).size);
  assert.equal(cache.files[main].title, 'Upgrades');
  // the transcript grows by one message and repeats the last block: only the new bytes are read, the repeat is not counted twice
  const before = Object.values(cache.files[main].buckets).reduce((x, b) => x + b.tok, 0);
  appendFileSync(main, msg(REAL - 10 * M, 'd') + '\n' + msg(REAL - 10 * M, 'd') + '\n');
  const d2 = readBurn({ now: Date.now(), days: 7, sessions: [], links: foldLinks([]), pinned: [] }, deps);
  const after = d2.files.find((f) => f.cwd === '/x/y')!;
  assert.equal(Object.values(after.buckets).reduce((x, b) => x + b.tok, 0), before + 1110);
  // a budget that is already spent leaves the file for the next call and says so
  appendFileSync(main, msg(REAL - 5 * M, 'e') + '\n');
  const d3 = readBurn({ now: Date.now(), days: 7, sessions: [], links: foldLinks([]), pinned: [] }, { ...deps, budgetMs: -1 });
  assert.equal(d3.pending, 1);
});

test('burn keys: ↑↓ pick the window, ←→ still change the view, m flips tokens / cost, and the footer and the ? menu say so', () => {
  const ctx = toCtx([], []);
  const press = (ui: UiState, ...keys: Array<string | { t: string }>) => keys.reduce((u, k) => reduceDash(u, typeof k === 'string' ? { t: 'char', ch: k } : (k as never), ctx, NOW).ui, ui);
  const onBurn = (iu: Partial<InsightsUi> = {}): UiState => ({ ...initialUi(), tab: 'insights', insightsFrom: 'agents', insights: { ...INSIGHTS_DEFAULT, view: 'burn', ...iu } });
  assert.equal(press(onBurn(), { t: 'down' }, { t: 'down' }).insights!.sel, 2);
  assert.equal(press(onBurn(), { t: 'down' }, { t: 'up' }, { t: 'up' }).insights!.sel, 0);
  assert.equal(press(onBurn(), { t: 'down' }).listOff, 0, 'no scrolling: the arrows pick');
  assert.equal(press(onBurn(), { t: 'left' }).insights!.view, 'releases');
  assert.equal(press(onBurn(), 'm').insights!.mode, 'waiting');
  assert.equal(press(onBurn({ view: 'releases' }), ']').insights!.view, 'burn');
  assert.equal(press(onBurn({ view: 'burn' }), ']').insights!.view, 'burn', 'burn is the last view');
  const f = insightsFrame(null, onBurn().insights!, { w: 130, h: 30, now: NOW, c: plain });
  assert.match(f.lines[0], /Releases +Burn/);
});
