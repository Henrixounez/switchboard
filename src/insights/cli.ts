/** `sb insights [--view heatmap|leadtime|ci|cost|swimlane|releases] [--days N] [--cols N] [--mode working|waiting] [--sel N] [--refresh]`: the Insights tab as text, from the caches. */
import { loadConfig } from '../config.ts';
import { stripSgr } from '../dash/text.ts';
import { foldLinks, readLinks } from '../gitlab/links.ts';
import { gitlabProjects } from '../gitlab/projects.ts';
import { indexBurn } from './burn.ts';
import { runIndex } from './burn-index.ts';
import { insightsFrame, periodOf, readInsights } from './index.ts';
import { refreshInsights } from './refresh.ts';
import { INSIGHTS_DEFAULT, PERIODS, VIEW_IDS, VIEWS, isView, type InsightsUi, type InsightsView, type Period } from './types.ts';

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

/** The --days value: 7, 14 or 30 (the nearest choice up for another number); null when it is not a positive number. */
export function periodArg(s: string | null): Period | null {
  if (s === null) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return (PERIODS.find((p) => p >= n) ?? PERIODS[PERIODS.length - 1]) as Period;
}

export async function runInsights(args: string[]): Promise<number> {
  // the background indexer the dashboard starts: reads the transcripts into insights/burn.json, nothing is drawn
  if (args.includes('--index')) {
    const left = runIndex();
    if (process.stdout.isTTY) console.log(left === null ? 'another indexer is running' : left ? left + ' transcript' + (left === 1 ? '' : 's') + ' left, run it again' : 'burn index up to date');
    return 0;
  }
  const v = flag(args, '--view');
  if (v !== null && !isView(v)) { console.error('usage: sb insights [--view ' + VIEW_IDS.join('|') + '] [--days 7|14|30] [--cols N] [--mode working|waiting] [--sel N] [--refresh]'); return 2; }
  const dArg = flag(args, '--days');
  const days = periodArg(dArg);
  if (dArg !== null && days === null) { console.error('--days takes a positive number of days (7, 14 or 30)'); return 2; }
  const cols = Number(flag(args, '--cols') ?? process.stdout.columns ?? 120) || 120;
  const cfg = loadConfig();
  const now = Date.now();
  const pinned = gitlabProjects(cfg).filter((p) => p.cfg.pinned === true).map((p) => p.projectPath);
  const views: InsightsView[] = v ? [v as InsightsView] : VIEW_IDS;
  const ui = (view: InsightsView): InsightsUi => ({ ...INSIGHTS_DEFAULT, view, days: days ?? INSIGHTS_DEFAULT.days, mode: flag(args, '--mode') === 'waiting' ? 'waiting' : 'working', sel: Number(flag(args, '--sel') ?? 0) || 0 });
  const color = !!process.stdout.isTTY;
  const c = (code: string, s: string) => (color ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);
  const links = foldLinks(readLinks());
  for (const view of views) {
    const u = ui(view);
    if (args.includes('--refresh')) { const n = await refreshInsights(view, { glab: { writeActions: false }, now, pinned, days: periodOf(view, u.days) }, { force: true }); if (n) console.error(view + ': ' + n + ' GitLab read' + (n === 1 ? '' : 's')); }
    if (view === 'burn') indexBurn(now, { budgetMs: 20_000 }); // the view itself only reads the index
    const data = readInsights(view, { now, days: periodOf(view, u.days), sessions: [], links, pinned, cfg });
    const f = insightsFrame(data, u, { w: cols, h: 1000, now, c });
    if (!v) console.log(c('1', '== ' + (VIEWS.find((x) => x.id === view)?.label ?? view) + ' =='));
    console.log((color ? f.lines.slice(1) : f.lines.slice(1).map(stripSgr)).join('\n'));
    if (!v) console.log('');
  }
  return 0;
}
