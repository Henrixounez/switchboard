import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Job } from '../src/gitlab/types.ts';
import { chainCells, RAIL_WIDE, railRows, type RailView } from '../src/dash/rail.ts';

// The release rail in words (owner, 2026-11-27): chips instead of arrows, counts instead of glyph strips.

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
let n = 0;
const job = (name: string, stage: string, status: Job['status']): Job => ({ id: ++n, name, stage, status, startedAt: null, finishedAt: null, queuedDuration: null, duration: null, retried: false, allowFailure: false, manual: false, failureReason: null, webUrl: null });
const builds = (s: Job['status'][]) => ['ios', 'android', 'macos', 'windows', 'a', 'b'].slice(0, s.length).map((x, i) => job(i < 4 ? 'build:' + x : 'pkg:' + x, 'package', s[i]));

test('chainCells: counts and words, a running group shows ●, a failed job is named', () => {
  const dep = [job('deploy:app', 'deploy', 'success'), job('deploy:web', 'deploy', 'success')];
  assert.equal(chainCells([...builds(['success', 'success', 'success', 'success', 'success', 'success']), ...dep]), 'builds 6/6 ✓ · deploy 2/2 ✓');
  assert.equal(chainCells([...builds(['success', 'success', 'success', 'success', 'running', 'created']), job('deploy:app', 'deploy', 'created')]), 'builds 4/6 ● · deploy 0/1 ○');
  assert.equal(chainCells([...builds(['success', 'success', 'success', 'success', 'failed', 'success']), ...dep]), 'builds 5/6 ✗ (pkg:a) · deploy 2/2 ✓');
  assert.equal(chainCells([job('build:ios', 'package', 'failed'), job('build:android', 'package', 'success')]), 'builds 1/2 ✗ (build:ios)');
  assert.equal(chainCells([...builds(['created', 'created']), job('deploy:app', 'deploy', 'manual')]), '', 'nothing started: no cells');
});

const SHA = (c: string) => c.repeat(40);
const view = (over: Partial<RailView> = {}): RailView => ({
  project: 'lokki-app/lokki-caisse',
  rail: [{ sha: SHA('a'), title: 'feat: head', at: NOW - 3_600_000 }, { sha: SHA('b'), title: 'feat: tagged', at: NOW - 7_200_000 }] as RailView['rail'],
  master: null, tag: { sha: SHA('b'), ref: 'v1.2.0', jobs: [...builds(['success', 'success', 'success', 'success', 'success', 'success']), job('deploy:app', 'deploy', 'success')] },
  tags: [{ name: 'v1.2.0', sha: SHA('b') }], base: null, staging: { sha: SHA('b'), at: Date.UTC(2026, 10, 27, 9, 30) }, production: { sha: SHA('b') },
  notOnStaging: [{ sha: SHA('a') }], notOnStagingKnown: true, chainJobs: [], owners: {}, ...over,
});

test('rail: heading and chips in words, since hh:mm on the staging chip, no arrow glyphs', () => {
  const rows = railRows(view(), NOW);
  assert.equal(rows[0].text, 'RAIL  master → staging → production  ([on staging] / [on production] mark where each stands)');
  const tagged = rows.find((r) => r.key === 'r:' + SHA('b'))!;
  assert.match(tagged.text, /v1\.2\.0 {2}\[on staging( since \d\d:\d\d)?\] \[on production\] {2}builds 6\/6 ✓ · deploy 1\/1 ✓$/);
  assert.doesNotMatch(rows.map((r) => r.text).join('\n'), /◀|━▶|pkg /);
  // only staging: just that chip
  const onlyStaging = railRows(view({ production: { sha: null } }), NOW).find((r) => r.key === 'r:' + SHA('b'))!;
  assert.match(onlyStaging.text, /\[on staging[^\]]*\]/);
  assert.doesNotMatch(onlyStaging.text, /\[on production\]/);
});

test('rail: the staging chip carries "since hh:mm" only when the project has a staging gate', () => {
  // lokki-caisse has the approve:staging gate: since shows; a project without one shows the bare chip
  const withGate = railRows(view(), NOW).find((r) => r.key === 'r:' + SHA('b'))!.text;
  assert.match(withGate, /\[on staging since \d\d:\d\d\]/);
  const noGate = railRows(view({ project: 'nobody/unknown' }), NOW).find((r) => r.key === 'r:' + SHA('b'))!.text;
  assert.match(noGate, /\[on staging\]/);
});

test('rail: a tagged row too wide for the pane puts its builds count on the next line, under the tag', () => {
  const wide = railRows(view(), NOW, 200);
  assert.match(wide.find((r) => r.key === 'r:' + SHA('b'))!.text, /builds 6\/6 ✓/, 'room: one line');
  const rows = railRows(view(), NOW, RAIL_WIDE + 10); // wide enough for the sha and type columns, not for the whole tag row
  const i = rows.findIndex((r) => r.key === 'r:' + SHA('b'));
  assert.doesNotMatch(rows[i].text, /builds/);
  assert.match(rows[i].text, /\[on production\]$/);
  assert.equal(rows[i + 1].key, null);
  assert.match(rows[i + 1].text, /^│ +builds 6\/6 ✓ · deploy 1\/1 ✓$/);
  assert.equal(rows[i + 1].text.indexOf('builds'), rows[i].text.indexOf('v1.2.0'), 'aligned under the tag');
});
