import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '../src/state/model.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import { buildRow, layoutItems, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { ensureSelection, initialUi, itemKeys, menuEntries, parseKeys, reduceDash, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { detailPane, glyphCell, headerLine, lastFromAgent, listWidth, renderDashboard, rowCols, rowDetail, rowLine, type GlHealth } from '../src/dash/layout.ts';
import { trainEtaSeconds } from '../src/gitlab/rules.ts';
import { prevTab, TAB_ORDER } from '../src/dash/board-keys.ts';
import { attentionQueue, buildFrame, FREEZE_MS, isUnseen, keyContext, landOn, nextInQueue, observeRows, rowSig, stableItems, staleness, type ListSnapshot } from '../src/dash/cockpit.ts';
import { tabTargets } from '../src/dash/gltarget.ts';
import { stripSgr, truncateVisible, visibleWidth, strWidth } from '../src/dash/text.ts';

const NOW = 1_795_700_000_000;
const plain = (_c: string, s: string) => s;

function sess(n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
  };
}
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });

/** A merge request entry with only the fields the dashboard reads (names checked against CiView / Mr). */
function ci(iid: number, tone: 'ok' | 'bad' | 'wait', o: { red?: boolean; finishedAt?: number; snoozed?: string | null; train?: boolean; status?: string; line?: string; trainCreatedAt?: number } = {}): CiEntry {
  return {
    view: { mrKey: 'g/shop!' + iid, iid, url: 'https://gitlab.example/g/shop/-/merge_requests/' + iid, label: '!' + iid, tone, line: o.line ?? (tone === 'bad' ? '✗ e2e 3/8' : '● running'), details: [{ text: 'stage e2e' }], red: o.red ? ({ job: 'e2e 3/8', jobId: 9 } as unknown as CiEntry['view']['red']) : null, waitingMs: null, coverage: null },
    mr: { iid, key: 'g/shop!' + iid, projectPath: 'g/shop', webUrl: 'https://gitlab.example/g/shop/-/merge_requests/' + iid, train: o.train ? { position: 1, carId: 1, status: 'fresh', pipelineId: 1, pipelineStatus: 'running', createdAt: o.trainCreatedAt } : null, pipeline: { status: o.status ?? (tone === 'bad' ? 'failed' : 'running'), finishedAt: o.finishedAt ?? null, createdAt: null } } as unknown as CiEntry['mr'],
    root: null, logPath: null, snoozed: o.snoozed ?? null,
  };
}
const ctxOf = (rows: DashRow[], ui: UiState, gl: SectionLine[] = [], prev: ListSnapshot | null = null, now = NOW): DashCtx => buildFrame(rows, gl, ui, now, prev).ctx;
const master = (tone: 'ok' | 'bad'): SectionLine => ({ text: 'shop master ✗ ✓ ✓', tone, url: 'https://gitlab.example/g/shop/-/pipelines/1', ref: { kind: 'master', id: 'g/shop' } });

// ---------- unseen ----------

test('unseen: nothing is unseen on first sight; a state change makes the dot; landing on it by a key clears it', () => {
  const r1 = row(sess(1, 'a', 'working'));
  const r2 = row(sess(2, 'b', 'working'));
  let ui = initialUi();
  ui = { ...ui, known: observeRows(ui.known, [r1, r2]) };
  assert.equal(isUnseen({}, r1), false, 'a row never observed has no dot');
  assert.equal(isUnseen(ui.known, r1), false);
  assert.equal(isUnseen(ui.known, r2), false);
  const r2done = row(sess(2, 'b', 'done'));
  assert.equal(isUnseen(ui.known, r2done), true, 'changed since last landed');
  assert.equal(observeRows(ui.known, [r1, r2done]), ui.known, 'observing a known row does not reset its baseline');
  // the initial cursor and the identity-following cursor do not land
  ui = ensureSelection(ui, [r1, r2done], 0);
  assert.equal(isUnseen(ui.known, r2done), true);
  ui = reduceDash(ui, { t: 'down' }, [r1, r2done], NOW).ui;
  assert.equal(ui.selectedId, 'id-2');
  assert.equal(isUnseen(ui.known, r2done), false, 'a move key landed on it');
});

test('unseen: space, digits, enter and → land; a re-sort under the cursor does not', () => {
  const rows = [row(sess(1, 'a', 'working')), row(sess(2, 'b', 'working'))];
  const base = { ...initialUi(), known: observeRows({}, rows) };
  const changed = [rows[0], row(sess(2, 'b', 'done'))];
  for (const [name, key] of [['digit', { t: 'char', ch: '2' }], ['enter', { t: 'enter' }], ['right', { t: 'right' }]] as const) {
    const start = name === 'digit' ? base : { ...base, selectedId: 'id-2' };
    const r = reduceDash(start, key, changed, NOW);
    assert.equal(isUnseen(r.ui.known, changed[1]), false, name + ' lands');
  }
  const viaSpace = reduceDash({ ...base, selectedId: 'id-1' }, { t: 'char', ch: ' ' }, ctxOf(changed, base), NOW);
  assert.equal(viaSpace.ui.selectedId, 'id-2');
  assert.equal(isUnseen(viaSpace.ui.known, changed[1]), false, 'space lands');
  const kept = ensureSelection({ ...base, selectedId: 'id-2' }, [changed[1], changed[0]], 0);
  assert.equal(isUnseen(kept.known, changed[1]), true, 'identity-follow is not a landing');
  assert.equal(landOn(base.known, null), base.known);
});

// ---------- attention queue ----------

test('attention: needs-you oldest first, red MR pipelines newest first, unseen failed, unseen done, about-to-go-cold, red master last; each session once', () => {
  const handoff = { path: '/h', nextStep: 'run the e2e', ageMs: 1000, stale: false };
  const info = { repoRoot: null, branch: null, worktree: null, handoff };
  const rows = [
    row(sess(1, 'young-wait', 'needs-you', { since: NOW - 10_000 })),
    row(sess(2, 'old-wait', 'needs-you', { since: NOW - 90_000 }), { ci: ci(1, 'bad', { finishedAt: NOW }) }),
    row(sess(3, 'red-old', 'working'), { ci: ci(2, 'bad', { finishedAt: NOW - 50_000 }) }),
    row(sess(4, 'red-new', 'idle'), { ci: ci(3, 'bad', { finishedAt: NOW - 1000 }) }),
    row(sess(5, 'red-snoozed', 'idle'), { ci: ci(4, 'bad', { snoozed: 'until 17:40' }) }),
    row(sess(6, 'done-unseen', 'done')),
    row(sess(7, 'cold-soon', 'idle'), { info, coldInMs: 30_000 }),
    row(sess(8, 'cold-later', 'idle'), { info, coldInMs: 5 * 60_000 }),
    row(sess(9, 'cold-no-handoff', 'idle'), { coldInMs: 10_000 }),
    row(sess(10, 'green', 'working'), { ci: ci(5, 'ok') }),
    row(sess(11, 'failed-unseen', 'failed')),
    row(sess(12, 'stuck-unseen', 'stuck', { since: NOW - 5_000 })),
    row(sess(13, 'failed-seen', 'failed')),
    row(sess(14, 'conflicts', 'working'), { ci: ci(6, 'bad', { status: 'success' }) }),
  ];
  // the dashboard's own dot decides: these rows changed since the user last landed on them
  const stale = (id: string) => [id, 'working|'] as const;
  const known = { ...Object.fromEntries([...rows.filter((r) => ['id-6', 'id-11', 'id-12'].includes(r.s.id)).map((r) => stale(r.s.id))]), 'id-13': rowSig(rows[12]) };
  const q = attentionQueue(rows, known, tabTargets([master('bad')]));
  assert.deepEqual(q.map((e) => e.kind + ':' + e.id), [
    'needs-you:id-2', 'needs-you:id-1',
    'red-mr:id-4', 'red-mr:id-3',
    'unseen-failed:id-12', 'unseen-failed:id-11',
    'unseen-done:id-6',
    'cold:id-7',
    'red-master:master:g/shop',
  ]);
  assert.equal(q.some((e) => e.id === 'id-14'), false, 'a conflicted MR whose pipeline is not failed is not a red pipeline');
  assert.equal(q.at(-1)!.tab, 'gitlab');
  assert.equal(attentionQueue(rows, known, tabTargets([master('ok')])).some((e) => e.kind === 'red-master'), false);
  assert.deepEqual(nextInQueue(q, 'agents', 'id-1')!.id, 'id-4');
  assert.deepEqual(nextInQueue(q, 'gitlab', 'master:g/shop')!.id, 'id-2', 'wraps');
  assert.deepEqual(nextInQueue(q, 'agents', 'id-10')!.id, 'id-2', 'from outside the queue: the first');
  assert.equal(nextInQueue([], 'agents', null), null);
});

test('attention: landing on a done row drains it from the queue, whatever the session\'s own unseen flag says', () => {
  const r6 = row(sess(6, 'done', 'done', { unseen: true }));
  assert.deepEqual(attentionQueue([r6], { 'id-6': 'working|' }, []).map((e) => e.id), ['id-6']);
  const landed = landOn({ 'id-6': 'working|' }, r6);
  assert.deepEqual(attentionQueue([r6], landed, []).map((e) => e.id), [], 'seen: the queue no longer holds it');
  assert.deepEqual(attentionQueue([r6], {}, []).map((e) => e.id), [], 'never observed: no dot, not in the queue');
});

test('space: walks the queue, switches tab with a flash naming the target, says "nothing waiting" when empty, reveals a filtered row', () => {
  const rows = [row(sess(1, 'wait', 'needs-you')), row(sess(2, 'calm', 'working'))];
  let ui = ensureSelection({ ...initialUi(), known: observeRows({}, rows) }, rows, 1);
  const gl = [master('bad')];
  let r = reduceDash(ui, { t: 'char', ch: ' ' }, ctxOf(rows, ui, gl), NOW);
  assert.equal(r.ui.selectedId, 'id-1');
  assert.equal(r.ui.flash, null, 'same tab: no flash');
  r = reduceDash(r.ui, { t: 'char', ch: ' ' }, ctxOf(rows, r.ui, gl), NOW);
  assert.equal(r.ui.tab, 'gitlab');
  assert.equal(r.ui.glSel, 'master:g/shop');
  assert.equal(r.ui.flash, '→ red shop master');
  r = reduceDash(r.ui, { t: 'char', ch: ' ' }, ctxOf(rows, r.ui, gl), NOW);
  assert.equal(r.ui.tab, 'agents');
  assert.equal(r.ui.flash, '→ needs you: 1 wait');
  const calm = [row(sess(2, 'calm', 'working'))];
  assert.equal(reduceDash(ui, { t: 'char', ch: ' ' }, ctxOf(calm, ui), NOW).ui.flash, 'nothing waiting');
  // a filter that hides the target is cleared
  ui = { ...ui, filter: { q: 'calm', editing: false }, selectedId: 'id-2' };
  r = reduceDash(ui, { t: 'char', ch: ' ' }, ctxOf(rows, ui), NOW);
  assert.equal(r.ui.selectedId, 'id-1');
  assert.equal(r.ui.filter, null);
});

// ---------- freeze and identity ----------

test('freeze: within FREEZE_MS of a key the order stays and ↻ is pending; after it, or when the user reshapes the list, it follows live', () => {
  const a = row(sess(1, 'a', 'working'));
  const b = row(sess(2, 'b', 'working'));
  const first = buildFrame([a, b], [], initialUi(), NOW, null).av;
  assert.deepEqual(first.order.map((r) => r.s.id), ['id-1', 'id-2']);
  const bWaits = row(sess(2, 'b', 'needs-you'));
  const ui = { ...initialUi(), lastKeyAt: NOW };
  const frozen = buildFrame([a, bWaits], [], ui, NOW + 1000, first.snap).av;
  assert.deepEqual(frozen.order.map((r) => r.s.id), ['id-1', 'id-2'], 'no jump under the cursor');
  assert.equal(frozen.order[1].s.state, 'needs-you', 'the row itself is fresh');
  assert.equal(frozen.pending, true);
  const thawed = buildFrame([a, bWaits], [], ui, NOW + FREEZE_MS + 1, frozen.snap).av;
  assert.deepEqual(thawed.order.map((r) => r.s.id), ['id-2', 'id-1']);
  assert.equal(thawed.pending, false);
  const menuOpen = buildFrame([a, bWaits], [], { ...initialUi(), menu: { q: '', cmd: null } }, NOW + 60_000, first.snap).av;
  assert.deepEqual(menuOpen.order.map((r) => r.s.id), ['id-1', 'id-2'], 'a menu freezes too');
  const regrouped = buildFrame([a, bWaits], [], { ...ui, group: 'project' }, NOW + 1000, first.snap).av;
  assert.equal(regrouped.pending, false, 'the user changed the grouping: no freeze');
  // a vanished row goes, a new one is appended
  const c = row(sess(3, 'c', 'needs-you'));
  const st = stableItems(layoutItems([b, c], 'state', false), first.snap, first.snap.key, true);
  assert.deepEqual(st.items.filter((i) => i.kind === 'row').map((i) => (i as { row: DashRow }).row.s.id), ['id-2', 'id-3']);
  assert.ok(st.items.every((it, i) => it.kind !== 'header' || st.items[i + 1]?.kind === 'row'), 'no empty header');
});

test('identity: after a re-sort the cursor stays on the same session and its line moves', () => {
  const a = row(sess(1, 'alpha', 'working'));
  const b = row(sess(2, 'beta', 'working'));
  let ui = ensureSelection(initialUi(), [a, b], 0);
  ui = reduceDash(ui, { t: 'down' }, [a, b], NOW).ui;
  const marker = (lines: string[]) => lines.findIndex((l) => l.includes('▸ 2'));
  const before = renderDashboard({ items: layoutItems([a, b], 'state', false), quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 120, rows: 20 }, false);
  const bWaits = row(sess(2, 'beta', 'needs-you'));
  const order = [bWaits, a];
  const kept = ensureSelection(ui, order, 1);
  assert.equal(kept.selectedId, 'id-2');
  const after = renderDashboard({ items: layoutItems([a, bWaits], 'state', false), quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, kept, { cols: 120, rows: 20 }, false);
  assert.notEqual(marker(after), marker(before));
  assert.ok(marker(after) >= 0);
});

// ---------- footer, menu ----------

test('footer: at most 3 item keys, only those that act; s only when a job is red; the global keys sit right', () => {
  const red = row(sess(1, 'red', 'working'), { ci: ci(1, 'bad', { red: true }) });
  const green = row(sess(2, 'green', 'working'), { ci: ci(2, 'ok') });
  const bare = row(sess(3, 'bare', 'working'));
  const keysFor = (r: DashRow) => itemKeys({ ...initialUi(), selectedId: r.s.id }, ctxOf([red, green, bare], initialUi())).map((k) => k.key);
  assert.deepEqual(keysFor(red), ['s', 'y', 'o']);
  assert.deepEqual(keysFor(green), ['y', 'o']);
  assert.deepEqual(keysFor(bare), []);
  const gl = [master('ok'), { text: 'shop deploys', dim: true }];
  const glUi: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'master:g/shop' };
  assert.deepEqual(itemKeys(glUi, ctxOf([], glUi, gl)).map((k) => k.key), ['o', 'y']);
  const frame = (r: DashRow) => renderDashboard({ items: layoutItems([red, green, bare], 'state', false), quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, { ...initialUi(), selectedId: r.s.id }, { cols: 120, rows: 20 }, false);
  assert.match(frame(red).at(-1)!, /^ s brief {2}y copy url {2}o open +space next {2}\? actions {2}q quit $/);
  assert.doesNotMatch(frame(green).at(-1)!, /s brief/);
});

test('menu: every action of a session with a merge request is reachable, typed text filters, enter runs, esc closes', () => {
  const r = row(sess(1, 'red', 'working'), { ci: ci(1, 'bad', { red: true }) });
  const ui0 = ensureSelection(initialUi(), [r], 0);
  const cmds = menuEntries(ui0, ctxOf([r], ui0)).map((e) => e.cmd);
  for (const c of ['focus', 'pin', 'archive', 'show-archived', 'group', 'quiet', 'ci:brief', 'ci:comments', 'ci:classifier', 'ci:retry', 'ci:merge', 'snooze:time', 'snooze:change', 'open', 'copy-url', 'write:draft', 'write:reviewer', 'write:label-add', 'write:label-remove', 'write:resolve']) assert.ok(cmds.includes(c as never), c + ' in the menu');
  let ui = reduceDash(ui0, { t: 'char', ch: '?' }, [r], NOW).ui;
  assert.deepEqual(ui.menu, { q: '', cmd: 'focus' });
  for (const ch of 'retry') ui = reduceDash(ui, { t: 'char', ch }, [r], NOW).ui;
  const run = reduceDash(ui, { t: 'enter' }, [r], NOW);
  assert.deepEqual(run.action, { t: 'ci', id: 'id-1', kind: 'retry' });
  assert.equal(run.ui.menu, null);
  const q = reduceDash(reduceDash(ui0, { t: 'char', ch: '?' }, [r], NOW).ui, { t: 'char', ch: 'q' }, [r], NOW);
  assert.equal(q.action, null, 'q types into the menu, it does not quit');
  assert.equal(reduceDash(q.ui, { t: 'esc' }, [r], NOW).ui.menu, null);
  assert.deepEqual(reduceDash(q.ui, { t: 'cancel' }, [r], NOW).action, { t: 'quit' }, 'Ctrl-C still quits');
  // writes from the menu keep their guard
  ui = reduceDash(ui0, { t: 'char', ch: '?' }, [r], NOW).ui;
  for (const ch of 'draft') ui = reduceDash(ui, { t: 'char', ch }, [r], NOW).ui;
  assert.match(reduceDash(ui, { t: 'enter' }, [r], NOW).ui.flash ?? '', /writeActions/);
});

test('keys: q quits, esc is a no-op at the top and goes back from the detail, tab switches tab, a/d/r point to the menu', () => {
  const rows = [row(sess(1, 'a', 'working'))];
  const ui = ensureSelection(initialUi(), rows, 0);
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: 'q' }, rows, NOW).action, { t: 'quit' });
  const esc = reduceDash(ui, { t: 'esc' }, rows, NOW);
  assert.equal(esc.action, null);
  const detail = reduceDash(ui, { t: 'right' }, rows, NOW).ui;
  assert.equal(detail.focus, 'detail');
  assert.equal(reduceDash(detail, { t: 'esc' }, rows, NOW).ui.focus, 'list');
  assert.equal(reduceDash(detail, { t: 'char', ch: 'h' }, rows, NOW).ui.focus, 'list');
  assert.equal(reduceDash(ui, { t: 'tab' }, rows, NOW).ui.tab, 'gitlab');
  // shift+tab: the tab on the left, wrapping from the first to the last
  assert.equal(reduceDash(ui, { t: 'btab' }, rows, NOW).ui.tab, 'board');
  assert.equal(prevTab('board'), TAB_ORDER[TAB_ORDER.length - 1]);
  assert.equal(prevTab('gitlab'), 'agents');
  assert.deepEqual(parseKeys('\x1b[Z'), [{ t: 'btab' }]);
  for (const ch of ['a', 'd', 'r']) assert.match(reduceDash(ui, { t: 'char', ch }, rows, NOW).ui.flash ?? '', /\? menu/);
  assert.deepEqual(parseKeys('\x1b[C\x1b[D\t\x1b\x03'), [{ t: 'right' }, { t: 'left' }, { t: 'tab' }, { t: 'esc' }, { t: 'cancel' }]);
});

test('filter and fold: / filters the list, esc clears it; more than 3 idle sessions fold, → opens them, ← folds back', () => {
  const rows = [row(sess(1, 'shop', 'working')), ...[2, 3, 4, 5].map((n) => row(sess(n, 'idle' + n, 'idle')))];
  let ui = ensureSelection(initialUi(), rows, 0);
  let f = buildFrame(rows, [], ui, NOW, null);
  assert.deepEqual(f.ctx.nav, ['id-1', 'fold:IDLE']);
  ui = reduceDash(ui, { t: 'down' }, f.ctx, NOW).ui;
  ui = reduceDash(ui, { t: 'right' }, f.ctx, NOW).ui;
  assert.equal(ui.idleOpen, true);
  f = buildFrame(rows, [], ui, NOW + FREEZE_MS + 1, null);
  assert.equal(f.ctx.nav.length, 5);
  ui = reduceDash({ ...ui, selectedId: 'id-3' }, { t: 'left' }, f.ctx, NOW).ui;
  assert.equal(ui.idleOpen, false);
  assert.equal(ui.selectedId, 'fold:IDLE');
  ui = reduceDash(ui, { t: 'char', ch: '/' }, f.ctx, NOW).ui;
  for (const ch of 'idle4') ui = reduceDash(ui, { t: 'char', ch }, f.ctx, NOW).ui;
  ui = reduceDash(ui, { t: 'enter' }, f.ctx, NOW).ui;
  f = buildFrame(rows, [], ui, NOW + 2 * FREEZE_MS, null);
  assert.deepEqual(f.ctx.nav, ['id-4'], 'the filter searches folded rows too');
  assert.equal(reduceDash(ui, { t: 'esc' }, f.ctx, NOW).ui.filter, null);
});

// ---------- widths ----------

const TITLES = ['🚀 Déploiement occasion 日本語 très long titre', '👨‍👩‍👧 family ✋ hands', '⚔️ war of the variation selectors', 'plain', '🧪 test 🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪🧪'];

test('width: a list row is exactly its width at 80, 100, 160 and 255 columns, emoji titles and ✋ included; no frame line exceeds cols', () => {
  const states: Session['state'][] = ['needs-you', 'working', 'done', 'idle', 'failed'];
  const rows = TITLES.map((t, i) => row(sess(i + 1, t, states[i], { phase: { id: 'building', emoji: '👷', source: 'edits', since: NOW }, reason: { kind: 'permission', detail: '🔥 rm -rf 日本 ' + t } }), { ci: ci(10 + i, i % 2 ? 'ok' : 'bad', { red: true, train: i === 3 }), etaAt: i === 3 ? NOW + 60_000 : null }));
  for (const cols of [80, 100, 160, 255]) {
    const w = cols >= 100 ? listWidth(cols) : cols;
    for (const r of rows) for (const sel of [false, true]) {
      const line = rowLine(r, sel, w, plain);
      assert.equal(visibleWidth(line), w, cols + ' cols: ' + r.s.title);
      assert.match(line, /[✗✓●⇡] $/, cols + ' cols: the MR column is never cut: ' + line);
      assert.match(line, /^[ •][ ▸] +\d+ /, 'dot, marker and number lead');
      assert.equal(visibleWidth(rowLine(r, sel, w, (c, s) => '\x1b[' + c + 'm' + s + '\x1b[0m')), w, 'coloured too');
    }
    for (const tab of ['agents', 'gitlab'] as const) for (const focus of ['list', 'detail'] as const) {
      const ui: UiState = { ...ensureSelection(initialUi(), rows, 0), tab, focus };
      const frame = renderDashboard({ items: layoutItems(rows, 'state', false), quota: { five: null, seven: null }, warning: '⚠️ notifications blocked 🔕', quiet: true, now: NOW, peek: [{ k: 'assistant', text: '🎉 '.repeat(200) }], hiddenArchived: 2, gitlab: [{ text: '🚀 '.repeat(100), ref: { kind: 'todo', id: '1' } }] }, ui, { cols, rows: 30 }, true);
      for (const l of frame) assert.ok(visibleWidth(l) <= cols, cols + ' ' + tab + ' ' + focus + ': ' + visibleWidth(l));
      assert.equal(frame.length, 30);
    }
  }
  assert.equal(glyphCell('✋'), strWidth('✋') <= 2 ? '✋' + ' '.repeat(2 - strWidth('✋')) : '? ');
  assert.equal(glyphCell('👨‍👩‍👧'), '? ', 'a glyph measured wider than its cell falls back');
});

test('list: beside a detail pane the title takes all the free width (no 28-column cap); list-only keeps the detail', () => {
  const title = 'Feat - Employee timeclock approval flow ok';
  assert.equal(strWidth(title), 42);
  const r = row(sess(1, title, 'working', { phase: { id: 'building', emoji: '👷', source: 'edits', since: NOW } }));
  const beside = rowLine(r, false, 80, plain, { beside: true });
  assert.ok(beside.includes(title), 'full title at 80 columns: ' + beside);
  assert.doesNotMatch(beside, /workers|bg \d/, 'no inline detail beside a detail pane');
  assert.equal(visibleWidth(beside), 80);
  const longTitle = 'Feat - Employee timeclock approval flow with a really long name that needs the room';
  const long = rowLine(row(sess(2, longTitle, 'working')), false, 80, plain, { beside: true });
  assert.ok(long.includes(longTitle.slice(0, 57)), 'a long title keeps most of the width (the phase cell takes 3 columns): ' + long);
  const alone = rowLine(r, false, 100, plain);
  assert.ok(alone.includes(title), 'list-only: the title is whole too');
});

test('width: beside rows are exactly the pane width at 34, 50 and 80; list-only rows at 80, 100, 160, emoji titles included', () => {
  const rows = TITLES.map((t, i) => row(sess(i + 1, t, 'working', { reason: { kind: 'permission', detail: '🔥 rm -rf 日本 ' + t } }), { ci: ci(10 + i, i % 2 ? 'ok' : 'bad', { red: true }) }));
  const paint = (c: string, s: string): string => '\x1b[' + c + 'm' + s + '\x1b[0m';
  for (const w of [34, 50, 80]) for (const r of rows) {
    assert.equal(visibleWidth(rowLine(r, false, w, plain, { beside: true })), w, 'beside ' + w + ': ' + r.s.title);
    assert.equal(visibleWidth(rowLine(r, true, w, paint, { beside: true })), w, 'beside coloured ' + w);
  }
  for (const w of [80, 100, 160]) for (const r of rows) {
    const line = rowLine(r, false, w, plain);
    assert.equal(visibleWidth(line), w, 'list-only ' + w + ': ' + r.s.title);
    assert.match(line, /[✗✓●⇡] $/);
  }
});

test('list: a row shows the phase emoji in a 2-column cell after the state glyph; the detail title and state line agree', () => {
  const r = row(sess(1, '✅ Reprise occasion', 'working', { phase: { id: 'building', emoji: '👷', source: 'edits', since: NOW } }));
  const line = rowLine(r, false, 34, plain);
  assert.match(line, /^ {3}1 ● 👷 Reprise/, line);
  assert.equal(visibleWidth(line), 34);
  assert.ok(!line.includes('✅'), 'the stale leading emoji of the session name is not shown');
  // a phase emoji measured narrower than its cell is padded to 2 columns; phases off leaves the cell blank
  const narrow = row(sess(1, 'Reprise', 'working', { phase: { id: 'building', emoji: '✎', source: 'edits', since: NOW } }));
  assert.equal(visibleWidth(rowLine(narrow, false, 34, plain)), 34);
  assert.ok(rowLine(narrow, false, 34, plain).includes('1 ● ✎ Reprise'));
  assert.ok(rowLine(row(sess(1, 'Reprise', 'working')), false, 34, plain).includes('1 ● Reprise'));
  const detail = detailPane(r, [], 80, 20, plain);
  assert.match(detail[0], /^ 1 👷 Reprise occasion$/, 'the detail title carries the phase emoji, not the stale one: ' + detail[0]);
  assert.match(detail[1], /👷 building/);
});

// ---------- header ----------

test('header: parts drop in order clock, 7d, reviews, 5h projection, 5h %, counts, gl age (a lone ! when stale); needs-you, ⎵ and master never', () => {
  const rows = [row(sess(1, 'a', 'needs-you')), row(sess(2, 'b', 'working')), row(sess(3, 'c', 'done'))];
  const health: GlHealth = { master: { glyphs: '✓ ✓ ✗ ✓ ✓', tone: 'ok' }, reviews: 2, ageMs: 400_000, stale: 'dead', auth: false };
  const quota = { five: { pct: 34, hitAt: NOW + 3600_000 }, seven: { pct: 70, hitAt: null } } as never;
  const h = { rows, queue: 3, pending: true, health, quota, now: NOW };
  const full = headerLine(h, 400, plain);
  const order = [/\d\d:\d\d$/, /7d/, /reviews/, /→ ~/, /5h/, /working/, /gl /];
  for (const re of order) assert.match(full, re);
  let seen = 0;
  for (let cols = visibleWidth(full); cols >= 30; cols--) {
    const line = headerLine(h, cols, plain);
    assert.ok(visibleWidth(line) <= cols);
    for (const keep of [/✋1 need you/, /⎵3/, /master ✓✓✗✓✓/]) if (visibleWidth(headerLine(h, cols, plain)) > 0 && cols >= 40) assert.match(line, keep, cols + ': ' + line);
    while (seen < order.length && !order[seen].test(line)) seen++;
    for (let i = seen + 1; i < order.length; i++) assert.match(line, order[i], cols + ': dropped ' + order[i] + ' before ' + order[seen]);
  }
  assert.equal(headerLine(h, 40, plain), ' ✋1 need you · ⎵3 ↻ │ master ✓✓✗✓✓ │ !', 'stale gl age ends as a lone !');
  assert.equal(headerLine({ ...h, health: { ...health, stale: 'fresh', ageMs: 10_000 } }, 40, plain), ' ✋1 need you · ⎵3 ↻ │ master ✓✓✗✓✓', 'fresh: the age goes');
});

test('staleness: fresh within 2x the poll interval, stale past it, dead past 5 minutes once stale, or on auth failure', () => {
  assert.equal(staleness(50_000, 30_000, false), 'fresh');
  assert.equal(staleness(70_000, 30_000, false), 'stale');
  assert.equal(staleness(301_000, 30_000, false), 'dead');
  assert.equal(staleness(400_000, 300_000, false), 'fresh', 'an idle watcher polls every 5 minutes');
  assert.equal(staleness(10_000, 30_000, true), 'dead');
  assert.equal(staleness(null, 30_000, false), 'stale');
});

// ---------- detail ----------

test('detail: last from agent shows text, tool calls collapse to "⚙ N tool calls", never their input; a needs-you question shows under Wants', () => {
  const items = [
    { k: 'assistant', text: 'I looked at the shop.' },
    { k: 'tool', text: 'Bash {"command":"rm -rf /tmp/x"}' },
    { k: 'tool', text: 'Read {"file_path":"/a"}' },
    { k: 'assistant', text: 'Now the question.' },
    { k: 'pending', text: '? Ship it?  [yes / no]' },
  ] as const;
  const last = lastFromAgent([...items], 60, plain);
  assert.deepEqual(last, ['I looked at the shop.', '⚙ 2 tool calls', 'Now the question.', '⚙ 1 tool call']);
  assert.ok(!last.join('').includes('{'));
  const waiting = row(sess(1, 'w', 'needs-you', { reason: { kind: 'question', detail: 'Ship it?' } }));
  const pane = detailPane(waiting, [...items], 80, 30, plain).join('\n');
  assert.match(pane, /Wants\n +question: Ship it\?\n +\? Ship it\? +\[yes \/ no\]/);
  assert.ok(pane.indexOf('Wants') < pane.indexOf('Last from agent'));
  assert.doesNotMatch(pane, /rm -rf|file_path/);
});

test('once: with colour off a frame has no escape code', () => {
  const rows = [row(sess(1, 'a', 'needs-you'), { ci: ci(1, 'bad', { red: true }) })];
  const frame = renderDashboard({ items: layoutItems(rows, 'state', false), quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ensureSelection(initialUi(), rows, 0), { cols: 120, rows: 10 }, false);
  assert.ok(frame.every((l) => !l.includes('\x1b')));
  assert.equal(stripSgr(frame.join('')), frame.join(''));
});

// ---------- fix round ----------

const mrLine = (n: number): SectionLine => ({ text: '!' + n + ' my merge request', tone: 'ok', url: 'https://gitlab.example/g/shop/-/merge_requests/' + n, ref: { kind: 'mr', id: 'g/shop!' + n } });

test('GitLab tab: the "/" filter does not apply to it (its targets are every line); space onto a GitLab line clears the filter', () => {
  const rows = [row(sess(1, 'wait', 'needs-you')), row(sess(2, 'calm', 'working'))];
  const gl = [master('bad'), mrLine(7)];
  const onGl: UiState = { ...ensureSelection(initialUi(), rows, 0), tab: 'gitlab', filter: { q: 'zzz-matches-nothing', editing: false } };
  const ctx = ctxOf(rows, onGl, gl);
  assert.deepEqual(ctx.gl.map((t) => t.key), ['master:g/shop', 'mr:g/shop!7'], 'the Agents filter hides no GitLab line');
  const sel = ensureSelection(onGl, [], 0, ctx.gl, 0).glSel;
  assert.equal(sel, 'master:g/shop');
  assert.equal(reduceDash({ ...onGl, glSel: sel }, { t: 'down' }, ctx, NOW).ui.glSel, 'mr:g/shop!7', 'the cursor reaches the line the tab draws');
  assert.match(reduceDash(onGl, { t: 'char', ch: '/' }, ctx, NOW).ui.flash ?? '', /Agents/, '/ does not open an invisible filter on this tab');
  const lines = renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, gitlab: gl, ctx }, { ...onGl, glSel: sel }, { cols: 100, rows: 20 }, false);
  assert.ok(!lines.some((l) => l.includes('zzz-matches-nothing')), 'the footer does not echo the Agents filter on the GitLab tab');
  // space from the Agents tab onto a GitLab line drops the filter
  const onAgents: UiState = { ...ensureSelection(initialUi(), rows, 0), filter: { q: 'wait', editing: false } };
  const r = reduceDash(onAgents, { t: 'char', ch: ' ' }, ctxOf(rows, onAgents, gl), NOW);
  assert.equal(r.ui.tab, 'gitlab', 'the cursor sits on the only needs-you row: the next entry is the red master');
  assert.equal(r.ui.filter, null);
});

test('keys act on the frame that was drawn: a rebuild with a later clock (the order unfrozen) is not what a key reduces against', () => {
  const a = row(sess(1, 'a', 'working'));
  const bWaits = row(sess(2, 'b', 'needs-you'));
  const ui0: UiState = { ...ensureSelection(initialUi(), [a, row(sess(2, 'b', 'working'))], 0), lastKeyAt: NOW };
  const first = buildFrame([a, row(sess(2, 'b', 'working'))], [], ui0, NOW, null);
  const drawn = buildFrame([a, bWaits], [], ui0, NOW + 1000, first.av.snap);
  const rebuilt = buildFrame([a, bWaits], [], ui0, NOW + FREEZE_MS + 1, drawn.av.snap);
  assert.deepEqual(drawn.ctx.nav, ['id-1', 'id-2'], 'frozen: b stayed under a');
  assert.deepEqual(rebuilt.ctx.nav, ['id-2', 'id-1'], 'a later clock re-sorts it');
  const key = { t: 'down' } as const;
  assert.equal(reduceDash(ui0, key, rebuilt.ctx, NOW + FREEZE_MS + 1).ui.selectedId, 'id-1', 'the hazard: against the rebuilt order ↓ goes nowhere');
  assert.equal(reduceDash(ui0, key, keyContext(drawn.ctx, () => rebuilt.ctx), NOW + FREEZE_MS + 1).ui.selectedId, 'id-2', 'against the drawn one it moves to the next line the user sees');
  assert.equal(keyContext(null, () => rebuilt.ctx), rebuilt.ctx, 'before the first draw a frame is built');
});

test('filter editing: tab, ← and → are swallowed while typing; ↑↓ still move the list cursor', () => {
  const rows = [row(sess(1, 'alpha', 'working')), row(sess(2, 'beta', 'working'))];
  let ui = ensureSelection(initialUi(), rows, 0);
  ui = reduceDash(ui, { t: 'char', ch: '/' }, ctxOf(rows, ui), NOW).ui;
  ui = reduceDash(ui, { t: 'char', ch: 'a' }, ctxOf(rows, ui), NOW).ui;
  for (const key of [{ t: 'tab' }, { t: 'left' }, { t: 'right' }] as const) {
    const r = reduceDash(ui, key, ctxOf(rows, ui), NOW);
    assert.equal(r.ui.tab, 'agents', key.t);
    assert.equal(r.ui.focus, 'list', key.t);
    assert.deepEqual(r.ui.filter, { q: 'a', editing: true }, key.t + ' keeps the typing');
    assert.equal(r.action, null);
  }
  const down = reduceDash(ui, { t: 'down' }, ctxOf(rows, ui), NOW);
  assert.equal(down.ui.selectedId, 'id-2');
  assert.deepEqual(down.ui.filter, { q: 'a', editing: true });
});

test('menu: the highlight is a command, not an index: entries coming and going under it never run another entry', () => {
  const red = row(sess(1, 'red', 'working'), { ci: ci(1, 'bad', { red: true }) });
  const noJob = row(sess(1, 'red', 'working'), { ci: ci(1, 'bad') });
  const ui0 = ensureSelection(initialUi(), [red], 0);
  const open = (n: number) => {
    let u = reduceDash(ui0, { t: 'char', ch: '?' }, ctxOf([red], ui0), NOW).ui;
    for (let i = 0; i < n; i++) u = reduceDash(u, { t: 'down' }, ctxOf([red], u), NOW).ui;
    return u;
  };
  // ci:comments is the ninth entry while the brief entry exists, the eighth once the job stops being red (set phase… is the second, rename… the third, suggest a name… the fourth, link an MR… the seventh)
  const onComments = open(8);
  assert.equal(onComments.menu?.cmd, 'ci:comments');
  assert.deepEqual(reduceDash(onComments, { t: 'enter' }, ctxOf([noJob], onComments), NOW).action, { t: 'ci', id: 'id-1', kind: 'comments' }, 'the index slid, the highlighted command did not');
  // the highlighted entry itself vanishes: enter runs nothing, re-highlights the first, the next enter runs that
  const onBrief = open(7);
  assert.equal(onBrief.menu?.cmd, 'ci:brief');
  const gone = reduceDash(onBrief, { t: 'enter' }, ctxOf([noJob], onBrief), NOW);
  assert.equal(gone.action, null, 'nothing runs on the keypress that found the entry gone');
  assert.deepEqual(gone.ui.menu, { q: '', cmd: 'focus' }, 'the menu stays open on its first entry');
  assert.deepEqual(reduceDash(gone.ui, { t: 'enter' }, ctxOf([noJob], gone.ui), NOW).action, { t: 'focus', id: 'id-1' });
});

test('train ETA: null without the car\'s start time; a car past the median reads ⇡late, never a time that slides with the clock', () => {
  const secs = [600, 700, 800];
  assert.equal(trainEtaSeconds({}, secs, NOW), null);
  assert.equal(trainEtaSeconds({ createdAt: null }, secs, NOW), null);
  assert.equal(trainEtaSeconds({ createdAt: NOW - 100_000 }, secs, NOW), 600);
  assert.equal(trainEtaSeconds({ createdAt: NOW - 1000_000 }, secs, NOW), 0, 'ridden longer than the median');
  const late = row(sess(1, 'ship', 'working'), { ci: ci(1, 'wait', { train: true }), etaAt: NOW });
  const soon = row(sess(1, 'ship', 'working'), { ci: ci(1, 'wait', { train: true }), etaAt: NOW + 600_000 });
  assert.ok(rowLine(late, false, 80, plain, { now: NOW + 5000 }).includes('⇡late'));
  assert.ok(rowLine(late, false, 80, plain, { now: NOW }).includes('⇡late'), 'at the ETA itself');
  const s = rowLine(soon, false, 80, plain, { now: NOW });
  assert.ok(/⇡\d\d:\d\d/.test(s) && !s.includes('late'), s);
  assert.equal(visibleWidth(rowLine(late, false, 80, plain, { now: NOW + 5000 })), 80);
});

test('list: a row detail is sanitized; truncateVisible and visibleWidth agree on emoji variation selectors', () => {
  const evil = row(sess(1, 'x', 'working'), { ci: ci(1, 'bad', { line: '✗ \x1b]52;c;Zm9v\x07pwn \x1b[2Jboom\x00end' }) });
  const d = rowDetail(evil);
  assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(d), JSON.stringify(d));
  assert.ok(d.includes('pwn') && d.includes('boom'));
  assert.ok(!/[\x00-\x1f]/.test(rowLine(evil, false, 100, plain)), 'nothing but text reaches a plain list row');
  const VS = String.fromCodePoint(0xfe0f);
  const swords = ('⚔' + VS).repeat(4);
  assert.equal(visibleWidth(swords), 8);
  for (let cols = 1; cols <= 9; cols++) assert.ok(visibleWidth(truncateVisible(swords, cols)) <= cols, cols + ' cols: ' + visibleWidth(truncateVisible(swords, cols)));
  assert.equal(stripSgr(truncateVisible(swords, 4)), ('⚔' + VS).repeat(2));
  assert.equal(stripSgr(truncateVisible('a' + swords, 4)), 'a' + '⚔' + VS);
});

test('landing: space and digits put the cursor back on the list; the menu\'s "go to its Terminal tab" lands on the row', () => {
  const rows = [row(sess(1, 'a', 'working')), row(sess(2, 'b', 'needs-you'))];
  const known = { 'id-2': 'working|' };
  const detail: UiState = { ...ensureSelection(initialUi(), rows, 0), focus: 'detail', known };
  assert.equal(reduceDash(detail, { t: 'char', ch: ' ' }, ctxOf(rows, detail), NOW).ui.focus, 'list', 'space');
  assert.equal(reduceDash(detail, { t: 'char', ch: '2' }, ctxOf(rows, detail), NOW).ui.focus, 'list', 'a digit');
  const onB: UiState = { ...ensureSelection(initialUi(), rows, 1), known };
  assert.equal(isUnseen(onB.known, rows[1]), true);
  const open = reduceDash(onB, { t: 'char', ch: '?' }, ctxOf(rows, onB), NOW).ui;
  const run = reduceDash(open, { t: 'enter' }, ctxOf(rows, open), NOW);
  assert.deepEqual(run.action, { t: 'focus', id: 'id-2' });
  assert.equal(isUnseen(run.ui.known, rows[1]), false, 'the menu entry lands like enter does');
});

// ---------- list columns: frame-level widths ----------

const PH = { id: 'building', emoji: '👷', source: 'edits', since: NOW } as const;
/** The display column where `needle` starts in `line` (emoji and CJK measured, not counted as one). */
const colOf = (line: string, needle: string): number => strWidth(line.slice(0, line.indexOf(needle)));
const colored = (c: string, s: string): string => '\x1b[' + c + 'm' + s + '\x1b[0m';

test('columns: ✋ and ● rows share one glyph column, titles and ages line up, the list sizes its columns to what is shown', () => {
  const rows = [
    row(sess(1, 'alpha', 'needs-you', { phase: PH })),
    row(sess(2, 'bravo', 'working', { phase: PH })),
    row(sess(3, 'charlie', 'done')),
  ];
  const k = rowCols(rows);
  assert.deepEqual(k, { numW: 1, glyphW: 2, phaseW: 2, ageW: 2, mr: false, mrW: 1 }, 'a ✋ row makes the glyph cell 2 wide; no MR, 1-digit numbers, 2-char ages');
  const lines = rows.map((r) => rowLine(r, false, 60, plain, { cols: k, beside: true }));
  assert.equal(new Set(lines.map((l, i) => colOf(l, ['alpha', 'bravo', 'charlie'][i]))).size, 1, 'the titles start in one column: ' + lines.join('|'));
  assert.equal(new Set(lines.map((l) => colOf(l, '4m'))).size, 1, 'the ages start in one column');
  assert.match(lines[0], /^ {3}1 ✋ 👷 alpha/);
  assert.match(lines[1], /^ {3}2 ● {2}👷 bravo/, 'a 1-wide glyph pads to the ✋ column');
  assert.match(lines[2], /^ {3}3 ✓ {5}charlie/, 'no phase: its cell stays blank, the title column does not move');
  for (const l of lines) assert.match(l, /4m $/, 'no MR column: the age is followed by the right margin only');
  // the same rows without a ✋ one: a 1-wide glyph cell
  assert.equal(rowCols(rows.slice(1)).glyphW, 1);
  assert.match(rowLine(rows[1], false, 60, plain, { cols: rowCols(rows.slice(1)), beside: true }), /^ {3}2 ● 👷 bravo/);
  // phases off: no phase cell and no separator
  const off = rows.slice(2);
  assert.equal(rowCols(off).phaseW, 0);
  assert.match(rowLine(off[0], false, 40, plain, { cols: rowCols(off) }), /^ {3}3 ✓ charlie {3,}4m $/);
});

test('columns: the MR column exists only when a shown row has an MR, 2-digit numbers right-align, the age cell is as wide as the widest age', () => {
  const a = row(sess(9, 'alpha', 'working'));
  const b = row(sess(10, 'bravo', 'working', { ageMs: 22 * 3600_000 + 11 * 60_000 }), { ci: ci(7, 'bad', { red: true }) });
  assert.equal(rowCols([a]).mr, false);
  const k = rowCols([a, b]);
  assert.deepEqual(k, { numW: 2, glyphW: 1, phaseW: 0, ageW: 3, mr: true, mrW: 1 });
  const la = rowLine(a, false, 50, plain, { cols: k, beside: true });
  const lb = rowLine(b, false, 50, plain, { cols: k, beside: true });
  assert.match(la, /^ {3} 9 ● alpha {2,} 4m {3}$/, 'the age right-aligns in its 3-wide cell and the empty MR cell stays: ' + la);
  assert.match(lb, /^ {3}10 ● bravo {2,}22h ✗ $/, lb);
  assert.equal(visibleWidth(la), 50);
  assert.equal(visibleWidth(lb), 50);
  assert.ok(!rowLine(a, false, 50, plain, { beside: true }).includes('✗'));
});

test('columns: a frame sizes its columns over the rows it shows; no blank MR column, rows exactly the pane width at 34, 56 and 80, ✋ mixed with ●', () => {
  const rows = [
    row(sess(1, '🚀 Feat - Employee timeclock and commissions 日本語', 'needs-you', { phase: PH })),
    row(sess(2, 'Fix cart', 'working', { phase: PH })),
    row(sess(3, 'z'.repeat(70), 'done')),
    row(sess(4, 'idle one', 'idle')),
  ];
  const paint = colored;
  for (const w of [34, 56, 80]) {
    const k = rowCols(rows);
    for (const beside of [true, false]) for (const sel of [false, true]) for (const pn of [plain, paint]) {
      const lines = rows.map((r) => rowLine(r, sel, w, pn, { cols: k, beside }));
      for (const l of lines) assert.equal(visibleWidth(l), w, w + ' ' + beside + ' ' + sel + ': ' + stripSgr(l));
      for (const l of lines) assert.match(stripSgr(l), /4m $/, 'the age is last, no MR column reserved: ' + stripSgr(l));
    }
  }
  // through the frame: list-only at 80 columns, the title column is the same on every row line
  const items = layoutItems(rows, 'state', false);
  const ui: UiState = ensureSelection(initialUi(), rows, 0);
  const frame = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: true, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 80, rows: 20 }, false);
  const body = frame.map((l) => stripSgr(l));
  const at = ['Feat', 'Fix cart', 'zzzz', 'idle one'].map((t) => body.find((l) => l.includes(t))).map((l, i) => colOf(l ?? '', ['Feat', 'Fix cart', 'zzzz', 'idle one'][i]));
  assert.equal(new Set(at).size, 1, 'one title column across ✋, ●, ✓ and ○ rows: ' + at.join());
  for (const l of body) assert.ok(visibleWidth(l) <= 80);
  // the list sized to its titles does not clip them: listNeed matches the real columns
  const k = rowCols(rows);
  const short = [rows[1]];
  const kShort = rowCols(short);
  const need = 7 + kShort.numW + kShort.glyphW + kShort.ageW + 3 + strWidth('Fix cart');
  const line = rowLine(short[0], false, need, plain, { cols: kShort, beside: true });
  assert.ok(line.includes('Fix cart'), 'the title fits whole at exactly the needed width: ' + line);
  assert.equal(k.glyphW, 2);
});
