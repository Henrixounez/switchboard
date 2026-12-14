import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { editConfigText, findSetting, getAt, nextValue, parseSetting, REMOVE, SETTINGS, settingValues, writeConfigValue } from '../src/dash/config-edit.ts';
import { initialUi, menuEntries, reduceDash, type Key, type UiState } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { cleanup, tempDir } from './helpers.ts';

const NOW = 1_795_700_000_000;
const ch = (c: string): Key => ({ t: 'char', ch: c });
const ctx = { order: [], nav: [], visible: [], gl: [], queue: [] };
const press = (ui: UiState, ...keys: Key[]) => {
  let u = ui;
  let action: unknown = null;
  for (const k of keys) { const r = reduceDash({ ...u, settingValues: ui.settingValues }, k, ctx, NOW); u = r.ui; action = r.action; }
  return { ui: u, action };
};
const opened = (values: Record<string, unknown> = settingValues({})): UiState => press({ ...initialUi(), settingValues: values }, ch(',')).ui;

// ---------- the file edit ----------

test('every curated setting exists in the config and its default is the one the owning module has', () => {
  assert.ok(SETTINGS.length >= 10);
  for (const d of SETTINGS) {
    const real = getAt(DEFAULT_CONFIG, d.path) ?? getAt({ dashboard: DASH_DEFAULTS }, d.path);
    assert.deepEqual(real, d.def, d.id);
    assert.ok(d.kind === 'bool' ? typeof d.def === 'boolean' : d.kind === 'enum' ? d.options!.includes(d.def) : typeof d.def === 'number', d.id + ' default fits its kind');
  }
});

test('editing keeps every other key, their order, the indentation and the trailing newline', () => {
  const text = '{\n\t"projects": { "/a": { "forge": "gitlab" } },\n\t"dashboard": {\n\t\t"tabTint": true\n\t},\n\t"summaries": false\n}\n';
  const r = editConfigText(text, ['dashboard', 'refreshMs'], 2000);
  assert.ok(r.ok && r.changed);
  const out = JSON.parse(r.text);
  assert.deepEqual(out, { projects: { '/a': { forge: 'gitlab' } }, dashboard: { tabTint: true, refreshMs: 2000 }, summaries: false });
  assert.deepEqual(Object.keys(out), ['projects', 'dashboard', 'summaries'], 'key order');
  assert.ok(r.text.includes('\n\t"summaries": false'), 'tab indentation kept');
  assert.ok(r.text.endsWith('}\n'));
  const noNl = editConfigText('{"a":1}', ['b'], 2);
  assert.ok(noNl.ok && !noNl.text.endsWith('\n'), 'a file without a final newline stays without');
  const four = editConfigText('{\n    "a": 1\n}\n', ['gitlab', 'todos'], 'all');
  assert.ok(four.ok && four.text.includes('\n    "gitlab": {\n        "todos": "all"'), 'four spaces kept');
});

test('a missing or empty file becomes a new one; a same-value edit changes nothing', () => {
  const r = editConfigText(null, ['gitlab', 'writeActions'], true);
  assert.deepEqual(r.ok && JSON.parse(r.text), { gitlab: { writeActions: true } });
  assert.ok(r.ok && r.text.endsWith('\n'));
  assert.ok(editConfigText('', ['autoName'], false).ok);
  const same = editConfigText('{ "autoName": false }', ['autoName'], false);
  assert.ok(same.ok && !same.changed);
});

test('removing a key drops only what it emptied; an absent key changes nothing, even beside an empty object', () => {
  const r = editConfigText('{"dashboard":{"refreshMs":1},"keep":1}', ['dashboard', 'refreshMs'], REMOVE);
  assert.ok(r.ok && r.changed);
  assert.deepEqual(JSON.parse(r.text), { keep: 1 }, 'the emptied parent goes');
  const sib = editConfigText('{"dashboard":{"refreshMs":1,"tabTint":true}}', ['dashboard', 'refreshMs'], REMOVE);
  assert.deepEqual(sib.ok && JSON.parse(sib.text), { dashboard: { tabTint: true } });
  const absent = editConfigText('{"dashboard":{},"x":1}', ['dashboard', 'refreshMs'], REMOVE);
  assert.ok(absent.ok && !absent.changed, 'a pre-existing empty object is not pruned by a no-op');
  const none = editConfigText('{"x":1}', ['gitlab', 'todos'], REMOVE);
  assert.ok(none.ok && !none.changed);
});

test('text that is not a JSON object is refused, never rewritten', () => {
  for (const bad of ['{ "a": ', 'not json', '[1,2]', '"x"', '{"a":1,}']) {
    const r = editConfigText(bad, ['autoName'], true);
    assert.equal(r.ok, false, bad);
    if (!r.ok) assert.match(r.error, /nothing was written/);
  }
  const through = editConfigText('{"gitlab": 5}', ['gitlab', 'todos'], 'all');
  assert.ok(!through.ok && /gitlab in config.json is not an object/.test(through.error));
});

test('writeConfigValue: atomic write beside the file, other keys kept, an invalid file is left byte for byte as it was', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'sub', 'config.json');
    const made = writeConfigValue(['autoName'], 'haiku', file);
    assert.deepEqual(made, { ok: true, changed: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoName: 'haiku' }, 'a missing file (and its folder) is created');
    writeFileSync(file, '{\n  "projects": { "/a": {} },\n  "autoName": "haiku"\n}\n');
    chmodSync(file, 0o600);
    assert.deepEqual(writeConfigValue(['phases', 'parkedHours'], 12, file), { ok: true, changed: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: { '/a': {} }, autoName: 'haiku', phases: { parkedHours: 12 } });
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the file mode survives the rename');
    assert.deepEqual(writeConfigValue(['phases', 'parkedHours'], REMOVE, file), { ok: true, changed: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { projects: { '/a': {} }, autoName: 'haiku' });
    assert.equal(readdirSync(join(dir, 'sub')).filter((f) => f.endsWith('.tmp')).length, 0, 'no temp file left behind');

    const broken = '{ "projects": { "/a": {}, \n  "autoName": ';
    writeFileSync(file, broken);
    const r = writeConfigValue(['autoName'], true, file);
    assert.equal(r.ok, false);
    assert.equal(readFileSync(file, 'utf8'), broken, 'refused: not a byte changed');
    assert.equal(readdirSync(join(dir, 'sub')).length, 1);
    assert.ok(existsSync(file));
  } finally {
    cleanup(dir);
  }
});

// ---------- values ----------

test('values: bools flip, enums cycle through their options, numbers are typed and validated', () => {
  const auto = findSetting('autoName')!;
  assert.deepEqual([true, false, 'haiku', true].map((v) => nextValue(auto, v)), [false, 'haiku', true, false]);
  assert.equal(nextValue(findSetting('gitlab.todos')!, 'off'), 'own');
  assert.equal(nextValue(findSetting('dashboard.tabTint')!, false), true);
  const ms = findSetting('dashboard.refreshMs')!;
  assert.deepEqual(parseSetting(ms, ' 2000 '), { ok: true, value: 2000 });
  for (const bad of ['', 'abc', '1.5', '10', '999999', '-5']) assert.equal(parseSetting(ms, bad).ok, false, bad);
  assert.deepEqual(parseSetting(findSetting('dashboard.coldCacheMinutes')!, '2.5'), { ok: true, value: 2.5 });
  assert.equal(parseSetting(findSetting('gitlab.snoozeMinutes')!, '0').ok, false);
});

test('settingValues: the config value when it is valid, else the default (as the readers treat it)', () => {
  const v = settingValues({ autoName: 'haiku', dashboard: { refreshMs: 'fast', grouping: 'project', contextWarnTokens: 5 }, gitlab: { todos: 'all', writeActions: 'yes' } });
  assert.equal(v.autoName, 'haiku');
  assert.equal(v['dashboard.refreshMs'], 1000, 'a string is not a number');
  assert.equal(v['dashboard.grouping'], 'project');
  assert.equal(v['dashboard.contextWarnTokens'], 250_000, 'below the minimum');
  assert.equal(v['gitlab.todos'], 'all');
  assert.equal(v['gitlab.writeActions'], false);
});

// ---------- keys ----------

test(', and the ? menu open the settings screen; j k and the arrows move; esc goes back', () => {
  const ui = opened();
  assert.equal(ui.settings?.at, SETTINGS[0].id);
  assert.ok(menuEntries(initialUi(), { ...ctx }).some((e) => e.cmd === 'settings' && e.key === ','), 'the menu lists it');
  const viaMenu = press({ ...initialUi(), settingValues: settingValues({}) }, ch('?'), ch('s'), ch('e'), ch('t'), ch('t'), { t: 'enter' });
  assert.equal(viaMenu.ui.settings?.at, SETTINGS[0].id);
  assert.equal(press(ui, ch('j'), ch('j')).ui.settings?.at, SETTINGS[2].id);
  assert.equal(press(ui, { t: 'down' }, ch('k'), ch('k')).ui.settings?.at, SETTINGS[0].id, 'clamped at the top');
  assert.equal(press(ui, { t: 'esc' }).ui.settings, null);
});

test('enter / space: a bool flips, an enum cycles, a number opens the prompt; r resets', () => {
  let ui = opened();
  assert.deepEqual(press(ui, { t: 'enter' }).action, { t: 'setting', id: 'autoName', value: false });
  assert.deepEqual(press({ ...ui, settingValues: { ...ui.settingValues, autoName: false } }, ch(' ')).action, { t: 'setting', id: 'autoName', value: 'haiku' });
  ui = press(ui, ch('j'), ch('j'), ch('j')).ui; // autoNameHaiku, dashboard.grouping, dashboard.tabTint
  assert.deepEqual(press(ui, { t: 'enter' }).action, { t: 'setting', id: 'dashboard.tabTint', value: true });
  assert.deepEqual(press(ui, ch('r')).action, { t: 'setting', id: 'dashboard.tabTint', value: false, reset: true });
  ui = press(ui, ch('j')).ui; // dashboard.refreshMs
  const p = press(ui, { t: 'enter' });
  assert.equal(p.action, null);
  assert.deepEqual(p.ui.prompt, { kind: 'setting', id: 'dashboard.refreshMs', label: 'dashboard.refreshMs', buf: '1000' });
  // a refused value keeps the prompt open and says why; a good one submits
  const bad = press(p.ui, { t: 'clear' }, ch('1'), ch('0'), { t: 'enter' });
  assert.equal(bad.action, null);
  assert.ok(bad.ui.prompt && /between 250 and 60000/.test(bad.ui.flash ?? ''));
  const good = press(bad.ui, { t: 'clear' }, ch('2'), ch('5'), ch('0'), ch('0'), { t: 'enter' });
  assert.deepEqual(good.action, { t: 'setting', id: 'dashboard.refreshMs', value: 2500 });
  assert.equal(good.ui.prompt, null);
  assert.equal(press(p.ui, { t: 'esc' }).ui.prompt, null, 'esc cancels the prompt');
});

test('turning gitlab.writeActions ON asks y/N; OFF does not; anything but y drops it', () => {
  let ui = opened();
  ui = press(ui, ...Array.from({ length: SETTINGS.findIndex((d) => d.id === 'gitlab.writeActions') }, () => ch('j'))).ui;
  assert.equal(ui.settings?.at, 'gitlab.writeActions');
  const ask = press(ui, { t: 'enter' });
  assert.equal(ask.action, null, 'nothing written yet');
  assert.match(ask.ui.confirm?.text ?? '', /writeActions/);
  assert.deepEqual(press(ask.ui, ch('y')).action, { t: 'setting', id: 'gitlab.writeActions', value: true });
  for (const k of [ch('n'), { t: 'enter' } as Key, { t: 'esc' } as Key, ch('x')]) {
    const no = press(ask.ui, k);
    assert.equal(no.action, null);
    assert.equal(no.ui.confirm, null);
  }
  const on = { ...ui, settingValues: { ...ui.settingValues, 'gitlab.writeActions': true } };
  assert.deepEqual(press(on, { t: 'enter' }).action, { t: 'setting', id: 'gitlab.writeActions', value: false }, 'switching it off needs no question');
});

// ---------- the screen and the mouse ----------

const input = (): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 });

test('the screen marks values that differ from the default, explains the highlighted one, and is full width', () => {
  const values = settingValues({ autoName: 'haiku', gitlab: { todos: 'all' } });
  const ui = { ...opened(values), settingValues: values };
  // tall enough for every setting (the Notifications section included): the window scrolls otherwise
  const f = layoutFrame(input(), ui, { cols: 90, rows: 56 }, false);
  const text = f.lines.join('\n');
  assert.match(text, /▸ autoName\s+haiku\s+\*/);
  assert.match(text, /gitlab\.todos\s+all\s+\*/);
  assert.match(text, /dashboard\.tabTint\s+false\s{2,}[^*]/, 'a default value carries no mark');
  assert.match(text, /default true · values true \| false \| haiku · now haiku/);
  assert.match(text, /one Haiku call per new session/);
  assert.ok(f.lines.every((l) => l.length <= 90) && f.lines.length <= 56);
  assert.match(text, /Notifications/, 'the notification settings sit under their own heading');
  assert.equal(f.geo.overlay, 'settings');
  assert.equal(f.geo.detailX, 0);
  assert.equal(f.geo.entries.length, SETTINGS.length);
  assert.ok(!/│/.test(f.lines.slice(f.geo.bodyY).join('\n')), 'no list / detail split');
});

test('mouse: a click selects a setting, a second click changes it, the wheel moves, a click outside does nothing', () => {
  const values = settingValues({});
  const ui = { ...opened(values), settingValues: values };
  const geo = layoutFrame(input(), ui, { cols: 100, rows: 28 }, false).geo;
  const y = (id: string) => geo.bodyY + geo.entries.find((e) => e.value === id)!.y;
  const click = (u: UiState, id: string) => reduceMouse(u, { t: 'mouse', kind: 'press', x: 10, y: y(id) }, ctx, geo, NOW);
  const first = click(ui, 'gitlab.todos');
  assert.equal(first.ui.settings?.at, 'gitlab.todos');
  assert.equal(first.action, null);
  assert.deepEqual(click(first.ui, 'gitlab.todos').action, { t: 'setting', id: 'gitlab.todos', value: 'all' });
  assert.equal(reduceMouse(ui, { t: 'mouse', kind: 'wheel-down', x: 10, y: geo.bodyY + 3 }, ctx, geo, NOW).ui.settings?.at, SETTINGS[1].id);
  const away = reduceMouse(ui, { t: 'mouse', kind: 'press', x: 10, y: 0 }, ctx, geo, NOW);
  assert.equal(away.action, null);
  assert.equal(away.ui.settings?.at, SETTINGS[0].id);
  assert.equal(reduceMouse({ ...first.ui, confirm: { text: 'q', action: { t: 'quit' } } }, { t: 'mouse', kind: 'press', x: 10, y: y('autoName') }, ctx, geo, NOW).action, null, 'a question open: the mouse waits');
});
