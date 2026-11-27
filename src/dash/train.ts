/**
 * The merge-train diagram (owner-approved mock 2026-11-27), in the detail of an MR whose project's train has cars: every car in order
 * (oldest first), its owner (who put it on the train), title, status and progress (elapsed / the median car time of the project's
 * merged cars), the user's own cars highlighted, the ETA of the first of them ± the spread of that history (n), and what happens if the
 * car just ahead drops ("if !N drops: your car restarts"). Data: the cars come from the active-train read the watcher makes every poll
 * anyway (fleet.trains, kept whole since 2026-11-27); the history from beyond.json trainDurations. No call of its own. Never a rebase
 * suggestion (standing decision): a car ahead dropping restarts ours by itself.
 */
import { fmtDuration, type CiTone } from '../gitlab/session.ts';
import type { TrainCarInfo } from '../gitlab/types.ts';
import { clipW } from './text.ts';

export interface TrainLine { key: null; text: string; tone?: CiTone; dim?: boolean; bold?: boolean }

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const G: Record<string, string> = { success: '✓', failed: '✗', canceled: '⊘', running: '●', pending: '○', created: '○' };

function quantile(sorted: number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** Median car time and its spread (half the interquartile range), from the merged cars' durations; null under 5 samples. */
export function trainStats(samples: number[] | null | undefined): { median: number; spread: number; n: number } | null {
  const s = (samples ?? []).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (s.length < 5) return null;
  return { median: quantile(s, 0.5), spread: (quantile(s, 0.75) - quantile(s, 0.25)) / 2, n: s.length };
}

/**
 * Pure: the diagram's lines. cars: the project's active cars (any target); target: the branch of the MR shown; mine: the iids of the
 * user's own MRs; shown: the MR whose detail this is.
 */
export function trainDiagram(cars: TrainCarInfo[], o: { target: string; mine: number[]; shown: number; samples: number[] | null | undefined; now: number }): TrainLine[] {
  const list = cars.filter((c) => c.target === o.target).sort((a, b) => a.carId - b.carId);
  if (!list.length) return [];
  const st = trainStats(o.samples);
  const mine = new Set(o.mine);
  const out: TrainLine[] = [];
  const chain = list.map((c) => '[ !' + c.iid + ' ' + (G[c.pipelineStatus] ?? '○') + (mine.has(c.iid) ? ' you' : c.user ? ' ' + c.user : '') + ' ]').join('◀━');
  out.push({ key: null, text: 'TRAIN ' + o.target + ' ◀━' + chain, bold: true, tone: 'wait' });
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const el = c.startedAt !== null ? Math.max(0, Math.round((o.now - c.startedAt) / 1000)) : null;
    const prog = el === null ? '' : st ? fmtDuration(el) + ' / ~' + fmtDuration(Math.round(st.median)) : fmtDuration(el);
    const you = mine.has(c.iid);
    const status = c.pipelineId === null ? 'queued' : c.pipelineStatus === 'unknown' ? c.status : c.pipelineStatus;
    out.push({ key: null, text: '  ' + (i + 1) + ' !' + c.iid + ' ' + (G[c.pipelineStatus] ?? '○') + ' ' + status + (prog ? ' ' + prog : '') + ' · ' + (you ? 'you' : c.user || '?') + ' · ' + clipW(c.title, 60) + (c.iid === o.shown ? '  ◀ this MR' : ''), tone: you ? 'ok' : c.pipelineStatus === 'failed' ? 'bad' : undefined, bold: you, dim: !you && c.pipelineStatus !== 'failed' });
  }
  // the first car of ours: when it merges, and what the car just ahead would cost if it dropped
  const at = list.findIndex((c) => mine.has(c.iid));
  if (at >= 0) {
    const me = list[at];
    const el = me.startedAt !== null ? Math.max(0, (o.now - me.startedAt) / 1000) : 0;
    if (st) {
      const left = Math.max(0, st.median - el);
      out.push({ key: null, text: '  you merge ~' + hhmm(o.now + left * 1000) + ' ±' + fmtDuration(Math.max(1, Math.round(st.spread))) + ' (n=' + st.n + ')', tone: 'wait' });
    }
    if (at > 0) {
      const ahead = list[at - 1];
      out.push({ key: null, text: '  if !' + ahead.iid + ' drops: your car restarts' + (st ? ', ETA ' + hhmm(o.now + st.median * 1000) : '') + ' (it re-runs by itself: nothing to do)', dim: true });
    }
  }
  return out;
}
