// Lot 2 subcommands: dashboard, cost, report, menu bar, tab tint. cli.ts delegates here for every name in LOT2_COMMANDS.
import { loadConfig } from './config.ts';
import { runCost, runReport } from './cost/cli.ts';
import { renderOnce, runDashboard } from './dash/run.ts';
import { runRecap } from './dash/recap-cli.ts';
import { periodArg, runInsights } from './insights/cli.ts';
import { isView, type InsightsView } from './insights/types.ts';
import { dashSettings } from './dash/settings.ts';
import { installMenubar, runMenubar, uninstallMenubar } from './menubar.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';
import { readTints, restoreAllTints } from './terminal/tint.ts';
import { tintPass } from './terminal/tint-pass.ts';

export const LOT2_COMMANDS = new Set(['dash', 'cost', 'report', 'recap', 'insights', 'menubar', 'tint']);

export const LOT2_HELP = `  sb | sb dash [--once [--cols N] [--rows N] [--peek] [--group state|project] [--tab board|agents|gitlab|day|insights [--view heatmap|leadtime|ci|cost|swimlane|releases|burn] [--days 7|14|30]] [--select !IID|master:GROUP/PROJECT|train:GROUP/PROJECT[#IID] [--job NAME [--log]]] [--settings [--update] [--caffeinate] [--color [off]]]
                              live dashboard (Board | Agents | GitLab | Day | Insights tabs, T the Day tab, I the Insights tab): ↑↓ move, → detail, enter go there, space next attention, tab switch, / filter, ? actions & keys, , settings, q quit
                              (--once --select / --job / --log: an MR of the GitLab tab, or a pinned project's default-branch line "master:group/project" with its release pipeline as stage columns, or its merge train "train:group/project" ("#IID" puts the cursor on that car, whose pipeline is drawn as stage columns); a job under the cursor, its log pane read once)
  sb cost [--today|--all] [--top N] [--json]
                              estimated cost per session from the transcripts (list prices), today and all time
  sb report [--day YYYY-MM-DD] [--json]
                              the day: sessions, cost, time working and time waiting for you
  sb recap [--date YYYY-MM-DD] [--markdown]
                              end-of-day recap from the caches (no GitLab call): shipped, opened, sessions, reviews, to resume, cost; --markdown for a stand-up
  sb insights [--view heatmap|leadtime|ci|cost|swimlane|releases|burn] [--days 7|14|30] [--cols N] [--mode working|waiting] [--sel N] [--refresh]
                              the Insights tab as text, from the caches: week heatmap, MR lead-time flow, CI health, cost & usage, session swimlanes, release calendar, token burn (--refresh: the hourly GitLab reads, read-only)
  sb menubar [install [--dir P] [--dry-run] | uninstall [--dir P]]
                              SwiftBar menu bar output; install links the plugin into SwiftBar's plugin folder (and, only when SwiftBar has none, creates and sets one)
  sb tint [status|apply [--force]|restore]
                              Terminal.app tab background per state ("dashboard": { "tabTint": true } in config.json)
`;

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

export async function runLot2(cmd: string, args: string[], adapter: TerminalAdapter): Promise<number> {
  switch (cmd) {
    case 'dash': {
      if (args.includes('--once')) {
        const group = flag(args, '--group');
        const lines = await renderOnce(adapter, {
          cols: Number(flag(args, '--cols') ?? 120) || 120,
          rows: Number(flag(args, '--rows') ?? 40) || 40,
          peek: args.includes('--peek'),
          group: group === 'project' ? 'project' : group === 'state' ? 'state' : undefined,
          tab: flag(args, '--tab') === 'gitlab' ? 'gitlab' : flag(args, '--tab') === 'board' ? 'board' : flag(args, '--tab') === 'day' ? 'day' : flag(args, '--tab') === 'insights' ? 'insights' : 'agents',
          insights: { ...(isView(flag(args, '--view')) ? { view: flag(args, '--view') as InsightsView } : {}), ...(periodArg(flag(args, '--days')) ? { days: periodArg(flag(args, '--days'))! } : {}) },
          settings: args.includes('--settings'),
          update: args.includes('--update'),
          caffeinate: args.includes('--caffeinate'),
          gl: flag(args, '--select') ? { select: flag(args, '--select')!, job: flag(args, '--job') ?? undefined, log: args.includes('--log') } : undefined,
          // "--color" alone turns colour on; "--color off" (or false / 0 / never) keeps it off
          color: args.includes('--color') && !['off', 'false', '0', 'never', 'no'].includes(flag(args, '--color') ?? ''),
        });
        console.log(lines.join('\n'));
        return 0;
      }
      return runDashboard(adapter);
    }
    case 'cost':
      return runCost(args);
    case 'report':
      return runReport(args);
    case 'recap':
      return runRecap(args, adapter);
    case 'insights':
      return runInsights(args);
    case 'menubar': {
      if (args[0] === 'install') {
        const r = await installMenubar({ dir: flag(args, '--dir'), dryRun: args.includes('--dry-run') });
        for (const l of r.lines) console.log(l);
        return r.code;
      }
      if (args[0] === 'uninstall') {
        const r = await uninstallMenubar({ dir: flag(args, '--dir') });
        console.log(r.detail);
        return 0;
      }
      return runMenubar(adapter);
    }
    case 'tint': {
      const sub = args[0] ?? 'status';
      const cfg = loadConfig();
      if (sub === 'status') {
        const tints = readTints();
        console.log('tab tint is ' + (dashSettings(cfg).tabTint ? 'on' : 'off (set "dashboard": { "tabTint": true } in config.json)') + '; ' + Object.keys(tints).length + ' tab(s) tinted by us');
        for (const [tty, e] of Object.entries(tints)) console.log('  ' + tty + ' ' + e.applied);
        return 0;
      }
      if (sub === 'apply') {
        const ops = await tintPass(adapter, cfg, { force: args.includes('--force') });
        console.log(ops.length ? ops.map((o) => o.kind + ' ' + o.tty + ('key' in o ? ' ' + o.key : '')).join('\n') : 'nothing to change');
        return 0;
      }
      if (sub === 'restore') {
        const tabs = await adapter.listTabs();
        console.log('restored ' + (await restoreAllTints(adapter, tabs.map((t) => t.tty))) + ' tab(s)');
        return 0;
      }
      console.error('usage: sb tint [status|apply [--force]|restore]');
      return 2;
    }
  }
  return 2;
}
