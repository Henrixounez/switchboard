import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, statSync, mkdirSync, readFileSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CostIndex, type TranscriptGroup } from '../src/cost/index.ts';
import { quotaFile, type QuotaSnap } from '../src/cost/quota.ts';
import { stateDir } from '../src/paths.ts';
import { dayKey, lastDays } from '../src/insights/charts.ts';
import { allocate, costView, projectLabels, projectRoot, readCost, resetCostMemo, type CostData, type CostDeps } from '../src/insights/cost.ts';
import { insightsFile, readCache } from '../src/insights/store.ts';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const TEMPLATE = JSON.parse(readFileSync(FIX + 'transcript.real.jsonl', 'utf8').split('\n').find((l) => l.includes('msg_011ChRZTePeFbwHq8v3uTAgR')) as string);
/** Thursday 26 Nov 2026, local noon: the week started on Monday 23. */
const NOW = new Date(2026, 10, 26, 12).getTime();
const at = (day: number, hour = 12) => new Date(2026, 10, day, hour).toISOString();
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, a + ' != ' + b);
const rd = (days: number, now = NOW) => ({ now, days, sessions: [], links: {} as never, pinned: [] });

/** One assistant response in the real transcript shape (the real fixture line with the id, time, cwd and output tokens replaced): $dollars at Sonnet 5.5's $10 per million output tokens. */
function line(id: string, iso: string, cwd: string, dollars: number): string {
  const j = structuredClone(TEMPLATE);
  j.message.id = id;
  j.timestamp = iso;
  j.cwd = cwd;
  j.message.usage = { ...j.message.usage, input_tokens: 0, output_tokens: Math.round(dollars * 100_000), cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } };
  return JSON.stringify(j);
}

function setup() {
  const dir = tempDir();
  resetCostMemo();
  rmSync(insightsFile('cost-days'), { force: true });
  rmSync(quotaFile(), { force: true });
  let n = 0;
  const file = (name: string, lines: string[]) => { const p = join(dir, name); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, lines.length ? lines.join('\n') + '\n' : ''); return p; };
  const uid = () => 'msg_t' + ++n;
  const deps = (groups: TranscriptGroup[], extra: Partial<CostDeps> = {}): CostDeps => ({
    groups: () => groups,
    // like git: the checkout root of a cwd under /w/<name>
    gitRoot: (cwd) => { const m = /^(\/w\/[^/]+)/.exec(cwd); return m ? m[1] : null; },
    index: CostIndex.load(),
    quota: () => ({ last: null, history: [] }),
    ...extra,
  });
  return { dir, file, uid, deps };
}

test('projectRoot: a worktree suffix is dropped, git names the main checkout, the cwd is the fallback', () => {
  const git = (c: string) => (c === '/w/switchboard' ? '/w/switchboard' : c.startsWith('/w/sub/') ? '/w/sub' : null);
  assert.equal(projectRoot('/w/switchboard/.claude/worktrees/agent-abc', git), '/w/switchboard');
  assert.equal(projectRoot('/w/switchboard/.claude/worktrees/agent-abc/src', git), '/w/switchboard');
  assert.equal(projectRoot('/w/sub/packages/app', git), '/w/sub');
  assert.equal(projectRoot('/tmp/scratch', git), '/tmp/scratch');
  assert.equal(projectRoot(null, git), '');
  assert.equal(projectRoot('/w/x', () => { throw new Error('boom'); }), '/w/x');
  assert.deepEqual([...projectLabels(['/a/app', '/b/app', '/c/web', ''])], [['/a/app', 'a/app'], ['/b/app', 'b/app'], ['/c/web', 'web'], ['', '(unknown)']]);
});

test('allocate: cells add up to n, by largest remainder', () => {
  assert.deepEqual(allocate([1, 1, 1], 10), [4, 3, 3]);
  assert.deepEqual(allocate([5, 0, 5], 7), [4, 0, 3]);
  assert.deepEqual(allocate([0, 0], 5), [0, 0]);
  for (const n of [1, 2, 9, 33]) assert.equal(allocate([0.3, 7.1, 2.2, 0.01], n).reduce((a, b) => a + b, 0), n);
});

test('readCost: daily USD per project (worktree and sub-agent files fold into their main checkout), today, week since Monday, period total', () => {
  const t = setup();
  try {
    const a = t.file('p/a.jsonl', [line(t.uid(), at(22), '/w/alpha', 10), line(t.uid(), at(23), '/w/alpha', 2), line(t.uid(), at(26), '/w/alpha', 1)]);
    const aSub = t.file('p/a/subagents/agent-1.jsonl', [line(t.uid(), at(26), '/w/alpha/.claude/worktrees/x', 0.5)]);
    const wt = t.file('p/w.jsonl', [line(t.uid(), at(25), '/w/alpha/.claude/worktrees/feat', 3)]);
    const b = t.file('p/b.jsonl', [line(t.uid(), at(25), '/w/beta', 4), line(t.uid(), at(26), '/w/beta', 0.25)]);
    const d = readCost(rd(7), t.deps([{ id: 'a', main: a, subs: [aSub] }, { id: 'w', main: wt, subs: [] }, { id: 'b', main: b, subs: [] }]));
    assert.deepEqual(d.dayMs, lastDays(NOW, 7));
    assert.deepEqual(d.projects.map((p) => p.label), ['alpha', 'beta']);
    const alpha = d.projects[0];
    near(alpha.total, 10 + 2 + 1 + 0.5 + 3);
    // oldest first: Nov 20 ... Nov 26
    assert.deepEqual(alpha.byDay.map((v) => Math.round(v * 100) / 100), [0, 0, 10, 2, 0, 3, 1.5]);
    near(d.projects[1].total, 4.25);
    near(d.today, 1.5 + 0.25);
    near(d.week, 2 + 3 + 4 + 1.5 + 0.25, 1e-6);
    near(d.total, 10 + 2 + 3 + 1.5 + 4.25);
    assert.equal(d.daysRecorded, 4);
    near(d.perDay[2], 10);
  } finally { cleanup(t.dir); }
});

test('readCost: the top 5 projects keep their name, the rest fold into other; a shorter period only counts its own days', () => {
  const t = setup();
  try {
    const groups: TranscriptGroup[] = [];
    for (let i = 1; i <= 7; i++) groups.push({ id: 'g' + i, main: t.file('p/g' + i + '.jsonl', [line(t.uid(), at(26), '/w/proj' + i, i), line(t.uid(), at(20), '/w/proj' + i, 100)]), subs: [] });
    const d = readCost(rd(7), t.deps(groups));
    assert.deepEqual(d.projects.map((p) => p.label), ['proj7', 'proj6', 'proj5', 'proj4', 'proj3', 'other']);
    assert.equal(d.projects[5].other, true);
    near(d.projects[5].total, 2 + 1 + 200);
    const short = readCost(rd(3), t.deps(groups));
    near(short.total, 28);
    assert.equal(short.daysRecorded, 1);
  } finally { cleanup(t.dir); }
});

test('readCost: a copy of another file history (resumed session) is paid for once', () => {
  const t = setup();
  try {
    const hist = [line('msg_same1', at(25), '/w/alpha', 5), line('msg_same2', at(26), '/w/alpha', 1)];
    const parent = t.file('p/parent.jsonl', hist);
    for (const end = Date.now() + 25; Date.now() < end;) { /* a later birth time than the parent's */ }
    const fork = t.file('p/fork.jsonl', [...hist, line(t.uid(), at(26), '/w/alpha', 2)]);
    const d = readCost(rd(7), t.deps([{ id: 'fork', main: fork, subs: [] }, { id: 'parent', main: parent, subs: [] }]));
    near(d.total, 8);
  } finally { cleanup(t.dir); }
});

test('disk cache: a file whose size and mtime match is not parsed again, an appended one is, vanished and out-of-window files are dropped', () => {
  const t = setup();
  try {
    const now = Date.now();
    const day = (n: number) => new Date(now - n * 24 * 3600_000).toISOString();
    const a = t.file('p/a.jsonl', [line(t.uid(), day(1), '/w/alpha', 1), line(t.uid(), day(45), '/w/alpha', 7)]);
    const b = t.file('p/b.jsonl', [line(t.uid(), day(0), '/w/beta', 2)]);
    const old = t.file('p/old.jsonl', [line(t.uid(), day(0), '/w/beta', 99)]);
    const gone = t.file('p/gone.jsonl', [line(t.uid(), day(0), '/w/beta', 50)]);
    const long = new Date(now - 60 * 24 * 3600_000);
    utimesSync(old, long, long);
    const groups = [a, b, old, gone].map((p) => ({ id: p, main: p, subs: [] }));
    const spy = (idx: CostIndex) => { const calls: string[] = []; const orig = idx.refresh.bind(idx); idx.refresh = (p: string) => { calls.push(p); return orig(p); }; return calls; };
    const i1 = CostIndex.load();
    const c1 = spy(i1);
    const d1 = readCost(rd(30, now), t.deps(groups, { index: i1 }));
    assert.deepEqual([...c1].sort(), [a, b, gone].sort(), 'the stale-mtime file is never read');
    near(d1.total, 1 + 2 + 50);
    const disk = readCache<{ v: number; files: Record<string, { size: number; mtimeMs: number; project: string; byDay: Record<string, number> }> }>('cost-days');
    assert.equal(disk?.v, 1);
    assert.deepEqual(Object.keys(disk?.files ?? {}).sort(), [a, b, gone].sort());
    assert.equal(disk?.files[a].project, '/w/alpha');
    assert.deepEqual(Object.keys(disk?.files[a].byDay ?? {}), [dayKey(now - 24 * 3600_000)], 'a day outside the 30-day window is not stored');

    // second call, same files: nothing parsed, same figures
    const i2 = CostIndex.load();
    const c2 = spy(i2);
    near(readCost(rd(30, now), t.deps(groups, { index: i2 })).total, 53);
    assert.deepEqual(c2, []);

    // one file grows, one vanishes: only the grown one is read, the vanished entry is dropped
    appendFileSync(a, line(t.uid(), day(0), '/w/alpha', 1) + '\n');
    rmSync(gone);
    const i3 = CostIndex.load();
    const c3 = spy(i3);
    const d3 = readCost(rd(30, now), t.deps(groups, { index: i3 }));
    assert.deepEqual(c3, [a]);
    near(d3.total, 1 + 1 + 2);
    assert.deepEqual(Object.keys(readCache<{ files: object }>('cost-days')?.files ?? {}).sort(), [a, b].sort());
  } finally { cleanup(t.dir); }
});

test('disk cache: costs inside the window are stored per day and survive a fresh process (nothing re-read, same figures)', () => {
  const t = setup();
  try {
    const now = Date.now();
    const day = (n: number) => new Date(now - n * 24 * 3600_000).toISOString();
    const a = t.file('p/a.jsonl', [line(t.uid(), day(0), '/w/alpha', 3), line(t.uid(), day(2), '/w/alpha', 1)]);
    const g = [{ id: 'a', main: a, subs: [] }];
    const d1 = readCost(rd(7, now), t.deps(g));
    near(d1.total, 4);
    const idx = CostIndex.load();
    let reads = 0;
    const orig = idx.refresh.bind(idx);
    idx.refresh = (p: string) => { reads++; return orig(p); };
    const d2 = readCost(rd(7, now), t.deps(g, { index: idx }));
    assert.equal(reads, 0);
    assert.deepEqual(d2.perDay, d1.perDay);
    assert.deepEqual(readCache<{ files: Record<string, { byDay: object }> }>('cost-days')?.files[a].byDay, { [dayKey(now)]: 3, [dayKey(now - 2 * 24 * 3600_000)]: 1 });
  } finally { cleanup(t.dir); }
});

test('disk cache: a copy of cached history that shows up later in a fresh process is still paid for once', () => {
  const t = setup();
  try {
    const now = Date.now();
    const hist = [line('msg_h1', new Date(now).toISOString(), '/w/alpha', 5)];
    const parent = t.file('p/parent.jsonl', hist);
    const g = [{ id: 'parent', main: parent, subs: [] }];
    near(readCost(rd(7, now), t.deps(g)).total, 5);
    // a new process: its index has never seen the parent's message ids (cost-ids.txt is sb cost's, not ours)
    for (const end = Date.now() + 25; Date.now() < end;) { /* a later birth time */ }
    const fork = t.file('p/fork.jsonl', [...hist, line(t.uid(), new Date(now).toISOString(), '/w/alpha', 1)]);
    const d = readCost(rd(7, now), t.deps([{ id: 'fork', main: fork, subs: [] }, ...g], { index: CostIndex.load() }));
    near(d.total, 6);
  } finally { cleanup(t.dir); }
});

test('disk cache: a cache written with other prices, or another version, is rebuilt instead of trusted', () => {
  const t = setup();
  try {
    const now = Date.now();
    const a = t.file('p/a.jsonl', [line(t.uid(), new Date(now).toISOString(), '/w/alpha', 2)]);
    const g = [{ id: 'a', main: a, subs: [] }];
    readCost(rd(7, now), t.deps(g));
    const disk = readCache<{ v: number; prices: string; files: Record<string, { byDay: Record<string, number> }> }>('cost-days') as { v: number; prices: string; files: Record<string, { byDay: Record<string, number> }> };
    for (const bad of [{ ...disk, prices: 'old' }, { ...disk, v: 2 }]) {
      bad.files[a] = { ...disk.files[a], byDay: { [dayKey(now)]: 1000 } } as never;
      writeFileSync(insightsFile('cost-days'), JSON.stringify(bad));
      near(readCost(rd(7, now), t.deps(g)).total, 2);
    }
  } finally { cleanup(t.dir); }
});

test('disk cache: size alone or mtime alone changing is enough to read a file again; a vanished file leaves the cache even when nothing else changed', () => {
  const t = setup();
  try {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const a = t.file('p/a.jsonl', [line(t.uid(), iso, '/w/alpha', 1)]);
    const b = t.file('p/b.jsonl', [line(t.uid(), iso, '/w/beta', 2)]);
    const g = [a, b].map((p) => ({ id: p, main: p, subs: [] }));
    readCost(rd(7, now), t.deps(g));
    const spy = () => { const idx = CostIndex.load(); const calls: string[] = []; const orig = idx.refresh.bind(idx); idx.refresh = (p: string) => { calls.push(p); return orig(p); }; return { idx, calls }; };
    // same mtime, more bytes
    const before = readCache<{ files: Record<string, { mtimeMs: number }> }>('cost-days')?.files[a].mtimeMs as number;
    appendFileSync(a, line(t.uid(), iso, '/w/alpha', 4) + '\n');
    utimesSync(a, before / 1000, before / 1000);
    assert.equal(statSync(a).mtimeMs, before, 'the mtime is back to what the cache holds');
    const s1 = spy();
    near(readCost(rd(7, now), t.deps(g, { index: s1.idx })).total, 7);
    assert.deepEqual(s1.calls, [a]);
    // same bytes, another mtime
    const later = new Date(before + 5000);
    utimesSync(b, later, later);
    const s2 = spy();
    readCost(rd(7, now), t.deps(g, { index: s2.idx }));
    // a is only read to claim its message ids before b is rebuilt (see the resumed-copy test)
    assert.deepEqual([...s2.calls].sort(), [a, b].sort());
    // nothing else changes, a file vanishes
    rmSync(b);
    readCost(rd(7, now), t.deps(g.slice(0, 1)));
    assert.deepEqual(Object.keys(readCache<{ files: object }>('cost-days')?.files ?? {}), [a]);
  } finally { cleanup(t.dir); }
});

test('readCost: the shared index is saved, so a new process reads a live session from where it stopped (the file states persist)', () => {
  const t = setup();
  try {
    rmSync(join(stateDir(), 'cost-cache.json'), { force: true });
    rmSync(join(stateDir(), 'cost-ids.txt'), { force: true });
    const now = Date.now();
    const a = t.file('p/a.jsonl', [line(t.uid(), new Date(now - 3600_000).toISOString(), '/w/alpha', 1)]);
    const groups = [{ id: a, main: a, subs: [] }];
    const noIdx = () => t.deps(groups, { index: undefined });
    near(readCost(rd(30, now), noIdx()).total, 1);
    assert.equal(CostIndex.load().files.get(a)?.offset, statSync(a).size, 'the first pass saved the state at the end of the file');
    appendFileSync(a, line(t.uid(), new Date(now).toISOString(), '/w/alpha', 2) + '\n');
    resetCostMemo(); // a new process: nothing in memory, the saved state is all it has
    near(readCost(rd(30, now), noIdx()).total, 3);
    const st = CostIndex.load().files.get(a);
    assert.equal(st?.offset, statSync(a).size, 'the second pass advanced it by the appended bytes');
    assert.equal(st?.messages, 2, 'two messages counted once each, not the whole file twice');
  } finally {
    // the saved index would hand its message ids to the next test (ids repeat from msg_t1 in every test)
    rmSync(join(stateDir(), 'cost-cache.json'), { force: true });
    rmSync(join(stateDir(), 'cost-ids.txt'), { force: true });
    cleanup(t.dir);
  }
});

test('readCost: an exhausted budget builds nothing and reports the files still pending; the next call carries on', () => {
  const t = setup();
  try {
    const now = Date.now();
    const a = t.file('p/a.jsonl', [line(t.uid(), new Date(now).toISOString(), '/w/alpha', 3)]);
    const b = t.file('p/b.jsonl', [line(t.uid(), new Date(now).toISOString(), '/w/beta', 2)]);
    const g = [a, b].map((p) => ({ id: p, main: p, subs: [] }));
    const idx = CostIndex.load();
    const d1 = readCost(rd(7, now), t.deps(g, { index: idx, budgetMs: -1 }));
    assert.equal(d1.pending, 2);
    assert.equal(d1.total, 0);
    const d2 = readCost(rd(7, now), t.deps(g, { index: idx }));
    assert.equal(d2.pending, 0);
    near(d2.total, 5);
  } finally { cleanup(t.dir); }
});

test('readCost never throws: a failing listing gives an empty view and leaves the cache as it was', () => {
  const t = setup();
  try {
    const now = Date.now();
    const a = t.file('p/a.jsonl', [line(t.uid(), new Date(now).toISOString(), '/w/alpha', 3)]);
    readCost(rd(7, now), t.deps([{ id: 'a', main: a, subs: [] }]));
    const before = readFileSync(insightsFile('cost-days'), 'utf8');
    const d = readCost(rd(7, now), t.deps([], { groups: () => { throw new Error('disk gone'); } }));
    assert.equal(d.daysRecorded, 0);
    assert.equal(d.projects.length, 0);
    assert.equal(readFileSync(insightsFile('cost-days'), 'utf8'), before);
    // an unreadable path in a listing is skipped, the others still count
    const ok = readCost(rd(7, now), t.deps([{ id: 'x', main: join(t.dir, 'nope.jsonl'), subs: [] }, { id: 'a', main: a, subs: [] }]));
    near(ok.total, 3);
  } finally { cleanup(t.dir); }
});

test('quota: the last reading, the 7d peak per day over a week, memoised by the file (default reader: quota.jsonl under the state dir)', () => {
  const t = setup();
  try {
    const mk = (day: number, five: number, seven: number): QuotaSnap => ({ t: new Date(2026, 10, day, 10).getTime(), five: { pct: five, resetsAt: Math.floor(NOW / 1000) + 3600 }, seven: { pct: seven, resetsAt: Math.floor(NOW / 1000) + 86400 * 3 } });
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(quotaFile(), [mk(21, 10, 30), mk(24, 5, 55), mk(24, 20, 40), mk(26, 25, 20)].map((s) => JSON.stringify(s)).join('\n') + '\n');
    const deps = { groups: () => [] as TranscriptGroup[], index: CostIndex.load() };
    const d = readCost(rd(7), deps);
    assert.equal(d.quota?.five?.pct, 25);
    assert.equal(d.quota?.seven?.pct, 20);
    // Nov 20 .. Nov 26: no reading on 20, 22, 23, 25; 55 is the peak of the 24th; the week reset on the 26th
    assert.deepEqual(d.quota?.sevenDays, [null, 30, null, null, 55, null, 20]);
    appendFileSync(quotaFile(), JSON.stringify(mk(26, 90, 77)) + '\n');
    const d2 = readCost(rd(7), deps);
    assert.equal(d2.quota?.seven?.pct, 77);
    assert.equal(d2.quota?.sevenDays[6], 77);
    rmSync(quotaFile());
    assert.equal(readCost(rd(7), deps).quota, null);
  } finally { cleanup(t.dir); }
});

/* ------------------------------------------------------------------ renderer */

const ALLOWED = new Set(['32', '38;5;214', '31', '36', '35', '34', '90', '1']);
// real SGR, so visibleWidth sees what a terminal would
const tag = (code: string, s: string) => '\x1b[' + code + 'm' + s + '\x1b[0m';
const plain = stripSgr;
const SEGMENT = /\x1b\[([0-9;]+)m([^\x1b]*)\x1b\[0m/g;
const opts = (w: number, days = 30, now = NOW) => ({ w, h: 100, now, days, c: tag, mode: 'working' as const, sel: 0 });

function sample(days: number, nProjects = 4): CostData {
  const t = setup();
  try {
    const now = NOW;
    const groups: TranscriptGroup[] = [];
    for (let p = 1; p <= nProjects; p++) {
      const lines: string[] = [];
      for (let i = 0; i < days; i++) if ((i + p) % 3 !== 0) lines.push(line(t.uid(), new Date(now - i * 24 * 3600_000).toISOString(), '/w/project-' + p, (p * 7 + i * 3) % 40 + 1));
      groups.push({ id: 'g' + p, main: t.file('p/g' + p + '.jsonl', lines), subs: [] });
    }
    // the windows are anchored on NOW (2026), the files' mtime on the real clock: build, then re-time the data to NOW
    const idx = CostIndex.load();
    const d = readCost(rd(days, now), t.deps(groups, { index: idx }));
    assert.equal(d.pending, 0);
    return d;
  } finally { cleanup(t.dir); }
}

test('costView: at 120 and 200 columns every line fits, the projects are named in the legend, bars are scaled to the busiest day', () => {
  // mtime filter: the files are written now (2026-11-30 or later), NOW is Nov 26: the window start is earlier, so they count
  const d = sample(30);
  assert.ok(d.daysRecorded >= 20);
  for (const w of [80, 120, 150, 200, 260]) {
    const v = costView(d, opts(w));
    assert.ok(v.lines.length > 20, 'a row per day at ' + w);
    for (const l of v.lines) assert.ok(visibleWidth(plain(l)) <= w, w + ': ' + visibleWidth(plain(l)) + ' > ' + w + ' in ' + plain(l));
    assert.ok(visibleWidth(v.legend) <= w);
    for (const p of d.projects) assert.ok(v.legend.includes(p.label), 'legend names ' + p.label);
    assert.ok(v.legend.includes('▓') && v.legend.includes('▒'), 'shades as a second cue');
  }
});

test('costView: 120 stacks the blocks, 200 puts the project rows beside the bars; the header carries today, the week and the period', () => {
  const d = sample(30);
  const narrow = costView(d, opts(120)).lines.map(plain);
  const wide = costView(d, opts(200)).lines.map(plain);
  assert.ok(narrow.some((l) => l.includes('Daily cost by project') && !l.includes('By project (')), 'bars heading alone at 120');
  assert.ok(narrow.some((l) => l.startsWith(' ── By project')), 'projects heading under the bars at 120');
  assert.ok(wide.some((l) => l.includes('Daily cost by project') && l.includes('By project (')), 'side by side at 200');
  assert.ok(wide.length < narrow.length - 5, 'side by side is shorter');
  const head = narrow[0];
  assert.match(head, /Today \$[\d.]+ {3}This week \$[\d.]+ {3}Last 30 days \$\d+/);
  assert.match(head, new RegExp('Last 30 days \\$' + d.total.toFixed(d.total >= 100 ? 0 : 2).replace('.', '\\.')));
  const bars = narrow.filter((l) => /^ [A-Z][a-z] \d\d /.test(l));
  assert.equal(bars.length, 30, 'one row per day');
  // the busiest day's bar is the widest, and the daily total ends each non-empty row
  const cells = (l: string) => [...l].filter((ch) => '█▓▒░▚▞'.includes(ch)).length;
  const widest = Math.max(...bars.map(cells));
  const maxDay = d.perDay.indexOf(Math.max(...d.perDay));
  assert.equal(cells(bars[maxDay]), widest);
  assert.equal(widest, 104, 'the busiest day fills the bar area (119 columns minus label and total)');
  assert.ok(bars.every((l, i) => (d.perDay[i] > 0 ? /\$[\d.]+$/.test(l) : l.endsWith('–'))));
  // the per-project block lists every project with its total and share
  for (const p of d.projects) assert.ok(narrow.some((l) => l.includes(p.label) && /\d+%|<1%/.test(l)), p.label);
});

test('costView: colour only on glyphs from the palette, never on padding, never a background', () => {
  const d = sample(14);
  for (const w of [120, 200]) {
    const raw = costView(d, opts(w, 14)).lines;
    const codes = new Set<string>();
    for (const l of raw) for (const m of l.matchAll(SEGMENT)) {
      codes.add(m[1]);
      // the grey rules of the shared headings carry their own leading space; every other colour sits on glyphs and numbers only
      assert.ok(m[2].trim() !== '' && (m[1] === '90' || m[2] === m[2].trim()), 'coloured padding in ' + JSON.stringify(m[2]));
    }
    for (const c of codes) assert.ok(ALLOWED.has(c), 'colour ' + c + ' is not in the palette');
    assert.ok([...codes].filter((c) => c !== '90' && c !== '1').length >= 3, 'projects get their own colours');
  }
});

test('costView: too little data says so with the day count instead of drawing an empty chart', () => {
  const none = costView(readCost(rd(30), { groups: () => [], quota: () => ({ last: null, history: [] }), index: new CostIndex() }), opts(120));
  assert.ok(plain(none.lines[0]).includes('not enough data yet (0 days recorded)'));
  assert.equal(none.lines.length, 1);
  const t = setup();
  try {
    const a = t.file('p/a.jsonl', [line(t.uid(), at(26), '/w/alpha', 3)]);
    const one = readCost(rd(30), t.deps([{ id: 'a', main: a, subs: [] }]));
    assert.equal(one.daysRecorded, 1);
    const v = costView(one, opts(200));
    assert.ok(plain(v.lines[0]).includes('not enough data yet (1 day recorded)'));
    assert.ok(!v.lines.some((l) => plain(l).includes('Daily cost')), 'no chart');
    assert.ok(v.legend.length > 0);
  } finally { cleanup(t.dir); }
});

test('costView: the quota meters show the percent and the reset, a stale window reads as reset; no reading says so', () => {
  const d = sample(14);
  const q = { t: NOW - 60_000, five: { pct: 42, resetsAt: Math.floor(NOW / 1000) + 2 * 3600 + 600 }, seven: { pct: 71, resetsAt: Math.floor(NOW / 1000) - 10 }, sevenDays: [10, null, 20, 30, 40, 60, 71], proj: { five: null, seven: null } };
  const lines = costView({ ...d, quota: q }, opts(200, 14)).lines.map(plain);
  const five = lines.find((l) => l.includes('resets in 2h10'));
  assert.ok(five && five.includes('42%'));
  assert.ok(lines.some((l) => l.includes('window reset')), 'the 7d window already reset');
  const sevenLine = lines.find((l) => l.includes(' 7d  ')) as string;
  const sevenRow = sevenLine.slice(sevenLine.indexOf(' 7d  '));
  assert.ok(sevenRow.includes('0%') && !sevenRow.includes('71%'), 'a reset window does not show its old percent');
  assert.ok(lines.some((l) => l.includes('▂·▂▃▄▅▆') && l.includes('7d meter')));
  assert.ok(costView({ ...d, quota: null }, opts(120, 14)).lines.map(plain).some((l) => l.includes('no quota reading yet')));
});

test('costView: under each meter, where its pace ends (percent left, or the 100% mark before the reset); nothing while there is no pace', () => {
  const d = sample(14);
  const base = { t: NOW - 60_000, five: { pct: 42, resetsAt: Math.floor(NOW / 1000) + 2 * 3600 }, seven: { pct: 40, resetsAt: Math.floor(NOW / 1000) + 3 * 86400 }, sevenDays: [] };
  const pr = (o: object) => ({ pct: 0, resetsAt: 0, ratePerHour: 1, hitAt: null, endPct: null, fullAt: null, ...o });
  const cool = { ...base, proj: { five: pr({ ratePerHour: 10, endPct: 62, fullAt: NOW + 6 * 3600_000 }), seven: pr({ ratePerHour: 0.9, endPct: 72, fullAt: NOW + 5 * 86400_000 }) } };
  const lines = costView({ ...d, quota: cool }, opts(200, 14)).lines.map(plain);
  assert.ok(lines.some((l) => /↳ pace 10%\/h → ends ~62% \(38% left\) · 100% ~\d\d:\d\d after reset/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /↳ pace 0\.9%\/work-h → ends ~72% \(28% left\) · 100% ~\w{2,3} \d\d:\d\d after reset/.test(l)));
  const hot = { ...base, proj: { five: null, seven: pr({ ratePerHour: 3, endPct: 100, hitAt: NOW + 86400_000, fullAt: NOW + 86400_000 }) } };
  const hl = costView({ ...d, quota: hot }, opts(200, 14)).lines.map(plain);
  assert.ok(hl.some((l) => /↳ pace 3\.0%\/work-h → 100% ~\w{2,3} \d\d:\d\d, before reset/.test(l)));
  assert.ok(!hl.some((l) => l.includes('5h pace') || /↳ pace \d+%\/h/.test(l)), 'no pace for 5h: no line');
  for (const w of [60, 90]) for (const l of costView({ ...d, quota: cool }, opts(w, 14)).lines) assert.ok(visibleWidth(l) <= w, w + ': ' + visibleWidth(l));
});
