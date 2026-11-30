import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { gitlabDir, gitlabEventsFile, appendFleetEvents } from '../src/gitlab/cache.ts';
import { foldLinks } from '../src/gitlab/links.ts';
import { patchBeyond } from '../src/gitlab/lot3-cache.ts';
import type { ReleaseData } from '../src/gitlab/release.ts';
import { writeReleaseState } from '../src/gitlab/release-watch.ts';
import { visibleWidth } from '../src/dash/text.ts';
import { insightsDir, insightsFile, readCache, writeCache } from '../src/insights/store.ts';
import {
  COMPARES_PER_REFRESH, calendarStart, mergeMarks, readReleases, refreshReleases, releasesView, shortVersion, weeksFor,
  type ReleaseMark, type ReleasesData, type ReleasesProject,
} from '../src/insights/releases.ts';
import type { ReadDeps, RefreshCtx, ViewOpts } from '../src/insights/types.ts';
import { APP, CAISSE, json, router, type Route } from './gitlab-release-fixtures.ts';

/** Local-time November 2026 (the calendar is local): Fri 27 is "today". */
const L = (d: number, h = 0, m = 0): number => new Date(2026, 10, d, h, m).getTime();
const NOW = L(27, 15, 30);
const HOUR = 3600_000;
const sha = (c: string): string => c.repeat(40).slice(0, 40);
const S = { a: sha('a'), b: sha('b'), c: sha('c'), d: sha('d'), e: sha('e') };

function reset(): void {
  rmSync(gitlabDir(), { recursive: true, force: true });
  rmSync(insightsDir(), { recursive: true, force: true });
}
const readDeps = (pinned: string[], days = 30, now = NOW): ReadDeps => ({ now, days, sessions: [], links: foldLinks([]), pinned });
const plainPaint = (_code: string, s: string): string => s;
const opts = (w: number, days = 14, c = plainPaint): ViewOpts => ({ w, h: 100, now: NOW, days, c, mode: 'working', sel: 0 });

// ---- merge -------------------------------------------------------------------------------------------------------------

test('mergeMarks: one mark per sha; an exact time beats a tag date, the earliest exact wins, a v-tag beats a master label, the MR count survives', () => {
  const out = mergeMarks([
    { at: 500, version: 'master aaaaaaaa', sha: S.a, mrs: null },
    { at: 100, version: 'v1.5.0', sha: S.a, mrs: null, approx: true },
    { at: 300, version: 'v1.5.0', sha: S.a, mrs: 7 },
    { at: 250, version: 'v1.5.0', sha: S.a, mrs: null },
    { at: 900, version: 'v1.6.0', sha: S.b, mrs: null },
    { at: 50, version: 'v1.4.0', sha: S.c, mrs: null, approx: true },
  ]);
  assert.deepEqual(out, [
    { at: 900, version: 'v1.6.0', sha: S.b, mrs: null },
    { at: 250, version: 'v1.5.0', sha: S.a, mrs: 7 },
    { at: 50, version: 'v1.4.0', sha: S.c, mrs: null, approx: true },
  ]);
});

test('week count follows the period; the calendar opens on a Monday', () => {
  assert.deepEqual([7, 14, 30].map(weeksFor), [4, 5, 6]);
  const first = calendarStart(NOW, 5);
  assert.equal(new Date(first).getDay(), 1, 'Monday');
  assert.equal(new Date(first).getDate(), 26, 'four weeks before Mon 23 Nov: Mon 26 Oct');
  assert.equal(shortVersion('v1.236.0'), '1.236');
  assert.equal(shortVersion('v1.107.2'), '1.107.2');
  assert.equal(shortVersion('master abc'), 'master abc');
});

// ---- reader ------------------------------------------------------------------------------------------------------------

const lane = (project: string, over: Partial<ReleaseData>): ReleaseData => ({
  project, fetchedAt: NOW, complete: true, holdUntil: null, masterSha: null, staging: null, production: null, notOnStaging: null,
  candidate: null, tags: [], mrBySha: {}, errors: [], ...over,
});
const event = (project: string, env: 'staging' | 'production', at: number, version: string, s: string) => ({
  id: 'rel-' + at + '-deployed', at, type: 'release-deployed' as const, mr: '', projectPath: project, env, version, pipelineId: 1, sha: s, job: 'deploy:' + env, url: 'https://gitlab.example/job/1',
});

function seedSources(): void {
  writeCache('releases', {
    v: 1,
    [APP]: {
      fetchedAt: NOW,
      prod: [{ at: L(24, 10), version: 'v1.234.0', sha: S.a, mrs: 12 }],
      staging: [{ at: L(24, 9), version: 'master 11111111', sha: sha('1') }],
    },
  });
  appendFleetEvents([
    event(APP, 'production', L(25, 9), 'v1.235.0', S.b),
    event(APP, 'production', L(24, 10, 30), 'v1.234.0', S.a), // the same release, seen later by the watcher
    event(APP, 'staging', L(25, 8), 'master 22222222', sha('2')),
    event('some/other', 'production', L(25, 9), 'v9.0.0', S.e),
  ], 100);
  patchBeyond(APP, {
    deploys: {
      fetchedAt: NOW,
      list: [
        { id: 1, environment: 'prod', status: 'success', ref: 'v1.236.0', sha: S.c, createdAt: L(26, 8, 5) },
        { id: 2, environment: 'prod', status: 'success', ref: 'v1.236.0', sha: S.c, createdAt: L(26, 8) }, // another deploy job of the same release
        { id: 3, environment: '9751', status: 'success', ref: 'refs/merge-requests/9751/head', sha: sha('3'), createdAt: L(26, 9) }, // a review app
        { id: 4, environment: 'prod', status: 'failed', ref: 'v1.999.0', sha: S.e, createdAt: L(26, 9) },
        { id: 5, environment: 'staging', status: 'success', ref: 'master', sha: sha('4'), createdAt: L(26, 11) },
      ],
    },
  });
  writeReleaseState({
    watch: {},
    lanes: {
      [APP]: lane(APP, { production: { sha: S.d, ref: 'v1.237.0', tag: 'v1.237.0', at: L(27, 8) } }),
      // gitops production: the position has no time, the tag's commit date stands in for it
      [CAISSE]: lane(CAISSE, {
        production: { sha: sha('f'), ref: 'v1.107.0', tag: 'v1.107.0' },
        tags: [{ name: 'v1.107.0', sha: sha('f'), at: L(27, 3, 3) }, { name: 'v1.106.0', sha: sha('9'), at: L(26, 17, 40) }, { name: '1.106.0', sha: sha('8'), at: L(26, 17, 40) }],
      }),
    },
  });
}

test('readReleases merges the cache, the watcher events, lot 3 deployments and the lane by sha', () => {
  reset();
  seedSources();
  const d = readReleases(readDeps([APP, CAISSE]));
  const app = d.projects.find((p) => p.project === APP)!;
  assert.equal(app.label, 'LokkiApp');
  assert.deepEqual(app.prod.map((m) => [m.version, m.at, m.mrs]), [
    ['v1.237.0', L(27, 8), null],
    ['v1.236.0', L(26, 8), null], // two deploy jobs: the earliest
    ['v1.235.0', L(25, 9), null],
    ['v1.234.0', L(24, 10), 12], // cache + event: one mark, the MR count kept, the earliest time
  ]);
  assert.ok(app.prod.every((m) => m.approx === undefined), 'every time here is a real deploy time');
  assert.deepEqual(app.staging.map((m) => m.at), [L(26, 11), L(25, 8), L(24, 9)], 'a review app, a failed deploy and another project do not count');
  const caisse = d.projects.find((p) => p.project === CAISSE)!;
  assert.deepEqual(caisse.prod.map((m) => [m.version, m.at, m.approx]), [['v1.107.0', L(27, 3, 3), true]]);
  assert.deepEqual(caisse.staging.map((m) => m.version), ['v1.107.0', 'v1.106.0'], 'gitops: each v-tag is a staging deploy, the stray 1.106.0 is not');
  assert.equal(d.daysRecorded, 4, 'distinct days with a release or a deploy: 24, 25, 26, 27');
});

test('readReleases never throws: a corrupt cache, a cache of the wrong shape, no file at all', () => {
  reset();
  assert.deepEqual(readReleases(readDeps([APP])).projects.map((p) => [p.prod.length, p.staging.length]), [[0, 0]]);
  mkdirSync(dirname(insightsFile('releases')), { recursive: true });
  writeFileSync(insightsFile('releases'), 'not json {');
  assert.equal(readReleases(readDeps([APP])).daysRecorded, 0);
  writeCache('releases', { v: 1, [APP]: { prod: 'x', staging: [null, { at: 'y' }] }, other: 7 });
  const d = readReleases(readDeps([APP]));
  assert.deepEqual(d.projects[0].prod, []);
  assert.deepEqual(d.projects[0].staging, []);
});

test('readReleases re-reads when a source file changes (memoised by mtime and size, not forever)', () => {
  reset();
  writeCache('releases', { v: 1, [APP]: { fetchedAt: 1, prod: [{ at: L(26, 8), version: 'v1.1.0', sha: S.a, mrs: null }], staging: [] } });
  assert.equal(readReleases(readDeps([APP])).projects[0].prod.length, 1);
  assert.equal(readReleases(readDeps([APP])).projects[0].prod.length, 1, 'unchanged: same answer');
  writeCache('releases', { v: 1, [APP]: { fetchedAt: 1, prod: [{ at: L(26, 8), version: 'v1.1.0', sha: S.a, mrs: null }, { at: L(25, 8), version: 'v1.0.0', sha: S.b, mrs: null }], staging: [] } });
  assert.equal(readReleases(readDeps([APP])).projects[0].prod.length, 2);
  appendFleetEvents([event(APP, 'production', L(27, 8), 'v1.2.0', S.c)], 100);
  assert.equal(readReleases(readDeps([APP])).projects[0].prod.length, 3, 'a new watcher event shows');
});

// ---- renderer ----------------------------------------------------------------------------------------------------------

const mark = (at: number, version: string, s: string, mrs: number | null): ReleaseMark => ({ at, version, sha: s, mrs });
const APPD: ReleasesProject = {
  project: APP, label: 'LokkiApp',
  prod: [
    mark(L(27, 9, 37), 'v1.236.0', S.a, 7),
    mark(L(26, 10), 'v1.235.0', S.b, 3),
    mark(L(26, 8), 'v1.234.0', S.c, null),
    mark(L(20, 10), 'v1.233.0', S.d, 5),
  ],
  staging: [L(27, 8), L(27, 7), L(26, 12), L(23, 11)].map((at, i) => ({ at, version: 'master', sha: sha(String(i + 1)) })),
};
const CAISSED: ReleasesProject = { project: CAISSE, label: 'lokki-caisse', prod: [mark(L(25, 9), 'v1.107.0', S.e, 4)], staging: [] };
const DATA: ReleasesData = { projects: [APPD, CAISSED], daysRecorded: 6 };
const ONE: ReleasesData = { projects: [APPD], daysRecorded: 6 };

test('renderer: every line fits the width, from 40 to 260 columns, for every period', () => {
  for (const w of [40, 60, 120, 160, 200, 260]) {
    for (const days of [7, 14, 30]) {
      for (const data of [DATA, ONE, { projects: [], daysRecorded: 0 }]) {
        const out = releasesView(data, opts(w, days));
        for (const l of out.lines) assert.ok(visibleWidth(l) <= w, 'w=' + w + ' days=' + days + ' (' + visibleWidth(l) + '): ' + l);
      }
    }
  }
  assert.equal(releasesView(DATA, opts(120)).legend.includes('\n'), false);
  assert.ok(visibleWidth(' ' + releasesView(DATA, opts(120)).legend) <= 120, 'the legend is one line that fits 120 columns');
});

test('renderer: a day cell sits under its weekday: production mark, MR count, staging count, today, blank future', () => {
  const lines = releasesView(ONE, opts(120, 14)).lines;
  const head = lines.find((l) => /^\s+Mon\s+Tue\s+Wed/.test(l))!;
  const col = (name: string) => head.indexOf(name) - 1 + 4; // a cell: marker, 2-digit day, space, then the marks
  const i23 = lines.findIndex((l) => l.startsWith(' 23 Nov'));
  const row = lines[i23];
  const stg = lines[i23 + 1];
  assert.ok(row.startsWith('▲1.236 ×7', col('Fri')), 'Fri 27: one release, 7 MRs rode along');
  assert.ok(stg.startsWith('△2', col('Fri')), 'two staging deploys that day');
  assert.ok(row.startsWith('▲2 ×3+', col('Thu')), 'Thu 26: two releases, one of them with an unknown MR count');
  assert.ok(stg.startsWith('△1', col('Thu')));
  assert.ok(stg.startsWith('△1', col('Mon')) && !row.startsWith('▲', col('Mon')), 'Mon 23: staging only');
  assert.ok(row.includes('▸27'), 'today is marked');
  assert.equal(stg[col('Wed')], '·', 'Wed 25: nothing happened: a blank dot');
  assert.equal(row.slice(head.indexOf('Sat') - 1).trim(), '', 'the future is blank');
  assert.equal(stg.slice(head.indexOf('Sat') - 1).trim(), '', 'no dots in the future');
  // a past week with a release in the oldest row: 20 Nov (Fri) sits in the 16 Nov row
  const i16 = lines.findIndex((l) => l.startsWith(' 16 Nov'));
  assert.ok(lines[i16].startsWith('▲1.233 ×5', col('Fri')));
});

test('renderer: the week rows follow the period', () => {
  for (const [days, weeks] of [[7, 4], [14, 5], [30, 6]] as const) {
    const rows = releasesView(ONE, opts(120, days)).lines.filter((l) => /^ \d{2} [A-Z][a-z]{2} /.test(l));
    assert.equal(rows.length, weeks, days + ' days');
  }
});

test('renderer: the list is newest first with MRs, the staging deploys in between and the gap since the previous release', () => {
  const lines = releasesView(ONE, opts(120, 14)).lines;
  const at = (v: string) => lines.findIndex((l) => l.includes('▲ ' + v));
  assert.ok(at('v1.236.0') > 0 && at('v1.236.0') < at('v1.235.0') && at('v1.235.0') < at('v1.234.0') && at('v1.234.0') < at('v1.233.0'), 'newest first');
  const l236 = lines[at('v1.236.0')];
  assert.match(l236, /×7 MRs/);
  assert.match(l236, /△3 deploys/, 'staging between Thu 10:00 and Fri 09:37: Thu 12:00, Fri 07:00, Fri 08:00');
  assert.match(l236, /\+23h37/);
  assert.match(l236, /Fri 27 Nov 09:37/);
  assert.match(lines[at('v1.234.0')], /v1\.234\.0\s+·\s+△1 deploy\s+\+5d22h/, 'an MR count not worked out yet is a dot');
  assert.match(lines[at('v1.233.0')], /×5 MRs\s+·\s+·/, 'the oldest known release has no previous one');
  assert.ok(visibleWidth(lines[at('v1.236.0')]) <= 120);
});

test('renderer: two projects side by side from 200 columns, stacked below; wider cells show more', () => {
  const wide = releasesView(DATA, opts(200, 14)).lines;
  const heading = wide.find((l) => l.includes('── LokkiApp'))!;
  assert.ok(heading.includes('── lokki-caisse') || heading.indexOf('lokki-caisse') >= 0, 'both projects on one heading line');
  assert.ok(heading.includes('│'));
  assert.ok(wide.some((l) => l.includes('▲1.236') && l.includes('▲1.107')), 'one line carries both projects: LokkiApp 1.236 on the left, lokki-caisse 1.107 on the right');
  const narrow = releasesView(DATA, opts(160, 14)).lines;
  assert.equal(narrow.filter((l) => l.includes('── ')).length, 2, 'two headings stacked');
  assert.ok(narrow.every((l) => !l.includes('│')));
  // a wider cell shows what a narrow one cannot: the MR count at 120 columns, only the version at 200 side by side, a bare mark at 60
  assert.ok(releasesView(ONE, opts(120, 14)).lines.some((l) => l.includes('▲1.236 ×7')));
  assert.ok(releasesView(ONE, opts(250, 14)).lines.some((l) => l.includes('▲1.236 ×7')));
  assert.ok(releasesView(ONE, opts(120, 14)).lines.some((l) => l.includes('△2 staging')), 'room for the word');
  assert.ok(releasesView(DATA, opts(200, 14)).lines.every((l) => !l.includes('△2 staging')), 'side by side: the count only');
  assert.ok(releasesView(ONE, opts(60, 14)).lines.some((l) => /▲/.test(l)), 'even narrow, a release day shows a mark');
});

test('renderer: colour only on glyphs, never on padding, never a background', () => {
  const painted: Array<[string, string]> = [];
  const c = (code: string, s: string): string => { painted.push([code, s]); return '<' + code + '>' + s + '</>'; };
  releasesView(DATA, opts(200, 30, c));
  releasesView(ONE, opts(120, 14, c));
  assert.ok(painted.length > 20);
  for (const [code, text] of painted) {
    assert.ok(text.trim() !== '', 'colouring whitespace: ' + JSON.stringify([code, text]));
    assert.ok(['1;32', '1', '90', '32', '36'].includes(code), 'unexpected colour ' + code);
  }
  const glyphs = painted.filter(([code]) => code === '1;32' || code === '32' || code === '36').map(([, t]) => t);
  assert.ok(glyphs.every((t) => /^[▲△▸]$/.test(t)), 'the colours sit on ▲ △ ▸ only: ' + [...new Set(glyphs)].join(' '));
});

test('renderer: too little data says so instead of drawing an empty chart', () => {
  const none = releasesView({ projects: [{ project: APP, label: 'LokkiApp', prod: [], staging: [] }], daysRecorded: 0 }, opts(120));
  assert.deepEqual(none.lines, [' not enough data yet for releases (0 days recorded)']);
  // releases exist, none in the weeks shown: the message and the empty frame
  const old = new Date(2026, 8, 1, 10).getTime();
  const frame = releasesView({ projects: [{ project: APP, label: 'LokkiApp', prod: [mark(old, 'v1.100.0', S.a, 2)], staging: [] }], daysRecorded: 1 }, opts(120, 14)).lines;
  assert.match(frame[0], /not enough data yet .* \(1 day recorded\)/);
  assert.ok(frame.some((l) => /^\s+Mon\s+Tue/.test(l)), 'the weekday header is drawn');
  assert.equal(frame.filter((l) => /^ \d{2} [A-Z][a-z]{2} /.test(l)).length, 5);
  assert.ok(frame.some((l) => l.includes('no production release in this window')));
  assert.ok(frame.every((l) => !l.includes('▲') && !l.includes('△')));
});

// ---- refresher ---------------------------------------------------------------------------------------------------------

const TAGS = json('release-tags-lokkiapp.real.json');
const tagSha = (name: string): string => TAGS.find((t: any) => t.name === name).commit.id;
const DEP_PROD = json('release-deployments-lokkiapp-prod.real.json')[0];
const DEP_STG = json('release-deployments-lokkiapp-staging.real.json')[0];
/** The real deployment record with other values (never other fields). */
const dep = (base: any, id: number, ref: string, s: string, at: number): any => ({ ...base, id, ref, sha: s, created_at: new Date(at).toISOString() });
const PROD_DEPS = [
  dep(DEP_PROD, 5, 'v1.236.0', tagSha('v1.236.0'), L(27, 8, 37)),
  dep(DEP_PROD, 4, 'v1.235.0', tagSha('v1.235.0'), L(26, 11, 2)),
  dep(DEP_PROD, 3, 'v1.235.0', tagSha('v1.235.0'), L(26, 11)), // a second deploy job of the same release
  dep(DEP_PROD, 2, 'v1.234.0', tagSha('v1.234.0'), L(24, 18)),
  dep(DEP_PROD, 1, 'v1.233.0', tagSha('v1.233.0'), L(23, 16)),
];
const STG_DEPS = [
  dep(DEP_STG, 12, 'master', sha('7'), L(27, 14)),
  dep(DEP_STG, 11, 'master', sha('8'), L(26, 9)),
  dep(DEP_STG, 10, 'master', sha('6'), new Date(2026, 8, 1).getTime()), // older than the calendar: not kept
];
const CMP = json('release-compare-lokkiapp.real.json');
/** What the real compare holds: 30 merges on the first-parent line, each "See merge request lokki-app/LokkiApp!N" with its own N. */
const CMP_MRS = 30;
const DEP_PATH = (env: string) => new RegExp('LokkiApp/deployments\\?environment=' + env + '&status=success&order_by=created_at&sort=desc&per_page=100$');
const TAGS_ROUTE: Route = [/LokkiApp\/repository\/tags\?per_page=50$/, { body: TAGS }];
const appRoutes = (over: Route[] = [], cmp: unknown = CMP): Route[] => [
  ...over,
  TAGS_ROUTE,
  [DEP_PATH('prod'), { body: PROD_DEPS }],
  [DEP_PATH('staging'), { body: STG_DEPS }],
  [/LokkiApp\/repository\/compare\?/, { body: cmp }],
];
const ctx = (glab: RefreshCtx['glab'], o: Partial<RefreshCtx> = {}): RefreshCtx => ({ glab, now: NOW, pinned: [APP], days: 30, maxReads: 8, ...o });
const cacheOf = (project: string): any => (readCache<any>('releases') ?? {})[project];
const marksOf = (project: string): Array<[string, number | null]> => cacheOf(project).prod.map((m: any) => [m.version, m.mrs]);
const compares = (paths: string[]): string[] => paths.filter((p) => p.includes('/repository/compare?'));

test('refresh: tags, one deployments read per environment, then the compare of the 3 newest releases, newest first, inside the budget', async () => {
  reset();
  const r = router(appRoutes());
  const reads = await refreshReleases(ctx(r.deps));
  assert.equal(reads, 6);
  assert.equal(r.calls.length, 6, 'the reads reported are the calls made');
  const paths = r.paths();
  assert.deepEqual(paths.slice(0, 3), [
    'projects/lokki-app/LokkiApp/repository/tags?per_page=50',
    'projects/lokki-app/LokkiApp/deployments?environment=prod&status=success&order_by=created_at&sort=desc&per_page=100',
    'projects/lokki-app/LokkiApp/deployments?environment=staging&status=success&order_by=created_at&sort=desc&per_page=100',
  ]);
  assert.equal(COMPARES_PER_REFRESH, 3);
  assert.deepEqual(compares(paths).map((p) => p.replace(/^.*from=(\w{8})\w+&to=(\w{8}).*$/, '$1..$2')), [
    tagSha('v1.235.0').slice(0, 8) + '..' + tagSha('v1.236.0').slice(0, 8),
    tagSha('v1.234.0').slice(0, 8) + '..' + tagSha('v1.235.0').slice(0, 8),
    tagSha('v1.233.0').slice(0, 8) + '..' + tagSha('v1.234.0').slice(0, 8),
  ], 'each release from the previous production release to itself');
  assert.ok(r.calls.every((a) => a[a.indexOf('-X') + 1] === 'GET'), 'GET only');
  const c = readCache<any>('releases');
  assert.equal(c.v, 1);
  assert.equal(c[APP].fetchedAt, NOW);
  assert.deepEqual(marksOf(APP), [['v1.236.0', CMP_MRS], ['v1.235.0', CMP_MRS], ['v1.234.0', CMP_MRS], ['v1.233.0', null]], 'the 4th new release waits for the next refresh; the doubled deploy is one release');
  assert.equal(cacheOf(APP).prod[1].at, L(26, 11), 'the earliest deploy job is the release time');
  assert.deepEqual(cacheOf(APP).staging.map((m: any) => m.at), [L(27, 14), L(26, 9)], 'staging older than the calendar is not kept');
  // the reader gives the same marks back
  const d = readReleases(readDeps([APP]));
  assert.deepEqual(d.projects[0].prod.map((m) => m.version), ['v1.236.0', 'v1.235.0', 'v1.234.0', 'v1.233.0']);
});

test('refresh: an MR count is kept by sha and never recomputed; the next refresh only reads what is new', async () => {
  reset();
  await refreshReleases(ctx(router(appRoutes()).deps));
  const empty = { commits: [], commit: null, compare_timeout: false };
  const r2 = router(appRoutes([], empty));
  const reads = await refreshReleases(ctx(r2.deps, { now: NOW + HOUR }));
  assert.equal(reads, 4, 'tags, 2 deployments, and the one release that has no count yet');
  assert.deepEqual(compares(r2.paths()).map((p) => p.replace(/^.*from=(\w{8})\w+&to=(\w{8}).*$/, '$1..$2')), [tagSha('v1.232.0').slice(0, 8) + '..' + tagSha('v1.233.0').slice(0, 8)], 'the oldest one starts from the tag below it');
  assert.deepEqual(marksOf(APP), [['v1.236.0', CMP_MRS], ['v1.235.0', CMP_MRS], ['v1.234.0', CMP_MRS], ['v1.233.0', 0]], 'earlier counts untouched');
  const r3 = router(appRoutes([], empty));
  assert.equal(await refreshReleases(ctx(r3.deps, { now: NOW + 2 * HOUR })), 3, 'nothing new to compare: the 3 list reads only');
  assert.deepEqual(compares(r3.paths()), []);
});

test('refresh: at most 3 compares per refresh whatever the budget, and never more reads than maxReads', async () => {
  reset();
  const more = [dep(DEP_PROD, 6, 'v1.237.0', sha('9'), L(27, 12)), ...PROD_DEPS];
  const r = router(appRoutes([[DEP_PATH('prod'), { body: more }]]));
  const reads = await refreshReleases(ctx(r.deps, { maxReads: 50 }));
  assert.equal(compares(r.paths()).length, 3);
  assert.equal(reads, 6);
  const tight = router(appRoutes());
  reset();
  assert.equal(await refreshReleases(ctx(tight.deps, { maxReads: 2 })), 2);
  assert.equal(tight.calls.length, 2, 'tags and the production deployments first');
  assert.deepEqual(tight.paths().map((p) => /tags|environment=prod/.exec(p)?.[0]), ['tags', 'environment=prod']);
  assert.deepEqual(marksOf(APP).map((m) => m[1]), [null, null, null, null]);
  reset();
  const five = router(appRoutes());
  assert.equal(await refreshReleases(ctx(five.deps, { maxReads: 4 })), 4);
  assert.equal(compares(five.paths()).length, 1, 'what the list reads leave is spent on compares');
  assert.equal(await refreshReleases(ctx(router(appRoutes()).deps, { maxReads: 0, now: NOW + HOUR })), 0);
});

test('refresh: a release starts at the previous production release, not the previous tag; one older than the calendar is never compared', async () => {
  reset();
  // v1.235.0 was never deployed to production: v1.236.0 carries its commits too
  const skip = [PROD_DEPS[0], PROD_DEPS[3]];
  const r = router(appRoutes([[DEP_PATH('prod'), { body: skip }]]));
  await refreshReleases(ctx(r.deps));
  assert.deepEqual(compares(r.paths()).map((p) => p.replace(/^.*from=(\w{8})\w+&to=(\w{8}).*$/, '$1..$2')), [
    tagSha('v1.234.0').slice(0, 8) + '..' + tagSha('v1.236.0').slice(0, 8),
    tagSha('v1.233.0').slice(0, 8) + '..' + tagSha('v1.234.0').slice(0, 8),
  ]);
  // a release from long ago, cached without a count: out of the calendar, no read
  reset();
  writeCache('releases', { v: 1, [APP]: { fetchedAt: 1, prod: [{ at: new Date(2026, 8, 1).getTime(), version: 'v1.231.0', sha: tagSha('v1.231.0'), mrs: null }], staging: [] } });
  const old = router(appRoutes([[DEP_PATH('prod'), { body: [] }]]));
  assert.equal(await refreshReleases(ctx(old.deps)), 3);
  assert.deepEqual(compares(old.paths()), []);
});

test('refresh: the MR count is of distinct MRs: two commits titled "(!77)" are one MR', async () => {
  reset();
  const cc = JSON.parse(JSON.stringify(json('release-compare-caisse.real.json'))); // 6 squash commits; values changed, never fields added
  cc.commits[0].title += ' (!77)';
  cc.commits[1].title += ' (!77)';
  await refreshReleases(ctx(router(appRoutes([], cc)).deps));
  assert.deepEqual(marksOf(APP).map((m) => m[1]), [5, 5, 5, null]);
});

test('refresh: a failed read keeps the cache as it was', async () => {
  reset();
  await refreshReleases(ctx(router(appRoutes()).deps));
  const before = readFileSync(insightsFile('releases'), 'utf8');
  const down = router([]); // every route answers 404
  const reads = await refreshReleases(ctx(down.deps, { now: NOW + 3 * HOUR }));
  assert.equal(reads, 3, 'the failed reads are counted');
  assert.equal(readFileSync(insightsFile('releases'), 'utf8'), before, 'byte for byte');
  assert.deepEqual(readReleases(readDeps([APP])).projects[0].prod.map((m) => m.version), ['v1.236.0', 'v1.235.0', 'v1.234.0', 'v1.233.0']);
  // a partial failure: tags answer, the deployments do not: what was cached stays, the new tags land
  const half = router([TAGS_ROUTE]);
  await refreshReleases(ctx(half.deps, { now: NOW + 4 * HOUR }));
  assert.equal(marksOf(APP).length, 4);
  assert.equal(marksOf(APP)[0][1], CMP_MRS);
});

test('refresh: a rate limit stops the reads', async () => {
  reset();
  const r = router(appRoutes([[/LokkiApp\/repository\/tags/, { status: 429, body: { message: 'rate limit' }, headers: { 'retry-after': '60' } }]]));
  assert.equal(await refreshReleases(ctx(r.deps)), 1);
  assert.equal(r.calls.length, 1);
  assert.equal(existsSync(insightsFile('releases')), false, 'nothing known, nothing written');
});

test('refresh: a compare that fails is retried twice, then left alone; a timed-out compare counts too', async () => {
  reset();
  const per: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = router(appRoutes([[/LokkiApp\/repository\/compare\?/, i % 2 ? { body: { compare_timeout: true, commits: [] } } : { status: 500, body: { message: 'boom' } }]]));
    await refreshReleases(ctx(r.deps, { now: NOW + i * HOUR }));
    per.push(compares(r.paths()).length);
  }
  assert.deepEqual(per, [3, 3, 1, 1, 0, 0], 'the three newest twice, then the 4th twice, then nothing');
  assert.deepEqual(marksOf(APP).map((m) => m[1]), [null, null, null, null]);
});

test('refresh: a gitops project (lokki-caisse) reads its tags only; each tag is a staging deploy', async () => {
  reset();
  const r = router([[/lokki-caisse\/repository\/tags\?per_page=50$/, { body: json('release-tags-caisse.real.json') }]]);
  const reads = await refreshReleases(ctx(r.deps, { pinned: [CAISSE] }));
  assert.equal(reads, 1, 'no deployments to read: production is a gitops file');
  assert.equal(r.paths()[0], 'projects/lokki-app/lokki-caisse/repository/tags?per_page=50');
  const c = cacheOf(CAISSE);
  assert.deepEqual(c.prod, []);
  assert.equal(c.staging.length, 10);
  assert.ok(c.staging.every((m: any) => m.approx === true && /^v1\./.test(m.version)));
  // a project without a release profile is never read
  const none = router([]);
  assert.equal(await refreshReleases(ctx(none.deps, { pinned: ['some/other'] })), 0);
  assert.equal(none.calls.length, 0);
});

test('refresh: watcher events and the lane position are folded into the cache (events.jsonl rolls over, the cache does not)', async () => {
  reset();
  appendFleetEvents([event(APP, 'production', L(26, 9), 'v1.235.0', S.b), event(APP, 'staging', L(26, 8), 'master 22222222', sha('2'))], 100);
  const r = router([]);
  assert.equal(await refreshReleases(ctx(r.deps, { maxReads: 0 })), 0);
  assert.equal(r.calls.length, 0);
  rmSync(gitlabEventsFile());
  const d = readReleases(readDeps([APP]));
  assert.deepEqual(d.projects[0].prod.map((m) => m.version), ['v1.235.0']);
  assert.equal(d.projects[0].staging.length, 1);
  assert.equal(existsSync(gitlabDir()), true);
});

test('refresh then render: the figures of the cache reach the calendar', async () => {
  reset();
  await refreshReleases(ctx(router(appRoutes()).deps));
  const d = readReleases(readDeps([APP]));
  const lines = releasesView(d, opts(120, 14)).lines;
  assert.ok(lines.some((l) => l.includes('▲1.236 ×30')), 'Fri 27: the release and the MRs that rode along');
  assert.ok(lines.some((l) => /v1\.235\.0\s+×30 MRs/.test(l)));
});
