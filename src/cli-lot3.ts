// Lot 3 subcommands: project info, quick actions, history (search, restore), pin/archive, sb new, background helpers.
// cli.ts delegates here for every name in LOT3_COMMANDS.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { loadConfig, type Config } from './config.ts';
import { resolveRef } from './focus.ts';
import { liveSessions } from './gather.ts';
import { pickFromList } from './history/listpicker.ts';
import { eventTimes, lastWorkday, reopenArgv, restrictToUnfinished, unfinishedSessions, type ResumeEntry } from './history/resume.ts';
import { transcriptUsesCodeMode } from './history/codemode.ts';
import { readHandoff } from './dash/resume-read.ts';
import { markRestored, parseSelection, parseSince, readEventLines, readRestored, restoreCandidates, foldEvents, titleFromTail, transcriptFor, type EventSummary, type RestoreCandidate } from './history/restore.ts';
import { searchTranscripts, type SearchHit } from './history/search.ts';
import { runNew } from './newfeature.ts';
import { readPrefs, setArchived, setPinned } from './prefs.ts';
import { pickAction, runAction } from './project/actions.ts';
import { forgeFromRemote, refreshForge, type ForgeKind } from './project/forge.ts';
import { originUrl } from './project/git.ts';
import { getProjectInfo } from './project/index.ts';
import type { ProjectInfo } from './project/types.ts';
import { formatAge } from './render.ts';
import type { Session } from './state/model.ts';
import type { TerminalAdapter } from './terminal/adapter.ts';
import { claudeBin, openTerminalTab } from './terminal/open-tab.ts';
import { runSummarize } from './summary.ts';
import { renameSession, runAutoName, suggestForSession } from './rename-run.ts';
import { cmdPhase } from './phase-cli.ts';
import { mergedIsCurrent } from './phase.ts';
import { notifyMerged } from './phase-notify.ts';
import { readForgeCache } from './project/forge.ts';
export const LOT3_COMMANDS = new Set(['info', 'open', 'search', 'restore', 'pin', 'unpin', 'archive', 'unarchive', 'new', 'summarize', 'autoname', 'forge-refresh', 'phase', 'rename']);

export const LOT3_HELP = `  sb info <n> [--wait]        repo, branch, dev stack, MR/PR, handoff, collisions, actions of session n
  sb open <n> [action]        quick action: editor, mr, copy, scratchpad, reveal (no action: list them)
  sb search <text> [--since 7d] [--limit n] [--list]
                              search every transcript; in a terminal, Enter resumes the session in a new window
  sb restore [--since last-workday|yesterday|<date>|<n>d] [--yes] [--all] [--dry-run]   unfinished sessions only (the dashboard's TO RESUME rule); --all lists every ended one
                              reopen sessions that were live and are not now (asks first; default: since the start of
                              the last day before today with activity, 14 days back at most)
  sb pin|unpin|archive|unarchive <n|id>
  sb phase <n|id> <emoji|exploring|building|harden|accept|shipping|red|conflicts|merged|parked|auto>
                              force the lifecycle phase by hand, until the next detected transition
  sb rename <n|id> <name…> | --suggest
                              rename a session (Claude Code picks the name up at its next prompt); --suggest asks Haiku for a
                              name from the session's first prompts and prints it, nothing is changed
  sb new <feature> [--project <path>] [--dry-run] [--no-open]
                              project's worktree command, then a window running claude -n <feature>
`;

function flagValue(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

/** Positional arguments: everything that is not a flag or a flag's value. */
export function positionals(args: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { if (valueFlags.includes(args[i])) i++; continue; }
    out.push(args[i]);
  }
  return out;
}

async function liveList(adapter: TerminalAdapter, cfg: Config): Promise<Session[]> {
  return (await liveSessions(adapter, cfg)).filter((s) => s.state !== 'ended');
}

const ago = (ms: number) => formatAge(ms) + ' ago';

export function formatInfo(s: Pick<Session, 'title' | 'state' | 'cwd'>, p: ProjectInfo | null, now: number = Date.now()): string {
  const L: string[] = [s.title + '  (' + s.state + ')  ' + s.cwd];
  if (!p) return L.join('\n') + '\nnot inside a git repository';
  L.push('repo      ' + p.repoRoot + '   branch ' + (p.branch ?? '?') + '   ' + (p.worktree ? 'worktree ' + p.worktree : 'main checkout'));
  if (p.devStack) {
    const ports = Object.entries(p.devStack.ports).map(([k, v]) => k + ' :' + v).join(' · ');
    L.push('dev stack ' + ports + '   ' + (p.devStack.running ? 'running, started by ' + p.devStack.startedBy.replace('-', ' ') : 'not running'));
  }
  if (p.review) {
    const r = p.review;
    L.push('review    ' + (r.kind === 'mr' ? '!' : '#') + r.number + '  pipeline ' + r.pipeline + ' · review ' + r.review + (r.conflicts ? ' · CONFLICTS' : '') + '   ' + r.url + (p.reviewFetchedAt ? '   (fetched ' + ago(now - p.reviewFetchedAt) + (p.reviewStatus === 'stale' ? ', refreshing' : '') + ')' : ''));
  } else {
    const why: Record<string, string> = {
      pending: 'loading in the background; ask again in a few seconds',
      none: 'no open merge/pull request for this branch',
      'auth-error': 'unavailable: glab/gh refused our credentials (run glab auth login / gh auth login yourself)',
      error: 'unavailable: the last glab/gh call failed',
      disabled: 'no forge configured for this remote',
    };
    L.push('review    ' + (why[p.reviewStatus ?? 'disabled'] ?? 'none'));
  }
  if (p.handoff) L.push('handoff   ' + p.handoff.path + '  ' + ago(p.handoff.ageMs) + (p.handoff.stale ? '  STALE' : '') + (p.handoff.nextStep ? '\n          next: ' + p.handoff.nextStep : '\n          (no "## Next step" section)'));
  else L.push('handoff   none');
  if (p.collision) L.push('COLLISION ' + p.collision.otherSessionIds.length + ' other live session(s) on this tree: ' + p.collision.otherSessionIds.map((i) => i.slice(0, 8)).join(', ') + (p.collision.sharedFiles.length ? '\n          shared files: ' + p.collision.sharedFiles.slice(0, 8).join(', ') + (p.collision.sharedFiles.length > 8 ? ' …' : '') : ''));
  if (p.actions?.length) L.push('actions   ' + p.actions.map((a) => a.key + ' (' + a.label + ')').join(' · '));
  return L.join('\n');
}

async function cmdInfoOrOpen(cmd: 'info' | 'open', args: string[], adapter: TerminalAdapter, cfg: Config): Promise<number> {
  const [ref, actionRef] = positionals(args, []);
  if (!ref) { console.error('usage: sb ' + cmd + ' <n|id>' + (cmd === 'open' ? ' [action]' : ' [--wait]')); return 2; }
  const sessions = await liveList(adapter, cfg);
  const s = resolveRef(ref, sessions);
  if (!s) { console.error('no session matches "' + ref + '": run sb list'); return 1; }
  if (s.cloud) {
    if (cmd === 'open') { console.error('no local actions for a cloud session: sb ' + s.number + ' opens it on claude.ai'); return 1; }
    console.log(args.includes('--json') ? JSON.stringify(s.cloud, null, 2) : [s.title + '  (' + s.state + ')', 'cloud     ' + s.cloud.url, 'repo      ' + (s.cloud.repo ?? '?') + '   branch ' + (s.cloud.branch ?? '?')].join('\n'));
    return 0;
  }
  let p = await getProjectInfo(s, sessions, { cfg });
  if (cmd === 'info' && args.includes('--wait') && p && p.reviewStatus === 'pending' && p.repoRoot && p.branch) {
    const kind = await resolveKind(cfg, p.repoRoot);
    if (kind) {
      await refreshForge(p.repoRoot, p.branch, kind);
      p = await getProjectInfo(s, sessions, { cfg });
    }
  }
  if (cmd === 'info') {
    console.log(args.includes('--json') ? JSON.stringify(p, null, 2) : formatInfo(s, p));
    return 0;
  }
  if (!p?.actions?.length) { console.error('no actions available for ' + s.title); return 1; }
  if (!actionRef) {
    for (const a of p.actions) console.log(a.key.padEnd(11) + a.label + '   ' + a.command.join(' '));
    return 0;
  }
  const a = pickAction(p.actions, actionRef);
  if (!a) { console.error('no action "' + actionRef + '" (have: ' + p.actions.map((x) => x.key).join(', ') + ')'); return 1; }
  const r = await runAction(a);
  console.log(r.ok ? 'ok: ' + a.label : 'failed: ' + r.detail);
  return r.ok ? 0 : 1;
}

async function resolveKind(cfg: Config, root: string): Promise<ForgeKind | null> {
  for (const [k, v] of Object.entries(cfg.projects ?? {})) if (k === root && (v.forge === 'gitlab' || v.forge === 'github')) return v.forge;
  return forgeFromRemote(await originUrl(root));
}

function dateOf(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

export function formatHit(h: SearchHit, i: number, width = 150): string {
  const name = (h.name ?? h.project).replace(/\s+/g, ' ');
  const head = String(i + 1).padStart(2) + '  ' + dateOf(h.at) + '  ' + name.slice(0, 34).padEnd(34) + '  ' + h.project.slice(0, 22).padEnd(22) + '  ' + (h.count > 1 ? '×' + h.count : ' ').padEnd(4) + ' ';
  return (head + h.snippet).slice(0, width);
}

async function cmdSearch(args: string[]): Promise<number> {
  const query = positionals(args, ['--since', '--limit']).join(' ').trim();
  if (!query) { console.error('usage: sb search <text> [--since 7d] [--limit n] [--list]'); return 2; }
  const since = flagValue(args, '--since');
  const sinceMs = since ? parseSince(since) : null;
  if (since && sinceMs === null) { console.error('cannot read --since "' + since + '" (yesterday, today, 6h, 7d or a date)'); return 2; }
  const limit = Number(flagValue(args, '--limit') ?? 30) || 30;
  const t0 = Date.now();
  const { hits, files } = await searchTranscripts(query, { sinceMs: sinceMs ?? undefined, limit });
  if (hits.length === 0) { console.log('no match for "' + query + '" in ' + files + ' transcripts'); return 1; }
  const rows = hits.map((h, i) => formatHit(h, i, Math.max(100, (process.stdout.columns ?? 150) - 2)));
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !args.includes('--list');
  if (!interactive) {
    console.log(rows.join('\n'));
    console.error(hits.length + ' sessions, ' + files + ' transcripts, ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
    return 0;
  }
  const idx = await pickFromList('search "' + query + '"  ' + hits.length + ' sessions', rows, '↑↓ move · enter resume in a new window · 1-9 jump · esc quit');
  if (idx === null) return 0;
  return resumeHit(hits[idx]);
}

async function resumeHit(h: SearchHit): Promise<number> {
  if (!h.cwd || !existsSync(h.cwd)) { console.error('the session ran in ' + (h.cwd ?? 'an unknown folder') + ', which no longer exists; run: claude --resume ' + h.sessionId); return 1; }
  const r = await openTerminalTab(h.cwd, reopenArgv(claudeBin(), h.sessionId, transcriptUsesCodeMode(transcriptFor(h.sessionId, h.cwd))));
  console.log(r.ok ? 'resuming ' + (h.name ?? h.sessionId) + ' in ' + h.cwd : 'could not open Terminal: ' + r.detail);
  return r.ok ? 0 : 1;
}

function formatCandidate(c: RestoreCandidate, i: number, now: number): string {
  return String(i + 1).padStart(2) + '  ' + c.title.slice(0, 40).padEnd(40) + '  ' + ago(now - c.lastAt).padStart(9) + '  ' + (c.exited ? 'exited     ' : 'interrupted') + '  ' + c.cwd;
}

/** The TO RESUME rule over sb restore's window: the dashboard's collector supplies the owned MRs (link ledger + fleet cache; no network). */
async function unfinishedEntries(adapter: TerminalAdapter, cfg: Config, events: EventSummary[], sinceMs: number, liveIds: Set<string>, now: number): Promise<ResumeEntry[] | null> {
  try {
    const { Collector } = await import('./dash/run.ts');
    const col = new Collector();
    await col.refresh(adapter, { tint: false, sweep: false, writeList: false });
    const prefs = readPrefs();
    return unfinishedSessions({
      events, sinceMs, liveIds, archived: new Set(prefs.archived), dismissed: new Set(prefs.dismissed), restored: readRestored(),
      transcriptFor, dirExists: existsSync, titleFor: (_id, _cwd, p) => titleFromTail(p),
      handoff: (cwd) => readHandoff(cwd, cfg.handoff?.path ?? '.claude/HANDOFF.md'),
      mrs: col.mrsOf(now),
    });
  } catch {
    return null; // the rule cannot be computed: the unfiltered list is better than none
  }
}

async function cmdRestore(args: string[], adapter: TerminalAdapter, cfg: Config): Promise<number> {
  const since = flagValue(args, '--since') ?? 'last-workday';
  const lines = readEventLines();
  const now = Date.now();
  // last-workday: from the start of the last calendar day before today with activity (Friday, on a Monday), else today
  const wd = since === 'last-workday' ? lastWorkday(eventTimes(lines), now) : null;
  const sinceMs = wd ? wd.sinceMs : parseSince(since, now);
  if (sinceMs === null) { console.error('cannot read --since "' + since + '" (last-workday, yesterday, today, 6h, 2d or a date)'); return 2; }
  const sinceText = wd ? 'last working day (' + (wd.day === null ? 'none in 14 days: today' : new Date(wd.day).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' }).replace(',', '')) + ')' : since;
  const live = await liveList(adapter, cfg);
  const events = foldEvents(lines);
  const all = args.includes('--all');
  const allCands = restoreCandidates({
    events,
    sinceMs,
    liveIds: new Set(live.map((s) => s.id)),
    archived: new Set(readPrefs().archived),
    restored: readRestored(),
    hasTranscript: (id, cwd) => transcriptFor(id, cwd) !== null,
    dirExists: existsSync,
    titleFor: (id, cwd) => { const t = transcriptFor(id, cwd); return t ? titleFromTail(t) : null; },
  });
  // the dashboard's TO RESUME rule (handoff next step, owned MR not shipped, left needs-you / failed / stuck): finished work is not offered
  const cands = restrictToUnfinished(allCands, all || allCands.length === 0 ? null : await unfinishedEntries(adapter, cfg, events, sinceMs, new Set(live.map((s) => s.id)), now), all);
  if (cands.length === 0) {
    console.log(allCands.length === 0 ? 'nothing to restore since ' + sinceText + ': every session that was live is live now, archived or restored' : 'nothing unfinished since ' + sinceText + ' (' + allCands.length + ' ended session(s) left no handoff step, open MR or needs-you state): sb restore --all lists them');
    return 0;
  }
  const pre = cands.map((c, i) => i + 1).filter((n) => all || !cands[n - 1].exited);
  console.log(cands.map((c, i) => formatCandidate(c, i, now)).join('\n'));
  console.log('\nsince ' + sinceText + ' · interrupted = no SessionEnd was seen (machine restarted, window closed); exited = ended normally.');
  if (args.includes('--dry-run')) return 0;
  let chosen: number[];
  if (args.includes('--yes')) chosen = pre;
  else if (!process.stdin.isTTY) { console.error('not a terminal: add --yes to reopen the ' + pre.length + ' interrupted session(s)'); return 1; }
  else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Reopen ' + pre.length + ' interrupted session(s)? [y] yes · [a] all · numbers e.g. 1,3 · [n] no: ')).trim().toLowerCase();
    rl.close();
    if (answer === '' || answer === 'y' || answer === 'yes') chosen = pre;
    else if (answer === 'a' || answer === 'all') chosen = cands.map((_, i) => i + 1);
    else if (answer === 'n' || answer === 'no') chosen = [];
    else {
      const sel = parseSelection(answer, cands.length);
      if (!sel) { console.error('not a valid selection; nothing reopened'); return 2; }
      chosen = sel;
    }
  }
  if (chosen.length === 0) { console.log('nothing reopened'); return 0; }
  const done: string[] = [];
  for (const n of chosen) {
    const c = cands[n - 1];
    const r = await openTerminalTab(c.cwd, reopenArgv(claudeBin(), c.id, transcriptUsesCodeMode(transcriptFor(c.id, c.cwd))));
    console.log((r.ok ? 'reopened ' : 'failed   ') + c.title + (r.ok ? '' : ': ' + r.detail));
    if (r.ok) done.push(c.id);
    await new Promise((res) => setTimeout(res, 700));
  }
  markRestored(done, Date.now());
  return done.length === chosen.length ? 0 : 1;
}

/** A live number/id, else a full session id typed from a restore or search listing. */
function resolveAnyId(ref: string, live: Session[]): string | null {
  const s = resolveRef(ref, live);
  if (s) return s.id;
  const known = new Set([...foldEvents(readEventLines()).map((e) => e.id), ...readPrefs().pinned, ...readPrefs().archived]);
  const pref = [...known].filter((id) => id.startsWith(ref));
  if (known.has(ref)) return ref;
  return /^[0-9a-f-]{8,}$/.test(ref) && pref.length === 1 ? pref[0] : null;
}

async function cmdMark(cmd: string, args: string[], adapter: TerminalAdapter, cfg: Config): Promise<number> {
  const ref = args[0];
  if (!ref) { console.error('usage: sb ' + cmd + ' <n|id>'); return 2; }
  const id = resolveAnyId(ref, await liveList(adapter, cfg));
  if (!id) { console.error('no session matches "' + ref + '"'); return 1; }
  if (cmd === 'pin' || cmd === 'unpin') setPinned(id, cmd === 'pin');
  else setArchived(id, cmd === 'archive');
  const past: Record<string, string> = { pin: 'pinned', unpin: 'unpinned', archive: 'archived', unarchive: 'unarchived' };
  console.log(past[cmd] + ' ' + id.slice(0, 8));
  return 0;
}

export async function runLot3(cmd: string, args: string[], adapter: TerminalAdapter): Promise<number> {
  const cfg = loadConfig();
  switch (cmd) {
    case 'info':
    case 'open':
      return cmdInfoOrOpen(cmd, args, adapter, cfg);
    case 'search':
      return cmdSearch(args);
    case 'restore':
      return cmdRestore(args, adapter, cfg);
    case 'pin':
    case 'unpin':
    case 'archive':
    case 'unarchive':
      return cmdMark(cmd, args, adapter, cfg);
    case 'new': {
      const feature = positionals(args, ['--project']).join(' ').trim();
      if (!feature) { console.error('usage: sb new <feature> [--project <path>] [--dry-run] [--no-open]'); return 2; }
      return runNew(feature, cfg, { project: flagValue(args, '--project'), dryRun: args.includes('--dry-run'), noOpen: args.includes('--no-open') });
    }
    case 'summarize': {
      const r = await runSummarize(args[0] ?? '');
      if (process.stdout.isTTY) console.log(r.ok ? r.detail : 'no summary: ' + r.detail);
      return r.ok ? 0 : 1;
    }
    case 'autoname': {
      // internal: the detached job the first prompt of a session starts when autoName is "haiku"
      const r = await runAutoName(args[0] ?? '', { adapter });
      if (process.stdout.isTTY) console.log(r.ok ? 'named: ' + r.detail : 'no name: ' + r.detail);
      return r.ok ? 0 : 1;
    }
    case 'forge-refresh': {
      const [root, branch, kind] = args;
      if (!root || !branch || (kind !== 'gitlab' && kind !== 'github')) return 2;
      const before = readForgeCache(root, branch);
      const entry = await refreshForge(root, branch, kind);
      // a merge that is not this checkout's work any more (HEAD moved on, dirty tree) suggests no archive
      if (entry.merged && !before?.merged && mergedIsCurrent(entry.merged, entry.local ?? null, undefined)) await notifyMerged(root, branch, { adapter, cfg }).catch(() => []);
      return 0;
    }
    case 'rename': {
      const [ref, ...rest] = positionals(args, []);
      const name = rest.join(' ').trim();
      if (!ref || (!args.includes('--suggest') && !name)) { console.error('usage: sb rename <n|id> <name…>  |  sb rename <n|id> --suggest'); return 2; }
      const sessions = () => liveList(adapter, cfg);
      if (args.includes('--suggest')) {
        const r = await suggestForSession(ref, { sessions });
        (r.code === 0 ? console.log : console.error)(r.code === 0 ? r.name : r.message);
        return r.code;
      }
      const r = await renameSession(ref, name, { adapter, sessions });
      (r.code === 0 ? console.log : console.error)(r.message);
      return r.code;
    }
    case 'phase': {
      return cmdPhase(args, { adapter, cfg, sessions: () => liveList(adapter, cfg) });
    }
    default:
      return 2;
  }
}

