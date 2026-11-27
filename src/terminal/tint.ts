import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import type { Session } from '../state/model.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import type { TerminalAdapter } from './adapter.ts';

/** 16-bit channels, as Terminal.app reports and accepts them. */
export type RGB = [number, number, number];

/** State colour (8-bit) mixed into the tab's own background. Idle and seen sessions get no tint. */
export const TINTS = {
  needs: [225, 60, 50],
  failed: [190, 30, 100],
  stuck: [235, 140, 30],
  working: [60, 120, 230],
  done: [50, 180, 90],
} as const satisfies Record<string, readonly [number, number, number]>;
export type TintKey = keyof typeof TINTS;

export function tintKeyFor(s: Pick<Session, 'state' | 'unseen'>): TintKey | null {
  switch (s.state) {
    case 'needs-you': return 'needs';
    case 'failed': return 'failed';
    case 'stuck': return 'stuck';
    case 'working': return 'working';
    case 'done': return s.unseen ? 'done' : null;
    default: return null;
  }
}

export function blend(original: RGB, key: TintKey, strength: number): RGB {
  const t = TINTS[key];
  const k = Math.max(0, Math.min(1, strength));
  return original.map((c, i) => Math.round(c * (1 - k) + t[i] * 257 * k)) as RGB;
}

/** What we changed, per tty: the colour to restore and which tint is on. Lives in <stateDir>/tint.json. */
export interface TintEntry { original: RGB; applied: TintKey; at: number }
export type TintMap = Record<string, TintEntry>;

export function tintFile(): string { return join(stateDir(), 'tint.json'); }
export function readTints(): TintMap { return readJson<TintMap>(tintFile()) ?? {}; }
export function writeTints(m: TintMap): void { writeJsonAtomic(tintFile(), m); }

export type TintOp =
  | { kind: 'apply'; tty: string; key: TintKey }
  | { kind: 'restore'; tty: string }
  | { kind: 'forget'; tty: string };

/**
 * Pure: what to do so each tab shows its session's state. A tab we tinted whose session no longer wants a tint is restored;
 * an entry whose tab is gone is forgotten (the tty may be reused by a fresh tab, which must not receive an old colour).
 */
export function planTints(map: TintMap, sessions: Array<Pick<Session, 'state' | 'unseen' | 'tty'>>, tabTtys: string[], enabled: boolean): TintOp[] {
  const ops: TintOp[] = [];
  const live = new Set(tabTtys);
  const wanted = new Map<string, TintKey>();
  if (enabled) {
    for (const s of sessions) {
      if (!s.tty || !live.has(s.tty)) continue;
      const k = tintKeyFor(s);
      if (k) wanted.set(s.tty, k);
    }
  }
  for (const [tty, k] of wanted) {
    if (map[tty]?.applied !== k) ops.push({ kind: 'apply', tty, key: k });
  }
  for (const tty of Object.keys(map)) {
    if (wanted.has(tty)) continue;
    ops.push({ kind: live.has(tty) ? 'restore' : 'forget', tty });
  }
  return ops;
}

/** Run the plan against the terminal. Terminals without colour support are left alone. */
export async function applyTints(
  adapter: TerminalAdapter,
  sessions: Array<Pick<Session, 'state' | 'unseen' | 'tty'>>,
  tabTtys: string[],
  opts: { enabled: boolean; strength: number; now?: number },
): Promise<TintOp[]> {
  if (!adapter.getBackground || !adapter.setBackground) return [];
  const map = readTints();
  const ops = planTints(map, sessions, tabTtys, opts.enabled);
  if (ops.length === 0) return ops;
  for (const op of ops) {
    if (op.kind === 'forget') {
      delete map[op.tty];
    } else if (op.kind === 'restore') {
      const e = map[op.tty];
      if (e && (await adapter.setBackground(op.tty, e.original))) delete map[op.tty];
    } else {
      const e = map[op.tty];
      const original = e?.original ?? (await adapter.getBackground(op.tty));
      if (!original) continue;
      if (await adapter.setBackground(op.tty, blend(original, op.key, opts.strength))) map[op.tty] = { original, applied: op.key, at: opts.now ?? Date.now() };
    }
  }
  writeTints(map);
  return ops;
}

/** Put every tab we tinted back to its own colour ("sb tint restore"). */
export async function restoreAllTints(adapter: TerminalAdapter, tabTtys: string[]): Promise<number> {
  const map = readTints();
  let n = 0;
  for (const [tty, e] of Object.entries(map)) {
    if (!tabTtys.includes(tty)) { delete map[tty]; continue; }
    if (adapter.setBackground && (await adapter.setBackground(tty, e.original))) { delete map[tty]; n++; }
  }
  writeTints(map);
  return n;
}
