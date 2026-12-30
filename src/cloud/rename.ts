/**
 * A cloud session's name carries the phase its merge request says, like a local one's: no hook of ours runs there, so the
 * dashboard renames it through the CLI. Without an MR nothing of what it does reaches sb, and the name is left alone.
 */
import { join } from 'node:path';
import { cloudConfig, DEFAULT_PHASES, type Config, type PhaseId } from '../config.ts';
import type { RowLink } from '../gitlab/links.ts';
import type { Mr } from '../gitlab/types.ts';
import { leadingEmoji, rewriteName } from '../phase.ts';
import { stateDir } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { askCli, readCloud } from './feed.ts';

/** What the merge request says of the phase, or null when it says nothing. */
export function mrPhase(link: RowLink | null, conflicts: boolean, emoji: Record<PhaseId, string>): string | null {
  if (link && !link.open && link.urgency === 'merged') return emoji.merged;
  if (link?.open) return conflicts ? emoji.conflicts : link.urgency === 'red' ? emoji['pipeline-red'] : emoji.shipping;
  return null;
}

/** A rename that was refused is asked again after this long, not at every tick of the dashboard. */
const RETRY_MS = 5 * 60_000;
/** The list cuts a title here: one this long may be cut, and writing it back would lose its end. */
const TITLE_CUT = 200;

/** What was last written, per session: a name the user changes afterwards stays until the phase moves again. */
interface Named { emoji?: string; failedAt?: number; error?: string }

export type Send = (id: string, title: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

const sendRename: Send = async (id, title) => {
  const r = await askCli({ subtype: 'update_cloud_session', session_id: id, action: 'rename', title });
  if (!r.ok) return r;
  const a = r.response as { status?: unknown; reason?: unknown } | null;
  return a?.status === 'ok' ? { ok: true } : { ok: false, reason: [a?.status, a?.reason].filter((x) => typeof x === 'string').join(': ') || 'unreadable answer' };
};

const bare = (e: string): string => e.replace(/\u{FE0F}/gu, '');

export const namesFile = (): string => join(stateDir(), 'cloud-names.json');

let running = false;

/** One pass over the listed sessions, one at a time. links: each session's merge requests, most urgent first. */
export async function renameCloud(cfg: Config, links: ReadonlyMap<string, RowLink[]>, fleet: readonly Mr[], deps: { send?: Send; now?: number } = {}): Promise<void> {
  const c = cloudConfig(cfg);
  if (running || !c.enabled || !c.rename) return;
  running = true;
  try {
    const now = deps.now ?? Date.now();
    const emoji = { ...DEFAULT_PHASES.emoji, ...cfg.phases?.emoji };
    const known = Object.values(emoji);
    const named = readJson<Record<string, Named>>(namesFile()) ?? {};
    for (const s of readCloud(cfg, now).sessions) {
      const own = links.get(s.id) ?? [];
      const link = own.find((l) => l.open) ?? own.find((l) => l.urgency === 'merged') ?? null;
      const want = mrPhase(link, !!fleet.find((m) => m.webUrl === link?.url)?.conflicts, emoji);
      const was = named[s.id];
      if (!want || was?.emoji === want || !s.title || s.title.length >= TITLE_CUT) continue;
      if (was?.failedAt !== undefined && now - was.failedAt < RETRY_MS) continue;
      const has = leadingEmoji(s.title, known)?.emoji;
      const r = has && bare(has) === bare(want) ? { ok: true as const } : await (deps.send ?? sendRename)(s.id, rewriteName(s.title, want, known));
      named[s.id] = r.ok ? { emoji: want } : { ...was, failedAt: now, error: r.reason };
      writeJsonAtomic(namesFile(), named, 0o600);
    }
  } finally {
    running = false;
  }
}
