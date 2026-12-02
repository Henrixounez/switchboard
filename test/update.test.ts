import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CONFIG, resolveConfig, updateConfig } from '../src/config.ts';
import { RSYNC_EXCLUDES, VERSION_STAMP, readVersionStamp, selfUpdate, writeVersionStamp } from '../src/install/app.ts';
import { updateCheck } from '../src/install/doctor.ts';
import { applyUpdate, checkUpdate, dirtyLines, gitEnv, whyNotSafe, type GitRunner, type UpdateDeps } from '../src/update/check.ts';
import { availableNote, runCycle, spawnUpdateCycle, updateArgv, updateTick, type CycleDeps, type UpdateNote } from '../src/update/cycle.ts';
import { claimUpdateRun, describeUpdate, parseUpdateState, readUpdateState, releaseUpdateRun, stampChanged, STARTUP_MIN_MS, updateDue, updateRunActive, writeUpdateState, type UpdateState } from '../src/update/state.ts';
import { reportLines, runUpdate, type UpdateCliDeps, type UpdateIo } from '../src/update/cli.ts';
import { initialUi, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import { reexecArgv } from '../src/dash/run.ts';
import { updateChip, type UpdateView } from '../src/dash/update-pane.ts';
import { readInbox } from '../src/notify/inbox.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

let dir = '';
let repo = '';
let dest = '';
beforeEach(() => {
  dir = tempDir();
  process.env.SWITCHBOARD_STATE_DIR = dir;
  repo = join(dir, 'repo');
  dest = join(dir, 'app');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'bin'), { recursive: true });
  writeFileSync(join(repo, 'bin', 'sb.ts'), '');
  // a previous install: self-update may overwrite it
  mkdirSync(join(dest, 'bin'), { recursive: true });
  writeFileSync(join(dest, 'package.json'), '{"name":"switchboard"}');
  writeFileSync(join(dest, 'bin', 'sb.ts'), '');
});
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

/** A scripted git: the first rule whose key is a prefix of the argv wins; every call is recorded. */
function fakeGit(rules: Record<string, { code?: number | null; out?: string }>, calls: string[] = []): GitRunner {
  return async (args) => {
    const line = args.join(' ');
    calls.push(line);
    const hit = Object.keys(rules).find((k) => line.startsWith(k));
    const r = hit ? rules[hit] : { code: 0, out: '' };
    return { code: r.code === undefined ? 0 : r.code, out: r.out ?? '' };
  };
}

const behindRules = (over: Record<string, { code?: number | null; out?: string }> = {}) => {
  const base: Record<string, { code?: number | null; out?: string }> = {
  'fetch --quiet origin main': { out: '' },
  'rev-list --left-right --count HEAD...origin/main': { out: '0\t3\n' },
  'log --format=%s': { out: 'feat: c\nfix: b\nchore: a\n' },
  'rev-parse --abbrev-ref HEAD': { out: 'main\n' },
  'rev-parse HEAD': { out: 'aaaaaaa1111\n' },
  'rev-parse origin/main': { out: 'bbbbbbb2222\n' },
  'status --porcelain': { out: '' },
  };
  // an override replaces the rule it is a prefix of (or extends)
  for (const k of Object.keys(over)) for (const b of Object.keys(base)) if (b.startsWith(k) || k.startsWith(b)) delete base[b];
  return { ...base, ...over };
};

/** HEAD is a new commit once a pull has gone through (the fake git answers one fixed sha otherwise). */
function moving(git: GitRunner, on: boolean): GitRunner {
  let pulled = false;
  return async (args, o) => {
    const r = await git(args, o);
    if (args[0] === 'pull' && r.code === 0) pulled = true;
    if (on && pulled && args.join(' ') === 'rev-parse HEAD') return { code: 0, out: 'bbbbbbb2222\n' };
    return r;
  };
}

interface Probe { deps: UpdateDeps; calls: string[]; tests: number; rsyncs: number; clock: { t: number } }
function probe(rules: Record<string, { code?: number | null; out?: string }>, opts: { testsCode?: number; testGate?: boolean; headMoves?: boolean } = {}): Probe {
  const calls: string[] = [];
  const p: Probe = { calls, tests: 0, rsyncs: 0, clock: { t: T0 }, deps: null as unknown as UpdateDeps };
  p.deps = {
    testGate: opts.testGate ?? false,
    git: moving(fakeGit({ 'rev-list --count': { out: '3\n' }, ...rules }, calls), opts.headMoves ?? true),
    gate: { runTests: () => { p.tests++; return { code: opts.testsCode ?? 0, tail: 'not ok 1 - boom' }; }, rsync: () => { p.rsyncs++; return { code: 0, out: '>f+++++++++ a.ts\n' }; }, headSha: () => 'bbbbbbb2222' },
    now: () => p.clock.t,
    dest,
    installedSha: (d) => readVersionStamp(d)?.sha ?? null,
  };
  return p;
}

const state = (over: Partial<UpdateState> = {}): UpdateState => ({ checkedAt: T0, behind: 3, ahead: 0, subjects: ['feat: c', 'fix: b', 'chore: a'], ...over });

/* ---------- pure rules ---------- */

test('gitEnv: never a prompt; ssh gets BatchMode once, an own GIT_SSH_COMMAND is kept and extended', () => {
  const a = gitEnv({});
  assert.equal(a.GIT_TERMINAL_PROMPT, '0');
  assert.equal(a.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
  assert.equal(gitEnv({ GIT_SSH_COMMAND: 'ssh -i /k' }).GIT_SSH_COMMAND, 'ssh -i /k -o BatchMode=yes');
  assert.equal(gitEnv({ GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }).GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
});

test('whyNotSafe: main, clean tree, no local commits; untracked files under .claude/ do not dirty the tree', () => {
  assert.equal(whyNotSafe({ branch: 'main', dirty: [], ahead: 0, behind: 2 }), null);
  assert.match(whyNotSafe({ branch: 'feat/x', dirty: [], ahead: 0, behind: 2 })!, /not main/);
  assert.match(whyNotSafe({ branch: 'main', dirty: [' M a.ts'], ahead: 0, behind: 2 })!, /working tree dirty/);
  assert.match(whyNotSafe({ branch: 'main', dirty: [], ahead: 1, behind: 2 })!, /diverged/);
  assert.match(whyNotSafe({ branch: 'main', dirty: [], ahead: 1, behind: 0 })!, /not pushed/);
  assert.deepEqual(dirtyLines('?? .claude/worktrees/x/\n M src/a.ts\n?? notes.md\n'), [' M src/a.ts', '?? notes.md']);
});

test('updateDue: off never; never checked always; interval; an error retries within the hour; a start-up check waits 10 minutes', () => {
  const on = { mode: 'notify' as const, everyHours: 6 };
  assert.equal(updateDue({ ...on, mode: 'off' }, null, T0), false);
  assert.equal(updateDue(on, null, T0), true);
  assert.equal(updateDue(on, state({ checkedAt: T0 }), T0 + 5 * 3600_000), false);
  assert.equal(updateDue(on, state({ checkedAt: T0 }), T0 + 6 * 3600_000), true);
  assert.equal(updateDue(on, state({ checkedAt: T0, error: 'x' }), T0 + 61 * 60_000), true);
  assert.equal(updateDue(on, state({ checkedAt: T0, error: 'x' }), T0 + 30 * 60_000), false);
  assert.equal(updateDue(on, state({ checkedAt: T0 }), T0 + STARTUP_MIN_MS - 1, { startup: true }), false, 'repeated launches do not hammer GitHub');
  assert.equal(updateDue(on, state({ checkedAt: T0 }), T0 + STARTUP_MIN_MS, { startup: true }), true);
  assert.equal(updateDue({ mode: 'notify', everyHours: 0.05 }, state({ checkedAt: T0 }), T0 + 4 * 60_000, { startup: true }), true, 'a short interval wins over the start-up floor');
});

test('updateConfig: defaults notify / 6 h; junk falls back', () => {
  assert.deepEqual(updateConfig(undefined), { mode: 'notify', everyHours: 6, runTests: false });
  assert.deepEqual(updateConfig({ update: { mode: 'auto', everyHours: 2, runTests: true } }), { mode: 'auto', everyHours: 2, runTests: true });
  assert.deepEqual(updateConfig({ update: { mode: 'sometimes' as never, everyHours: -1, runTests: 'yes' as never } }), { mode: 'notify', everyHours: 6, runTests: false });
  assert.deepEqual(DEFAULT_CONFIG.update, { mode: 'notify', everyHours: 6, runTests: false });
  assert.equal(resolveConfig({ update: { mode: 'off' } }).update!.everyHours, 6, 'deep-merged over the defaults');
});

test('parseUpdateState: drops wrong types, keeps the contract fields', () => {
  assert.equal(parseUpdateState({ behind: 1 }), null);
  const s = parseUpdateState({ checkedAt: 5, behind: 2.9, ahead: -1, subjects: ['a', 3, 'b'], error: 7, bogus: 1 })!;
  assert.deepEqual(s, { checkedAt: 5, behind: 2, ahead: 0, subjects: ['a', 'b'] });
});

test('describeUpdate: up to date (checked 2h ago) / N commits behind / can\'t auto-update: working tree dirty / error / off', () => {
  const now = T0 + 2 * 3600_000;
  assert.equal(describeUpdate(state({ behind: 0, subjects: [] }), 'notify', now).text, 'up to date (checked 2h ago)');
  assert.match(describeUpdate(state(), 'notify', now).text, /^3 commits behind origin\/main \(checked 2h ago; "sb update" applies it\)/);
  assert.match(describeUpdate(state(), 'auto', now).text, /auto will apply it/);
  assert.match(describeUpdate(state({ blocked: 'working tree dirty (2 changed files)' }), 'auto', now).text, /3 commits behind origin\/main, can't auto-update: working tree dirty/);
  assert.equal(describeUpdate(state({ blocked: 'x' }), 'auto', now).level, 'warn');
  assert.match(describeUpdate(state({ error: 'git fetch failed: offline' }), 'notify', now).text, /last check failed.*offline/);
  assert.match(describeUpdate(null, 'notify', now).text, /not checked yet/);
  assert.match(describeUpdate(null, 'off', now).text, /^off/);
  assert.match(describeUpdate(state({ behind: 0, headSha: 'ccccccc9', installedSha: 'ddddddd8' }), 'notify', now).text, /installed copy is at ddddddd.*sb self-update/);
  assert.equal(updateCheck(state({ behind: 0, subjects: [] }), 'notify', now).name, 'update');
});

/* ---------- the check ---------- */

test('checkUpdate: fetch (20 s timeout) then the counts and the incoming subjects, cached in update.json', async () => {
  const calls: string[] = [];
  const timeouts: number[] = [];
  const p = probe(behindRules());
  const git = p.deps.git;
  p.deps.git = async (a, o) => { if (a[0] === 'fetch') timeouts.push(o.timeoutMs); return git(a, o); };
  const st = await checkUpdate(repo, p.deps);
  assert.equal(st.behind, 3);
  assert.equal(st.ahead, 0);
  assert.deepEqual(st.subjects, ['feat: c', 'fix: b', 'chore: a']);
  assert.equal(st.checkedAt, T0);
  assert.equal(st.blocked, undefined);
  assert.deepEqual(timeouts, [20_000]);
  assert.deepEqual(readUpdateState(), st);
  assert.ok(p.calls.some((c) => c === 'fetch --quiet origin main'));
  void calls;
});

test('checkUpdate: a dirty tree, local commits or another branch is recorded as blocked (while behind only)', async () => {
  const dirty = await checkUpdate(repo, probe(behindRules({ 'status --porcelain': { out: ' M a.ts\n?? .claude/worktrees/w/\n' } })).deps);
  assert.match(dirty.blocked!, /working tree dirty \(1 changed file\)/);
  const ahead = await checkUpdate(repo, probe(behindRules({ 'rev-list': { out: '2\t3\n' } })).deps);
  assert.equal(ahead.ahead, 2);
  assert.match(ahead.blocked!, /diverged/);
  const branch = await checkUpdate(repo, probe(behindRules({ 'rev-parse --abbrev-ref HEAD': { out: 'feat/x\n' } })).deps);
  assert.match(branch.blocked!, /not main/);
  const current = await checkUpdate(repo, probe(behindRules({ 'rev-list': { out: '0\t0\n' }, 'status --porcelain': { out: ' M a.ts\n' } })).deps);
  assert.equal(current.behind, 0);
  assert.equal(current.blocked, undefined, 'nothing to apply: nothing to block');
});

test('checkUpdate: a failed or timed-out fetch keeps the previous counts and says why; no checkout is an error too', async () => {
  writeUpdateState(state({ behind: 2, subjects: ['x', 'y'], notifiedSha: 'k' }));
  const p = probe(behindRules({ 'fetch': { code: 128, out: 'ssh: Could not resolve hostname github.com' } }));
  p.clock.t = T0 + 1000;
  const st = await checkUpdate(repo, p.deps);
  assert.match(st.error!, /git fetch failed: ssh: Could not resolve/);
  assert.equal(st.behind, 2);
  assert.deepEqual(st.subjects, ['x', 'y']);
  assert.equal(st.checkedAt, T0 + 1000);
  const t = await checkUpdate(repo, probe(behindRules({ 'fetch': { code: null, out: ' (timed out after 20 s)' } })).deps);
  assert.match(t.error!, /timed out/);
  const none = await checkUpdate(join(dir, 'nowhere'), probe(behindRules()).deps);
  assert.match(none.error!, /no git checkout/);
});

test('the default git refuses under node --test (nothing here ever reaches a remote)', async () => {
  const { spawnGit } = await import('../src/update/check.ts');
  const r = await spawnGit(['fetch'], { cwd: repo, timeoutMs: 1000 });
  assert.equal(r.code, 1);
  assert.match(r.out, /disabled under node --test/);
});

/* ---------- apply ---------- */

test('applyUpdate: one pull --ff-only (no fetch, no tests by default), the copy, a version stamp; the audit log and lastApply say so', async () => {
  const p = probe(behindRules());
  const r = await applyUpdate(repo, p.deps, 'manual');
  assert.equal(r.ok, true);
  assert.equal(r.stage, 'done');
  assert.equal(r.commits, 3);
  assert.match(r.message, /updated aaaaaaa → bbbbbbb: 3 commits/);
  assert.ok(p.calls.includes('pull --quiet --ff-only origin main'));
  assert.ok(!p.calls.some((c) => c.startsWith('fetch')), 'no fetch of its own: the pull fetches');
  assert.equal(p.tests, 0, 'the suite does not run unless asked for');
  assert.equal(p.rsyncs, 1, 'the copy ran');
  assert.equal(readFileSync(join(dest, VERSION_STAMP), 'utf8').split(' ')[0], 'bbbbbbb2222', 'the stamp names the checkout commit');
  const log = readFileSync(join(dir, 'updates.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].ok, log[0].stage, log[0].by, log[0].commits], [true, 'done', 'manual', 3]);
  assert.deepEqual(log[0].subjects, ['feat: c', 'fix: b', 'chore: a']);
  const s = readUpdateState()!;
  assert.equal(s.behind, 0);
  assert.equal(s.lastApply?.stage, 'done');
});

test('applyUpdate: refuses a dirty tree, local commits, another branch: no pull, no tests, no copy, but logged', async () => {
  const cases: Array<[Record<string, { code?: number | null; out?: string }>, RegExp, string]> = [
    [behindRules({ 'status --porcelain': { out: ' M a.ts\n' } }), /can't update: working tree dirty/, 'refused'],
    [behindRules({ 'rev-list': { out: '1\t3\n' } }), /diverged/, 'refused'],
    [behindRules({ 'rev-parse --abbrev-ref HEAD': { out: 'wip\n' } }), /not main/, 'refused'],
  ];
  for (const [rules, why, stage] of cases) {
    const p = probe(rules);
    const r = await applyUpdate(repo, p.deps, 'auto');
    assert.equal(r.ok, false);
    assert.equal(r.stage, stage);
    assert.match(r.message, why);
    assert.ok(!p.calls.some((c) => c.startsWith('pull')), 'no pull');
    assert.equal(p.tests + p.rsyncs, 0);
  }
  const lines = readFileSync(join(dir, 'updates.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3, 'every apply attempt is in the audit log');
});

test('applyUpdate: with update.runTests, a red gate after the pull leaves the checkout pulled and the installed copy untouched, and says so', async () => {
  const p = probe(behindRules(), { testsCode: 1, testGate: true });
  const r = await applyUpdate(repo, p.deps, 'auto');
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'tests');
  assert.match(r.message, /pulled 3 commits but the tests fail.*installed copy is untouched and keeps working/);
  assert.ok(p.calls.some((c) => c.startsWith('pull')), 'the checkout was pulled');
  assert.equal(p.rsyncs, 0, 'nothing copied');
  assert.equal(existsSync(join(dest, VERSION_STAMP)), false, 'no stamp: running processes are not told to reload');
  assert.match(r.lines.join('\n'), /not ok 1/);
});

test('applyUpdate: a pull that is not a fast-forward stops there; already current is a no-op', async () => {
  const p = probe(behindRules({ 'pull': { code: 128, out: 'fatal: Not possible to fast-forward, aborting.' } }));
  const r = await applyUpdate(repo, p.deps, 'manual');
  assert.equal(r.stage, 'pull');
  assert.equal(p.tests, 0);
  const cur = await applyUpdate(repo, probe(behindRules(), { headMoves: false }).deps, 'manual');
  assert.deepEqual([cur.ok, cur.stage], [true, 'nothing'], 'HEAD did not move: already current');
  const offline = await applyUpdate(repo, probe(behindRules({ 'pull': { code: 1, out: 'ssh: Could not resolve hostname github.com' } })).deps, 'manual');
  assert.deepEqual([offline.ok, offline.stage], [false, 'pull']);
  assert.match(offline.message, /git pull --ff-only failed: ssh: Could not resolve/);
});

test('applyUpdate: with update.runTests the suite runs once, between the pull and the copy, and a green one copies', async () => {
  const p = probe(behindRules(), { testGate: true });
  const r = await applyUpdate(repo, p.deps, 'manual');
  assert.equal(r.stage, 'done');
  assert.equal(p.tests, 1);
  assert.equal(p.rsyncs, 1);
});

/* ---------- the version stamp ---------- */

test('version stamp: written when something changed or none exists, never for a no-op; mtime and sha are what a process compares', () => {
  assert.equal(writeVersionStamp(dest, 'abc', false), true, 'no stamp yet');
  assert.equal(readVersionStamp(dest)!.sha, 'abc');
  assert.equal(writeVersionStamp(dest, 'abc', false), false, 'same commit, nothing copied');
  assert.equal(writeVersionStamp(dest, 'def', false), true, 'another commit');
  assert.equal(writeVersionStamp(dest, 'def', true), true, 'files changed (uncommitted edits)');
  assert.equal(writeVersionStamp(dest, null, true), true);
  assert.equal(readVersionStamp(dest)!.sha, null, 'unknown');
  const a = { sha: 'abc', mtimeMs: 1 };
  assert.equal(stampChanged(a, { sha: 'abc', mtimeMs: 1 }), false);
  assert.equal(stampChanged(a, { sha: 'abc', mtimeMs: 2 }), true);
  assert.equal(stampChanged(a, { sha: 'def', mtimeMs: 1 }), true);
  assert.equal(stampChanged(null, a), true, 'a stamp that appeared');
  assert.equal(stampChanged(a, null), false);
  assert.equal(stampChanged(null, null), false, 'a checkout has none: no reload offered');
});

test('typecheck on a fresh checkout: dev-only tooling, zero runtime deps, node_modules ignored and never copied to the installed copy', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies');
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['@types/node', 'typescript']);
  assert.match(pkg.scripts.typecheck, /tsc/);
  assert.match(readFileSync(join(import.meta.dirname, '..', '.gitignore'), 'utf8'), /^node_modules\/$/m);
  assert.ok(RSYNC_EXCLUDES.includes('/node_modules'), 'self-update never copies (or deletes in the installed copy) node_modules');
  assert.ok(existsSync(join(import.meta.dirname, '..', 'package-lock.json')), 'npm ci needs the lockfile');
});

test('self-update stamps the installed copy and keeps the stamp through rsync --delete', () => {
  assert.ok(RSYNC_EXCLUDES.includes(VERSION_STAMP));
  const out: string[] = [];
  const code = selfUpdate([], (s) => out.push(s), (s) => out.push('ERR ' + s), { runTests: () => ({ code: 0, tail: '' }), rsync: () => ({ code: 0, out: '>f+++++++++ a.ts\n' }), headSha: () => 'cafe123' }, repo, dest);
  assert.equal(code, 0);
  assert.equal(readVersionStamp(dest)!.sha, 'cafe123');
  // a second run that copies nothing leaves the stamp (and its mtime) alone
  const before = readVersionStamp(dest)!.mtimeMs;
  selfUpdate([], () => {}, () => {}, { runTests: () => ({ code: 0, tail: '' }), rsync: () => ({ code: 0, out: '' }), headSha: () => 'cafe123' }, repo, dest);
  assert.equal(readVersionStamp(dest)!.mtimeMs, before);
});

/* ---------- the cycle ---------- */

function cycle(rules: Record<string, { code?: number | null; out?: string }>, opts: { testsCode?: number; testGate?: boolean } = {}) {
  const notes: Array<{ n: UpdateNote; banner: boolean }> = [];
  const p = probe(rules, opts);
  const deps: CycleDeps = { update: p.deps, repo, notify: (n, banner) => { notes.push({ n, banner }); } };
  return { p, deps, notes };
}
const cfgOf = (mode: 'off' | 'notify' | 'auto', everyHours = 6) => resolveConfig({ update: { mode, everyHours } });

test('cycle, notify: one inbox note per version (no banner), not again on the next check, again for a newer version', async () => {
  const c = cycle(behindRules());
  assert.equal((await runCycle(cfgOf('notify'), c.deps)).outcome, 'checked');
  assert.equal(c.notes.length, 1);
  assert.equal(c.notes[0].banner, false, 'low-key: no banner');
  assert.match(c.notes[0].n.title, /3 commits on origin\/main/);
  assert.match(c.notes[0].n.body, /feat: c · fix: b · chore: a/);
  c.p.clock.t += 7 * 3600_000;
  await runCycle(cfgOf('notify'), c.deps);
  assert.equal(c.notes.length, 1, 'same version: told once');
  const c2 = cycle(behindRules({ 'rev-parse origin/main': { out: 'ccccccc3333\n' } }));
  c2.p.clock.t = T0 + 14 * 3600_000;
  await runCycle(cfgOf('notify'), c2.deps);
  assert.equal(c2.notes.length, 1, 'a newer version: told again');
  assert.equal(c.p.tests + c.p.rsyncs, 0, 'notify never changes anything');
  assert.ok(!c.p.calls.some((x) => x.startsWith('pull')));
});

test('cycle: off does nothing; not due does nothing; a start-up check runs unless the last one is under 10 minutes old', async () => {
  const off = cycle(behindRules());
  assert.equal((await runCycle(cfgOf('off'), off.deps)).outcome, 'off');
  assert.equal(off.p.calls.length, 0);
  writeUpdateState(state({ checkedAt: T0 - 60_000 }));
  const c = cycle(behindRules());
  assert.equal((await runCycle(cfgOf('notify'), c.deps)).outcome, 'not-due');
  assert.equal((await runCycle(cfgOf('notify'), c.deps, { startup: true })).outcome, 'not-due', 'checked a minute ago');
  c.p.clock.t = T0 + 11 * 60_000;
  assert.equal((await runCycle(cfgOf('notify'), c.deps, { startup: true })).outcome, 'checked', '11 minutes: a start-up check runs although everyHours has not passed');
  assert.ok(c.p.calls.some((x) => x.startsWith('fetch')));
  assert.equal((await runCycle(cfgOf('notify'), c.deps)).outcome, 'not-due', 'the periodic one still waits its interval');
});

test('cycle, auto: applies when safe, quiet banner "switchboard updated: 3 commits" with the subjects; a start-up check does the same', async () => {
  const c = cycle(behindRules());
  const r = await runCycle(cfgOf('auto'), c.deps, { startup: true });
  assert.equal(r.outcome, 'updated');
  assert.equal(c.p.rsyncs, 1);
  assert.equal(c.notes.length, 1);
  assert.equal(c.notes[0].banner, true);
  assert.equal(c.notes[0].n.title, 'switchboard updated: 3 commits');
  assert.match(c.notes[0].n.body, /feat: c · fix: b · chore: a/);
  assert.ok(existsSync(join(dest, VERSION_STAMP)), 'running dashboards see the stamp move');
});

test('cycle, auto: unsafe (dirty tree) falls back to notify with the reason; a red gate says the copy did not happen', async () => {
  const dirty = cycle(behindRules({ 'status --porcelain': { out: ' M a.ts\n' } }));
  const r = await runCycle(cfgOf('auto'), dirty.deps);
  assert.equal(r.outcome, 'refused');
  assert.equal(dirty.notes.length, 1);
  assert.equal(dirty.notes[0].banner, false);
  assert.match(dirty.notes[0].n.body, /can't auto-update: working tree dirty/);
  assert.ok(!dirty.p.calls.some((x) => x.startsWith('pull')));
  const red = cycle(behindRules(), { testsCode: 1, testGate: true });
  red.p.clock.t = T0 + 7 * 3600_000;
  assert.equal((await runCycle(cfgOf('auto'), red.deps)).outcome, 'refused');
  assert.equal(red.p.rsyncs, 0);
  assert.equal(red.notes[0].n.title, 'switchboard could not auto-update');
  assert.match(red.notes[0].n.body, /installed copy is untouched/);
});

test('cycle: a fetch error is an error outcome with no note; two cycles never overlap (the claim)', async () => {
  const bad = cycle(behindRules({ 'fetch': { code: 1, out: 'offline' } }));
  const r = await runCycle(cfgOf('notify'), bad.deps);
  assert.equal(r.outcome, 'error');
  assert.equal(bad.notes.length, 0);
  assert.match(readUpdateState()!.error!, /offline/);
  const busy = cycle(behindRules());
  busy.deps.claim = () => false;
  assert.equal((await runCycle(cfgOf('notify'), busy.deps, { force: true })).outcome, 'busy');
  assert.equal(busy.p.calls.length, 0);
});

test('claimUpdateRun: exclusive; a dead or stale holder is replaced; released by its owner only', () => {
  const file = join(dir, 'update.run');
  assert.equal(claimUpdateRun(T0, { pid: 111, file, isAlive: () => true }), true);
  assert.equal(claimUpdateRun(T0 + 1000, { pid: 222, file, isAlive: () => true }), false, 'a live holder');
  assert.equal(updateRunActive(T0 + 1000, { file, isAlive: () => true }), true);
  assert.equal(claimUpdateRun(T0 + 1000, { pid: 222, file, isAlive: () => false }), true, 'a dead holder');
  assert.equal(claimUpdateRun(T0 + 30 * 60_000, { pid: 333, file, isAlive: () => true }), true, 'a holder running for 30 minutes is stale');
  releaseUpdateRun(111, file);
  assert.equal(existsSync(file), true, 'not ours');
  releaseUpdateRun(333, file);
  assert.equal(existsSync(file), false);
});

test('updateTick: spawns a cycle only when on, due and nothing runs; the start-up flag is passed on', () => {
  const spawned: boolean[] = [];
  const deps = (o: Partial<Parameters<typeof updateTick>[2]> = {}) => ({ state: null, running: false, spawnCycle: (s: boolean) => { spawned.push(s); return 1; }, ...o });
  assert.equal(updateTick(cfgOf('off'), T0, deps()), 'off');
  assert.equal(updateTick(cfgOf('notify'), T0, deps({ state: state({ checkedAt: T0 }) })), 'not-due');
  assert.equal(updateTick(cfgOf('notify'), T0, deps({ running: true })), 'running');
  assert.equal(updateTick(cfgOf('notify'), T0, deps()), 'spawned');
  assert.equal(updateTick(cfgOf('auto'), T0, deps({ startup: true })), 'spawned');
  assert.deepEqual(spawned, [false, true]);
  assert.equal(spawnUpdateCycle(), undefined, 'never a real process under node --test');
  assert.deepEqual(updateArgv(['--cycle', '--startup'], '/x/bin/sb.ts'), ['/x/bin/sb.ts', 'update', '--cycle', '--startup']);
});

test('the watcher: the first look is a start-up check, then every minute; it leaves when its code was replaced', async () => {
  const { watchLoop } = await import('../src/notify/watch.ts');
  const adapter = { listTabs: async () => [] } as any;
  const seen: Array<boolean | undefined> = [];
  await watchLoop({ adapter, backend: null, update: (s) => { seen.push(s); } }, { idleExit: false, intervalMs: 1, maxIterations: 3 });
  assert.deepEqual(seen, [true], 'one start-up look, the next is a minute away');
  let n = 0;
  let iterations = 0;
  const counting = { listTabs: async () => { iterations++; return []; } } as any;
  const stamps = [{ sha: 'a', mtimeMs: 1 }, { sha: 'a', mtimeMs: 1 }, { sha: 'b', mtimeMs: 2 }];
  const t0 = Date.now();
  await watchLoop({ adapter: counting, backend: null, codeStamp: () => stamps[Math.min(n++, 2)] }, { idleExit: false, intervalMs: 1, maxIterations: 50 });
  assert.ok(iterations > 0 && iterations <= 3, 'exited on the changed stamp, not after 50 iterations (' + iterations + ')');
  assert.ok(Date.now() - t0 < 2000);
  const { watcherRunning } = await import('../src/notify/watch.ts');
  assert.equal(watcherRunning(), false, 'watch.pid released: the next ensureWatcher respawns it');
});

/* ---------- the CLI ---------- */

function cli(rules: Record<string, { code?: number | null; out?: string }>, over: { interactive?: boolean; answer?: boolean; mode?: 'off' | 'notify' | 'auto' } = {}) {
  const p = probe(rules);
  const out: string[] = [];
  const asked: string[] = [];
  const io: UpdateIo = { log: (s) => out.push(s), err: (s) => out.push('ERR ' + s), ask: async (q) => { asked.push(q); return over.answer ?? false; }, interactive: over.interactive ?? true };
  const cfg = cfgOf(over.mode ?? 'notify');
  const deps: UpdateCliDeps = { update: p.deps, repo, cfg, cycle: { update: p.deps, repo, notify: () => {} } };
  return { p, out, asked, io, deps };
}

test('sb update --check: prints the status and the incoming subjects, changes nothing', async () => {
  const c = cli(behindRules());
  assert.equal(await runUpdate(['--check'], c.io, c.deps), 0);
  assert.match(c.out[0], /^update: 3 commits behind origin\/main/);
  assert.deepEqual(c.out.slice(1), ['  feat: c', '  fix: b', '  chore: a']);
  assert.ok(!c.p.calls.some((x) => x.startsWith('pull')));
  assert.equal(c.asked.length, 0);
});

test('sb update: lists the commits, asks y/N; n changes nothing, y applies; --yes does not ask; no terminal and no --yes refuses', async () => {
  const no = cli(behindRules(), { answer: false });
  assert.equal(await runUpdate([], no.io, no.deps), 0);
  assert.equal(no.asked.length, 1);
  assert.ok(!no.p.calls.some((x) => x.startsWith('pull')));
  assert.match(no.out.join('\n'), /nothing changed/);
  const yes = cli(behindRules(), { answer: true });
  assert.equal(await runUpdate([], yes.io, yes.deps), 0, yes.out.join('|'));
  assert.equal(yes.p.rsyncs, 1);
  const flag = cli(behindRules());
  assert.equal(await runUpdate(['--yes'], flag.io, flag.deps), 0);
  assert.equal(flag.asked.length, 0);
  assert.equal(flag.p.rsyncs, 1);
  const tty = cli(behindRules(), { interactive: false });
  assert.equal(await runUpdate([], tty.io, tty.deps), 1);
  assert.match(tty.out.join('\n'), /--yes applies without asking/);
  assert.ok(!tty.p.calls.some((x) => x.startsWith('pull')));
});

test('sb update: a dirty tree refuses with the reason even with --yes; a failed fetch exits 1; unknown arguments exit 2', async () => {
  const d = cli(behindRules({ 'status --porcelain': { out: ' M a.ts\n' } }));
  assert.equal(await runUpdate(['--yes'], d.io, d.deps), 1);
  assert.match(d.out.join('\n'), /can't update: working tree dirty/);
  assert.ok(!d.p.calls.some((x) => x.startsWith('pull')));
  const f = cli(behindRules({ 'fetch': { code: 1, out: 'offline' } }));
  assert.equal(await runUpdate(['--check'], f.io, f.deps), 1);
  assert.equal(await runUpdate(['--bogus'], f.io, f.deps), 2);
});

test('sb update --cycle: the due-gated silent run the watcher and the dashboard start', async () => {
  const c = cli(behindRules());
  assert.equal(await runUpdate(['--cycle'], c.io, c.deps), 0);
  assert.equal(c.out.length, 0, 'silent');
  assert.equal(readUpdateState()!.behind, 3);
  const again = cli(behindRules());
  assert.equal(await runUpdate(['--cycle'], again.io, again.deps), 0);
  assert.equal(again.p.calls.length, 0, 'not due: no git at all');
});

test('reportLines caps the subject list', () => {
  const s = state({ subjects: Array.from({ length: 20 }, (_, i) => 's' + i), behind: 20 });
  const l = reportLines(s, cfgOf('notify'), T0, 5);
  assert.equal(l.length, 1 + 5 + 1);
  assert.match(l[6], /and 15 more/);
});

test('inbox note: the default notifier writes an "update" entry (no banner in a test run)', async () => {
  const { postUpdateNote } = await import('../src/update/cycle.ts');
  await postUpdateNote(cfgOf('notify'), availableNote(state()), true, T0);
  const e = readInbox();
  assert.equal(e.length, 1);
  assert.equal(e[0].kind, 'update');
  assert.match(e[0].title, /3 commits/);
});

/* ---------- the dashboard ---------- */

const view = (o: Partial<UpdateView> = {}): UpdateView => ({ mode: 'notify', state: state(), busy: false, reload: false, ...o });
const ctxOf = (v?: UpdateView): DashCtx => ({ ...toCtx([]), ...(v ? { update: v } : {}) });
const inp = (ctx: DashCtx): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: T0, peek: [], hiddenArchived: 0, ctx });

test('header chip: "⬆ 3" while commits wait and checks are on; "⟳ updated · U" once the copy was replaced; nothing otherwise', () => {
  assert.equal(updateChip(view())!.text, '⬆ 3');
  assert.equal(updateChip(view({ mode: 'off' })), null);
  assert.equal(updateChip(view({ state: state({ behind: 0 }) })), null);
  assert.equal(updateChip(view({ state: null })), null);
  assert.equal(updateChip(view({ reload: true }))!.text, '⟳ updated · U');
  assert.equal(updateChip(view({ mode: 'auto', state: state({ blocked: 'dirty' }) }))!.warn, true);
  const f = layoutFrame(inp(ctxOf(view())), initialUi(), { cols: 100, rows: 20 }, false);
  assert.match(f.lines[0], /⬆ 3/);
  const r = layoutFrame(inp(ctxOf(view({ reload: true }))), initialUi(), { cols: 100, rows: 20 }, false);
  assert.match(r.lines[0], /⟳ updated · U/);
  assert.doesNotMatch(layoutFrame(inp(ctxOf(view({ state: state({ behind: 0 }) }))), initialUi(), { cols: 100, rows: 20 }, false).lines[0], /⬆/);
});

test('U opens the overlay on every tab (Day, Insights and the Board included); y / U again applies; c checks; esc closes; listed in the ? menu and the ACTIONS panel', () => {
  const ctx = ctxOf(view());
  for (const tab of ['agents', 'gitlab', 'board', 'day', 'insights'] as const) {
    const open = reduceDash({ ...initialUi(), tab }, { t: 'char', ch: 'U' }, ctx, T0);
    assert.deepEqual(open.ui.update, { at: 0 }, tab);
    assert.equal(open.action, null);
  }
  const open = reduceDash(initialUi(), { t: 'char', ch: 'U' }, ctx, T0);
  assert.deepEqual(reduceDash(open.ui, { t: 'char', ch: 'y' }, ctx, T0).action, { t: 'update-apply' });
  assert.deepEqual(reduceDash(open.ui, { t: 'char', ch: 'U' }, ctx, T0).action, { t: 'update-apply' });
  assert.deepEqual(reduceDash(open.ui, { t: 'char', ch: 'c' }, ctx, T0).action, { t: 'update-check' });
  assert.equal(reduceDash(open.ui, { t: 'esc' }, ctx, T0).ui.update, null);
  assert.equal(reduceDash(open.ui, { t: 'char', ch: 'q' }, ctx, T0).action?.t, 'quit');
  assert.equal(reduceDash(open.ui, { t: 'char', ch: 'j' }, ctx, T0).action, null);
  assert.ok(panelEntries(initialUi(), ctx).some((e) => e.key === 'U' && /^update/.test(e.short)), 'the ACTIONS panel lists U');
  assert.ok(panelEntries(initialUi(), ctxOf()).some((e) => e.key === 'U'), 'and U is there before any check');
});

test('the overlay refuses to apply when nothing waits, a run is on, or the tree is dirty (and says why)', () => {
  const ui = { ...initialUi(), update: { at: 0 } };
  const refused = (v: UpdateView) => reduceDash(ui, { t: 'char', ch: 'y' }, ctxOf(v), T0);
  assert.match(refused(view({ state: state({ behind: 0 }) })).ui.flash!, /nothing to update/);
  assert.match(refused(view({ busy: true })).ui.flash!, /already running/);
  const blocked = refused(view({ state: state({ blocked: 'working tree dirty (2 changed files)' }) }));
  assert.match(blocked.ui.flash!, /can't update: working tree dirty/);
  assert.equal(blocked.action, null);
  assert.match(reduceDash(ui, { t: 'char', ch: 'c' }, ctxOf(view({ busy: true })), T0).ui.flash!, /already running/);
});

test('once the installed copy changed, U is the reload (from anywhere, and from inside the overlay)', () => {
  const ctx = ctxOf(view({ reload: true }));
  assert.deepEqual(reduceDash(initialUi(), { t: 'char', ch: 'U' }, ctx, T0).action, { t: 'update-reload' });
  assert.deepEqual(reduceDash({ ...initialUi(), tab: 'day' }, { t: 'char', ch: 'U' }, ctx, T0).action, { t: 'update-reload' });
  assert.deepEqual(reduceDash({ ...initialUi(), update: { at: 0 } }, { t: 'char', ch: 'U' }, ctx, T0).action, { t: 'update-reload' });
  assert.ok(panelEntries(initialUi(), ctx).some((e) => e.key === 'U' && /reload/.test(e.short)));
});

test('the overlay: incoming subjects, the verdict and the keys; a dirty tree shows why; geometry says overlay "update"', () => {
  const f = layoutFrame(inp(ctxOf(view())), { ...initialUi(), update: { at: 0 } }, { cols: 120, rows: 24 }, false);
  assert.equal(f.geo.overlay, 'update');
  const body = f.lines.join('\n');
  assert.match(body, /3 incoming commits/);
  assert.match(body, /• feat: c/);
  assert.match(body, /safe: fast-forward pull, then the copy/);
  assert.match(body, /U \/ y update now/);
  const blocked = layoutFrame(inp(ctxOf(view({ state: state({ blocked: 'working tree dirty (1 changed file)' }) }))), { ...initialUi(), update: { at: 0 } }, { cols: 120, rows: 24 }, false).lines.join('\n');
  assert.match(blocked, /can't update: working tree dirty/);
  assert.doesNotMatch(blocked, /U \/ y update now/);
  const narrow = layoutFrame(inp(ctxOf(view())), { ...initialUi(), update: { at: 0 } }, { cols: 70, rows: 24 }, false).lines.join('\n');
  assert.match(narrow, /• feat: c/);
  const busy = layoutFrame(inp(ctxOf(view({ busy: true }))), { ...initialUi(), update: { at: 0 } }, { cols: 120, rows: 24 }, false).lines.join('\n');
  assert.match(busy, /working: pull, copy/);
  const rl = layoutFrame(inp(ctxOf(view({ reload: true }))), { ...initialUi(), update: { at: 0 } }, { cols: 120, rows: 24 }, false).lines.join('\n');
  assert.match(rl, /U reloads it/);
});

test('a click on the header chip is U; the overlay ignores clicks and scrolls with the wheel', () => {
  const ctx = ctxOf(view());
  const f = layoutFrame(inp(ctx), initialUi(), { cols: 100, rows: 20 }, false);
  const chip = f.geo.updateChip!;
  assert.ok(chip, 'the frame says where the chip is');
  assert.equal(f.lines[0].slice(chip.x0, chip.x1), '⬆ 3');
  const click = reduceMouse(initialUi(), { t: 'mouse', kind: 'press', x: chip.x0, y: 0 }, ctx, f.geo, T0);
  assert.deepEqual(click.ui.update, { at: 0 });
  const miss = reduceMouse(initialUi(), { t: 'mouse', kind: 'press', x: chip.x1 + 3, y: 0 }, ctx, f.geo, T0);
  assert.equal(miss.ui.update ?? null, null);
  const open = layoutFrame(inp(ctx), { ...initialUi(), update: { at: 0 } }, { cols: 100, rows: 20 }, false);
  const wheel = reduceMouse({ ...initialUi(), update: { at: 0 } }, { t: 'mouse', kind: 'wheel-down', x: 5, y: 8 }, ctx, open.geo, T0);
  assert.deepEqual(wheel.ui.update, { at: 1 });
  assert.equal(reduceMouse({ ...initialUi(), update: { at: 0 } }, { t: 'mouse', kind: 'press', x: 5, y: 8 }, ctx, open.geo, T0).action, null);
});

test('settings screen: update.mode (off / notify / auto, auto asks first) and update.everyHours', () => {
  const m = SETTINGS.find((d) => d.id === 'update.mode')!;
  assert.deepEqual(m.options, ['notify', 'auto', 'off']);
  assert.equal(m.def, 'notify');
  assert.equal(m.confirmOn, 'auto');
  const h = SETTINGS.find((d) => d.id === 'update.everyHours')!;
  assert.equal(h.def, 6);
});

test('reload: the same node, flags and script again', () => {
  assert.deepEqual(reexecArgv('/n/node', ['--disable-warning=ExperimentalWarning'], ['/n/node', '/app/bin/sb.ts', 'dash']), { cmd: '/n/node', args: ['--disable-warning=ExperimentalWarning', '/app/bin/sb.ts', 'dash'] });
});
