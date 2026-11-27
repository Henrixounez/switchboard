import { basename } from 'node:path';
import { loadConfig } from '../config.ts';
import { formatAge } from '../render.ts';
import { CostIndex, leaderboard, type Leaderboard, type SessionCost } from './index.ts';
import { ESTIMATE_NOTE } from './prices.ts';
import { computeReport, dayBounds, readEvents, type SessionDay } from './report.ts';
import { localDay } from './transcript.ts';

const usd = (n: number) => '$' + n.toFixed(2);
const hm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const dur = (ms: number) => (ms < 60_000 ? '0m' : formatAge(ms));

function titleOf(r: Pick<SessionCost, 'title' | 'cwd' | 'id'>): string {
  return r.title ?? (r.cwd ? basename(r.cwd) : r.id.slice(0, 8));
}

function lastActive(r: SessionCost, now: number): string {
  if (!r.lastAssistantAt) return '-';
  return localDay(r.lastAssistantAt) === localDay(now) ? hm(r.lastAssistantAt) : localDay(r.lastAssistantAt).slice(5);
}

function table(rows: SessionCost[], now: number, by: 'today' | 'total', top: number): string[] {
  const key = (r: SessionCost) => (by === 'today' ? r.todayUsd : r.totalUsd);
  const sorted = rows.filter((r) => key(r) > 0).sort((a, b) => key(b) - key(a) || b.totalUsd - a.totalUsd).slice(0, top);
  const lines = [' #     today      total  last    session'];
  sorted.forEach((r, i) => {
    lines.push(String(i + 1).padStart(2) + usd(r.todayUsd).padStart(10) + usd(r.totalUsd).padStart(11) + '  ' + lastActive(r, now).padEnd(6) + '  ' + titleOf(r) + (r.cwd ? '  (' + basename(r.cwd) + ')' : ''));
  });
  if (sorted.length === 0) lines.push('   (nothing)');
  return lines;
}

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

function scan(args: string[], onlyToday: boolean): { lb: Leaderboard; idx: CostIndex } {
  const idx = CostIndex.load();
  const cold = idx.files.size === 0;
  if (cold && process.stderr.isTTY) console.error('first run: reading every transcript under ~/.claude/projects (cached afterwards)...');
  const lb = leaderboard(idx, { onlyToday, onProgress: process.stderr.isTTY ? (d, t) => process.stderr.write('\r  ' + d + '/' + t) : undefined });
  if (cold && process.stderr.isTTY) process.stderr.write('\r              \r');
  idx.save();
  return { lb, idx };
}

/** sb cost [--today|--all] [--top N] [--json] */
export function runCost(args: string[]): number {
  const now = Date.now();
  const top = Math.max(1, Number(flag(args, '--top') ?? 10) || 10);
  const todayOnly = args.includes('--today');
  const allOnly = args.includes('--all');
  const { lb } = scan(args, todayOnly);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ note: ESTIMATE_NOTE, todayUsd: lb.todayUsd, totalUsd: todayOnly ? null : lb.totalUsd, unknownModels: lb.unknownModels, sessions: lb.rows.map((r) => ({ id: r.id, title: titleOf(r), cwd: r.cwd, todayUsd: r.todayUsd, totalUsd: r.totalUsd, lastAssistantAt: r.lastAssistantAt })) }, null, 2));
    return 0;
  }
  console.log('switchboard cost: ' + ESTIMATE_NOTE);
  if (!allOnly) {
    console.log('\nTODAY  ' + usd(lb.todayUsd) + ' over ' + lb.rows.filter((r) => r.todayUsd > 0).length + ' sessions');
    console.log(table(lb.rows, now, 'today', top).join('\n'));
  }
  if (!todayOnly) {
    console.log('\nALL TIME  ' + usd(lb.totalUsd) + ' over ' + lb.rows.length + ' sessions (a message copied into a resumed session is counted once)');
    console.log(table(lb.rows, now, 'total', top).join('\n'));
  }
  if (lb.unknownModels.length) console.log('\nunknown model(s) priced at the fallback tier: ' + lb.unknownModels.join(', '));
  return 0;
}

export interface ReportRow extends SessionDay { title: string; costUsd: number }

export function buildReportRows(day: string, now: number, lb: Leaderboard, days: SessionDay[]): ReportRow[] {
  const byId = new Map(lb.rows.map((r) => [r.id, r]));
  const rows: ReportRow[] = days.map((d) => {
    const c = byId.get(d.id);
    return { ...d, title: c ? titleOf(c) : d.cwd ? basename(d.cwd) : d.id.slice(0, 8), costUsd: c?.byDay[day] ?? 0, cwd: d.cwd || c?.cwd || '' };
  });
  for (const c of lb.rows) {
    if ((c.byDay[day] ?? 0) > 0 && !days.some((d) => d.id === c.id)) {
      rows.push({ id: c.id, cwd: c.cwd ?? '', firstAt: 0, lastAt: 0, events: 0, workingMs: 0, waitingMs: 0, otherMs: 0, title: titleOf(c), costUsd: c.byDay[day] });
    }
  }
  return rows.sort((a, b) => b.costUsd - a.costUsd || b.workingMs - a.workingMs);
}

/** sb report [--day YYYY-MM-DD] [--json] */
export function runReport(args: string[]): number {
  const now = Date.now();
  const day = flag(args, '--day') ?? localDay(now);
  const b = dayBounds(day);
  if (!b) {
    console.error('sb report: --day wants a real date like 2026-11-26');
    return 2;
  }
  const cfg = loadConfig();
  const days = computeReport(readEvents(), { dayStart: b.start, dayEnd: b.end, now, workingCapMs: cfg.stuckMinutes * 60_000 });
  const { lb } = scan(args, false);
  const rows = buildReportRows(day, now, lb, days);
  const sum = (f: (r: ReportRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ day, note: ESTIMATE_NOTE, sessions: rows.length, costUsd: sum((r) => r.costUsd), workingMs: sum((r) => r.workingMs), waitingMs: sum((r) => r.waitingMs), rows }, null, 2));
    return 0;
  }
  console.log('switchboard report ' + day + '  (cost: ' + ESTIMATE_NOTE + ')');
  if (rows.length === 0) {
    console.log('no session activity recorded that day (events.jsonl starts when "sb install" put the hooks in; cost comes from the transcripts)');
    return 0;
  }
  console.log(rows.length + ' sessions · ' + usd(sum((r) => r.costUsd)) + ' · working ' + dur(sum((r) => r.workingMs)) + ' · waiting on you ' + dur(sum((r) => r.waitingMs)));
  console.log('\n' + 'session'.padEnd(34) + 'project'.padEnd(18) + 'active        ' + 'working'.padStart(8) + 'waiting'.padStart(9) + 'cost'.padStart(9));
  for (const r of rows) {
    const span = r.events ? hm(r.firstAt) + '-' + hm(r.lastAt) : '(no hooks)';
    console.log(
      titleOf({ title: r.title, cwd: r.cwd, id: r.id }).slice(0, 32).padEnd(34) + (r.cwd ? basename(r.cwd) : '').slice(0, 16).padEnd(18) + span.padEnd(14) +
        (r.events ? dur(r.workingMs) : '-').padStart(8) + (r.events ? dur(r.waitingMs) : '-').padStart(9) + usd(r.costUsd).padStart(9),
    );
  }
  return 0;
}
