import { readCloud } from './cloud/feed.ts';
import { DEFAULT_GITLAB, loadConfig, updateConfig } from './config.ts';
import { focusSession, resolveRef } from './focus.ts';
import { takeSnapshot } from './gather.ts';
import { notifyTest, runDoctor } from './install/doctor.ts';
import { runInstall, runUninstall } from './install/commands.ts';
import { runSetup } from './install/setup.ts';
import { selfUpdate } from './install/app.ts';
import { blockedWarning } from './notify/health.ts';
import { chooseBackend, runAlertAct } from './notify/backend.ts';
import { runNotify } from './notify/run.ts';
import { ensureWatcher, sweepSeen, watchLoop } from './notify/watch.ts';
import { GitlabPoller, gitlabEnabled } from './gitlab/poller.ts';
import { gitlabProjects } from './gitlab/projects.ts';
import { ciEntries } from './gitlab/rows.ts';
import { defaultSettingsPath, sbScriptPath } from './paths.ts';
import { reconcile, nextTarget } from './reconcile.ts';
import { runPicker } from './picker.ts';
import { shippingTick } from './dash/shipping-watch.ts';
import { updateTick } from './update/cycle.ts';
import { CAFFEINATE_HELP, runCaffeinate } from './caffeinate/cli.ts';
import { makeAutoTick } from './caffeinate/auto.ts';
import { TIDY_HELP, runTidy } from './tidy/cli.ts';
import { SERVICES_HELP, runServices } from './services/cli.ts';
import { TEARDOWN_HELP, runTeardownCli } from './teardown/cli.ts';
import { STATUS_HELP, slackMain, statusMain } from './slack/cli.ts';
import { syncQuiet } from './slack/actions.ts';
import { readCodeStamp } from './update/state.ts';
import { formatList, formatRow } from './render.ts';
import type { Session } from './state/model.ts';
import { readRecent, readRuntime, writeLastList, writeRuntime } from './state/runtime.ts';
import { TerminalApp } from './terminal/terminal-app.ts';
import { LOT3_COMMANDS, LOT3_HELP, runLot3 } from './cli-lot3.ts';
import { LOT2_COMMANDS, LOT2_HELP, runLot2 } from './cli-lot2.ts';

const HELP = `switchboard: juggle several Claude Code sessions (Terminal.app)

  sb list|ls [--json] [--all] sessions, needs-you first (with the merge request's CI line when the GitLab watcher knows it)
  sb pick                     interactive picker (arrows, 1-9, type to filter, enter)
  sb next                     jump to the oldest session that needs you, then unseen done
  sb <n>                      jump to row n of the list you last saw
  sb recent [n]               sessions you focused recently, newest first (n jumps)
  sb focus <id|n>             focus a session's tab (what a notification click runs)
  sb quiet on|off|toggle      only needs-you alerts while on (with slack.enabled it also snoozes your Slack notifications, slack.dnd)
  sb watch [--idle-exit]      clear alerts when their tab comes to the front
  sb install [--settings P] [--statusline P] [--keep-claude-title] [--sync-all] [--no-launcher] [--dry-run] [--yes]   ends with the setup checklist
  sb setup [--settings P] [--statusline P] [--yes]   the first-run checklist any time: what is done, the exact action for what is not
  sb self-update [--tests] [--force] [--dry-run]   copy this checkout to the installed copy (no tests unless --tests or update.runTests; a red suite refuses, --force overrides)
  sb update [--check] [--yes]   look for new commits on the checkout's origin/main (a git fetch); plain: lists them, asks y/N, then pull --ff-only, tests, copy to the installed copy; --check only reports; --yes does not ask. update.mode in config: off | notify (default: header ⬆ + inbox) | auto
${CAFFEINATE_HELP}
${TIDY_HELP}
${SERVICES_HELP}
${TEARDOWN_HELP}
${STATUS_HELP}
  sb uninstall [--settings P] [--statusline P] [--purge [--yes]] [--dry-run]
  sb notifier install [--dry-run]   build "Switchboard Notifier.app" (terminal-notifier with the Switchboard icon and name); --dry-run prints the steps
  sb doctor [--settings P] [--notify-test]
  sb channel                  the switchboard channel (an MCP server Claude Code starts; see README "Answer from the dashboard")
  sb channel install [--apply]   print (--apply: register) the MCP entry and the fish function that loads it
  sb channel off|on|status       stop / resume loading the channel in new claude sessions (config channel.enabled; one call: SWITCHBOARD_CHANNEL=0 claude)
${LOT2_HELP}${LOT3_HELP}`;

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

function visibleSessions(all: Session[], includeEnded: boolean): Session[] {
  return includeEnded ? all : all.filter((s) => s.state !== 'ended');
}

async function sessionsNow(adapter: TerminalApp, includeEnded = false): Promise<Session[]> {
  const cfg = loadConfig();
  const snap = await takeSnapshot(adapter, { pruneEndedAfterMs: 24 * 3600_000 });
  const sessions = reconcile(snap, cfg);
  // "cleared when seen": every listing also clears what the user is already looking at
  await sweepSeen({ adapter, backend: chooseBackend(cfg.notifications.backend, cfg.notifications.icons !== false), tabs: snap.tabs }).catch(() => []);
  return visibleSessions(sessions, includeEnded);
}

async function jump(s: Session | null, adapter: TerminalApp, what: string): Promise<number> {
  if (!s) {
    console.error(what);
    return 1;
  }
  const ok = await focusSession(s, { adapter, backend: chooseBackend(loadConfig().notifications.backend, loadConfig().notifications.icons !== false) });
  if (!ok) {
    console.error(s.cloud ? 'could not open ' + s.cloud.url : s.tty ? 'could not find the Terminal tab for ' + s.title + ' (' + s.tty + ')' : s.title + ' has no terminal tab on this machine');
    return 1;
  }
  console.log((s.cloud ? 'opened ' : 'focused ') + s.number + ' ' + s.title);
  return 0;
}

export async function main(cmd: string | undefined, args: string[]): Promise<number> {
  const adapter = new TerminalApp();
  // A subcommand's --help must never run it: "sb install --help" once wrote the real settings.json.
  if (cmd !== 'hook' && (args.includes('--help') || args.includes('-h'))) {
    console.log(HELP);
    return 0;
  }
  switch (cmd) {
    case undefined:
      if (process.stdin.isTTY && process.stdout.isTTY) return runLot2('dash', args, adapter);
      console.log(HELP);
      return 0;

    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;

    case 'ls':
    case 'list': {
      const sessions = await sessionsNow(adapter, args.includes('--all'));
      writeLastList(sessions.filter((s) => s.state !== 'ended').map((s) => s.id), Date.now());
      const ci = ciEntries(sessions, loadConfig(), Date.now());
      console.log(args.includes('--json') ? JSON.stringify(sessions, null, 2) : formatList(sessions, (id) => ci.get(id)?.view.line ?? null));
      const blocked = args.includes('--json') ? null : blockedWarning();
      if (blocked) console.log(blocked);
      const cloud = args.includes('--json') ? null : readCloud(loadConfig(), Date.now()).notice;
      if (cloud) console.log(cloud);
      return 0;
    }

    case 'pick': {
      const sessions = await sessionsNow(adapter);
      writeLastList(sessions.map((s) => s.id), Date.now());
      if (!process.stdin.isTTY) {
        console.error('sb pick needs an interactive terminal; showing the list instead\n');
        console.log(formatList(sessions));
        return 1;
      }
      const choice = sessions.length ? await runPicker(sessions) : null;
      return choice ? jump(choice, adapter, '') : 0;
    }

    case 'next': {
      const sessions = await sessionsNow(adapter);
      const t = nextTarget(sessions);
      if (!t) {
        console.log('nothing is waiting for you');
        const cloud = readCloud(loadConfig(), Date.now()).notice;
        if (cloud) console.log(cloud);
        return 0;
      }
      return jump(t, adapter, '');
    }

    case 'focus': {
      if (!args[0]) { console.error('usage: sb focus <session id|n>'); return 2; }
      const sessions = await sessionsNow(adapter);
      return jump(resolveRef(args[0], sessions), adapter, 'no session matches "' + args[0] + '"');
    }

    case 'recent': {
      const recent = readRecent();
      const sessions = await sessionsNow(adapter);
      const rows = recent.map((r) => ({ r, s: sessions.find((x) => x.id === r.id) ?? null }));
      if (args[0] && /^\d+$/.test(args[0])) {
        const hit = rows[Number(args[0]) - 1];
        return jump(hit?.s ?? null, adapter, 'no recent session at ' + args[0]);
      }
      if (rows.length === 0) console.log('no focus history yet: it fills as you use sb focus, sb next and sb pick');
      rows.forEach(({ r, s }, i) => console.log(s ? formatRow({ ...s, number: i + 1 }) : String(i + 1).padStart(2) + '   ' + r.title + '  (gone)'));
      return 0;
    }

    case 'quiet': {
      const rt = readRuntime();
      const mode = args[0] ?? 'status';
      if (mode === 'on') rt.quiet = true;
      else if (mode === 'off') rt.quiet = false;
      else if (mode === 'toggle') rt.quiet = !rt.quiet;
      else if (mode !== 'status') { console.error('usage: sb quiet on|off|toggle'); return 2; }
      writeRuntime(rt);
      console.log('quiet mode ' + (rt.quiet ? 'on (only needs-you alerts)' : 'off'));
      if (mode !== 'status') {
        const slack = await syncQuiet(loadConfig(), rt.quiet);
        if (slack) console.log(slack);
      }
      return 0;
    }

    case 'status': return statusMain(args);
    case 'slack': return slackMain(args);

    case 'notify': {
      const cfg = loadConfig();
      await runNotify(args[0] ?? '', args[1] ? Number(args[1]) : null, { adapter, cfg, ensureWatcher });
      return 0;
    }

    case 'watch': {
      const cfg = loadConfig();
      const gl = cfg.gitlab ?? DEFAULT_GITLAB;
      const gitlab = gitlabEnabled(gl) ? new GitlabPoller(gl, {}, Date.now, { projects: () => gitlabProjects(loadConfig()) }) : null;
      await watchLoop({ adapter, backend: chooseBackend(cfg.notifications.backend, cfg.notifications.icons !== false), gitlab, shipping: () => { shippingTick(loadConfig()); }, update: (startup) => updateTick(loadConfig(), Date.now(), { startup: !!startup }), keepAwake: ((tick) => (now: number) => tick(loadConfig(), now))(makeAutoTick()), codeStamp: readCodeStamp }, { idleExit: args.includes('--idle-exit') });
      return 0;
    }

    case 'install':
      return runInstall(args);

    case 'setup':
      return runSetup(args);

    case 'uninstall':
      return runUninstall(args);

    case 'self-update':
      return selfUpdate(updateConfig(loadConfig()).runTests ? ['--tests', ...args] : args, (s) => console.log(s), (s) => console.error(s));

    case 'caffeinate':
      return runCaffeinate(args);

    case 'tidy':
      return runTidy(args, adapter);

    case 'services':
      return runServices(args);

    case 'teardown':
      return runTeardownCli(args, adapter, loadConfig());

    case 'update': {
      const { runUpdate } = await import('./update/cli.ts');
      return runUpdate(args);
    }

    case 'channel': {
      if (args[0] === 'flag') {
        const { runChannelFlag } = await import('./channel/install.ts');
        return runChannelFlag(args.slice(1), (s) => console.log(s), loadConfig().channel?.enabled !== false);
      }
      if (args[0] === 'on' || args[0] === 'off' || args[0] === 'status') {
        const { runChannelSwitch } = await import('./channel/install.ts');
        return runChannelSwitch(args[0], (s) => console.log(s), (s) => console.error(s));
      }
      if (args[0] !== 'install') { console.error('usage: sb channel (started by Claude Code) | sb channel install [--apply] | sb channel on|off|status'); return 2; }
      const { runChannelInstall } = await import('./channel/install.ts');
      return runChannelInstall(args.slice(1), (s) => console.log(s), (s) => console.error(s));
    }

    case 'notifier': {
      const { runNotifier } = await import('./notify/notifier-app.ts');
      return runNotifier(args);
    }

    case 'alert-act':
      // started detached by the alerter backend: waits on the banner, then focuses or opens what the button asked
      return runAlertAct(args[0] ?? '');

    case 'doctor': {
      const checks = await runDoctor(flag(args, '--settings') ?? defaultSettingsPath());
      if (args.includes('--notify-test')) checks.push(notifyTest());
      for (const c of checks) console.log((c.level === 'ok' ? '✅ ' : c.level === 'warn' ? '⚠️  ' : '❌ ') + c.name.padEnd(28) + c.detail);
      return checks.some((c) => c.level === 'fail') ? 1 : 0;
    }

    default: {
      if (LOT3_COMMANDS.has(cmd)) return runLot3(cmd, args, adapter);
      if (LOT2_COMMANDS.has(cmd)) return runLot2(cmd, args, adapter);
      if (/^\d+$/.test(cmd)) {
        const sessions = await sessionsNow(adapter);
        return jump(resolveRef(cmd, sessions), adapter, 'no session number ' + cmd + ': run sb list');
      }
      console.error('unknown command "' + cmd + '"\n\n' + HELP);
      return 2;
    }
  }
}

