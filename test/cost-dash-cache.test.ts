import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CostIndex, costCacheFile, costDashCacheFile, sessionCost } from '../src/cost/index.ts';
import { Collector } from '../src/dash/run.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const fixtureLines = () => readFileSync(FIX + 'transcript.real.jsonl', 'utf8').split('\n').filter(Boolean);
const NOW = Date.parse('2026-11-26T15:00:00Z');
const ONE = (2 * 2 + 461 * 10 + 53247 * 0.1 + 1235 * 4) / 1e6;
const TWO = (2 * 2 + 1252 * 10 + 186567 * 0.1 + 521 * 4) / 1e6;
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, a + ' != ' + b);

/** A temp claude dir with one project folder, and a state dir; fn runs with both env vars set. */
function withDirs(fn: (slug: string, state: string) => void): void {
  const dir = tempDir();
  const keep = { c: process.env.SWITCHBOARD_CLAUDE_DIR, s: process.env.SWITCHBOARD_STATE_DIR };
  try {
    process.env.SWITCHBOARD_CLAUDE_DIR = join(dir, 'claude');
    process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
    const slug = join(dir, 'claude', 'projects', '-w-proj');
    mkdirSync(slug, { recursive: true });
    fn(slug, join(dir, 'state'));
  } finally {
    for (const [k, v] of [['SWITCHBOARD_CLAUDE_DIR', keep.c], ['SWITCHBOARD_STATE_DIR', keep.s]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    cleanup(dir);
  }
}

test('dash cache: a second loadDash reads the saved states and does not re-read the transcript', () => {
  withDirs((slug) => {
    const p = join(slug, 'sid1.jsonl');
    copyFileSync(FIX + 'transcript.real.jsonl', p);
    const a = CostIndex.loadDash();
    near(sessionCost(a, 'sid1', p, NOW).totalUsd, ONE + TWO);
    a.save();
    assert.ok(existsSync(costDashCacheFile()));
    assert.equal(a.dirty, false);
    // same size, different bytes: a re-read would find no message at all; the cache still answers from its saved sums
    const size = statSync(p).size;
    writeFileSync(p, 'x'.repeat(size - 1) + '\n');
    assert.equal(statSync(p).size, size);
    const b = CostIndex.loadDash();
    assert.equal(b.ids, null);
    const c = sessionCost(b, 'sid1', p, NOW);
    near(c.totalUsd, ONE + TWO);
    assert.equal(c.messages, 2);
    assert.equal(c.title, '👷 Feat - Reprise occasion');
    assert.equal(b.dirty, false, 'nothing was read, nothing to save');
    // and a plain in-memory index does re-read (the control of the proof above)
    assert.equal(sessionCost(new CostIndex(), 'sid1', p, NOW).messages, 0);
  });
});

test('dash cache: an appended transcript line is picked up by the next launch', () => {
  withDirs((slug) => {
    const p = join(slug, 'sid1.jsonl');
    copyFileSync(FIX + 'transcript.real.jsonl', p);
    const a = CostIndex.loadDash();
    sessionCost(a, 'sid1', p, NOW);
    a.save();
    const extra = fixtureLines().find((l) => l.includes('msg_011ChRef9r5QJU3LPr3tvmk1'))!.replace('msg_011ChRef9r5QJU3LPr3tvmk1', 'msg_new');
    appendFileSync(p, extra + '\n');
    const b = CostIndex.loadDash();
    const before = b.files.get(p)!.offset;
    const c = sessionCost(b, 'sid1', p, NOW);
    assert.equal(c.messages, 3);
    near(c.totalUsd, ONE + TWO + TWO);
    assert.ok(b.files.get(p)!.offset > before);
    assert.equal(b.dirty, true);
    b.save();
    near(sessionCost(CostIndex.loadDash(), 'sid1', p, NOW).totalUsd, ONE + TWO + TWO);
  });
});

test('dash cache: save writes only when dirty, and drops the entries of files that no longer exist', () => {
  withDirs((slug) => {
    const keep = join(slug, 'keep.jsonl');
    const gone = join(slug, 'gone.jsonl');
    copyFileSync(FIX + 'transcript.real.jsonl', keep);
    copyFileSync(FIX + 'transcript.real.jsonl', gone);
    const a = CostIndex.loadDash();
    sessionCost(a, 'keep', keep, NOW);
    sessionCost(a, 'gone', gone, NOW);
    a.save();
    const written = () => JSON.parse(readFileSync(costDashCacheFile(), 'utf8')) as { v: number; files: Record<string, unknown> };
    assert.deepEqual(Object.keys(written().files).sort(), [gone, keep].sort());
    // not dirty: the file is not rewritten
    rmSync(costDashCacheFile());
    const b = CostIndex.loadDash();
    b.save();
    assert.equal(existsSync(costDashCacheFile()), false, 'a clean index writes nothing');
    // a deleted file is dropped on the next save, even though nobody refreshed it
    const c = CostIndex.loadDash();
    assert.equal(c.files.size, 0);
    sessionCost(c, 'keep', keep, NOW);
    sessionCost(c, 'gone', gone, NOW);
    c.save();
    rmSync(gone);
    const d = CostIndex.loadDash();
    assert.equal(d.files.size, 2);
    d.save();
    assert.deepEqual(Object.keys(written().files), [keep]);
    assert.equal(written().v, 1);
  });
});

test('dash cache: per-file semantic, the same message id in two files is counted in both, and the shared cache files are untouched', () => {
  withDirs((slug) => {
    const parent = join(slug, 'parent.jsonl');
    const fork = join(slug, 'fork.jsonl');
    copyFileSync(FIX + 'transcript.real.jsonl', parent);
    copyFileSync(FIX + 'transcript.real.jsonl', fork);
    const a = CostIndex.loadDash();
    near(sessionCost(a, 'parent', parent, NOW).totalUsd, ONE + TWO);
    near(sessionCost(a, 'fork', fork, NOW).totalUsd, ONE + TWO);
    a.save();
    const b = CostIndex.loadDash();
    assert.equal(sessionCost(b, 'parent', parent, NOW).messages, 2);
    assert.equal(sessionCost(b, 'fork', fork, NOW).messages, 2);
    // a message id repeated inside one file is still counted once (FileState.tailIds survive the save)
    const extra = fixtureLines().find((l) => l.includes('msg_011ChRef9r5QJU3LPr3tvmk1'))!;
    appendFileSync(fork, extra + '\n');
    assert.equal(sessionCost(b, 'fork', fork, NOW).messages, 2);
    // sb cost / sb report keep their own files
    assert.equal(existsSync(costCacheFile()), false);
    assert.equal(existsSync(join(costCacheFile(), '..', 'cost-ids.txt')), false);
  });
});

test('dash cache: a corrupt or foreign cache file starts empty', () => {
  withDirs((slug) => {
    mkdirSync(join(costDashCacheFile(), '..'), { recursive: true });
    writeFileSync(costDashCacheFile(), '{not json');
    assert.equal(CostIndex.loadDash().files.size, 0);
    writeFileSync(costDashCacheFile(), JSON.stringify({ v: 2, files: { x: {} } }));
    assert.equal(CostIndex.loadDash().files.size, 0);
    writeFileSync(costDashCacheFile(), JSON.stringify({ v: 1, files: { x: 7, y: {} } }));
    assert.equal(CostIndex.loadDash().files.size, 0);
  });
});

test('Collector: only the opted-in (live dashboard) collector persists its cost index, at most every 30 s, after enrich with cost', () => {
  withDirs((slug) => {
    const p = join(slug, 'sid1.jsonl');
    copyFileSync(FIX + 'transcript.real.jsonl', p);
    const t0 = 1_800_000_000_000;
    // default collector (menu bar, renderOnce, tests): in memory, never writes
    const plain = new Collector();
    assert.equal(plain.persistCost, false);
    plain.withCost = true;
    sessionCost(plain.idx, 'sid1', p, NOW);
    plain.saveCost(t0);
    assert.equal(existsSync(costDashCacheFile()), false);

    const live = new Collector(() => {}, { persistCost: true });
    assert.equal(live.persistCost, true);
    // first paint (no cost yet): nothing written
    sessionCost(live.idx, 'sid1', p, NOW);
    live.saveCost(t0);
    assert.equal(existsSync(costDashCacheFile()), false);
    live.withCost = true;
    live.saveCost(t0);
    assert.equal(existsSync(costDashCacheFile()), true);
    // a change inside 30 s is not written, one after 30 s is
    const extra = fixtureLines().find((l) => l.includes('msg_011ChRef9r5QJU3LPr3tvmk1'))!.replace('msg_011ChRef9r5QJU3LPr3tvmk1', 'msg_new');
    appendFileSync(p, extra + '\n');
    sessionCost(live.idx, 'sid1', p, NOW);
    assert.equal(live.idx.dirty, true);
    live.saveCost(t0 + 29_000);
    assert.equal(live.idx.dirty, true, 'throttled');
    live.saveCost(t0 + 30_000);
    assert.equal(live.idx.dirty, false);
    // a new launch starts from it
    const next = new Collector(() => {}, { persistCost: true });
    assert.equal(next.idx.files.get(p)?.messages, 3);
    // never throws: the state dir is now a file
    rmSync(costDashCacheFile());
    next.withCost = true;
    next.idx.dirty = true;
    const stateDir = process.env.SWITCHBOARD_STATE_DIR!;
    rmSync(stateDir, { recursive: true });
    writeFileSync(stateDir, 'a file, not a folder');
    next.saveCost(t0 + 100_000);
  });
});
