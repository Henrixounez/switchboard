// Contract: session alerts posted close together fold into one summary banner.
// File: <stateDir>/notify-burst.json  BurstState, changed only under notify-burst.lock (each runNotify is its own process).
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { withFileLock } from '../state/lock.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface BurstItem {
  /** Session id: a session posting again replaces its own item. */
  id: string;
  kind: string;
  /** Session name, for the summary. */
  name: string;
  at: number;
}

export interface BurstState {
  lastAt: number;
  /** Urgency rank of the loudest sound played in this burst (-1: none). */
  sounded: number;
  items: BurstItem[];
  /** The first summary went up: the banners posted one by one before it were removed. */
  summarized: boolean;
}

export const BURST_GROUP = 'sb-burst';

/** How urgent a kind is: the summary's click and its one sound follow the most urgent. */
export function urgency(kind: string): number {
  return kind === 'needs-you' || kind === 'escalation' ? 3 : kind === 'failed' ? 2 : kind === 'done' ? 1 : 0;
}

export interface BurstStep {
  next: BurstState;
  /** single: post this alert as usual; summary: post the summary banner instead. */
  mode: 'single' | 'summary';
  /** Play this alert's sound: the first of a burst, or one more urgent than any played in it. */
  playSound: boolean;
  /** Groups of banners posted one by one earlier in this burst, to take down now the summary replaces them. */
  removeGroups: string[];
}

/** Pure. A burst is every alert less than windowMs after the previous one. */
export function burstStep(prev: BurstState | null, item: BurstItem, now: number, windowMs: number): BurstStep {
  const fresh = !prev || now - prev.lastAt > windowMs || now < prev.lastAt - windowMs;
  const before = fresh ? [] : prev!.items.filter((i) => i.id !== item.id);
  const items = [...before, item];
  if (items.length === 1) {
    return { next: { lastAt: now, sounded: urgency(item.kind), items, summarized: false }, mode: 'single', playSound: true, removeGroups: [] };
  }
  const sounded = fresh ? -1 : prev!.sounded;
  const louder = urgency(item.kind) > sounded;
  return {
    next: { lastAt: now, sounded: Math.max(sounded, urgency(item.kind)), items, summarized: true },
    mode: 'summary',
    playSound: louder,
    removeGroups: !fresh && !prev!.summarized ? prev!.items.map((i) => i.id) : [],
  };
}

const LABEL: Record<string, string> = { 'needs-you': 'needs you', escalation: 'needs you', failed: 'failed', done: 'done' };

/** The summary banner: "1 needs you (caisse-refund) · 3 done", the names newest first, a click to the most urgent session. Pure. */
export function burstSummary(items: readonly BurstItem[]): { title: string; message: string; focus: string } {
  const order = ['needs-you', 'failed', 'done'];
  const norm = (k: string) => (k === 'escalation' ? 'needs-you' : k);
  const parts: string[] = [];
  for (const k of order) {
    const of = items.filter((i) => norm(i.kind) === k);
    if (!of.length) continue;
    parts.push(of.length + ' ' + LABEL[k] + (k === 'needs-you' ? ' (' + of.map((i) => i.name).join(', ') + ')' : ''));
  }
  const other = items.filter((i) => !order.includes(norm(i.kind))).length;
  if (other) parts.push(other + ' other');
  const top = [...items].sort((a, b) => urgency(b.kind) - urgency(a.kind) || b.at - a.at)[0];
  const names = [...items].sort((a, b) => b.at - a.at).map((i) => i.name);
  return { title: parts.join(' · '), message: names.join(', '), focus: top.id };
}

export function burstFile(): string {
  return join(stateDir(), 'notify-burst.json');
}

/** Record one alert in the shared burst file and say how to post it. A file that cannot be read or written posts it alone. */
export function recordBurst(item: BurstItem, now: number, windowMs: number): BurstStep {
  let step: BurstStep | null = null;
  try {
    withFileLock(join(stateDir(), 'notify-burst.lock'), () => {
      step = burstStep(readJson<BurstState>(burstFile()), item, now, windowMs);
      writeJsonAtomic(burstFile(), step.next);
    });
  } catch {
    /* posted alone below */
  }
  return step ?? burstStep(null, item, now, windowMs);
}
