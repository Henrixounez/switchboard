import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fleetFile, readFleetCache, writeFleetCache, type FleetCache } from '../src/gitlab/cache.ts';
import { beyondFile, mergedFile, patchBeyond, readBeyond, readMerged, updateMerged, type MergedEntry } from '../src/gitlab/lot3-cache.ts';
import { parsePs, psTable, psTableAsync } from '../src/proc.ts';
import { cleanup, tempDir } from './helpers.ts';

function withState(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const dir = tempDir('sb-memo-');
    const prev = process.env.SWITCHBOARD_STATE_DIR;
    process.env.SWITCHBOARD_STATE_DIR = dir;
    try { await fn(); } finally {
      if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
      cleanup(dir);
    }
  };
}

const LONG_AGO = Date.now() - 60_000;
/** Write a file (same inode when it exists) and date it at a fixed time in the past: settled, so a memo may trust it. */
function put(path: string, text: string, mtime = LONG_AGO): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, new Date(mtime), new Date(mtime));
}

/** Date a file this process just wrote well in the past, as if it had been there a while. */
function settle(path: string): void {
  utimesSync(path, new Date(LONG_AGO), new Date(LONG_AGO));
}

const cache = (fetchedAt: number): FleetCache => ({ fetchedAt, status: 'ok', fleet: null, attemptedAt: fetchedAt, nextAt: fetchedAt + 1000, holdUntil: null, consecutiveErrors: 0 });
const merged = (iid: number, title: string): MergedEntry => ({ iid, projectPath: 'g/p', sourceBranch: 'b' + iid, targetBranch: 'master', title, url: 'u', mergedAt: null, seenAt: 1, confirmed: true, checks: 1 });

test('readFleetCache: an unchanged file gives the same object, a changed one a fresh value, a deleted one null', withState(() => {
  assert.equal(readFleetCache(), null);
  put(fleetFile(), JSON.stringify(cache(111)));
  const a = readFleetCache();
  assert.equal(a?.fetchedAt, 111);
  assert.equal(readFleetCache(), a, 'same file, same object');
  // another size, same mtime and inode: re-read
  put(fleetFile(), JSON.stringify(cache(2222)));
  const b = readFleetCache();
  assert.notEqual(b, a);
  assert.equal(b?.fetchedAt, 2222);
  // same size, another mtime: re-read
  put(fleetFile(), JSON.stringify(cache(3333)), LONG_AGO - 5000);
  assert.equal(readFleetCache()?.fetchedAt, 3333);
  // deleted: the memo is cleared, the answer is the file's absence
  rmSync(fleetFile());
  assert.equal(readFleetCache(), null);
  put(fleetFile(), JSON.stringify(cache(3333)));
  assert.equal(readFleetCache()?.fetchedAt, 3333);
}));

test('readFleetCache: a write of this process is seen at once, and a file written just now is never trusted as unchanged', withState(() => {
  writeFleetCache(cache(1111));
  assert.equal(readFleetCache()?.fetchedAt, 1111);
  writeFleetCache(cache(2222));
  assert.equal(readFleetCache()?.fetchedAt, 2222);
  // same inode, same size, same mtime, new content: only the "too fresh" rule can tell
  const t = new Date();
  writeFileSync(fleetFile(), JSON.stringify(cache(4444)));
  utimesSync(fleetFile(), t, t);
  assert.equal(readFleetCache()?.fetchedAt, 4444);
  writeFileSync(fleetFile(), JSON.stringify(cache(5555)));
  utimesSync(fleetFile(), t, t);
  assert.equal(readFleetCache()?.fetchedAt, 5555);
}));

test('readFleetCache: an unparseable file reads null and recovers when it is rewritten', withState(() => {
  put(fleetFile(), '{not json');
  assert.equal(readFleetCache(), null);
  put(fleetFile(), JSON.stringify(cache(7)));
  assert.equal(readFleetCache()?.fetchedAt, 7);
}));

test('readMerged: same object while unchanged, {} when missing, fresh after updateMerged and after an outside rewrite', withState(() => {
  assert.deepEqual(readMerged(), {});
  put(mergedFile(), JSON.stringify({ 'g/p!1': merged(1, 'one') }));
  const a = readMerged();
  assert.equal(a['g/p!1'].title, 'one');
  assert.equal(readMerged(), a);
  updateMerged((m) => { m['g/p!2'] = merged(2, 'two'); });
  settle(mergedFile());
  const b = readMerged();
  assert.notEqual(b, a);
  assert.deepEqual(Object.keys(b).sort(), ['g/p!1', 'g/p!2']);
  assert.equal(readMerged(), b);
  put(mergedFile(), JSON.stringify({ 'g/p!9': merged(9, 'nine') }));
  assert.deepEqual(Object.keys(readMerged()), ['g/p!9']);
  rmSync(mergedFile());
  assert.deepEqual(readMerged(), {});
}));

test('readBeyond: same object while unchanged, branch-health filter kept, fresh after patchBeyond and deletion', withState(() => {
  assert.deepEqual(readBeyond(), {});
  const pipe = (id: number, source: string) => ({ id, iid: id, status: 'success', sha: 'abc', createdAt: 1, webUrl: 'w', source });
  const master = { fetchedAt: 1, ref: 'master', pipelines: [pipe(1, 'push'), pipe(2, 'schedule'), pipe(3, 'parent_pipeline')] };
  put(beyondFile(), JSON.stringify({ 'g/p': { master } }));
  const a = readBeyond();
  assert.deepEqual(a['g/p'].master?.pipelines.map((p) => p.id), [1], 'scheduled and child pipelines are filtered out');
  assert.equal(readBeyond(), a);
  patchBeyond('g/p', { deploys: { fetchedAt: 5, list: [] } });
  settle(beyondFile());
  const b = readBeyond();
  assert.notEqual(b, a);
  assert.deepEqual(b['g/p'].deploys, { fetchedAt: 5, list: [] });
  assert.deepEqual(b['g/p'].master?.pipelines.map((p) => p.id), [1]);
  assert.equal(readBeyond(), b);
  rmSync(beyondFile());
  assert.deepEqual(readBeyond(), {});
}));

test('memo keys on the path: another state dir does not see the first one', async () => {
  const d1 = tempDir('sb-memo-');
  const d2 = tempDir('sb-memo-');
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  try {
    process.env.SWITCHBOARD_STATE_DIR = d1;
    put(fleetFile(), JSON.stringify(cache(1)));
    assert.equal(readFleetCache()?.fetchedAt, 1);
    process.env.SWITCHBOARD_STATE_DIR = d2;
    assert.equal(readFleetCache(), null);
    process.env.SWITCHBOARD_STATE_DIR = d1;
    assert.equal(readFleetCache()?.fetchedAt, 1);
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
    cleanup(d1);
    cleanup(d2);
  }
});

test('psTableAsync: the same rows as the sync psTable, parsed by parsePs (own pid, own parent)', async () => {
  const rows = await psTableAsync();
  const me = rows.find((r) => r.pid === process.pid);
  assert.ok(me, 'this process is in the table');
  assert.equal(me.ppid, process.ppid);
  const sync = psTable().find((r) => r.pid === process.pid);
  assert.deepEqual(me, sync);
  assert.ok(rows.length > 5);
  // the parser it shares with the sync path
  assert.deepEqual(parsePs('  12   1 ttys003\n 99 12 ??\njunk\n'), [{ pid: 12, ppid: 1, tty: 'ttys003' }, { pid: 99, ppid: 12, tty: null }]);
});
