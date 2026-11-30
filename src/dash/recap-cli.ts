/** `sb recap [--date YYYY-MM-DD] [--markdown]`: the end-of-day recap (recap.ts) from the caches, never a GitLab call. */
import { loadConfig } from '../config.ts';
import { CostIndex } from '../cost/index.ts';
import { dayBounds } from '../cost/report.ts';
import { takeSnapshot } from '../gather.ts';
import { reconcile } from '../reconcile.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { recapLines, recapMarkdown } from './recap.ts';
import { readRecap } from './recap-read.ts';

/** The day a --date names (local midnight), today without one; null when it does not parse. */
export function recapDay(date: string | null, now: number): number | null {
  if (!date) return new Date(new Date(now).setHours(0, 0, 0, 0)).getTime();
  return dayBounds(date)?.start ?? null;
}

export async function runRecap(args: string[], adapter: TerminalAdapter): Promise<number> {
  const i = args.indexOf('--date');
  const date = i >= 0 ? args[i + 1] ?? '' : null;
  const now = Date.now();
  const start = recapDay(date, now);
  if (start === null || start > now) { console.error('usage: sb recap [--date YYYY-MM-DD] [--markdown] (a past or present day)'); return 2; }
  const cfg = loadConfig();
  // the live sessions name today's lanes and say what is still open (a past day needs none)
  let sessions: Array<{ id: string; title: string; state: string; cwd?: string }> = [];
  const today = now - start < 86_400_000;
  if (today) {
    try { sessions = reconcile(await takeSnapshot(adapter, { agents: false, pruneEndedAfterMs: 24 * 3600_000 }), cfg).filter((s) => s.state !== 'ended'); } catch { sessions = []; }
  }
  const idx = CostIndex.load();
  const r = readRecap({ now, dayStart: start, cfg, sessions, idx });
  try { idx.save(); } catch { /* the next run reads the transcripts again */ }
  if (args.includes('--markdown')) { process.stdout.write(recapMarkdown(r, now)); return 0; }
  const color = !!process.stdout.isTTY;
  const c = (code: string, s: string) => (color ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);
  console.log(recapLines(r, process.stdout.columns || 100, c, now).join('\n'));
  return 0;
}
