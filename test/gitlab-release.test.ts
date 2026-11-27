import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RELEASE_PROFILES, fetchCommit, fetchCommitMr, fetchCommits, fetchCompare, fetchGitopsTag, fetchLatestDeployment, fetchTags, firstParentLine, gitopsTarget, mrFromMessage,
  mrFromTitle, mrIidOf, parseCommitMr, parseCommits, parseCompare, parseTags, readYamlKey, releaseProfile, resolvePosition, semverCmp,
} from '../src/gitlab/release.ts';
import { APP, APP_MASTER_AND_STAGING, APP_PROD, CAISSE, CAISSE_MASTER, CAISSE_STAGING, appRoutes, caisseRoutes, http, json, raw, router } from './gitlab-release-fixtures.ts';

// ---- YAML key reader -------------------------------------------------------------------------------------------

test('yaml: reads the real gitops values files (quoted scalar, trailing comment, sibling keys, a list that also has "tag")', () => {
  assert.equal(readYamlKey(raw('release-gitops-caisse-staging.real.txt'), 'image.tag'), 'd06534a8');
  assert.equal(readYamlKey(raw('release-gitops-caisse-production.real.txt'), 'image.tag'), 'v1.107.0'); // "# bumpé par la CI" dropped
  assert.equal(readYamlKey(raw('release-gitops-caisse-production.real.txt'), 'image.repository'), '000000000000.dkr.ecr.eu-west-3.amazonaws.com/caisse-api');
  assert.equal(readYamlKey(raw('release-gitops-caisse-production.real.txt'), 'replicaCount'), '2');
  assert.equal(readYamlKey(raw('release-gitops-caisse-production.real.txt'), 'ingress.host'), 'prod.caisse-api.eu-west-3.getlokki.com');
});

test('yaml: only the key at that path, never a same-named key elsewhere', () => {
  const t = 'env:\n  - name: A\n    tag: nope\nsidecar:\n  image:\n    tag: wrong\nimage:\n  tag: right\n';
  assert.equal(readYamlKey(t, 'image.tag'), 'right');
  assert.equal(readYamlKey(t, 'sidecar.image.tag'), 'wrong');
  assert.equal(readYamlKey(t, 'env.tag'), null);
  assert.equal(readYamlKey('image:\n  other: 1\ntag: top\n', 'image.tag'), null); // not a child of image
  assert.equal(readYamlKey('imagex:\n  tag: a\n', 'image.tag'), null);
});

test('yaml: scalars: quotes, escapes, comments, no type conversion', () => {
  const v = (s: string) => readYamlKey('image:\n  tag: ' + s + '\n', 'image.tag');
  assert.equal(v('"d06534a8"'), 'd06534a8');
  assert.equal(v("'v1.107.0'"), 'v1.107.0');
  assert.equal(v('v1.107.0'), 'v1.107.0');
  assert.equal(v('1.10'), '1.10');
  assert.equal(v('"a # b" # c'), 'a # b');
  assert.equal(v("'it''s'"), "it's");
  assert.equal(v('"a\\"b"'), 'a"b');
  assert.equal(v('abc#def'), 'abc#def'); // a # without a space before it is not a comment
  assert.equal(v('v1.2.3 # bumped by CI'), 'v1.2.3');
  assert.equal(v('v1.2.3   #'), 'v1.2.3');
});

test('yaml: refuses what it does not understand instead of guessing', () => {
  const v = (s: string) => readYamlKey(s, 'image.tag');
  assert.equal(v('image:\n\ttag: a\n'), null, 'tab indentation');
  assert.equal(v('image:\n  tag: |\n    a\n'), null, 'block scalar');
  assert.equal(v('image:\n  tag: >-\n    a\n'), null, 'folded scalar');
  assert.equal(v('image: {tag: a}\n'), null, 'flow map');
  assert.equal(v('image:\n  tag: [a]\n'), null, 'flow sequence');
  assert.equal(v('image:\n  tag: a\n  tag: b\n'), null, 'duplicate key');
  assert.equal(v('image:\n  tag: &x a\n'), null, 'anchor');
  assert.equal(v('image:\n  tag: *x\n'), null, 'alias');
  assert.equal(v('image:\n  tag: "a\n'), null, 'unterminated quote');
  assert.equal(v('image:\n  tag: "a" b\n'), null, 'text after a quote');
  assert.equal(v('image:\n  tag:\n    sub: 1\n'), null, 'the key holds a map');
  assert.equal(v('image: x\n'), null, 'the parent holds a value');
  assert.equal(v('image:\n  tag: a: b\n'), null, 'a map on one line');
  assert.equal(v('image:\n  tag: a\n---\nimage:\n  tag: b\n'), null, 'second document');
  assert.equal(v('image:\n  tag: a\n---\nother: 1\n'), null, 'second document, no clash to give it away');
  assert.equal(v('image:\n  tag: a\n\tfoo: b\n'), null, 'a tab anywhere');
  assert.equal(v('image: x\n  tag: a\n'), null, 'a value and children');
  assert.equal(v('image:\n    tag: a\n  other: b\n'), null, 'inconsistent indentation');
  assert.equal(v('- image:\n    tag: a\n'), null, 'a sequence at the top');
  assert.equal(readYamlKey('image:\n  tag: a\n', 'image..tag'), null);
  assert.equal(readYamlKey('image:\n  tag: a\n', 'image.ta g'), null);
  assert.equal(v(''), null);
  assert.equal(readYamlKey('---\nimage:\n  tag: a\n', 'image.tag'), 'a', 'a leading document marker is fine');
  assert.equal(readYamlKey('image:\r\n  tag: a\r\n', 'image.tag'), 'a', 'CRLF');
});

// ---- profiles --------------------------------------------------------------------------------------------------

test('profiles: the two pinned projects as agreed, unknown projects have no lane, overrides replace', () => {
  const c = releaseProfile(CAISSE)!;
  assert.deepEqual(c.staging, { kind: 'gitops', project: 'lokki-app/infrastructure/gitops', file: 'caisse-api/values-staging.yaml', ref: 'master', key: 'image.tag' });
  assert.deepEqual(c.production, { kind: 'gitops', file: 'caisse-api/values-production.yaml' });
  assert.equal(c.stagingGate, 'approve:staging');
  assert.equal(c.productionGate, 'approve:production');
  assert.equal(c.productionGateOn, 'tag');
  assert.equal(c.candidate, 'tag');
  assert.deepEqual(gitopsTarget(c, 'production'), { kind: 'gitops', project: 'lokki-app/infrastructure/gitops', file: 'caisse-api/values-production.yaml', ref: 'master', key: 'image.tag' });
  const a = releaseProfile(APP)!;
  assert.deepEqual(a.staging, { kind: 'deployments', environment: 'staging' });
  assert.deepEqual(a.production, { kind: 'deployments', environment: 'prod' });
  assert.equal(a.productionGate, 'release');
  assert.equal(a.productionGateOn, 'master');
  assert.equal(a.stagingGate, undefined);
  assert.equal(gitopsTarget(a, 'staging'), null);
  assert.equal(releaseProfile('lokki-app/other'), null);
  assert.equal(releaseProfile('toString'), null, 'a prototype name is not a project');
  assert.equal(releaseProfile(CAISSE, { [CAISSE]: null }), null);
  assert.equal(releaseProfile('x/y', { 'x/y': RELEASE_PROFILES[APP] })?.production.kind, 'deployments');
});

// ---- commit helpers --------------------------------------------------------------------------------------------

test('MR of a commit: the merge-request trailer, a (!N) suffix, else nothing', () => {
  const app = parseCommits(json('release-commits-lokkiapp-all-parents.real.json'));
  assert.equal(app[0].sha, APP_MASTER_AND_STAGING);
  assert.deepEqual(mrFromMessage(app[0].message), { path: 'lokki-app/LokkiApp', iid: 9747 });
  assert.equal(mrIidOf(app[0]), 9747);
  assert.equal(app[1].parents.length, 1); // the branch commit under the merge
  assert.equal(mrFromMessage(app[1].message), null);
  assert.equal(mrFromTitle(app[1].title), 9747, 'title suffix "(!9747)"');
  const caisse = parseCommits(json('release-commits-caisse.real.json'));
  assert.equal(mrIidOf(caisse[0]), null, 'a squashed lokki-caisse commit carries neither: needs the API');
  assert.equal(mrFromMessage('x\n\nSee merge request g/p!12 and more'), null, 'the trailer is a whole line');
  assert.equal(mrFromMessage('x\n\nSee merge request group/sub/p!12\n')?.iid, 12);
  assert.equal(mrFromTitle('fix: a (!12) b'), null);
});

test('commit -> MR answer: merged on master first', () => {
  assert.equal(parseCommitMr(json('release-commit-mrs-caisse.real.json')), 228);
  assert.equal(parseCommitMr(json('release-commit-mrs-lokkiapp.real.json')), 9747);
  assert.equal(parseCommitMr([{ iid: 5, state: 'opened', target_branch: 'master' }, { iid: 7, state: 'merged', target_branch: 'dev' }, { iid: 6, state: 'merged', target_branch: 'master' }]), 6);
  assert.equal(parseCommitMr([{ iid: 7, state: 'merged', target_branch: 'dev' }, { iid: 5, state: 'opened', target_branch: 'master' }]), 7, 'merged elsewhere beats open');
  assert.equal(parseCommitMr([{ iid: 5, state: 'opened', target_branch: 'master' }]), 5);
  assert.equal(parseCommitMr([]), null);
  assert.equal(parseCommitMr('nope'), null);
});

test('first-parent line: one entry per merge, the branch commits under it left out', () => {
  const list = parseCommits(json('release-commits-lokkiapp-all-parents.real.json'));
  const merges = list.filter((c) => c.parents.length === 2);
  assert.ok(merges.length >= 3 && list.length > merges.length);
  const stop = merges[3].sha;
  const cut = firstParentLine(list, list[0].sha, stop);
  assert.equal(cut.found, true);
  assert.deepEqual(cut.commits.map((c) => c.sha), merges.slice(0, 3).map((c) => c.sha));
  assert.ok(cut.commits.every((c) => c.parents.length === 2), 'every kept commit is a merge');
  assert.equal(cut.commits.length, 3);
  assert.equal(firstParentLine(list, list[0].sha, 'f'.repeat(40)).found, false, 'a stop that is not on the line is not found');
  assert.equal(firstParentLine(list, list[0].sha, list[0].sha).commits.length, 0, 'head === stop: nothing');
  assert.equal(firstParentLine([], 'a'.repeat(40), 'b'.repeat(40)).found, false);
  const loop = [{ sha: 'a'.repeat(40), title: '', message: '', parents: ['a'.repeat(40)], at: null }];
  assert.equal(firstParentLine(loop, 'a'.repeat(40), 'b'.repeat(40)).found, false, 'a cycle ends');
});

test('compare: newest first, the diffs ignored, merged branches folded into their merge, a timeout is null', () => {
  const caisse = parseCompare(json('release-compare-caisse.real.json'))!;
  assert.deepEqual(caisse.map((c) => c.sha.slice(0, 8)), ['f0caaff3', 'ae26bca3', 'dc3eff4e', 'f06b9dd4', 'bbd169b6', '7763ba57']);
  const rawApp = json('release-compare-lokkiapp.real.json');
  const app = parseCompare(rawApp)!;
  assert.equal(rawApp.commits.length, 60);
  assert.equal(app.length, 30, '60 commits = 30 merges and their 30 branch commits');
  assert.equal(app[0].sha, APP_MASTER_AND_STAGING);
  assert.ok(app.every((c) => c.parents.length === 2));
  assert.equal(parseCompare({ ...rawApp, compare_timeout: true }), null);
  assert.equal(parseCompare('nope'), null);
  assert.deepEqual(parseCompare({ commits: [], commit: null }), []);
});

test('tags: name, tagged commit, date; semver order', () => {
  const t = parseTags(json('release-tags-caisse.real.json'));
  assert.equal(t.length, 10);
  assert.deepEqual({ name: t[0].name, sha: t[0].sha }, { name: 'v1.107.0', sha: CAISSE_STAGING });
  assert.equal(t[0].at, Date.parse('2026-11-27T03:03:45.000+00:00'));
  assert.ok(semverCmp('v1.107.0', 'v1.99.0') > 0, 'numeric, not alphabetical');
  assert.ok(semverCmp('v1.9.0', 'v1.107.0') < 0);
  assert.equal(semverCmp('v1.2.3', 'v1.2.3'), 0);
  assert.equal(semverCmp('preview', 'v1.2.3'), 0);
  assert.deepEqual(parseTags([{ name: 'x', commit: { id: 'short' } }]), [], 'no full sha, no tag');
});

// ---- the GETs --------------------------------------------------------------------------------------------------

test('readers GET the agreed endpoints, and only GET', async () => {
  const r = router([[/./, { body: [] }]]);
  await fetchGitopsTag('lokki-app/infrastructure/gitops', 'caisse-api/values-staging.yaml', 'master', 'image.tag', r.deps);
  await fetchLatestDeployment(APP, 'prod', r.deps);
  await fetchTags(CAISSE, r.deps);
  await fetchCommits(CAISSE, 'master', r.deps);
  await fetchCommits(APP, 'master', r.deps, 100);
  await fetchCompare(CAISSE, CAISSE_STAGING, CAISSE_MASTER, r.deps);
  await fetchCommitMr(CAISSE, CAISSE_MASTER, r.deps);
  await fetchCommit(CAISSE, 'd06534a8', r.deps);
  assert.deepEqual(r.paths(), [
    'projects/lokki-app/infrastructure/gitops/repository/files/caisse-api/values-staging.yaml/raw?ref=master',
    'projects/lokki-app/LokkiApp/deployments?environment=prod&status=success&order_by=created_at&sort=desc&per_page=1',
    'projects/lokki-app/lokki-caisse/repository/tags?per_page=10',
    'projects/lokki-app/lokki-caisse/repository/commits?ref_name=master&per_page=30&first_parent=true',
    'projects/lokki-app/LokkiApp/repository/commits?ref_name=master&per_page=100&first_parent=true',
    'projects/lokki-app/lokki-caisse/repository/compare?from=' + CAISSE_STAGING + '&to=' + CAISSE_MASTER,
    'projects/lokki-app/lokki-caisse/repository/commits/' + CAISSE_MASTER + '/merge_requests',
    'projects/lokki-app/lokki-caisse/repository/commits/d06534a8',
  ]);
  assert.ok(r.calls.every((a) => a[0] === 'api' && a[a.indexOf('-X') + 1] === 'GET'), 'every call is a GET');
  assert.ok(r.calls[0].includes('projects/lokki-app%2Finfrastructure%2Fgitops/repository/files/caisse-api%2Fvalues-staging.yaml/raw?ref=master'), 'the file path is encoded as one segment');
});

test('gitops tag read: the real file; an unreadable key is an error, not a guess', async () => {
  const r = router(caisseRoutes());
  const s = await fetchGitopsTag('lokki-app/infrastructure/gitops', 'caisse-api/values-staging.yaml', 'master', 'image.tag', r.deps);
  assert.equal(s.value, 'd06534a8');
  const bad = await fetchGitopsTag('lokki-app/infrastructure/gitops', 'caisse-api/values-staging.yaml', 'master', 'image.nope', r.deps);
  assert.equal(bad.value, null);
  assert.equal(bad.result.status, 'error');
  const down = router([[/./, { status: 404, body: { message: '404 File Not Found' } }]]);
  const gone = await fetchGitopsTag('lokki-app/infrastructure/gitops', 'x.yaml', 'master', 'image.tag', down.deps);
  assert.equal(gone.value, null);
  assert.equal(gone.result.status, 'not-found');
  const j = router([[/./, { body: { image: { tag: 'a' } } }]]); // a JSON body is not a values file
  assert.equal((await fetchGitopsTag('a/b', 'x.yaml', 'master', 'image.tag', j.deps)).value, null);
});

test('latest deployment: the real LokkiApp staging and prod; nothing when there is none or it did not succeed', async () => {
  const r = router(appRoutes());
  const s = (await fetchLatestDeployment(APP, 'staging', r.deps)).value!;
  assert.equal(s.sha, APP_MASTER_AND_STAGING);
  assert.equal(s.environment, 'staging');
  assert.equal(s.createdAt, Date.parse('2026-11-27T14:59:01.648Z'));
  const p = (await fetchLatestDeployment(APP, 'prod', r.deps)).value!;
  assert.deepEqual({ sha: p.sha, ref: p.ref }, { sha: APP_PROD, ref: 'v1.236.0' });
  assert.equal((await fetchLatestDeployment(APP, 'x', router([[/./, { body: [] }]]).deps)).value, null);
  const running = json('release-deployments-lokkiapp-staging.real.json');
  running[0].status = 'running';
  assert.equal((await fetchLatestDeployment(APP, 'staging', router([[/./, { body: running }]]).deps)).value, null, 'a running deployment is not what is there');
});

// ---- resolvePosition -------------------------------------------------------------------------------------------

test('resolvePosition: full sha, tag, short sha, from what is read or one GET each', async () => {
  const tags = parseTags(json('release-tags-caisse.real.json'));
  const commits = parseCommits(json('release-commits-caisse.real.json'));
  const r = router(caisseRoutes([[/commits\/d06534a8$/, { body: json('release-commit-caisse-short.real.json') }], [/tags\/v1\.105\.0$/, { body: json('release-tags-caisse.real.json')[2] }]]));
  const ctx = { projectPath: CAISSE, deps: r.deps, tags, commits };
  assert.deepEqual(await resolvePosition(CAISSE_STAGING, ctx), { sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.deepEqual(await resolvePosition('v1.107.0', ctx), { sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.deepEqual(await resolvePosition('d06534a8', ctx), { sha: CAISSE_STAGING, tag: 'v1.107.0' });
  assert.deepEqual(await resolvePosition('f0caaff3', ctx), { sha: CAISSE_MASTER, tag: null });
  assert.equal(r.calls.length, 0, 'all from what was already read');
  // not in the lists: one GET each
  const labels: string[] = [];
  const out = await resolvePosition('d06534a8', { projectPath: CAISSE, deps: r.deps, read: (l) => { labels.push(l); return true; } });
  assert.equal(out.sha, CAISSE_STAGING);
  assert.deepEqual(labels, ['commit:d06534a8']);
  assert.equal(r.calls.length, 1);
  const t = await resolvePosition('v1.105.0', { projectPath: CAISSE, deps: r.deps, read: (l) => { labels.push(l); return true; } });
  assert.deepEqual(t, { sha: tags[2].sha, tag: 'v1.105.0' });
  assert.equal(labels[1], 'tag:v1.105.0');
});

test('resolvePosition: a refused read (budget), an ambiguous prefix, garbage and a missing commit are null, not a guess', async () => {
  const r = router(caisseRoutes());
  assert.deepEqual(await resolvePosition('d06534a8', { projectPath: CAISSE, deps: r.deps, read: () => false }), { sha: null, tag: null });
  assert.deepEqual(await resolvePosition('v9.9.9', { projectPath: CAISSE, deps: r.deps, read: () => false }), { sha: null, tag: null });
  assert.equal(r.calls.length, 0, 'the budget said no: no call');
  const dup = [{ sha: 'abcdef01' + '0'.repeat(32), title: '', message: '', parents: [], at: null }, { sha: 'abcdef02' + '0'.repeat(32), title: '', message: '', parents: [], at: null }];
  assert.deepEqual(await resolvePosition('abcdef0', { projectPath: CAISSE, deps: r.deps, commits: dup }), { sha: null, tag: null });
  assert.equal(r.calls.length, 0);
  assert.deepEqual(await resolvePosition('main', { projectPath: CAISSE, deps: r.deps }), { sha: null, tag: null });
  assert.deepEqual(await resolvePosition('', { projectPath: CAISSE, deps: r.deps }), { sha: null, tag: null });
  assert.deepEqual(await resolvePosition('0123456', { projectPath: CAISSE, deps: router([[/./, { status: 404, body: {} }]]).deps }), { sha: null, tag: null });
});

test('the raw http helper in fixtures is what glab -i prints', () => {
  assert.match(http(200, '[]'), /^HTTP\/2\.0 200 X\r\n\r\n\[\]$/);
});
