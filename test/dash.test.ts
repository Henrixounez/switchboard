import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Session } from '../src/state/model.ts';
import type { SectionLine } from '../src/gitlab/lot3.ts';
import { buildRow, layoutItems, projectKey, selectableRows, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS, dashSettings } from '../src/dash/settings.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { commitDigits, ensureSelection, initialUi, reduceDash, type UiState } from '../src/dash/keys.ts';
import { quotaBar, resetText, rowCols } from '../src/dash/layout.ts';
import { fmtTokens, fmtUsd, quotaText, renderDashboard, rowLine, detailPane, metersLine } from '../src/dash/layout.ts';
import { diffFrame } from '../src/dash/screen.ts';
import { peekItems } from '../src/dash/peek.ts';
import { clipW, strWidth, truncateVisible, visibleWidth, wrapText } from '../src/dash/text.ts';
import { resolveConfig } from '../src/config.ts';
import { blockedWarning } from '../src/notify/health.ts';
import type { Statusline } from '../src/cost/statusline.ts';
import type { SessionCost } from '../src/cost/index.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const sl = (): Statusline => JSON.parse(readFileSync(FIX + 'statusline.real.json', 'utf8'));
const NOW = 1_795_700_000_000;

function sess(n: number, title: string, state: Session['state'], extra: Partial<Session> = {}): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + title, project: title, name: title, title, state, reason: null, since: NOW - 60_000, ageMs: 4 * 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
  };
}
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });
const fleet = () => [
  row(sess(1, 'alpha', 'needs-you', { reason: { kind: 'permission', detail: 'Bash pnpm tool db-reset' } })),
  row(sess(2, 'beta', 'needs-you')),
  row(sess(3, 'gamma', 'working')),
  row(sess(4, 'delta', 'done', { unseen: true })),
  row(sess(5, 'epsilon', 'idle')),
  row(sess(6, 'old', 'ended')),
];

test('settings: the "dashboard" key of the config overrides the defaults, wrong types are ignored', () => {
  assert.equal(dashSettings(resolveConfig({})).contextWarnTokens, 250_000);
  assert.equal(dashSettings(resolveConfig({})).tabTint, false);
  const s = dashSettings(resolveConfig({ dashboard: { contextWarnTokens: 100, tabTint: true, grouping: 'project', contextRedTokens: 'x' } }));
  assert.equal(s.contextWarnTokens, 100);
  assert.equal(s.tabTint, true);
  assert.equal(s.grouping, 'project');
  assert.equal(s.contextRedTokens, 600_000);
  assert.equal(dashSettings(resolveConfig({ dashboard: { grouping: 'bogus' } })).grouping, 'state');
});

test('view: group by state, ended hidden, pinned first, numbers stay the sb list numbers', () => {
  const rows = fleet();
  rows[2] = { ...rows[2], pinned: true };
  const items = layoutItems(rows, 'state', false);
  assert.deepEqual(items.filter((i) => i.kind === 'header').map((i) => (i as { label: string }).label), ['PINNED', 'NEEDS YOU', 'DONE', 'IDLE']);
  assert.deepEqual(selectableRows(items).map((r) => r.s.number), [3, 1, 2, 4, 5]);
});

test('view: archived rows are hidden unless shown, but an archived session that needs you stays visible', () => {
  const rows = fleet();
  rows[1] = { ...rows[1], archived: true };
  rows[4] = { ...rows[4], archived: true };
  assert.deepEqual(selectableRows(layoutItems(rows, 'state', false)).map((r) => r.s.number), [1, 2, 3, 4]);
  assert.deepEqual(selectableRows(layoutItems(rows, 'state', true)).map((r) => r.s.number), [1, 2, 3, 4, 5]);
});

test('view: group by project folds worktrees under their repo, most urgent group first', () => {
  const a = row(sess(1, 'feat-a', 'working', { cwd: '/r/shop/.claude/worktrees/feat-a' }));
  const b = row(sess(2, 'shop', 'needs-you', { cwd: '/r/shop' }));
  const c = row(sess(3, 'tool', 'done', { cwd: '/r/tool' }));
  const items = layoutItems([a, b, c], 'project', false);
  assert.deepEqual(items.filter((i) => i.kind === 'header').map((i) => (i as { label: string }).label), ['shop', 'tool']);
  assert.deepEqual(selectableRows(items).map((r) => r.s.number), [1, 2, 3]);
  assert.equal(projectKey(sess(1, 'x', 'idle', { cwd: '/r/shop/.claude/worktrees/x' }), null).label, 'shop');
  assert.equal(projectKey(sess(1, 'x', 'idle', { cwd: '/r/other' }), { repoRoot: '/r/shop', branch: null, worktree: null }).label, 'shop');
});

test('view: a row takes context from the real statusline, falls back to the transcript, and reads the review badge from it', () => {
  const cost = { totalUsd: 4.2, lastAssistantAt: NOW - 9 * 60_000, lastContextTokens: 320_000, lastTtl: null } as unknown as SessionCost;
  const fresh = buildRow(sess(1, 'a', 'done'), { sl: sl(), slMtimeMs: NOW, cost, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW });
  assert.equal(fresh.ctxTokens, 188342);
  assert.equal(fresh.ctxPct, 19);
  assert.equal(fresh.ctxLevel, 'ok');
  assert.deepEqual(fresh.pr, { label: '!8812', tone: 'wait' });
  assert.equal(fresh.costUsd, 4.2);
  assert.equal(fresh.coldMin, null, 'the statusline says the 1h cache is warm until its expiry');
  const stale = buildRow(sess(1, 'a', 'done'), { sl: sl(), slMtimeMs: NOW - 3600_000, cost, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW });
  assert.equal(stale.ctxTokens, 320_000, 'a snapshot older than the transcript loses to it');
  assert.equal(stale.ctxLevel, 'warn');
  assert.equal(buildRow(sess(1, 'a', 'done'), { sl: null, cost, info: { repoRoot: null, branch: null, worktree: null, review: { kind: 'pr', number: 7, url: 'u', pipeline: 'failed', review: 'none', conflicts: false } }, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }).pr?.tone, 'bad');
});

test('keys: j/k and arrows move inside the list, enter focuses the selection', () => {
  const order = selectableRows(layoutItems(fleet(), 'state', false));
  let ui: UiState = ensureSelection(initialUi(), order, 0);
  assert.equal(ui.selectedId, 'id-1');
  ui = reduceDash(ui, { t: 'char', ch: 'j' }, order, NOW).ui;
  ui = reduceDash(ui, { t: 'down' }, order, NOW).ui;
  assert.equal(ui.selectedId, 'id-3');
  const r = reduceDash(ui, { t: 'enter' }, order, NOW);
  assert.deepEqual(r.action, { t: 'focus', id: 'id-3' });
  ui = reduceDash(r.ui, { t: 'up' }, order, NOW).ui;
  ui = reduceDash(ui, { t: 'char', ch: 'k' }, order, NOW).ui;
  ui = reduceDash(ui, { t: 'char', ch: 'k' }, order, NOW).ui;
  assert.equal(ui.selectedId, 'id-1', 'clamped at the top');
});

test('keys: space walks the attention queue, g groups, p acts, q quits, esc is back (no-op at the top), Ctrl-C quits', () => {
  const rows = fleet();
  const order = selectableRows(layoutItems(rows, 'state', false));
  // delta (done) changed since the user last landed on it: it has the unseen dot
  const ui = ensureSelection({ ...initialUi(), known: { 'id-4': 'working|' } }, order, 0);
  // the old (rows) form carries no queue: space has nothing to go to
  const empty = reduceDash(ui, { t: 'char', ch: ' ' }, order, NOW);
  assert.equal(empty.ui.flash, 'nothing waiting');
  assert.equal(empty.ui.selectedId, 'id-1');
  assert.equal(empty.action, null);
  // a real frame: the two sessions that need you, then the unseen done one, then round again
  const { ctx } = buildFrame(rows, undefined, ui, NOW, null);
  assert.deepEqual(ctx.queue.map((e) => e.id), ['id-1', 'id-2', 'id-4']);
  let u = ui;
  const walk: Array<string | null> = [];
  for (let i = 0; i < 4; i++) { u = reduceDash(u, { t: 'char', ch: ' ' }, ctx, NOW).ui; walk.push(u.selectedId); }
  assert.deepEqual(walk, ['id-2', 'id-4', 'id-1', 'id-2']);
  assert.equal(u.tab, 'agents');
  assert.equal(reduceDash(ui, { t: 'char', ch: 'g' }, order, NOW).ui.group, 'project');
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: 'p' }, order, NOW).action, { t: 'pin', id: 'id-1' });
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: 'q' }, order, NOW).action, { t: 'quit' }, 'q quits now');
  assert.deepEqual(reduceDash(ui, { t: 'cancel' }, order, NOW).action, { t: 'quit' });
  assert.equal(reduceDash(ui, { t: 'esc' }, order, NOW).action, null, 'a lone Esc is not quit');
  assert.equal(reduceDash(ui, { t: 'char', ch: 'x' }, order, NOW).action, null);
});

test('keys: a A d r L moved to the ? menu: a direct press says so and does nothing', () => {
  const order = selectableRows(layoutItems(fleet(), 'state', false));
  const ui = ensureSelection(initialUi(), order, 0);
  const moved: Record<string, string> = { a: 'archive', A: 'show archived', d: 'draft', r: 'retry command', L: 'remove label' };
  for (const [k, name] of Object.entries(moved)) {
    const r = reduceDash(ui, { t: 'char', ch: k }, order, NOW);
    assert.equal(r.action, null, k);
    assert.equal(r.ui.flash, k + ': ' + name + ' is in the ? menu now');
    assert.equal(r.ui.showArchived, false, k + ' changes nothing');
  }
  // the menu reaches them: ? opens it, typing filters, enter runs the highlighted entry, esc closes
  let m = reduceDash(ui, { t: 'char', ch: '?' }, order, NOW);
  assert.deepEqual(m.ui.menu, { q: '', cmd: 'focus' });
  for (const c of 'archive') m = reduceDash(m.ui, { t: 'char', ch: c }, order, NOW);
  assert.equal(m.ui.menu?.q, 'archive');
  assert.equal(m.action, null, 'typing filters, it does not act');
  const run = reduceDash(m.ui, { t: 'enter' }, order, NOW);
  assert.deepEqual(run.action, { t: 'archive', id: 'id-1' });
  assert.equal(run.ui.menu, null);
  const shown = reduceDash({ ...ui, menu: { q: '', cmd: null } }, { t: 'char', ch: 'A' }, order, NOW);
  assert.equal(shown.ui.menu?.q, 'A', 'inside the menu a key is text');
  assert.equal(reduceDash(m.ui, { t: 'esc' }, order, NOW).ui.menu, null);
  assert.equal(reduceDash(ui, { t: 'esc' }, order, NOW).ui.menu, null);
});

test('keys: a digit focuses that row number; with 10+ rows it waits for a second digit', () => {
  const order = selectableRows(layoutItems(fleet(), 'state', false));
  const ui = ensureSelection(initialUi(), order, 0);
  assert.deepEqual(reduceDash(ui, { t: 'char', ch: '4' }, order, NOW).action, { t: 'focus', id: 'id-4' });
  const none = reduceDash(ui, { t: 'char', ch: '9' }, order, NOW);
  assert.equal(none.action, null);
  assert.equal(none.ui.flash, 'no row 9');
  assert.equal(reduceDash(ui, { t: 'char', ch: '0' }, order, NOW).action, null);

  const many = Array.from({ length: 12 }, (_, i) => row(sess(i + 1, 's' + (i + 1), 'idle')));
  const ord2 = selectableRows(layoutItems(many, 'state', false));
  const first = reduceDash(ensureSelection(initialUi(), ord2, 0), { t: 'char', ch: '1' }, ord2, NOW);
  assert.equal(first.action, null, '1 could still become 10, 11 or 12');
  assert.equal(first.ui.digitBuf, '1');
  const second = reduceDash(first.ui, { t: 'char', ch: '2' }, ord2, NOW + 200);
  assert.deepEqual(second.action, { t: 'focus', id: 'id-12' });
  // no second digit: the timer commits row 1
  assert.equal(commitDigits(first.ui, ord2, NOW + 100).action, null);
  assert.deepEqual(commitDigits(first.ui, ord2, NOW + 800).action, { t: 'focus', id: 'id-1' });
  // a stale first digit does not combine with a later one
  assert.deepEqual(reduceDash(first.ui, { t: 'char', ch: '2' }, ord2, NOW + 5000).action, { t: 'focus', id: 'id-2' });
});

test('keys: the selection stays on the same session when rows reorder, and moves to a neighbour when it vanishes', () => {
  const order = selectableRows(layoutItems(fleet(), 'state', false));
  const ui: UiState = { ...initialUi(), selectedId: 'id-4' };
  assert.equal(ensureSelection(ui, order, 3), ui);
  const without = order.filter((r) => r.s.id !== 'id-4');
  assert.equal(ensureSelection(ui, without, 3).selectedId, 'id-5');
  assert.equal(ensureSelection(ui, [], 0).selectedId, null);
});

test('text: emoji take two cells, colour codes take none, truncation never splits an escape', () => {
  assert.equal(strWidth('ab'), 2);
  assert.equal(strWidth('✋'), 2);
  assert.equal(strWidth('👷 Feat'), 7);
  assert.equal(strWidth('●'), 1);
  assert.equal(visibleWidth('\x1b[31mred\x1b[0m'), 3);
  assert.equal(clipW('👷 Feat - Reprise occasion', 10), '👷 Feat -…');
  assert.equal(strWidth(clipW('👷 Feat - Reprise occasion', 10)), 10);
  const t = truncateVisible('\x1b[1;31mhello world\x1b[0m', 5);
  assert.equal(visibleWidth(t), 5);
  assert.ok(t.endsWith('\x1b[0m'));
  assert.deepEqual(wrapText('one two three four', 9), ['one two', 'three', 'four']);
});

test('layout: no line is wider than the terminal at any width, with emoji titles and every column', () => {
  const rows = [
    row(sess(1, '👷 Feat - Reprise occasion avec un titre vraiment très long', 'needs-you', { reason: { kind: 'permission', detail: 'Bash pnpm tool db-reset --force --everything and more words' } }), { ctxTokens: 312_000, ctxLevel: 'warn', costUsd: 41.2, coldMin: 12, pr: { label: '!8812', tone: 'ok' }, pinned: true }),
    row(sess(2, 'beta', 'working', { workers: 2 }), { costUsd: null, ctxPct: 19, ctxTokens: 190_000 }),
    row(sess(3, 'gamma', 'done', { unseen: true, lastMessage: 'M1-B built, specs green' }), { ctxTokens: 700_000, ctxLevel: 'red', costUsd: 1234 }),
  ];
  const items = layoutItems(rows, 'state', false);
  for (const cols of [60, 80, 84, 92, 100, 118, 140, 200]) {
    for (const focus of ['list', 'detail'] as const) {
      const ui = ensureSelection({ ...initialUi(), focus }, selectableRows(items), 0);
      const lines = renderDashboard({ items, quota: { five: { pct: 34, resetsAt: 1, ratePerHour: 20, hitAt: NOW + 3600_000, endPct: 100, fullAt: NOW + 3600_000 }, seven: { pct: 78, resetsAt: 1, ratePerHour: null, hitAt: null, endPct: null, fullAt: null } }, warning: 'a warning', quiet: true, now: NOW, peek: [{ k: 'assistant', text: 'hello '.repeat(40) }, { k: 'pending', text: 'waiting on Bash: pnpm' }], hiddenArchived: 2 }, ui, { cols, rows: 30 });
      for (const l of lines) assert.ok(visibleWidth(l) <= cols, cols + ' cols, focus ' + focus + ': ' + visibleWidth(l) + ' wide: ' + JSON.stringify(l.slice(0, 60)));
      assert.ok(lines.length <= 30);
    }
  }
});

test('layout: header summary, quota with projection, warning, tab bar, list beside detail, footer, selection marker', () => {
  const rows = fleet();
  const base = ensureSelection({ ...initialUi(), known: { 'id-4': 'working|' } }, selectableRows(layoutItems(rows, 'state', false)), 0);
  const { av, ctx } = buildFrame(rows, undefined, base, NOW, null);
  const quota = { five: { pct: 34, resetsAt: 1, ratePerHour: 20, hitAt: new Date(2026, 10, 26, 16, 40).getTime(), endPct: 100, fullAt: new Date(2026, 10, 26, 16, 40).getTime() }, seven: { pct: 78, resetsAt: 1, ratePerHour: null, hitAt: null, endPct: null, fullAt: null } };
  const warning = blockedWarning({ ok: false, backend: 'terminal-notifier', reason: 'x', checkedAt: 1 });
  const lines = renderDashboard({ items: av.items, ctx, quota, warning, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, base, { cols: 130, rows: 30 }, false);
  assert.match(lines[0], /^ ✋2 need you · ⎵3 │ ●1 working ✓1 done │ 5h ▰▰▱▱▱▱ 34% ↻\d\d:\d\d → ~16:40 · 7d ▰▰▰▰▰▱ 78% ↻\d\d:\d\d │ \d\d:\d\d$/);
  assert.equal(lines[1].trim(), '⚠ notifications blocked — System Settings › Notifications › terminal-notifier (sb doctor)');
  assert.equal(lines[2].trim(), 'Board   Agents   GitLab  Day  Insights', 'the tab bar sits under the header and the warning');
  assert.ok(lines.some((l) => l.startsWith(' NEEDS YOU') && l.includes('│')), 'list and detail side by side');
  assert.ok(lines.some((l) => /^ ▸ 1 ✋ alpha {2,}.*│/.test(l)), 'row 1 selected in the 34 columns list (blank phase cell: phases off)');
  assert.ok(lines.some((l) => /^ {3}3 ● +gamma/.test(l)));
  assert.ok(lines.some((l) => /^•  4 ✓ +delta/.test(l)), 'the unseen done row carries the dot');
  assert.ok(lines.some((l) => l.includes('│') && l.includes('Wants')), 'the detail of the selection is always shown');
  assert.match(lines[lines.length - 1], /^ +space next {2}\? actions {2}q quit *$/, 'no item key for a row without a merge request');
  assert.equal(quotaText({ five: null, seven: null }, (_c, s) => s), '');
  // narrow: the header drops parts, the tab bar carries the extras
  const narrow = renderDashboard({ items: av.items, ctx, quota, warning: null, quiet: true, now: NOW, peek: [], hiddenArchived: 2 }, { ...base, group: 'project' }, { cols: 80, rows: 20 }, false);
  assert.ok(visibleWidth(narrow[0]) <= 80);
  assert.match(narrow[0], /✋2 need you · ⎵3/);
  assert.match(narrow[1], /Agents +GitLab +Day +Insights +quiet · 2 archived · by project$/);
});

test('layout: the GitLab tab is highlighted in the tab bar, and the Agents list does not carry the GitLab lines', () => {
  const rows = fleet();
  const items = layoutItems(rows, 'state', false);
  const lines: SectionLine[] = [{ text: 'lokki-caisse master ✓ ✓ ✓', tone: 'ok', url: 'https://gitlab.com/p/-/pipelines/1', ref: { kind: 'master', id: 'a/b' } }];
  const inp = { items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, gitlab: lines };
  const agents = renderDashboard(inp, ensureSelection(initialUi(), selectableRows(items), 0), { cols: 110, rows: 20 }, true).join('\n');
  assert.ok(agents.includes('\x1b[1;7m Agents \x1b[0m'));
  assert.ok(!agents.includes('lokki-caisse master'));
  const gl = renderDashboard(inp, { ...initialUi(), tab: 'gitlab', glSel: 'master:a/b' }, { cols: 110, rows: 20 }, true).join('\n');
  assert.ok(gl.includes('\x1b[1;7m GitLab \x1b[0m'));
  assert.ok(gl.includes('lokki-caisse master'));
  assert.ok(!/\x1b/.test(renderDashboard(inp, { ...initialUi(), tab: 'gitlab' }, { cols: 110, rows: 20 }, false).join('\n')), 'color=false: no escape code at all');
});

test('layout: under 100 columns the list is alone and the detail replaces it when focused; the row detail text follows the title from width 60', () => {
  const rows = fleet();
  const items = layoutItems(rows, 'state', false);
  const inp = { items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 };
  const sel = ensureSelection(initialUi(), selectableRows(items), 0);
  const list = renderDashboard(inp, sel, { cols: 80, rows: 20 }, false);
  assert.ok(list.every((l) => !l.includes('│') || l === list[0] || /^ │ .* │$/.test(l)), 'no detail column (the actions box draws its own sides)');
  assert.ok(list.some((l) => l.startsWith(' NEEDS YOU')));
  assert.ok(!list.some((l) => l.includes('Wants')));
  const detail = renderDashboard(inp, { ...sel, focus: 'detail' }, { cols: 80, rows: 20 }, false);
  assert.ok(detail.some((l) => l.includes('Wants')), 'the detail takes the full width');
  assert.ok(!detail.some((l) => l.startsWith(' NEEDS YOU')));
  const r = rows[0];
  assert.match(rowLine(r, true, 100, (_c, s) => s), /^ ▸ 1 ✋ alpha +permission: Bash pnpm tool db-reset/);
  assert.doesNotMatch(rowLine(r, true, 50, (_c, s) => s), /permission/);
});

test('layout: context warning colours (orange 250k, red 600k), cold-cache flag and cost sit in the meters line, the list row keeps the cold mark and a right-aligned cost', () => {
  const paint = (code: string, s: string) => '<' + code + '>' + s + '</>';
  const ok = metersLine(row(sess(1, 'a', 'idle'), { ctxPct: 19, ctxTokens: 190_000, ctxLevel: 'ok', costUsd: 4.1 }), paint);
  assert.match(ok, /ctx <>▰▰▱{8} 19%<\/> 190k/);
  assert.match(ok, /\$4\.10/);
  const warn = metersLine(row(sess(1, 'a', 'idle'), { ctxPct: 31, ctxTokens: 312_000, ctxLevel: 'warn' }), paint);
  assert.match(warn, /<38;5;208>▰▰▰▱{7} 31%<\/> 312k/);
  const red = metersLine(row(sess(1, 'a', 'idle'), { ctxPct: 61, ctxTokens: 612_000, ctxLevel: 'red' }), paint);
  assert.match(red, /<1;31>▰{6}▱{4} 61%<\/> 612k/);
  assert.match(metersLine(row(sess(1, 'a', 'idle'), { ctxTokens: 312_000, ctxLevel: 'warn' }), paint), /ctx <38;5;208>312k<\/>/, 'no percentage: tokens alone');
  assert.match(metersLine(row(sess(1, 'a', 'done'), { coldMin: 9 }), paint), /<36>❄ cold 9m<\/>/);
  assert.match(metersLine(row(sess(1, 'a', 'done'), { coldMin: 125 }), paint), /❄ cold 2h/);
  assert.equal(metersLine(row(sess(1, 'a', 'idle'), { costUsd: null }), paint), '', 'nothing known, nothing shown');
  // the list row: the cold mark after the age, no meters
  const line = rowLine(row(sess(1, 'a', 'done'), { coldMin: 9, ctxPct: 61, ctxTokens: 612_000, ctxLevel: 'red', costUsd: 4.1 }), false, 140, (code, s) => '\x1b[' + code + 'm' + s + '\x1b[0m');
  assert.match(line, /4m\x1b\[2;36m❄\x1b\[0m/);
  assert.doesNotMatch(line, /612k/);
  assert.match(line, /❄\x1b\[0m \x1b\[90m\$4\.10\x1b\[0m $/, 'the cost closes the row, right-aligned');
  assert.equal(fmtTokens(250_000), '250k');
  assert.equal(fmtTokens(1_500_000), '1.5M');
  assert.equal(fmtUsd(1234), '$1.2k');
  assert.equal(fmtUsd(412.6), '$413');
});

test('layout: with ten rows more than the screen, the selected row stays visible', () => {
  const many = Array.from({ length: 40 }, (_, i) => row(sess(i + 1, 's' + (i + 1), 'idle')));
  const items = layoutItems(many, 'state', false);
  const ui: UiState = { ...initialUi(), selectedId: 'id-33' };
  const lines = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 100, rows: 12 }, false);
  assert.equal(lines.length, 12);
  assert.ok(lines.some((l) => l.startsWith(' ▸') && l.includes('s33')));
});

test('layout: the detail pane shows the waiting reason, project info when there is some, and the end of the transcript', () => {
  const r = row(sess(1, 'alpha', 'needs-you', { reason: { kind: 'permission', detail: 'Bash pnpm tool db-reset' } }), {
    info: { repoRoot: '/r', branch: 'reprise', worktree: 'reprise-occasion', devStack: { ports: { api: 3335, till: 1422 }, running: true, startedBy: 'this-session' }, review: { kind: 'mr', number: 8812, url: 'https://x/8812', pipeline: 'failed', review: 'pending', conflicts: true }, handoff: { path: 'h', nextStep: 'Henri reviews', ageMs: 7_200_000, stale: false }, collision: { otherSessionIds: ['z'], sharedFiles: ['a.ts'] } },
  });
  const many = Array.from({ length: 30 }, (_, i) => ({ k: 'assistant' as const, text: 'line ' + i }));
  const plain = (_c: string, s: string) => s;
  const out = detailPane(r, [...many, { k: 'pending', text: 'waiting on Bash: pnpm tool db-reset' }], 100, 40, plain, { focused: true });
  assert.ok(out.length <= 40);
  const p = out.join('\n');
  assert.match(p, /^ 1 alpha/);
  assert.match(p, /✋ needs-you/);
  assert.match(p, /Wants\n +permission: Bash pnpm tool db-reset/);
  assert.match(p, /waiting on Bash: pnpm tool db-reset/, 'the pending call shows under Wants');
  assert.match(p, /branch reprise · worktree reprise-occasion/);
  assert.match(p, /ports api :3335, till :1422/);
  assert.match(p, /!8812 +pipeline failed · review pending · conflicts/);
  assert.match(p, /same tree as 1 other/);
  assert.match(p, /Last from agent/);
  assert.match(p, /line 29/);
  assert.ok(!p.includes(' line 0\n') && !p.includes(' line 1\n'), 'the end of the transcript, not its start');
  assert.match(p, /⚙ 1 tool call/, 'a call still running is a tool call in the transcript block');
  // idle or done: the handoff next step closes the pane
  assert.match(detailPane({ ...r, s: { ...r.s, state: 'idle' } }, [], 100, 40, plain).join('\n'), /next: Henri reviews \(handoff 2h old\)/);
  // no project info: nothing but the state line and the transcript
  assert.doesNotMatch(detailPane(row(sess(1, 'a', 'idle')), [], 100, 20, plain).join('\n'), /branch|ports|Wants/);
  assert.match(detailPane(row(sess(1, 'a', 'idle')), [], 100, 20, plain).join('\n'), /\(no transcript yet\)/);
  assert.match(detailPane(null, [], 100, 20, plain)[0], /no session selected/);
});

test('peek: real transcript lines give assistant text, the tool call and its result; virtual tool calls never count as pending', () => {
  const lines = readFileSync(FIX + 'transcript.real.jsonl', 'utf8').split('\n').filter(Boolean);
  const items = peekItems(lines);
  assert.deepEqual(items.map((i) => i.k), ['user', 'assistant', 'tool', 'assistant']);
  assert.match(items[0].text, /^Lets continue work in the reprise-occasion worktree/);
  assert.match(items[2].text, /^REPL /);
  assert.equal(items.some((i) => i.k === 'pending'), false);
  // cut the tool_result: the REPL call is now what Claude waits on
  const withoutResult = lines.filter((l) => !l.includes('"tool_result"'));
  const pending = peekItems(withoutResult).filter((i) => i.k === 'pending');
  assert.equal(pending.length, 1);
  assert.match(pending[0].text, /^waiting on REPL:/);
});

test('peek: a harness-made tool call is skipped whether it is marked virtual or carries the synthetic model', () => {
  const synthetic = readFileSync(FIX + 'transcript.real.jsonl', 'utf8').split('\n').find((l) => l.includes('"<synthetic>"'))!;
  const virtualReal = JSON.stringify({ ...JSON.parse(synthetic), message: { ...JSON.parse(synthetic).message, model: 'claude-sonnet-5-5' } });
  const syntheticOnly = JSON.stringify({ ...JSON.parse(synthetic), isVirtual: false });
  assert.deepEqual(peekItems([synthetic]), []);
  assert.deepEqual(peekItems([virtualReal]), [], 'isVirtual alone is enough');
  assert.deepEqual(peekItems([syntheticOnly]), [], 'the synthetic model alone is enough');
});

test('peek: a real AskUserQuestion tool call shows the question and its options as the pending item', () => {
  const lines = readFileSync(FIX + 'transcript.askuser.real.jsonl', 'utf8').split('\n').filter(Boolean);
  const items = peekItems(lines);
  const last = items[items.length - 1];
  assert.equal(last.k, 'pending');
  assert.match(last.text, /^\? Master moved/);
  assert.match(last.text, /\[Temp WIP commit, rebase, undo \(Recommended\)/);
});

test('screen: the first frame clears, later frames rewrite only the lines that changed', () => {
  assert.equal(diffFrame(null, ['a', 'b']), '\x1b[H\x1b[2J\x1b[1;1Ha\x1b[0m\x1b[K\x1b[2;1Hb\x1b[0m\x1b[K');
  assert.equal(diffFrame(['a', 'b'], ['a', 'b']), '');
  assert.equal(diffFrame(['a', 'b', 'c'], ['a', 'X']), '\x1b[2;1HX\x1b[0m\x1b[K\x1b[3;1H\x1b[0m\x1b[K');
  assert.equal(diffFrame(['a'], ['a', 'new']), '\x1b[2;1Hnew\x1b[0m\x1b[K');
});

test('layout: a flash built from CI text cannot inject escape sequences, controls or a second line', () => {
  const items = layoutItems(fleet(), 'state', false);
  const ui = { ...ensureSelection(initialUi(), selectableRows(items), 0), flash: 'copied: \x1b]52;c;ZXZpbA==\x07 job\x1b[2J\u{202E}name\nsecond line\r\x00' };
  const lines = renderDashboard({ items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 120, rows: 30 }, false);
  const joined = lines.join('\n').replaceAll('\x1b[0m', ''); // the layout's own reset ends a clipped line
  assert.doesNotMatch(joined, /[\x00-\x08\x0B-\x1F\x7F-\x9F\u{202A}-\u{202E}]/u);
  assert.ok(lines.every((l) => !l.includes('\n')));
  assert.match(lines[lines.length - 1], /^ copied: +job ?name second line/);
});

test('header quota: reset time within 24 h is a clock time, further away carries the weekday; seconds and ms agree', () => {
  const now = Date.parse('2026-11-27T12:07:00');
  const in2h = Date.parse('2026-11-27T14:20:00');
  assert.equal(resetText(in2h, now), '14:20');
  assert.equal(resetText(in2h / 1000, now), '14:20');
  const sunday = Date.parse('2026-11-29T20:00:00');
  assert.equal(resetText(sunday / 1000, now), 'Sun 20:00');
  assert.equal(quotaBar(0), '▱▱▱▱▱▱');
  assert.equal(quotaBar(50), '▰▰▰▱▱▱');
  assert.equal(quotaBar(100), '▰▰▰▰▰▰');
});

test('row: a VS16 phase emoji (⚔️) is sent without the variation selector, so Terminal.app keeps the columns aligned', () => {
  const link = (iid: number): any => ({ key: 'p!' + iid, projectPath: 'p', iid, title: null, url: null, urgency: 'running', state: 'open', tone: 'bad', glyph: '✗', open: true, source: 'branch' });
  const a = row(sess(1, 'a', 'working', { phase: { id: 'conflicts', emoji: '⚔️', source: 'x', since: NOW } as any }), { links: [link(10004)] });
  const b = row(sess(2, 'b', 'working', { phase: { id: 'shipping', emoji: '📦', source: 'x', since: NOW } as any }), { links: [link(297)] });
  const k = rowCols([a, b], NOW);
  const la = rowLine(a, false, 80, (_c, s) => s, { cols: k, beside: true });
  const lb = rowLine(b, false, 80, (_c, s) => s, { cols: k, beside: true });
  assert.ok(!la.includes('\u{FE0F}'));
  assert.equal(visibleWidth(la), 80);
  assert.equal(visibleWidth(lb), 80);
  assert.equal(la.indexOf('✗!10004'), [...la.slice(0, la.indexOf('✗!10004'))].length, 'no wide cell before the MR column');
});
