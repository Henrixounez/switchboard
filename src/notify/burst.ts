// Contract: alerts posted close together (sessions, and the GitLab ones) fold into one summary banner.
// File: <stateDir>/notify-burst.json  BurstState, changed only under notify-burst.lock (each runNotify is its own process).
import { join } from 'node:path';
import { stateDir } from '../paths.ts';
import { withFileLock } from '../state/lock.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';

export interface BurstItem {
  /** Session id (GitLab alerts: "mr:<key>"): the same id posting again replaces its own item, so one session or MR is one line. */
  id: string;
  kind: string;
  /** Session name (GitLab alerts: "!123"), for the summary. */
  name: string;
  at: number;
  /** The banner's own group, when it is not the id (GitLab alerts), so the summary can take that banner down. */
  group?: string;
  /** What a click on the summary focuses when this item is the most urgent: a session id, null = none (open the url). Absent = the id. */
  focus?: string | null;
  open?: string;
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
  if (kind === 'needs-you' || kind === 'escalation') return 3;
  if (kind === 'failed' || kind === 'ci-failed' || kind === 'train-dropped' || kind === 'train-jam' || kind === 'release-failed') return 2;
  return kind === 'done' ? 1 : 0;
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
    // the same session or MR posting again under another group (a todo, then its merge): the earlier banner goes
    const old = fresh ? undefined : prev!.items.find((i) => i.id === item.id);
    const oldGroup = old ? (old.group ?? old.id) : null;
    const removeGroups = oldGroup && oldGroup !== (item.group ?? item.id) ? [oldGroup] : [];
    return { next: { lastAt: now, sounded: urgency(item.kind), items, summarized: false }, mode: 'single', playSound: true, removeGroups };
  }
  const sounded = fresh ? -1 : prev!.sounded;
  const louder = urgency(item.kind) > sounded;
  return {
    next: { lastAt: now, sounded: Math.max(sounded, urgency(item.kind)), items, summarized: true },
    mode: 'summary',
    playSound: louder,
    removeGroups: !fresh && !prev!.summarized ? prev!.items.map((i) => i.group ?? i.id) : [],
  };
}

/** Summary order and wording: most urgent first. A kind not listed counts as "other". */
const LABELS: Array<[string, string]> = [
  ['needs-you', 'needs you'],
  ['failed', 'failed'],
  ['ci-failed', 'CI failed'],
  ['train-dropped', 'train dropped'],
  ['train-jam', 'train jam'],
  ['release-failed', 'release failed'],
  ['done', 'done'],
  ['merged', 'merged'],
  ['release', 'released'],
  ['review', 'to review'],
  ['train-joined', 'on the train'],
];

/** The summary banner: "1 needs you (caisse-refund) · 2 CI failed · 3 done", the names newest first, a click to the most urgent item. Pure. */
export function burstSummary(items: readonly BurstItem[]): { title: string; message: string; focus?: string; open?: string } {
  const norm = (k: string) => (k === 'escalation' ? 'needs-you' : k);
  const parts: string[] = [];
  for (const [k, label] of LABELS) {
    const of = items.filter((i) => norm(i.kind) === k);
    if (!of.length) continue;
    parts.push(of.length + ' ' + label + (k === 'needs-you' ? ' (' + of.map((i) => i.name).join(', ') + ')' : ''));
  }
  const other = items.filter((i) => !LABELS.some(([k]) => k === norm(i.kind))).length;
  if (other) parts.push(other + ' other');
  const top = [...items].sort((a, b) => urgency(b.kind) - urgency(a.kind) || b.at - a.at)[0];
  const names = [...items].sort((a, b) => b.at - a.at).map((i) => i.name);
  const focus = top.focus === undefined ? top.id : top.focus;
  return { title: parts.join(' · '), message: names.join(', '), ...(focus ? { focus } : {}), ...(!focus && top.open ? { open: top.open } : {}) };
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
