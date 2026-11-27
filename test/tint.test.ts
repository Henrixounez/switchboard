import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { parseRgb } from '../src/terminal/terminal-app.ts';
import { applyTints, blend, planTints, readTints, restoreAllTints, tintFile, tintKeyFor, type RGB } from '../src/terminal/tint.ts';
import { cleanup, tempDir } from './helpers.ts';

const s = (tty: string | null, state: any, unseen = false) => ({ tty, state, unseen });

class FakeTerm implements TerminalAdapter {
  readonly name = 'fake';
  colours = new Map<string, RGB>();
  sets: Array<[string, RGB]> = [];
  async listTabs() { return []; }
  async focusTab() { return true; }
  async setTitle() { return true; }
  async frontmostTty() { return null; }
  async getBackground(tty: string) { return this.colours.get(tty) ?? null; }
  async setBackground(tty: string, rgb: RGB) { this.colours.set(tty, rgb); this.sets.push([tty, rgb]); return true; }
}

test('tint: states map to a tint, seen or idle sessions to none', () => {
  assert.equal(tintKeyFor({ state: 'needs-you', unseen: false }), 'needs');
  assert.equal(tintKeyFor({ state: 'working', unseen: false }), 'working');
  assert.equal(tintKeyFor({ state: 'done', unseen: true }), 'done');
  assert.equal(tintKeyFor({ state: 'done', unseen: false }), null);
  assert.equal(tintKeyFor({ state: 'idle', unseen: false }), null);
  assert.equal(tintKeyFor({ state: 'failed', unseen: false }), 'failed');
  assert.equal(tintKeyFor({ state: 'stuck', unseen: false }), 'stuck');
});

test('tint: the state colour is mixed into the tab\'s own background, per channel, 16-bit', () => {
  assert.deepEqual(blend([0, 0, 0], 'needs', 1), [225 * 257, 60 * 257, 50 * 257]);
  assert.deepEqual(blend([5866, 5866, 5866], 'needs', 0), [5866, 5866, 5866]);
  assert.deepEqual(blend([5866, 5866, 5866], 'needs', 0.18), [Math.round(5866 * 0.82 + 225 * 257 * 0.18), Math.round(5866 * 0.82 + 60 * 257 * 0.18), Math.round(5866 * 0.82 + 50 * 257 * 0.18)]);
  assert.deepEqual(blend([0, 0, 0], 'needs', 5)[0], 225 * 257, 'strength is clamped');
  assert.deepEqual(parseRgb('5866,5866,5866\n'), [5866, 5866, 5866]);
  assert.equal(parseRgb('missing'), null);
  assert.equal(parseRgb('1,2,70000'), null);
});

test('tint plan: apply on change, restore when the state stops needing a tint, forget a tab that is gone, nothing when off', () => {
  const sessions = [s('ttys001', 'needs-you'), s('ttys002', 'working'), s('ttys003', 'idle'), s(null, 'working'), s('ttys009', 'working')];
  const tabs = ['ttys001', 'ttys002', 'ttys003'];
  const map = { ttys002: { original: [1, 2, 3] as RGB, applied: 'working' as const, at: 1 }, ttys003: { original: [4, 5, 6] as RGB, applied: 'needs' as const, at: 1 }, ttys777: { original: [7, 8, 9] as RGB, applied: 'done' as const, at: 1 } };
  assert.deepEqual(planTints(map, sessions, tabs, true), [
    { kind: 'apply', tty: 'ttys001', key: 'needs' },
    { kind: 'restore', tty: 'ttys003' },
    { kind: 'forget', tty: 'ttys777' },
  ]);
  assert.deepEqual(planTints(map, sessions, tabs, false), [
    { kind: 'restore', tty: 'ttys002' },
    { kind: 'restore', tty: 'ttys003' },
    { kind: 'forget', tty: 'ttys777' },
  ]);
  assert.deepEqual(planTints({}, sessions, tabs, false), []);
});

test('tint apply: saves the original colour once, restores exactly it, and a terminal without colours is left alone', async () => {
  const dir = tempDir();
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  process.env.SWITCHBOARD_STATE_DIR = dir;
  try {
    const term = new FakeTerm();
    term.colours.set('ttys001', [5866, 5866, 5866]);
    await applyTints(term, [s('ttys001', 'needs-you')], ['ttys001'], { enabled: true, strength: 0.2, now: 1 });
    assert.deepEqual(readTints().ttys001.original, [5866, 5866, 5866]);
    const tinted = term.colours.get('ttys001')!;
    assert.notDeepEqual(tinted, [5866, 5866, 5866]);
    // the state changes: the new tint is mixed from the ORIGINAL, not from the tinted colour
    await applyTints(term, [s('ttys001', 'working')], ['ttys001'], { enabled: true, strength: 0.2, now: 2 });
    assert.deepEqual(term.colours.get('ttys001'), blend([5866, 5866, 5866], 'working', 0.2));
    assert.deepEqual(readTints().ttys001.original, [5866, 5866, 5866]);
    // no change: no write
    const n = term.sets.length;
    await applyTints(term, [s('ttys001', 'working')], ['ttys001'], { enabled: true, strength: 0.2 });
    assert.equal(term.sets.length, n);
    // turned off: the original comes back and the entry goes
    await applyTints(term, [s('ttys001', 'working')], ['ttys001'], { enabled: false, strength: 0.2 });
    assert.deepEqual(term.colours.get('ttys001'), [5866, 5866, 5866]);
    assert.deepEqual(readTints(), {});
    // an adapter without colour support is a no-op
    const plain = { ...term, getBackground: undefined, setBackground: undefined } as unknown as TerminalAdapter;
    assert.deepEqual(await applyTints(plain, [s('ttys001', 'needs-you')], ['ttys001'], { enabled: true, strength: 0.2 }), []);
    assert.equal(existsSync(tintFile()), true);
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
    cleanup(dir);
  }
});

test('tint restore: every tinted tab gets its own colour back, entries of closed tabs are dropped unrestored', async () => {
  const dir = tempDir();
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  process.env.SWITCHBOARD_STATE_DIR = dir;
  try {
    const term = new FakeTerm();
    term.colours.set('ttys001', [10, 10, 10]);
    term.colours.set('ttys002', [20, 20, 20]);
    await applyTints(term, [s('ttys001', 'needs-you'), s('ttys002', 'working')], ['ttys001', 'ttys002'], { enabled: true, strength: 0.3 });
    const before = term.sets.length;
    assert.equal(await restoreAllTints(term, ['ttys001']), 1);
    assert.deepEqual(term.colours.get('ttys001'), [10, 10, 10]);
    assert.equal(term.sets.length, before + 1, 'ttys002 is gone: nothing was written to it');
    assert.deepEqual(readTints(), {});
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
    cleanup(dir);
  }
});
