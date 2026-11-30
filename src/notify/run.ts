import { loadConfig, type Config } from '../config.ts';
import { effectiveState, isUnseen } from '../state/machine.ts';
import { readRuntime, readShown, updateShown } from '../state/runtime.ts';
import { readRecord } from '../state/store.ts';
import { afterLook } from '../focus.ts';
import type { TerminalAdapter } from '../terminal/adapter.ts';
import { dashSettings } from '../dash/settings.ts';
import { tintPass } from '../terminal/tint-pass.ts';
import { frontmostOf } from '../terminal/terminal-app.ts';
import { maybeSummarize } from '../summary.ts';
import { chooseBackend, type NotifyBackend } from './backend.ts';
import { decide, type Decision } from './decide.ts';
import { deliver } from './deliver.ts';
import { smartQuiet } from './smart-quiet.ts';
import { claudeTitleFor } from './titlefor.ts';
import { readGitFs } from '../project/gitfs.ts';

export interface NotifyDeps {
  adapter: TerminalAdapter;
  backend?: NotifyBackend;
  cfg?: Config;
  sleep?: (ms: number) => Promise<void>;
  sound?: (name: string | null) => void;
  say?: (text: string) => void;
  ensureWatcher?: () => void;
  /** The subtitle's branch; default reads .git under the session's cwd. */
  branchOf?: (cwd: string) => string | null;
  now?: () => number;
}

/**
 * Run after a hook changed a session's state (spawned detached, so hooks stay fast).
 * Waits a moment, re-reads the record and acts only if the state it was spawned for still holds.
 */
export async function runNotify(sessionId: string, expectedSince: number | null, deps: NotifyDeps): Promise<Decision> {
  const cfg = deps.cfg ?? loadConfig();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backend = deps.backend ?? chooseBackend(cfg.notifications.backend, cfg.notifications.icons !== false);
  const branchOf = deps.branchOf ?? ((cwd: string) => { try { return readGitFs(cwd)?.branch ?? null; } catch { return null; } });

  await sleep(cfg.notifications.settleSeconds * 1000);
  const rec = readRecord(sessionId);
  if (!rec) return { action: 'none' };
  // superseded by a newer transition: the run spawned for that one decides
  if (expectedSince !== null && rec.since !== expectedSince) return { action: 'none' };
  maybeSummarize(rec, cfg); // lot 3: no-op unless config summaries is on and the turn was long
  const eff = effectiveState(rec);
  const tabs = rec.tty ? await deps.adapter.listTabs() : [];
  const front = rec.tty ? frontmostOf(tabs) : null;
  const shownMap = readShown();
  const d = decide({
    state: eff.state,
    reason: eff.reason,
    unseen: isUnseen(rec),
    since: rec.since,
    title: claudeTitleFor(rec),
    lastMessage: rec.lastMessage,
    tabFrontmost: !!rec.tty && rec.tty === front,
    quiet: readRuntime().quiet || smartQuiet(cfg) !== null,
    cfg,
    shown: shownMap[sessionId] ?? null,
    context: { project: rec.cwd.split('/').filter(Boolean).pop() ?? null, branch: branchOf(rec.cwd), turnMs: rec.turnStartedAt ? rec.since - rec.turnStartedAt : eff.state === 'done' || eff.state === 'failed' ? rec.lastTurnMs ?? null : null },
  });

  // tab tint follows the state even when no dashboard is open (off unless "dashboard.tabTint" is set)
  if (dashSettings(cfg).tabTint) await tintPass(deps.adapter, cfg).catch(() => []);

  if (rec.tty && rec.tty === front && isUnseen(rec)) {
    // The turn ended in the tab the user is looking at: that is seeing it. No alert, but mark it seen and take our glyph
    // off the title now, or the tab keeps its ✅ (and the session stays "unseen") until the user leaves and comes back.
    await afterLook({ id: sessionId, title: claudeTitleFor(rec), tty: rec.tty, tabTitle: tabs.find((t) => t.tty === rec.tty)?.title ?? null }, { adapter: deps.adapter, backend, now: Date.now() });
    return d;
  }

  if (d.action === 'remove') {
    const e = shownMap[sessionId];
    await backend.remove(sessionId, e?.pid);
    updateShown((m) => { delete m[sessionId]; });
  } else if (d.action === 'post') {
    const prev = shownMap[sessionId];
    if (prev?.pid) await backend.remove(sessionId, prev.pid);
    const name = claudeTitleFor(rec);
    const { pid } = await deliver(
      { group: sessionId, title: d.title, message: d.message, persistent: d.persistent, ...(d.subtitle ? { subtitle: d.subtitle } : {}), kind: d.kind, sound: d.sound, speak: d.kind === 'needs-you' ? name + ' needs you' : null, burst: { id: sessionId, name } },
      { backend, cfg, now: deps.now?.() ?? Date.now(), ...(deps.sound ? { sound: deps.sound } : {}), ...(deps.say ? { say: deps.say } : {}) },
    );
    // the map was read before the awaits above: re-read it and change only this session's key
    updateShown((m) => { m[sessionId] = { kind: d.kind, since: rec.since, backend: backend.name, pid, postedAt: Date.now(), ...(d.kind === 'needs-you' ? { title: d.title, message: d.message, ...(d.subtitle ? { subtitle: d.subtitle } : {}) } : {}) }; });
    deps.ensureWatcher?.();
  }
  return d;
}
