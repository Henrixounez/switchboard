// The live dashboard's loop, driven through a fake terminal: what the user sees while something slow runs beside the screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Action } from '../src/dash/keys.ts';
import { Inflight, lockOf } from '../src/dash/inflight.ts';
import { runDashboard, type DashIo, transcriptOf } from '../src/dash/run.ts';
import { stripSgr } from '../src/dash/text.ts';
import type { TabInfo } from '../src/reconcile.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { configDir, configFile } from '../src/paths.ts';
import { writeRecord } from '../src/state/store.ts';
import { run } from './helpers.ts';

/** Quits the dashboard whatever the test found: a loop left running would keep the test process alive. */
async function driven(adapter: TerminalAdapter, body: (t: ReturnType<typeof fakeTerminal>) => Promise<void>): Promise<void> {
  const t = fakeTerminal();
  const done = runDashboard(adapter, t.io);
  try { await body(t); } finally { t.type('\x03'); }
  assert.equal(await done, 0);
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 3000): Promise<number> {
  const t0 = performance.now();
  while (!ok()) {
    if (performance.now() - t0 > ms) assert.fail('never happened: ' + what);
    await wait(5);
  }
  return performance.now() - t0;
}

/** A 120x30 terminal: keys go in with `type`, `screen` is everything written since the last `clear`. */
function fakeTerminal() {
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() { return this; }, resume() { return this; }, pause() { return this; } });
  let written = '';
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 120, rows: 30, write(s: string) { written += s; return true; } });
  return {
    io: { stdin, stdout, quietly: true } as unknown as DashIo,
    type: (s: string) => { stdin.emit('data', Buffer.from(s)); },
    screen: () => stripSgr(written),
    clear: () => { written = ''; },
  };
}

function slowAdapter(ms: { list?: number; focus?: number }) {
  const calls: string[] = [];
  const tab: TabInfo = { windowId: 1, tabIndex: 1, tty: 'ttys900', title: 'x', selected: false, windowFrontmost: false, appFrontmost: false };
  const adapter: TerminalAdapter = {
    name: 'fake',
    listTabs: async () => { calls.push('list'); await wait(ms.list ?? 0); return [tab]; },
    focusTab: async (tty) => { calls.push('focus ' + tty); await wait(ms.focus ?? 0); return true; },
    setTitle: async () => true,
    frontmostTty: async () => null,
  };
  return { adapter, calls };
}

const seed = (id: string, name: string, tty: string) => writeRecord({ ...run([['UserPromptSubmit', {}, Date.now() - 60_000]]), sessionId: id, name, pid: 1, tty });

test('the first frame does not wait for the terminal to list its tabs', async () => {
  seed('aaaa1111', 'Refund rounding', 'ttys900');
  const { adapter, calls } = slowAdapter({ list: 1000 });
  await driven(adapter, async (t) => {
    const took = await until('the session on screen', () => t.screen().includes('Refund rounding'));
    assert.ok(calls.includes('list'), 'the slow listing was asked for');
    assert.ok(took < 700, 'drawn after ' + Math.round(took) + ' ms, the listing takes 1000');
  });
});

test('a slow action never holds the keys, and a second press of it is refused', async () => {
  seed('aaaa1111', 'Refund rounding', 'ttys900');
  const { adapter, calls } = slowAdapter({ focus: 1200 });
  await driven(adapter, async (t) => {
    await until('the session on screen', () => t.screen().includes('Refund rounding'));
    t.type('1');
    await until('the focus started', () => calls.some((c) => c.startsWith('focus')), 1500);
    t.clear();
    t.type('?');
    await until('the menu while the focus runs', () => t.screen().length > 200, 200);
    t.type('\x1b');
    await wait(80);
    t.type('1');
    await until('the refusal', () => t.screen().includes('still working on that'), 900);
    await until('the end of the first', () => t.screen().includes('focused'), 2000);
    assert.equal(calls.filter((c) => c.startsWith('focus')).length, 1, 'one focus, not two');
  });
});

test('the new look runs in the same loop: every view draws, a digit goes to its session, and the setting switches the look in place', async () => {
  seed('aaaa1111', 'Refund rounding', 'ttys900');
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configFile(), JSON.stringify({ dashboard: { look: 'patchbay' } }));
  const { adapter, calls } = slowAdapter({});
  try {
    await driven(adapter, async (t) => {
      await until('the board', () => t.screen().includes('Refund rounding') && t.screen().includes('week'));
      for (const [k, sign] of [['\t', 'GitLab'], ['\t', 'December|January|today|Nothing'], ['\t', 'costs?'], ['\t', 'awake']]) {
        t.clear();
        t.type(k);
        await until(sign, () => new RegExp(sign, 'i').test(t.screen()), 1500);
      }
      t.type('1');
      await until('the focus', () => calls.includes('focus ttys900'), 1500);
      t.clear();
      t.type('\x0bclassic look\r');
      await until('the classic tabs', () => /Board.*Agents.*GitLab/.test(t.screen()), 1500);
      assert.equal(JSON.parse(readFileSync(configFile(), 'utf8')).dashboard.look, 'classic');
    });
  } finally { rmSync(configFile(), { force: true }); }
});

test('in flight: one job per name, the name is free again when it ends or throws', async () => {
  const f = new Inflight();
  let runs = 0;
  const ended: Array<string | null> = [];
  const job = async () => { runs++; await wait(20); };
  assert.equal(f.run('a', job, (e) => ended.push(e?.message ?? null)), true);
  assert.equal(f.run('a', job, () => {}), false);
  assert.equal(f.run('b', async () => { await wait(1); throw new Error('no'); }, (e) => ended.push(e?.message ?? null)), true);
  assert.equal(f.size, 2);
  await wait(60);
  assert.equal(runs, 1);
  assert.deepEqual(ended, ['no', null]);
  assert.equal(f.size, 0);
  assert.equal(f.run('a', job, () => {}), true);
});

test('locks: allow and deny of one request exclude each other, so do all reopenings; a pin may repeat', () => {
  const v = (behavior: 'allow' | 'deny'): NonNullable<Action> => ({ t: 'channel-verdict', id: 's', requestId: 'r', behavior, tool: 'Bash' });
  assert.equal(lockOf(v('allow')), lockOf(v('deny')));
  assert.equal(lockOf({ t: 'resume', ids: ['a'] }), lockOf({ t: 'resume', ids: ['a', 'b'] }));
  assert.notEqual(lockOf({ t: 'focus', id: 'a' }), lockOf({ t: 'focus', id: 'b' }));
  assert.equal(lockOf({ t: 'pin', id: 'a' }), null);
  assert.equal(lockOf({ t: 'slack', op: 'roll', roll: 1 }), null);
});

test('reload: this node can replace its own process (the fallback starts a child)', () => {
  assert.equal(typeof process.execve, 'function');
  assert.ok(existsSync(process.execPath));
});

test('the conversation of an ended session is found through the resume list, a live one through its row', () => {
  type Col = Parameters<typeof transcriptOf>[0];
  const col = {
    rows: [{ s: { id: 'live', transcriptPath: '/old.jsonl' } }] as unknown as Col['rows'],
    paths: new Map([['live', '/new.jsonl']]),
    resume: [{ id: 'ended', transcriptPath: '/ended.jsonl' }] as unknown as Col['resume'],
  } as Col;
  assert.deepEqual(['live', 'ended', 'gone'].map((id) => transcriptOf(col, id)), ['/new.jsonl', '/ended.jsonl', null]);
});
