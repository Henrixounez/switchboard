import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, utimesSync, writeFileSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { resolveConfig } from '../src/config.ts';
import { buildActions, pickAction, resolveEditor, scratchpadPath } from '../src/project/actions.ts';
import { computeCollision } from '../src/project/collision.ts';
import { ancestry, devStackInfo, expandGlob, parseEnvFile, parseLsof, resolvePorts, startedBy } from '../src/project/devstack.ts';
import { cachePath, classifyFailure, forgeFromRemote, needsRefresh, parseGhPr, parseGlabMr, readForgeCache, refreshForge, reviewFor, viewOf, type ForgeCache } from '../src/project/forge.ts';
import { clearProjectCaches, parseRevParse, parseStatusZ } from '../src/project/git.ts';
import { extractNextStep, handoffInfo } from '../src/project/handoff.ts';
import { getProjectInfo, projectConfigFor } from '../src/project/index.ts';
import type { Session } from '../src/state/model.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const glabMr = () => JSON.parse(readFileSync(FIX + 'glab-mr-view.real.json', 'utf8'));
let state: string;
before(() => { state = tempDir('sb-p3-state-'); process.env.SWITCHBOARD_STATE_DIR = state; process.env.SWITCHBOARD_NO_SPAWN = '1'; });
after(() => { cleanup(state); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_NO_SPAWN; });

// ---- git ----
test('parseRevParse: main checkout and linked worktree (real values)', () => {
  const main = parseRevParse('/Users/claude/lokki/lokki-caisse\n/Users/claude/lokki/lokki-caisse/.git\n/Users/claude/lokki/lokki-caisse/.git\n');
  assert.deepEqual(main, { repoRoot: '/Users/claude/lokki/lokki-caisse', mainRoot: '/Users/claude/lokki/lokki-caisse', worktree: null });
  const wt = parseRevParse('/Users/claude/lokki/lokki-caisse/.claude/worktrees/film-hebdo-w47\n/Users/claude/lokki/lokki-caisse/.git/worktrees/film-hebdo-w47\n/Users/claude/lokki/lokki-caisse/.git\n');
  assert.equal(wt?.worktree, 'film-hebdo-w47');
  assert.equal(wt?.mainRoot, '/Users/claude/lokki/lokki-caisse');
  assert.equal(parseRevParse(''), null);
});

test('parseStatusZ reads NUL-separated porcelain, spaces included', () => {
  assert.deepEqual(parseStatusZ(' M src/a.ts\0?? new file.md\0A  b.ts\0'), ['src/a.ts', 'new file.md', 'b.ts']);
  assert.deepEqual(parseStatusZ(''), []);
});

// ---- dev stack ----
test('parseEnvFile: quotes, export, comments, blanks', () => {
  assert.deepEqual(parseEnvFile('# c\nPORT=3335\nexport NAME="a b"\n\nBAD LINE\nQ=\'x\'\n'), { PORT: '3335', NAME: 'a b', Q: 'x' });
});

test('resolvePorts: later files win, default used, junk ignored, globs expand', () => {
  const root = tempDir('sb-ports-');
  try {
    mkdirSync(join(root, 'apps/api'), { recursive: true });
    mkdirSync(join(root, 'apps/web'), { recursive: true });
    writeFileSync(join(root, 'apps/api/.env'), 'PORT=3335\n');
    writeFileSync(join(root, 'apps/web/.env'), 'DEV_SERVER_PORT=1000\n');
    writeFileSync(join(root, 'apps/web/.env.local'), 'DEV_SERVER_PORT=1422\n');
    const ports = resolvePorts(root, {
      api: { files: ['apps/api/.env'], key: 'PORT', default: 3333 },
      web: { files: ['apps/web/.env', 'apps/web/.env.local'], key: 'DEV_SERVER_PORT' },
      glob: { files: ['apps/*/.env.local'], key: 'DEV_SERVER_PORT' },
      fallback: { files: ['nope/.env'], key: 'PORT', default: 3002 },
      none: { files: ['nope/.env'], key: 'PORT' },
      junk: { files: ['apps/api/.env'], key: 'PORT', default: 99999 },
    });
    assert.deepEqual(ports, { api: 3335, web: 1422, glob: 1422, fallback: 3002, junk: 3335 });
    assert.deepEqual(expandGlob(root, 'apps/*/.env').map((p) => p.slice(root.length)), ['/apps/api/.env', '/apps/web/.env']);
  } finally { cleanup(root); }
});

// real `lsof -nP -iTCP -sTCP:LISTEN -Fpn` rows and the real ps chain of the reprise-occasion stack (dev:all started from a claude session's shell)
const LSOF = readFileSync(FIX + 'lsof-listen.real.txt', 'utf8');
const PS = [
  [80239, 80229], [80229, 80226], [80226, 80225], [80225, 80220], [80220, 80219], [80219, 80218], [80218, 80217], [80217, 80216], [80216, 73015], [73015, 1],
  [80267, 80258], [80258, 80250], [80250, 80249], [80249, 80237], [80237, 80227], [80227, 80226],
].map(([pid, ppid]) => ({ pid, ppid, tty: null }));

test('parseLsof maps listening ports to pids (real output, IPv4, IPv6, wildcard)', () => {
  const m = parseLsof(LSOF);
  assert.deepEqual(m.get(1422), [80239]);
  assert.deepEqual(m.get(3335), [80267]);
  assert.deepEqual(m.get(3004), [80281]);
  assert.deepEqual(m.get(9000), [41039]);
  assert.equal(m.get(7), undefined);
});

test('startedBy: session pid in the listener ancestry wins; another live claude is other-session; else unknown', () => {
  assert.equal(startedBy([80239], PS, 73015, [5418]), 'this-session');
  assert.equal(startedBy([80267], PS, 73015, []), 'this-session');
  assert.equal(startedBy([80239], PS, 5418, [73015]), 'other-session');
  assert.equal(startedBy([80239], PS, 5418, [45875]), 'unknown');
  assert.equal(startedBy([80239], PS, null, []), 'unknown');
  assert.deepEqual(ancestry(80216, PS), [80216, 73015]);
  assert.deepEqual(ancestry(5, [{ pid: 5, ppid: 6, tty: null }, { pid: 6, ppid: 5, tty: null }]), [5, 6], 'a ps cycle must terminate');
});

test('devStackInfo: not running, running by this session, and absent config', async () => {
  const root = tempDir('sb-dev-');
  try {
    writeFileSync(join(root, '.env'), 'PORT=3335\n');
    const src = { api: { files: ['.env'], key: 'PORT' } };
    const idle = await devStackInfo(root, src, 1, [], { listeners: async () => new Map(), ps: () => [] });
    assert.deepEqual(idle, { ports: { api: 3335 }, running: false, startedBy: 'unknown' });
    const up = await devStackInfo(root, src, 73015, [], { listeners: async () => parseLsof(LSOF), ps: () => PS });
    assert.deepEqual(up, { ports: { api: 3335 }, running: true, startedBy: 'this-session' });
    assert.equal(await devStackInfo(root, undefined, 1, []), null);
    assert.equal(await devStackInfo(root, { x: { files: ['missing'], key: 'K' } }, 1, []), null);
  } finally { cleanup(root); }
});

// ---- forge ----
test('parseGlabMr on a real glab mr view payload: merged is not a live review; opened maps pipeline, approval, conflicts', () => {
  assert.equal(parseGlabMr(glabMr()), null, 'merged MR');
  const open = { ...glabMr(), state: 'opened', detailed_merge_status: 'mergeable' };
  assert.deepEqual(parseGlabMr(open), { kind: 'mr', number: 218, url: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/218', pipeline: 'success', review: 'approved', conflicts: false });
  const status = (detailed: string, pipe: string, conflicts = false) => parseGlabMr({ ...open, detailed_merge_status: detailed, has_conflicts: conflicts, head_pipeline: { status: pipe } })!;
  assert.equal(status('not_approved', 'running').review, 'pending');
  assert.equal(status('not_approved', 'running').pipeline, 'running');
  assert.equal(status('requested_changes', 'failed').review, 'changes');
  assert.equal(status('requested_changes', 'failed').pipeline, 'failed');
  assert.equal(status('ci_still_running', 'created').pipeline, 'pending');
  assert.equal(status('ci_still_running', 'canceled').pipeline, 'none');
  assert.equal(status('conflict', 'success').conflicts, true);
  assert.equal(parseGlabMr({ ...open, head_pipeline: null, pipeline: null })!.pipeline, 'none');
  assert.equal(parseGlabMr({}), null);
  assert.equal(parseGlabMr(null), null);
});

test('parseGhPr (documented gh pr view --json shape; gh is not installed here)', () => {
  const base = { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', reviewDecision: 'APPROVED', mergeable: 'MERGEABLE' };
  const run = (checks: any[]) => parseGhPr({ ...base, statusCheckRollup: checks })!;
  assert.deepEqual(run([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]), { kind: 'pr', number: 7, url: base.url, pipeline: 'success', review: 'approved', conflicts: false });
  assert.equal(run([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }]).pipeline, 'failed');
  assert.equal(run([{ status: 'IN_PROGRESS', conclusion: '' }]).pipeline, 'running');
  assert.equal(run([{ status: 'QUEUED', conclusion: '' }]).pipeline, 'pending');
  assert.equal(run([{ __typename: 'StatusContext', state: 'FAILURE' }]).pipeline, 'failed');
  assert.equal(run([]).pipeline, 'none');
  assert.equal(parseGhPr({ ...base, state: 'MERGED' }), null);
  assert.equal(parseGhPr({ ...base, reviewDecision: 'CHANGES_REQUESTED', mergeable: 'CONFLICTING' })!.review, 'changes');
  assert.equal(parseGhPr({ ...base, reviewDecision: 'CHANGES_REQUESTED', mergeable: 'CONFLICTING' })!.conflicts, true);
});

test('classifyFailure: real glab "no MR" text, auth refusals and everything else', () => {
  assert.equal(classifyFailure('\n   ERROR \n\n  No open merge request available for "feat/x".\n'), 'none');
  assert.equal(classifyFailure('no pull requests found for branch "x"'), 'none');
  assert.equal(classifyFailure('glab: 401 Unauthorized'), 'auth');
  assert.equal(classifyFailure('To get started with GitHub CLI, please run:  gh auth login'), 'auth');
  assert.equal(classifyFailure('dial tcp: lookup gitlab.com: no such host'), 'error');
  assert.equal(forgeFromRemote('git@gitlab.com:lokki-app/lokki-caisse.git'), 'gitlab');
  assert.equal(forgeFromRemote('https://github.com/o/r.git'), 'github');
  assert.equal(forgeFromRemote('git@example.org:o/r.git'), null);
  assert.equal(forgeFromRemote(null), null);
});

test('stale-while-revalidate: cache is served at once, refresh due only past the TTL, never while one runs, auth backs off', () => {
  const cfg = { cacheSeconds: 60, authBackoffMinutes: 10 };
  const T = 1_000_000;
  const ok: ForgeCache = { fetchedAt: T, status: 'ok', review: { kind: 'mr', number: 1, url: 'u', pipeline: 'success', review: 'none', conflicts: false } };
  assert.equal(needsRefresh(null, T, cfg), true);
  assert.equal(needsRefresh(ok, T + 59_000, cfg), false);
  assert.equal(needsRefresh(ok, T + 61_000, cfg), true);
  assert.equal(needsRefresh({ ...ok, refreshing: T + 60_000 }, T + 70_000, cfg), false, 'a refresh started 10 s ago is still running');
  assert.equal(needsRefresh({ ...ok, refreshing: T }, T + 61_000, cfg), true, 'a refresh older than 30 s is presumed dead');
  const auth: ForgeCache = { fetchedAt: T, status: 'auth', review: null, error: '401' };
  assert.equal(needsRefresh(auth, T + 5 * 60_000, cfg), false);
  assert.equal(needsRefresh(auth, T + 11 * 60_000, cfg), true);
  assert.deepEqual(viewOf(null, T, 60), { review: null, status: 'pending', fetchedAt: null, stale: false });
  assert.equal(viewOf(ok, T + 61_000, 60).status, 'stale');
  assert.equal(viewOf(ok, T + 61_000, 60).review?.number, 1, 'stale data is still shown');
  assert.equal(viewOf(auth, T, 60).status, 'auth-error');
  assert.equal(viewOf(auth, T, 60).review, null);
  assert.equal(viewOf({ fetchedAt: T, status: 'none', review: null }, T, 60).status, 'none');
});

test('refreshForge writes the cache for ok, none, auth, error and a missing CLI; reviewFor spawns exactly when due', async () => {
  const open = JSON.stringify({ ...glabMr(), state: 'opened', detailed_merge_status: 'not_approved' });
  const calls: string[][] = [];
  const mk = (code: number, stdout: string, stderr = '') => async (_b: string, args: string[]) => { calls.push(args); return { code, stdout, stderr }; };
  let t = 5_000_000;
  const now = () => t;
  const e1 = await refreshForge('/r', 'feat/a', 'gitlab', mk(0, open), now, 'glab');
  assert.equal(e1.status, 'ok');
  assert.deepEqual(calls[0], ['mr', 'view', 'feat/a', '-F', 'json']);
  assert.equal(readForgeCache('/r', 'feat/a')?.review?.review, 'pending');
  assert.equal((await refreshForge('/r', 'feat/b', 'gitlab', mk(1, '', 'No open merge request available for "feat/b".'), now, 'glab')).status, 'none');
  const auth = await refreshForge('/r', 'feat/c', 'gitlab', mk(1, '', '401 Unauthorized'), now, 'glab');
  assert.equal(auth.status, 'auth');
  assert.ok(auth.error);
  assert.equal((await refreshForge('/r', 'feat/d', 'gitlab', mk(1, '', 'connection reset'), now, 'glab')).status, 'error');
  assert.equal((await refreshForge('/r', 'feat/e', 'gitlab', mk(0, 'not json'), now, 'glab')).status, 'none');
  assert.equal((await refreshForge('/r', 'feat/f', 'gitlab', mk(0, '{}'), now, null)).status, 'error');
  const gh = await refreshForge('/r', 'feat/g', 'github', mk(0, JSON.stringify({ number: 3, url: 'u', state: 'OPEN', reviewDecision: '', mergeable: 'UNKNOWN', statusCheckRollup: [] })), now, 'gh');
  assert.equal(gh.review?.kind, 'pr');
  assert.deepEqual(calls.at(-1)!.slice(0, 3), ['pr', 'view', 'feat/g']);
  const before = calls.length;
  await refreshForge('/r', '-rf', 'gitlab', mk(0, open), now, 'glab');
  assert.equal(calls.length, before, 'a branch that looks like a flag never reaches the CLI');

  const spawned: string[] = [];
  const spawnFn = (_r: string, b: string) => { spawned.push(b); return true; };
  const cfg = { enabled: true, cacheSeconds: 60, authBackoffMinutes: 10 };
  assert.equal(reviewFor('/r', 'feat/new', 'gitlab', cfg, t, spawnFn).status, 'pending');
  assert.deepEqual(spawned, ['feat/new']);
  assert.equal(reviewFor('/r', 'feat/a', 'gitlab', cfg, t + 1000, spawnFn).status, 'fresh');
  assert.equal(spawned.length, 1);
  const stale = reviewFor('/r', 'feat/a', 'gitlab', cfg, t + 90_000, spawnFn);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.review?.number, 218);
  assert.deepEqual(spawned, ['feat/new', 'feat/a']);
  assert.notEqual(cachePath('/r', 'a'), cachePath('/r', 'b'));
});

// ---- handoff ----
test('extractNextStep: first lines of the section, list markers dropped, capped, missing = null', () => {
  const md = '## Goal\nx\n## Next step\n\n- do the thing\n- then the other\n\nmore\nand more\n## Later\nz\n';
  assert.equal(extractNextStep(md), 'do the thing then the other more');
  assert.equal(extractNextStep(md, 10), 'do the th…');
  assert.equal(extractNextStep('## Next steps\nA\n'), 'A');
  assert.equal(extractNextStep('## Goal\nx\n'), null);
  assert.equal(extractNextStep('## Next step\n\n## Other\n'), null);
});

test('handoffInfo: finds the file in the cwd or root, age from mtime, stale past the threshold, absent = null', () => {
  const root = tempDir('sb-handoff-');
  try {
    mkdirSync(join(root, '.claude'));
    const f = join(root, '.claude', 'HANDOFF.md');
    writeFileSync(f, '## Scope\ns\n## Next step\nship lot 3\n');
    const now = Date.now();
    utimesSync(f, new Date(now - 11 * 3600_000), new Date(now - 11 * 3600_000));
    const fresh = handoffInfo(['/nonexistent', root], '.claude/HANDOFF.md', 12, now)!;
    assert.equal(fresh.nextStep, 'ship lot 3');
    assert.equal(fresh.stale, false);
    assert.ok(Math.abs(fresh.ageMs - 11 * 3600_000) < 2000, '11 h old is still under a 12 h threshold');
    utimesSync(f, new Date(now - 13 * 3600_000), new Date(now - 13 * 3600_000));
    assert.equal(handoffInfo([root], '.claude/HANDOFF.md', 12, now)!.stale, true);
    assert.equal(handoffInfo([root], '.claude/NOPE.md', 12, now), null);
    assert.equal(handoffInfo([root], f, 12, now)!.path, f, 'an absolute path is used as is');
  } finally { cleanup(root); }
});

// ---- collision ----
test('computeCollision: same checkout and branch, or the same uncommitted path elsewhere; nothing otherwise', () => {
  const a = { id: 'a', repoRoot: '/r', branch: 'master', files: ['x.ts', 'y.ts'] };
  assert.equal(computeCollision(a, [{ id: 'b', repoRoot: '/r/.claude/worktrees/w', branch: 'feat/w', files: ['z.ts'] }]), null);
  assert.deepEqual(computeCollision(a, [{ id: 'b', repoRoot: '/r', branch: 'master', files: [] }]), { otherSessionIds: ['b'], sharedFiles: ['x.ts', 'y.ts'] });
  assert.deepEqual(computeCollision(a, [{ id: 'c', repoRoot: '/w', branch: 'feat/w', files: ['y.ts', 'q.ts'] }]), { otherSessionIds: ['c'], sharedFiles: ['y.ts'] });
  assert.equal(computeCollision(a, [{ id: 'a', repoRoot: '/r', branch: 'master', files: ['x.ts'] }]), null, 'a session never collides with itself');
  assert.equal(computeCollision(a, []), null);
  assert.equal(computeCollision({ ...a, branch: null }, [{ id: 'd', repoRoot: '/r', branch: 'x', files: [] }]), null);
});

// ---- actions ----
test('resolveEditor: config wins; agy, then agy-ide, then code; none = null', () => {
  const only = (names: string[]) => (n: string) => (names.includes(n) ? '/bin/' + n : null);
  assert.deepEqual(resolveEditor({ editor: ['zed'] }, null, only([])), ['zed']);
  assert.deepEqual(resolveEditor({ editor: ['zed'] }, { editor: ['vim'] }, only([])), ['vim']);
  assert.deepEqual(resolveEditor({ editor: null }, null, only(['agy', 'code'])), ['/bin/agy']);
  assert.deepEqual(resolveEditor({ editor: null }, null, only(['agy-ide', 'code'])), ['/bin/agy-ide']);
  assert.deepEqual(resolveEditor({ editor: null }, null, only(['code'])), ['/bin/code']);
  assert.equal(resolveEditor({ editor: null }, null, only([])), null);
});

test('buildActions is argv only; copy carries its text on stdin; mr only with a review; pickAction by key or unique prefix', () => {
  const review = { kind: 'mr' as const, number: 218, url: 'https://x/mr/218', pipeline: 'success' as const, review: 'none' as const, conflicts: false };
  const acts = buildActions({ sessionId: 's', cwd: "/w/it's here", repoRoot: '/w', review, editor: ['/bin/agy'], scratchpad: '/tmp/s/scratchpad' });
  assert.deepEqual(acts.map((a) => a.key), ['editor', 'mr', 'copy', 'scratchpad', 'reveal']);
  assert.deepEqual(acts[0].command, ['/bin/agy', '/w']);
  assert.deepEqual(acts[1].command, ['open', 'https://x/mr/218']);
  assert.deepEqual(acts[2], { key: 'copy', label: 'copy path', command: ['pbcopy'], stdin: "/w/it's here" });
  assert.deepEqual(acts[4].command, ['open', '-R', '/w']);
  assert.ok(acts.every((a) => a.command.every((x) => typeof x === 'string')));
  const bare = buildActions({ sessionId: 's', cwd: '/w', repoRoot: null, review: null, editor: null, scratchpad: null });
  assert.deepEqual(bare.map((a) => a.key), ['copy', 'reveal']);
  assert.equal(pickAction(acts, 'mr')?.key, 'mr');
  assert.equal(pickAction(acts, 'scr')?.key, 'scratchpad');
  assert.equal(pickAction(acts, 'c')?.key, 'copy');
  assert.equal(pickAction(acts, 'zzz'), null);
});

test('scratchpadPath follows Claude Code\'s layout and only when the folder exists', () => {
  const seen: string[] = [];
  const p = scratchpadPath('/Users/claude/lokki/lokki-caisse', 'eb7053a2-f0f6', 501, (x) => { seen.push(x); return x.startsWith('/private'); });
  assert.equal(p, '/private/tmp/claude-501/-Users-claude-lokki-lokki-caisse/eb7053a2-f0f6/scratchpad');
  assert.equal(scratchpadPath('/a', 'id', 501, () => false), null);
  assert.equal(scratchpadPath('/a', 'id', undefined), null);
});

// ---- config + integration with real git ----
test('projectConfigFor matches the main checkout key from a worktree, ~ expanded', () => {
  const cfg = resolveConfig({ projects: { '/m': { forge: 'gitlab' }, '~/p': { forge: 'github' } } });
  assert.equal(projectConfigFor(cfg, { repoRoot: '/m/.claude/worktrees/w', mainRoot: '/m' })?.forge, 'gitlab');
  assert.equal(projectConfigFor(cfg, { repoRoot: '/m/', mainRoot: '/m' })?.forge, 'gitlab');
  assert.equal(projectConfigFor(cfg, { repoRoot: '/other', mainRoot: '/other' }), null);
  assert.equal(projectConfigFor(resolveConfig({}), { repoRoot: '/m', mainRoot: '/m' }), null);
});

const sess = (id: string, cwd: string, pid: number | null): Session => ({ id, number: 1, pid, tty: null, cwd, project: cwd.split('/').pop()!, name: null, title: id, state: 'idle', reason: null, since: 0, ageMs: 0, ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: 0, transcriptPath: null, startedAt: null, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null });

test('getProjectInfo against a real repo and linked worktree', async () => {
  const base = realpathSync(mkdtempSync(join(realpathSync(tempDir('sb-git-')), 'r-')));
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8' });
  try {
    sh(base, 'init', '-q', '-b', 'master');
    writeFileSync(join(base, 'a.txt'), 'a');
    sh(base, 'add', '.');
    sh(base, 'commit', '-q', '-m', 'init');
    const wt = join(base, '.claude', 'worktrees', 'feat-x');
    sh(base, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
    writeFileSync(join(wt, 'untracked.txt'), 'u');
    writeFileSync(join(wt, 'a.txt'), 'changed in the worktree');
    writeFileSync(join(wt, '.env'), 'PORT=3999\n');
    mkdirSync(join(wt, '.claude'), { recursive: true });
    writeFileSync(join(wt, '.claude', 'HANDOFF.md'), '## Next step\nfinish x\n');
    const cfg = resolveConfig({ projects: { [base]: { forge: 'none', devStack: { ports: { api: { files: ['.env'], key: 'PORT' } } } } } });
    clearProjectCaches();
    const s1 = sess('s1', wt, 111);
    const s2 = sess('s2', wt, 222);
    const s3 = sess('s3', base, 333);
    const p = (await getProjectInfo(s1, [s1, s2, s3], { cfg }))!;
    assert.equal(p.repoRoot, wt);
    assert.equal(p.branch, 'feat/x');
    assert.equal(p.worktree, 'feat-x');
    assert.deepEqual(p.devStack, { ports: { api: 3999 }, running: false, startedBy: 'unknown' });
    assert.equal(p.handoff?.nextStep, 'finish x');
    assert.deepEqual(p.collision?.otherSessionIds, ['s2']);
    clearProjectCaches();
    assert.deepEqual(p.collision!.sharedFiles, ['a.txt'], 'tracked changes only: untracked.txt and .env are not evidence');
    assert.equal(p.reviewStatus, 'disabled');
    assert.ok(p.actions!.some((a) => a.key === 'reveal'));
    const main = (await getProjectInfo(s3, [s1, s2, s3], { cfg }))!;
    assert.equal(main.worktree, null);
    assert.equal(main.branch, 'master');
    assert.equal(main.collision, null, 'the worktree sessions share no uncommitted tracked path with the clean main checkout');
    writeFileSync(join(base, 'a.txt'), 'changed in main too');
    clearProjectCaches();
    assert.deepEqual((await getProjectInfo(s3, [s1, s2, s3], { cfg }))!.collision, { otherSessionIds: ['s1', 's2'], sharedFiles: ['a.txt'] });
    sh(base, 'checkout', '-q', 'a.txt');
    clearProjectCaches();
    assert.equal(await getProjectInfo(sess('s4', '/definitely/not/a/repo', 1), [], { cfg }), null);
    const solo = (await getProjectInfo(s1, [s1], { cfg }))!;
    assert.equal(solo.collision, null);
    const ended = { ...s2, state: 'ended' as const };
    assert.equal((await getProjectInfo(s1, [s1, ended], { cfg }))!.collision, null, 'an ended session is not a collision');
  } finally { cleanup(base); }
});
