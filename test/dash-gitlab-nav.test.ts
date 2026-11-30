import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import type { Session } from '../src/state/model.ts';
import { buildRow, layoutItems, selectableRows, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { ensureSelection, initialUi, reduceDash, runCmd, toCtx, type Cmd, type UiState, type Key } from '../src/dash/keys.ts';
import { renderDashboard, type LayoutInput } from '../src/dash/layout.ts';
import { glLink, tabTargets, type GlTarget } from '../src/dash/gltarget.ts';
import { glPeek, type GlPeek } from '../src/dash/glpeek.ts';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { mergeReport, writeFleetCache, writeJobs, writeThreads } from '../src/gitlab/cache.ts';
import { gitlabSection, type SectionLine } from '../src/gitlab/lot3.ts';
import { patchBeyond, writeTodos } from '../src/gitlab/lot3-cache.ts';
import { parseFleet, parseJobs, parseMasterPipelines, parseTestReport, parseTodos, parseTrains } from '../src/gitlab/parse.ts';
import type { GitlabProject } from '../src/gitlab/projects.ts';
import type { Fleet } from '../src/gitlab/types.ts';
import { cleanup, tempDir } from './helpers.ts';

const NOW = Date.parse('2026-11-26T15:50:00Z');
const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const json = (f: string) => JSON.parse(readFileSync(FIX + f, 'utf8'));
const PROJECT = 'lokki-app/lokki-caisse';

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-glnav-');
  process.env.SWITCHBOARD_STATE_DIR = dir;
});
afterEach(() => {
  cleanup(dir);
  delete process.env.SWITCHBOARD_STATE_DIR;
});

function sess(n: number, title: string, state: Session['state']): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + title, project: title, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null,
  };
}
const row = (s: Session): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ci: null });
const rows = () => [row(sess(1, 'alpha', 'working')), row(sess(2, 'beta', 'working')), row(sess(3, 'gamma', 'idle'))];
const order = () => selectableRows(layoutItems(rows(), 'state', false));

const ch = (c: string): Key => ({ t: 'char', ch: c });
const press = (ui: UiState, gl: GlTarget[], ...keys: Array<string | Key>) => {
  let last = { ui, action: null as ReturnType<typeof reduceDash>['action'] };
  for (const k of keys) last = reduceDash(last.ui, typeof k === 'string' ? ch(k) : k, order(), NOW, gl);
  return last;
};

/** A section as gitlabSection writes it: some lines have an item behind them, some are information only. */
const lines = (): SectionLine[] => [
  { text: 'lokki-caisse master ✓ ✓ ✓', tone: 'ok', url: 'https://gitlab.com/p/-/pipelines/1', ref: { kind: 'master', id: PROJECT } },
  { text: '  manual waiting on master #1339: approve:staging', tone: 'wait', url: 'https://gitlab.com/p/-/pipelines/1', ref: { kind: 'manual', id: PROJECT } },
  { text: '  deploys: staging ✓ 2h ago', dim: true },
  { text: 'todo: !9661 LokkiApp feat — directly addressed by @jordi42', tone: 'wait', url: 'https://gitlab.com/t/9661', ref: { kind: 'todo', id: '813113486' } },
  { text: '  ⚠ CI_PROOF_TOKEN expires 2027-11-10', tone: 'wait' },
  { text: 'stale: !219 feat — no activity for 4d', tone: 'wait' , url: 'https://gitlab.com/p/-/merge_requests/219', ref: { kind: 'mr', id: PROJECT + '!219' } },
  { text: 'snoozed: !12', dim: true },
];
const keysOf = (gl: GlTarget[]) => gl.map((t) => t.key);

/* ---------- the cursor ---------- */

const onTab = (gl: GlTarget[], glSel: string | null = null): UiState => ({ ...ensureSelection(initialUi(), order(), 0, gl), tab: 'gitlab', glSel });

test('gitlab nav: tabTargets keeps every line that has an item behind them, in order, with no cap', () => {
  const gl = tabTargets(lines());
  assert.deepEqual(keysOf(gl), ['master:' + PROJECT, 'manual:' + PROJECT, 'todo:813113486', 'mr:' + PROJECT + '!219']);
  assert.equal(gl[2].url, 'https://gitlab.com/t/9661');
  assert.deepEqual(tabTargets(undefined), []);
  assert.deepEqual(tabTargets([]), []);
  const many: SectionLine[] = Array.from({ length: 12 }, (_, i) => ({ text: 'stale: !' + i, url: 'https://x/' + i, ref: { kind: 'mr' as const, id: 'p!' + i } }));
  assert.equal(tabTargets(many).length, 12, 'the tab shows every line');
});

test('gitlab nav: the Agents cursor never walks into the GitLab lines; tab switches, and the GitLab cursor skips information-only lines', () => {
  const gl = tabTargets(lines());
  let ui: UiState = ensureSelection(initialUi(), order(), 0, gl);
  assert.equal(ui.selectedId, 'id-1');
  ui = press(ui, gl, 'j', 'j', 'j', 'j', { t: 'down' }).ui;
  assert.equal(ui.selectedId, 'id-3', 'clamped at the last session');
  assert.equal(ui.tab, 'agents');
  assert.equal(ui.glSel, ensureSelection(initialUi(), order(), 0, gl).glSel, 'the GitLab cursor did not move');
  ui = press(ui, gl, { t: 'tab' }).ui;
  assert.equal(ui.tab, 'gitlab');
  assert.equal(ui.selectedId, 'id-3', 'the session cursor stays where it was');
  const start = ui.glSel;
  assert.equal(start, 'master:' + PROJECT, 'the first line');
  const seen: Array<string | null> = [start];
  for (let i = 0; i < 3; i++) {
    ui = press(ui, gl, { t: 'down' }).ui;
    seen.push(ui.glSel);
  }
  assert.deepEqual(seen, keysOf(gl), 'one press per actionable line: the deploys line and the token warning are skipped');
  ui = press(ui, gl, { t: 'down' }).ui;
  assert.equal(ui.glSel, 'mr:' + PROJECT + '!219', 'clamped at the last line');
  ui = press(ui, gl, 'k', 'k', 'k', 'k', 'k').ui;
  assert.equal(ui.glSel, 'master:' + PROJECT, 'clamped at the first line');
  assert.equal(ui.selectedId, 'id-3');
  ui = press(ui, gl, { t: 'tab' }).ui;
  assert.equal(ui.tab, 'day', 'tab goes on to the Day tab');
  ui = press(ui, gl, { t: 'tab' }).ui;
  assert.equal(ui.tab, 'insights', 'then the Insights tab');
  ui = press(ui, gl, { t: 'tab' }).ui;
  assert.equal(ui.tab, 'board', 'then the Board');
  ui = press(ui, gl, { t: 'tab' }).ui;
  assert.equal(ui.tab, 'agents', 'and round to the Agents tab');
  assert.equal(ui.selectedId, 'id-3');
});

test('gitlab nav: with no GitLab lines j/k do nothing on the tab; with no session the Agents cursor is empty and the GitLab one lives on', () => {
  let ui: UiState = ensureSelection(initialUi(), order(), 0, []);
  ui = press(ui, [], 'j', 'j', 'j', 'j', 'j').ui;
  assert.deepEqual([ui.selectedId, ui.glSel], ['id-3', null]);
  ui = press(ui, [], { t: 'tab' }, 'j', 'k').ui;
  assert.deepEqual([ui.tab, ui.glSel], ['gitlab', null]);
  const gl = tabTargets(lines());
  const alone = ensureSelection(initialUi(), [], 0, gl);
  assert.equal(alone.selectedId, null);
  assert.equal(alone.glSel, 'master:' + PROJECT);
  const r = reduceDash({ ...alone, tab: 'gitlab' }, ch('j'), [], NOW, gl);
  assert.equal(r.ui.glSel, 'manual:' + PROJECT);
  assert.equal(reduceDash(r.ui, ch('k'), [], NOW, gl).ui.glSel, 'master:' + PROJECT);
});

test('gitlab nav: a selection on a line or a row that vanished moves to the nearest remaining one', () => {
  const gl = tabTargets(lines());
  const onTodo: UiState = { ...ensureSelection(initialUi(), order(), 0, gl), selectedId: 'id-3', glSel: 'todo:813113486' };
  assert.equal(ensureSelection(onTodo, order(), 0, gl, 2), onTodo, 'a line that is still there keeps the cursor');
  const shrunk = tabTargets(lines().slice(0, 2));
  const clamped = ensureSelection(onTodo, order(), 2, shrunk, 2);
  assert.equal(clamped.glSel, 'manual:' + PROJECT, 'the tab lost its last lines: the cursor clamps to the new last one');
  assert.equal(clamped.selectedId, 'id-3');
  const gone = ensureSelection(onTodo, order(), 2, [], 2);
  assert.equal(gone.glSel, null, 'no GitLab line left');
  assert.equal(gone.selectedId, 'id-3');
  // the Agents cursor is kept within nav (it can stand on a fold), not within the rows
  assert.equal(ensureSelection({ ...onTodo, selectedId: 'fold:IDLE' }, order(), 0, gl, 0, ['id-1', 'fold:IDLE']).selectedId, 'fold:IDLE');
  assert.equal(ensureSelection({ ...onTodo, selectedId: 'id-3' }, order(), 5, gl, 2, ['id-1', 'fold:IDLE']).selectedId, 'fold:IDLE', 'a row folded away: the same place in nav');
});

/* ---------- keys on a GitLab line ---------- */

test('gitlab nav: on the GitLab tab enter and o open a line\'s url, y copies it, space goes to the queue, digits still focus a session', () => {
  const gl = tabTargets(lines());
  const onTodo = onTab(gl, 'todo:813113486');
  const want = (kind: 'open' | 'copy-url') => ({ t: 'gl-link', kind, url: 'https://gitlab.com/t/9661', label: 'todo !9661' });
  const act = (k: string | Key) => press(onTodo, gl, k).action;
  assert.deepEqual(act({ t: 'enter' }), want('open'));
  assert.deepEqual(act('o'), want('open'));
  assert.deepEqual(act('y'), want('copy-url'));
  const space = press(onTodo, gl, ' ');
  assert.equal(space.ui.flash, 'nothing waiting', 'space no longer peeks; with an empty queue it says so');
  assert.equal(space.ui.glSel, 'todo:813113486', 'the cursor stays on the line');
  assert.equal(space.action, null);
  const digit = press(onTodo, gl, '2');
  assert.deepEqual(digit.action, { t: 'focus', id: 'id-2' });
  assert.equal(digit.ui.tab, 'agents', 'a digit goes back to the Agents tab');
  assert.equal(digit.ui.selectedId, 'id-2');
  // a line without a url: enter says so and does nothing
  const noUrl = tabTargets([{ text: 'x', ref: { kind: 'master', id: 'a/b' } }]);
  const r = press(onTab(noUrl, noUrl[0].key), noUrl, { t: 'enter' });
  assert.equal(r.action, null);
  assert.match(r.ui.flash ?? '', /no link/);
  // global keys still work
  assert.deepEqual(press(onTodo, gl, 'q').action, { t: 'quit' }, 'q quits');
  assert.equal(press(onTodo, gl, 'g').ui.group, 'project');
  assert.deepEqual(press(onTodo, gl, { t: 'cancel' }).action, { t: 'quit' });
  assert.equal(press(onTodo, gl, { t: 'esc' }).action, null, 'a lone Esc is back, not quit');
});

test('gitlab nav: session-only keys do nothing on a GitLab line but say so, writes on or off, and open no prompt', () => {
  const gl = tabTargets(lines());
  for (const writeActions of [false, true]) {
    const onGl: UiState = { ...onTab(gl, 'mr:' + PROJECT + '!219'), selectedId: 'id-3', writeActions };
    for (const k of ['p', 's', 'C', 'c', 'M', 'z', 'Z', 'R', 't']) {
      const r = press(onGl, gl, k);
      assert.equal(r.action, null, k + ' returns no action');
      assert.equal(r.ui.prompt, null, k + ' opens no prompt');
      assert.equal(r.ui.glSel, 'mr:' + PROJECT + '!219', k + ' leaves the cursor');
      assert.equal(r.ui.flash, k + ': sessions only, not a GitLab line', k + ' says why');
    }
    // the actions that moved to the ? menu: a press points there, and the menu of this tab does not offer them
    for (const k of ['a', 'd', 'L']) {
      const r = press(onGl, gl, k);
      assert.equal(r.action, null, k);
      assert.equal(r.ui.prompt, null, k);
      assert.match(r.ui.flash ?? '', /is in the \? menu now$/, k);
    }
    // r on the GitLab tab is the manual retry of a failed job: from a list line it only says where it works
    const rr = press(onGl, gl, 'r');
    assert.deepEqual([rr.action, rr.ui.confirm ?? null], [null, null]);
    assert.match(rr.ui.flash ?? '', /^r: retries a failed job/);
    // reached by the command itself (what a menu entry runs), they still refuse here
    const cmds: Cmd[] = ['archive', 'ci:retry', 'write:draft', 'write:label-add', 'write:label-remove'];
    for (const cmd of cmds) {
      const r = runCmd(cmd, onGl, toCtx(order(), gl), null);
      assert.equal(r.action, null, cmd);
      assert.equal(r.ui.prompt, null, cmd);
      assert.equal(r.ui.flash, cmd + ': sessions only, not a GitLab line', cmd);
      assert.ok((r.ui.flash ?? '').length < 60, 'a short flash');
    }
    // l is "into detail" on any tab
    const l = press(onGl, gl, 'l');
    assert.equal(l.ui.focus, 'detail');
    assert.equal(l.ui.prompt, null);
  }
  // the same keys on a session row still act
  const onSession = ensureSelection(initialUi(), order(), 0, gl);
  assert.deepEqual(press(onSession, gl, 'p').action, { t: 'pin', id: 'id-1' });
});

test('gitlab link: only an https url is opened or copied, as the same argv the merge request keys use', () => {
  assert.deepEqual(glLink('open', 'https://gitlab.com/a/b', 'todo !1'), { argv: ['open', 'https://gitlab.com/a/b'], flash: 'opened todo !1' });
  assert.deepEqual(glLink('copy-url', 'https://gitlab.com/a/b', 'todo !1'), { argv: ['pbcopy'], stdin: 'https://gitlab.com/a/b', flash: 'copied the url of todo !1' });
  for (const bad of ['http://gitlab.com/a', 'file:///etc/passwd', '-a /Applications/x', 'https://a b', '', null]) {
    const r = glLink('open', bad as string | null, 'x');
    assert.deepEqual(r.argv, [], String(bad));
    assert.match(r.flash, /refused|no link/);
  }
});

/* ---------- drawing ---------- */

function frame(gl: SectionLine[], ui: Partial<UiState>, rowsN = 30, extra: Partial<LayoutInput> = {}): string[] {
  const items = layoutItems(rows(), 'state', false);
  const inp: LayoutInput = { items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, gitlab: gl, ...extra };
  return renderDashboard(inp, { ...ensureSelection(initialUi(), order(), 0), ...ui }, { cols: 110, rows: rowsN }, false);
}

test('gitlab nav: the marker is on the selected line of the GitLab tab and leaves the sessions; the footer says what the keys do there', () => {
  const sessionFrame = frame(lines(), {});
  assert.ok(sessionFrame.some((l) => /^ ▸ 1 /.test(l)), 'the Agents tab marks the selected session');
  assert.ok(!sessionFrame.some((l) => l.includes('todo: !9661')), 'and shows no GitLab line');
  assert.doesNotMatch(sessionFrame.at(-1)!, /o open/, 'a session without a merge request offers no item key');
  const f = frame(lines(), { tab: 'gitlab', glSel: 'todo:813113486' });
  assert.equal(f.filter((l) => l.includes('▸')).length, 1, 'one marker on screen');
  const marked = f.find((l) => l.includes('▸'))!;
  assert.match(marked, /^ ▸ todo: !9661/);
  assert.ok(!f.some((l) => /^ ?▸ +1 /.test(l)), 'no marker left on a session');
  const footer = f.at(-1)!;
  assert.match(footer, /^ o open {2}y copy url +space next {2}\? actions {2}q quit/);
  assert.doesNotMatch(footer, /p pin|a archive|z\/Z snooze|s brief/, 'no hint for a key that refuses');
  const noUrl = frame([{ text: 'x', ref: { kind: 'master', id: 'a/b' } }], { tab: 'gitlab', glSel: 'master:a/b' }).at(-1)!;
  assert.doesNotMatch(noUrl, /open|copy url/, 'a line with no url offers no item key');
});

test('gitlab nav: a short terminal scrolls the GitLab list so the selected line stays on screen', () => {
  const many: SectionLine[] = Array.from({ length: 30 }, (_, i) => ({ text: 'stale: !' + (100 + i), url: 'https://x/' + i, ref: { kind: 'mr' as const, id: 'p!' + (100 + i) } }));
  for (const sel of ['mr:p!100', 'mr:p!113', 'mr:p!129']) {
    const f = frame(many, { tab: 'gitlab', glSel: sel }, 14);
    assert.ok(f.length <= 14);
    const marked = f.filter((l) => l.includes('▸'));
    assert.equal(marked.length, 1, sel);
    assert.match(marked[0], new RegExp('^ ▸ stale: !' + sel.slice(-3) + ' '));
  }
});

test('gitlab nav: the detail pane shows the selected GitLab line\'s details on its tab, and the session\'s on the other', () => {
  const peek: GlPeek = { title: 'todo !9661', lines: [{ text: 'action: directly addressed' }, { text: 'body not fetched yet', dim: true }] };
  const f = frame(lines(), { tab: 'gitlab', glSel: 'todo:813113486' }, 30, { glPeek: peek });
  const at = f.findIndex((l) => l.includes('todo !9661'));
  assert.ok(at > 0);
  assert.ok(f[at].includes('│'), 'beside the list');
  assert.ok(f[at + 1].includes('action: directly addressed'));
  assert.ok(!f.some((l) => l.includes('no transcript')));
  const agents = frame(lines(), { tab: 'agents' }, 30, { glPeek: peek });
  assert.ok(!agents.some((l) => l.includes('action: directly addressed')), 'the Agents tab shows the session');
  assert.ok(agents.some((l) => l.includes('no transcript yet')));
  const none = frame(lines(), { tab: 'gitlab', glSel: 'todo:813113486' }, 30);
  assert.ok(none.some((l) => l.includes('no GitLab line selected')));
});

/* ---------- what the peek says ---------- */

const T = NOW;
const cfg = { projects: {}, gitlab: { ...DEFAULT_GITLAB, todos: 'all' as const } };
const project: GitlabProject = { root: '/nowhere', projectPath: PROJECT, cfg: {} as GitlabProject['cfg'] };
const fleetOf = (): Fleet => parseFleet(json('fleet.real.json'), T)!;
const cacheFleet = (f: Fleet) => writeFleetCache({ fetchedAt: T, status: 'ok', fleet: f, attemptedAt: T, nextAt: T + 30_000, holdUntil: null, consecutiveErrors: 0 });
const sectionTargets = (f: Fleet | null) => tabTargets(gitlabSection(cfg, T, { projects: [project], fleet: f }));
const target = (gl: GlTarget[], prefix: string) => gl.find((t) => t.key.startsWith(prefix))!;
const text = (p: GlPeek) => p.lines.map((l) => l.text).join('\n');

/** !219 with its e2e shard 4/6 red, as pipeline 3118481211 was, on the train, with an unresolved thread. Values changed, never fields added. */
function redFleet(): Fleet {
  const f = fleetOf();
  const m = f.mrs.find((x) => x.iid === 219)!;
  m.pipeline!.id = 3118481211;
  m.pipeline!.status = 'failed';
  m.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === 'test:e2e 4/6')!.status = 'failed';
  m.train = parseTrains(json('trains.real.json')).get(219)!;
  m.updatedAt = T - 5 * 86_400_000;
  m.discussions = { user: 1, resolvable: 1, resolved: 0, unresolved: 1 };
  m.approvalsLeft = 1;
  m.mergeStatus = 'discussions_not_resolved';
  return f;
}

test('section: the lines with an item behind them carry it (master, manual jobs, todo, stale MR); the rest carry nothing', () => {
  patchBeyond(PROJECT, {
    master: { fetchedAt: T, ref: 'master', pipelines: parseMasterPipelines(json('pipelines-master5.real.json')) },
    manual: { fetchedAt: T, pipelineId: 3119865297, pipelineIid: 1339, jobs: parseJobs(json('jobs-master-manual.real.json')).map((j) => ({ id: j.id, name: j.name, stage: j.stage, allowFailure: j.allowFailure })) },
    deploys: { fetchedAt: T, list: [] },
  });
  writeTodos({ fetchedAt: T, todos: parseTodos(json('todos.real.json')) });
  const f = redFleet();
  f.mrs[0].updatedAt = T - 5 * 86_400_000;
  const out = gitlabSection(cfg, T, { projects: [project], fleet: f });
  const refs = out.filter((l) => l.ref).map((l) => l.ref!.kind + ':' + l.ref!.id);
  assert.ok(refs.includes('master:' + PROJECT));
  assert.ok(refs.includes('manual:' + PROJECT));
  assert.ok(refs.includes('todo:813113486'));
  assert.ok(refs.includes('mr:' + PROJECT + '!219'));
  assert.ok(out.filter((l) => l.dim && !l.url).every((l) => !l.ref), 'a dim line without a url is information only');
  // the GitLab tab groups by project: every per-project line says whose it is, the todo and stale lines belong to none
  assert.deepEqual(out.filter((l) => l.ref?.kind === 'master' || l.ref?.kind === 'manual').map((l) => l.project), [PROJECT, PROJECT]);
  assert.ok(out.filter((l) => l.ref?.kind === 'todo' || l.ref?.kind === 'mr').every((l) => l.project === undefined));
});

test('gitlab peek: a merge request gives title, branch, stage progress, the failing job and tests, blockers, threads and the train', () => {
  const f = redFleet();
  cacheFleet(f);
  mergeReport(3118481211, parseTestReport(json('test-report.real.json')), T);
  writeJobs({ fetchedAt: T, pipelineId: 3118481211, jobs: parseJobs(json('jobs-failed.real.json')) });
  writeThreads(PROJECT + '!219', { fetchedAt: T, unresolved: 1, threads: [{ id: 'abcdef0123456789', author: 'jordi42', body: 'Please  rename\nthis helper — it hides the unit', path: 'src/a.ts', line: 12, replies: 2 }] });
  const t = target(sectionTargets(f), 'mr:');
  assert.equal(t.key, 'mr:' + PROJECT + '!219');
  const p = glPeek(t, cfg, T);
  const out = text(p);
  assert.match(p.title, /!219/);
  assert.match(out, /feat\(catalogue\): show each exemplaire/);
  assert.match(out, /feat\/etat-exemplaire-caisse → master/);
  assert.match(out, /lint .*6\/6/, 'a stage with its jobs done');
  assert.match(out, /test:e2e .*✗.*test:e2e 4\/6|✗ test:e2e 4\/6/, 'the failing job under its stage');
  assert.match(out, /settings\.spec\.ts/, 'a failing test from the saved report');
  assert.match(out, /blocked: unresolved threads/);
  assert.match(out, /needs 1 approval/);
  assert.match(out, /1\. @jordi42 src\/a\.ts:12 .*Please rename this helper/, 'the comment as one sanitized line');
  assert.match(out, /merge train: car 11802171 at position 1/);
  assert.ok(p.lines.every((l) => !l.text.includes('\n')));
});

test('gitlab peek: a master pipeline gives the last pipelines, its jobs by stage and the manual jobs waiting; what is not cached says so', () => {
  patchBeyond(PROJECT, {
    master: { fetchedAt: T, ref: 'master', pipelines: parseMasterPipelines(json('pipelines-master5.real.json')) },
    manual: { fetchedAt: T, pipelineId: 3119865297, pipelineIid: 1339, jobs: parseJobs(json('jobs-master-manual.real.json')).map((j) => ({ id: j.id, name: j.name, stage: j.stage, allowFailure: j.allowFailure })) },
  });
  const gl = sectionTargets(null);
  const m = target(gl, 'master:');
  const noJobs = text(glPeek(m, cfg, T));
  assert.match(noJobs, /master/);
  assert.match(noJobs, /#1339/);
  assert.match(noJobs, /manual waiting on #1339: .*build:ios:preview \(optional\).*approve:staging/);
  assert.match(noJobs, /jobs of #1339 not fetched yet/);
  const jobs = parseJobs(json('jobs-master-manual.real.json'));
  writeJobs({ fetchedAt: T, pipelineId: 3119865297, jobs });
  const withJobs = glPeek(target(gl, 'manual:'), cfg, T);
  assert.doesNotMatch(text(withJobs), /not fetched yet/);
  for (const j of jobs.filter((x) => !x.retried)) assert.ok(text(withJobs).includes(j.name), j.name);
  assert.match(text(withJobs), new RegExp(jobs[0].stage + ':'), 'grouped under its stage');
  // no master read at all
  const none = glPeek({ key: 'master:other/proj', ref: { kind: 'master', id: 'other/proj' }, url: undefined, text: 'x' }, cfg, T);
  assert.match(text(none), /not fetched yet/);
});

test('gitlab peek: a todo gives its action, author, merge request title and a body excerpt', () => {
  writeTodos({ fetchedAt: T, todos: parseTodos(json('todos.real.json')) });
  const gl = sectionTargets(fleetOf());
  const t = target(gl, 'todo:');
  const p = glPeek(t, cfg, T);
  const out = text(p);
  assert.match(p.title, /!9661/);
  assert.match(out, /directly addressed/);
  assert.match(out, /by @project_75951082_bot_/, 'the todo\'s author is the bot that wrote the comment');
  assert.match(out, /Droits collaborateurs/, 'the merge request title');
  assert.match(out, /claude-code:unrecognized_model/, 'the todo body');
  assert.ok(p.lines.some((l) => l.wrap), 'the excerpt is flagged to be wrapped');
  // an old cache without a body says so
  const todos = parseTodos(json('todos.real.json'));
  for (const td of todos) delete (td as { body?: string }).body;
  writeTodos({ fetchedAt: T, todos });
  assert.match(text(glPeek(t, cfg, T)), /not fetched yet/);
  // the todo left the list between two frames
  writeTodos({ fetchedAt: T, todos: [] });
  assert.match(text(glPeek(t, cfg, T)), /no longer pending/);
});

test('gitlab peek: CI names, test names, comments and todo text never carry an escape sequence, a control or a bidi mark', () => {
  const evil = 'a\x1b[31mred\x1b[0m \x1b]52;c;ZXZpbA==\x07b ‮evil‬​ c\x07\x00d\re';
  const f = redFleet();
  const m = f.mrs.find((x) => x.iid === 219)!;
  m.title = 'feat ' + evil;
  m.pipeline!.stages.flatMap((s) => s.jobs).find((j) => j.name === 'test:e2e 4/6')!.name = 'test:e2e 4/6'; // names come from the report below
  cacheFleet(f);
  const rep = parseTestReport(json('test-report.real.json'));
  rep.failedCases = rep.failedCases.map((c) => ({ ...c, name: c.name + evil }));
  mergeReport(3118481211, rep, T);
  writeThreads(PROJECT + '!219', { fetchedAt: T, unresolved: 1, threads: [{ id: 'abcdef0123456789', author: 'bob' + evil, body: evil, path: 'a' + evil, line: 1, replies: 0 }] });
  const todos = parseTodos(json('todos.real.json'));
  todos[0].body = evil + '\n' + evil;
  todos[0].title = evil;
  todos[0].author = 'x' + evil;
  writeTodos({ fetchedAt: T, todos });
  const gl = sectionTargets(f);
  for (const t of [target(gl, 'mr:'), target(gl, 'todo:')]) {
    const out = glPeek(t, cfg, T).lines.map((l) => l.text).join('\n');
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(out, /[\x00-\x09\x0B-\x1F\x7F-\x9F​-‏‪-‮⁠-⁩]/u, t.key);
    assert.ok(out.includes('red') || t.key.startsWith('todo'), 'the text itself survives');
  }
});

test('gitlab peek: nothing cached, or an MR that left the fleet, says "not fetched yet" and never throws', () => {
  const gone: GlTarget = { key: 'mr:g/p!1', ref: { kind: 'mr', id: 'g/p!1' }, url: undefined, text: 'stale: !1' };
  assert.match(text(glPeek(gone, cfg, T)), /not fetched yet|not in the fleet/);
  cacheFleet(fleetOf());
  const open = glPeek({ ...gone, key: 'mr:' + PROJECT + '!219', ref: { kind: 'mr', id: PROJECT + '!219' } }, cfg, T);
  assert.match(text(open), /!219/);
  assert.match(text(open), /threads: not fetched yet|unresolved/, 'no threads file: it says so rather than listing nothing');
  assert.match(text(glPeek({ ...gone, key: 'todos:other', ref: { kind: 'todos', id: 'other' } }, cfg, T)), /todos|not fetched yet/);
});
