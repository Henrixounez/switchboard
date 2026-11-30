import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import type { Session } from '../src/state/model.ts';
import { buildRow, layoutItems, selectableRows, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { ensureSelection, initialUi, reduceDash, runCmd, toCtx, type Cmd, type UiState, type Key } from '../src/dash/keys.ts';
import { renderDashboard, type LayoutInput } from '../src/dash/layout.ts';
import { snoozeDecision, threadChoice } from '../src/dash/run.ts';
import { renderMenubar } from '../src/menubar.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import { WRITES_OFF } from '../src/gitlab/write.ts';
import { stateSig } from '../src/gitlab/rules.ts';
import type { CiEntry } from '../src/gitlab/rows.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import type { Thread } from '../src/gitlab/cache.ts';
import { cleanup, tempDir } from './helpers.ts';

const NOW = 1_795_700_000_000;
const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;

let dir: string;
beforeEach(() => {
  dir = tempDir('sb-glui-');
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
const mr219 = () => parseFleet(JSON.parse(readFileSync(FIX + 'fleet.real.json', 'utf8')), NOW)!.mrs.find((m) => m.iid === 219)!;
const entry = (): CiEntry => ({ mr: mr219(), root: null, logPath: null, view: { tone: 'ok', line: '!219 ok', details: [] } as unknown as CiEntry['view'] });
const row = (s: Session, ci: CiEntry | null = null): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ci });

/** Row 1 has a merge request, row 2 has none. */
const fleet = () => [row(sess(1, 'alpha', 'working'), entry()), row(sess(2, 'beta', 'working')), row(sess(3, 'gamma', 'idle'))];
const order = () => selectableRows(layoutItems(fleet(), 'state', false));
const start = (writeActions: boolean): UiState => ({ ...ensureSelection(initialUi(), order(), 0), writeActions });
const ch = (c: string): Key => ({ t: 'char', ch: c });
const press = (ui: UiState, ...keys: Array<string | Key>) => {
  let last = { ui, action: null as ReturnType<typeof reduceDash>['action'] };
  for (const k of keys) last = reduceDash(last.ui, typeof k === 'string' ? ch(k) : k, order(), NOW);
  return last;
};
const selectedId = (ui: UiState) => ui.selectedId;

/* ---------- reducer ---------- */

const WRITE_CMDS: Cmd[] = ['write:draft', 'write:reviewer', 'write:label-add', 'write:label-remove', 'write:resolve'];

test('writes off: R t and every write the ? menu holds open no prompt, return no action and say why', () => {
  for (const k of ['R', 't']) {
    const r = press(start(false), k);
    assert.equal(r.action, null, k);
    assert.equal(r.ui.prompt, null, k);
    assert.equal(r.ui.flash, WRITES_OFF, k);
  }
  for (const cmd of WRITE_CMDS) {
    const r = runCmd(cmd, start(false), toCtx(order()), null);
    assert.equal(r.action, null, cmd);
    assert.equal(r.ui.prompt, null, cmd);
    assert.equal(r.ui.flash, WRITES_OFF, cmd);
  }
  // draft and label removal have no direct key any more: a press points at the menu, the guard is not reached
  for (const k of ['d', 'L']) {
    const r = press(start(false), k);
    assert.equal(r.action, null, k);
    assert.match(r.ui.flash ?? '', /is in the \? menu now$/, k);
  }
  // through the menu itself: ? , filter on "draft", enter
  const viaMenu = press(start(false), '?', 'd', 'r', 'a', 'f', 't', { t: 'enter' });
  assert.equal(viaMenu.ui.flash, WRITES_OFF);
  assert.equal(viaMenu.ui.menu, null, 'the menu closed');
  assert.equal(viaMenu.action, null);
});

test('writes on: draft (menu) acts at once, R t and the label entries (menu) open a prompt with their label', () => {
  assert.deepEqual(runCmd('write:draft', start(true), toCtx(order()), null).action, { t: 'write', id: 'id-1', kind: 'draft', arg: null });
  assert.deepEqual(press(start(true), '?', 'd', 'r', 'a', 'f', 't', { t: 'enter' }).action, { t: 'write', id: 'id-1', kind: 'draft', arg: null });
  const kinds: Record<string, { kind: string; label: string }> = {
    'write:reviewer': { kind: 'reviewer', label: 'reviewer @' },
    'write:label-add': { kind: 'label-add', label: 'label +' },
    'write:label-remove': { kind: 'label-remove', label: 'label -' },
    'write:resolve': { kind: 'resolve', label: 'thread # (1)' },
  };
  for (const [cmd, want] of Object.entries(kinds)) {
    const r = runCmd(cmd as Cmd, start(true), toCtx(order()), null);
    assert.equal(r.action, null, cmd);
    assert.deepEqual(r.ui.prompt, { ...want, id: 'id-1', buf: '' });
  }
  for (const [k, kind, label] of [['R', 'reviewer', 'reviewer @'], ['t', 'resolve', 'thread # (1)']]) {
    assert.deepEqual(press(start(true), k).ui.prompt, { kind, id: 'id-1', label, buf: '' }, k);
  }
  const l = press(start(true), 'l');
  assert.equal(l.ui.prompt, null, 'l is "into detail" now, not label add');
  assert.equal(l.ui.focus, 'detail');
});

test('writes on, no merge request on the row: nothing opens', () => {
  const ui = { ...start(true), selectedId: 'id-2' };
  // M is left out: like s/m/c/r it still reaches ciAction, which flashes "no merge request for this row"
  for (const k of ['R', 't', 'z', 'Z', 'o', 'y']) {
    const r = press(ui, k);
    assert.equal(r.action, null, k);
    assert.equal(r.ui.prompt ?? null, null, k);
  }
  for (const k of ['R', 't']) assert.equal(press(ui, k).ui.flash, 'no merge request for this row', k);
  for (const cmd of WRITE_CMDS) {
    const r = runCmd(cmd, ui, toCtx(order()), null);
    assert.equal(r.action, null, cmd);
    assert.equal(r.ui.prompt, null, cmd);
    assert.equal(r.ui.flash, 'no merge request for this row', cmd);
  }
});

test('prompt: R types bob, backspace edits, Enter returns the write and closes the prompt', () => {
  const typed = press(start(true), 'R', 'b', 'o', 'b', 'x', { t: 'backspace' });
  assert.equal(typed.ui.prompt?.buf, 'bob');
  assert.equal(typed.action, null);
  const done = press(typed.ui, { t: 'enter' });
  assert.deepEqual(done.action, { t: 'write', id: 'id-1', kind: 'reviewer', arg: 'bob' });
  assert.equal(done.ui.prompt, null);
});

test('prompt: digits and j/k type, they never focus or move a row', () => {
  const r = press(start(true), 'R', '1', '2', 'j', 'k', ' ', 'q', 'a');
  assert.equal(r.ui.prompt?.buf, '12jk qa', 'space and q are text too: they neither jump to the queue nor quit');
  assert.equal(r.action, null);
  assert.equal(selectedId(r.ui), 'id-1');
  assert.equal(r.ui.focus, 'list');
  assert.equal(r.ui.flash, null);
});

test('prompt: Esc and Ctrl-C both close the prompt only; afterwards Esc is a no-op at the top and Ctrl-C quits', () => {
  for (const k of [{ t: 'esc' } as Key, { t: 'cancel' } as Key]) {
    const open = press(start(true), 'R', 'x');
    assert.equal(open.ui.prompt?.buf, 'x');
    const r = press(open.ui, k);
    assert.equal(r.action, null, 'must not quit while a prompt is open');
    assert.equal(r.ui.prompt, null);
    const again = press(r.ui, k);
    assert.deepEqual(again.action, k.t === 'cancel' ? { t: 'quit' } : null, k.t + ' once the prompt is closed');
  }
});

test('prompt: thread number Enter with nothing typed sends an empty arg (the runner reads it as 1)', () => {
  assert.deepEqual(press(start(true), 't', { t: 'enter' }).action, { t: 'write', id: 'id-1', kind: 'resolve', arg: '' });
});

test('z Z M o y produce their actions on a row with a merge request, whatever writeActions says', () => {
  for (const w of [false, true]) {
    assert.deepEqual(press(start(w), 'z').action, { t: 'snooze', id: 'id-1', mode: 'time' });
    assert.deepEqual(press(start(w), 'Z').action, { t: 'snooze', id: 'id-1', mode: 'change' });
    assert.deepEqual(press(start(w), 'M').action, { t: 'ci', id: 'id-1', kind: 'merge' });
    assert.deepEqual(press(start(w), 'o').action, { t: 'link', id: 'id-1', kind: 'open' });
    assert.deepEqual(press(start(w), 'y').action, { t: 'link', id: 'id-1', kind: 'copy-url' });
  }
});

/* ---------- what run.ts decides ---------- */

test('snoozeDecision: z snoozes for the configured minutes, Z until the state changes, either one on a snoozed MR unsnoozes', () => {
  const mr = mr219();
  const t = snoozeDecision('time', mr, {}, 45, NOW);
  assert.deepEqual(t.next, { until: NOW + 45 * 60_000, sig: null, at: NOW });
  assert.match(t.flash, /^!219 snoozed until \d\d:\d\d$/);
  const c = snoozeDecision('change', mr, {}, 45, NOW);
  assert.deepEqual(c.next, { until: null, sig: stateSig(mr), at: NOW });
  assert.equal(c.flash, '!219 snoozed until it changes');
  for (const mode of ['time', 'change'] as const) {
    const off = snoozeDecision(mode, mr, { [mr.key]: t.next! }, 45, NOW + 1000);
    assert.equal(off.next, null);
    assert.equal(off.flash, '!219 unsnoozed');
  }
  const expired = snoozeDecision('time', mr, { [mr.key]: { until: NOW - 1, sig: null, at: NOW - 100 } }, 45, NOW);
  assert.notEqual(expired.next, null, 'an expired snooze is not a snooze: z snoozes again');
});

test('threadChoice: the number is the position in threadsOf order, empty is 1, anything else is refused', () => {
  const th = (id: string): Thread => ({ id, author: 'a', body: 'b', path: null, line: null, replies: 0 });
  const list = [th('aaaaaaaa'), th('bbbbbbbb')];
  assert.deepEqual(threadChoice(list, ''), { id: 'aaaaaaaa' });
  assert.deepEqual(threadChoice(list, '2'), { id: 'bbbbbbbb' });
  assert.ok('error' in threadChoice(list, '3'));
  assert.ok('error' in threadChoice(list, '0'));
  assert.ok('error' in threadChoice(list, 'x'));
  assert.ok('error' in threadChoice([], ''));
});

/* ---------- layout ---------- */

const gl = (n: number): SectionLine[] => Array.from({ length: n }, (_, i) => ({ text: 'gitlab line ' + (i + 1), tone: i === 0 ? 'bad' as const : undefined }));
function frame(rows: number, lines: SectionLine[] | undefined, ui: Partial<UiState> = {}): string[] {
  const items = layoutItems(fleet(), 'state', false);
  const inp: LayoutInput = { items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, gitlab: lines };
  return renderDashboard(inp, { ...start(false), ...ui }, { cols: 100, rows }, false);
}

test('layout: the GitLab lines are on the GitLab tab, not under the sessions', () => {
  const agents = frame(30, gl(3));
  assert.ok(!agents.some((l) => l.includes('gitlab line')), 'the Agents tab carries no GitLab line');
  assert.match(agents[1], /^ +Board +Agents +GitLab +Day +Insights$/);
  const out = frame(30, gl(3), { tab: 'gitlab' });
  assert.ok(!out.some((l) => l.includes('gamma')), 'the GitLab tab carries no session');
  const at = out.findIndex((l) => l.includes('gitlab line 1'));
  assert.ok(at > 1, 'below the tab bar');
  assert.deepEqual(out.slice(at, at + 3).map((l) => l.split('│')[0].trim()), ['gitlab line 1', 'gitlab line 2', 'gitlab line 3']);
  assert.match(out[out.length - 1], /space next {2}\? actions {2}q quit/);
});

test('layout: no lines, an empty tab; the tab shows every line (no cap); colour by tone', () => {
  assert.ok(frame(30, [], { tab: 'gitlab' }).some((l) => l.includes('nothing from GitLab')));
  assert.ok(frame(30, undefined, { tab: 'gitlab' }).some((l) => l.includes('nothing from GitLab')));
  assert.equal(frame(40, gl(20), { tab: 'gitlab' }).filter((l) => l.includes('gitlab line')).length, 20, 'not capped at 8');
  const items = layoutItems(fleet(), 'state', false);
  const coloured = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, gitlab: [{ text: 'a', tone: 'ok' }, { text: 'b', tone: 'bad' }, { text: 'c', tone: 'wait' }, { text: 'd', dim: true, tone: 'ok' }] }, { ...start(false), tab: 'gitlab' }, { cols: 100, rows: 30 }, true).join('\n');
  for (const [code, t] of [['32', 'a'], ['31', 'b'], ['33', 'c'], ['90', 'd']]) assert.ok(coloured.includes('   \x1b[' + code + 'm' + t + '\x1b[0m'), t);
});

test('layout: in a small terminal the footer stays the last line, whatever the tab, the focus and the width', () => {
  for (const rows of [30, 20, 16, 14, 12, 11, 10, 8, 6]) {
    for (const tab of ['agents', 'gitlab'] as const) {
      for (const focus of ['list', 'detail'] as const) {
        const out = frame(rows, gl(8), { tab, focus });
        assert.ok(out.length <= rows, rows + ' rows: ' + out.length);
        assert.match(out[out.length - 1], /space next {2}\? actions {2}q quit/, rows + ' rows, ' + tab + ', ' + focus + ': footer last');
      }
    }
  }
});

test('layout: the prompt replaces the key hints in the footer while it is open', () => {
  const out = frame(30, null as unknown as undefined, { prompt: { kind: 'reviewer', id: 'id-1', label: 'reviewer @', buf: 'bo' } });
  assert.match(out[out.length - 1], /reviewer @bo/);
  assert.ok(!out[out.length - 1].includes('space next'));
  assert.match(out[out.length - 1], /enter ok · esc cancel/);
});

test('layout: the rename prompt offers tab for a haiku name, and shows that it is asking while it waits', () => {
  const idle = frame(30, null as unknown as undefined, { prompt: { kind: 'rename', id: 'id-1', label: 'rename', buf: 'lokki-caisse-27' } });
  assert.match(idle[idle.length - 1], /rename lokki-caisse-27/);
  assert.match(idle[idle.length - 1], /tab ✨ haiku name/);
  const busy = frame(30, null as unknown as undefined, { prompt: { kind: 'rename', id: 'id-1', label: 'rename', buf: '', busy: true } });
  assert.match(busy[busy.length - 1], /✨ asking haiku…/);
  assert.doesNotMatch(busy[busy.length - 1], /tab ✨ haiku name/);
});

test('layout: the footer offers the item keys of the row with a merge request (y copy url, o open)', () => {
  const none = frame(30, undefined, { selectedId: 'id-2' });
  assert.doesNotMatch(none[none.length - 1], /copy url/, 'a row without a merge request has none');
  const out = frame(30, undefined, { selectedId: 'id-1' });
  assert.match(out[out.length - 1], /^ y copy url {2}o open +space next {2}\? actions {2}q quit/);
});

/* ---------- menu bar ---------- */

const OPTS = { node: '/nvm/bin/node', sb: '/code/switchboard/bin/sb.ts' };

test('menubar: the GitLab item counts reviews and red lines, submenu lines start with -- and carry href only with a url', () => {
  const lines: SectionLine[] = [
    { text: 'lokki-caisse master ✗✓✓', tone: 'bad', url: 'https://gitlab.example/p/-/pipelines/1' },
    { text: 'review: !7 caisse fix | x (review requested by @bob)', tone: 'wait', url: 'https://gitlab.example/p/-/merge_requests/7' },
    { text: 'review: !8 caisse other (review requested)', tone: 'wait' },
    { text: 'deploys: prod ✓', dim: true },
  ];
  const out = renderMenubar([row(sess(1, 'alpha', 'working'))], { ...OPTS, gitlab: lines }).trimEnd().split('\n');
  const i = out.findIndex((l) => l.startsWith('GitLab'));
  assert.ok(i > 0);
  assert.match(out[i], /^GitLab · 2 reviews · 1 red \| color=/);
  const subs = out.slice(i + 1, i + 5);
  assert.ok(subs.every((l) => l.startsWith('--')));
  assert.match(subs[0], /^--lokki-caisse master ✗✓✓ \| color=\S+ href=https:\/\/gitlab\.example\/p\/-\/pipelines\/1$/);
  assert.ok(subs[1].includes('¦ x'), 'a pipe in the text is cleaned');
  assert.match(subs[1], / href=https:\/\/gitlab\.example\/p\/-\/merge_requests\/7$/);
  assert.ok(!subs[2].includes('href='));
  assert.ok(!subs[3].includes('href='));
  assert.ok(out.findIndex((l) => l.startsWith('Open dashboard')) > i + 4, 'the actions stay below the section');
});

test('menubar: no GitLab lines, no GitLab item', () => {
  assert.ok(!renderMenubar([row(sess(1, 'alpha', 'working'))], { ...OPTS }).includes('GitLab'));
  assert.ok(!renderMenubar([row(sess(1, 'alpha', 'working'))], { ...OPTS, gitlab: [] }).includes('GitLab'));
});
