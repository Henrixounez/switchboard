import type { SessionState } from '../state/model.ts';
import type { DashSettings } from '../dash/settings.ts';
import type { Statusline } from './statusline.ts';

export type ContextLevel = 'ok' | 'warn' | 'red';

/** Orange at the compaction seam (default 250k tokens), red at 600k. */
export function contextLevel(tokens: number | null, s: Pick<DashSettings, 'contextWarnTokens' | 'contextRedTokens'>): ContextLevel {
  if (tokens === null) return 'ok';
  if (tokens >= s.contextRedTokens) return 'red';
  if (tokens >= s.contextWarnTokens) return 'warn';
  return 'ok';
}

export interface ColdInput {
  state: SessionState;
  now: number;
  /** Time of the last assistant response in the transcript. */
  lastAssistantAt: number | null;
  /** statusline prompt_cache, when the snapshot has one. */
  promptCache?: Statusline['prompt_cache'] | null;
  /** Cache lifetime seen in the transcript's last cache write. */
  transcriptTtl?: '5m' | '1h' | null;
  settings: Pick<DashSettings, 'coldCacheMinutes' | 'coldCacheUseTtl'>;
}

/**
 * Minutes since the last assistant turn when the prompt cache has gone cold (the next prompt re-reads the whole
 * conversation uncached), else null. A working session is never cold. The threshold is the real cache lifetime when known
 * (a 1-hour cache is not cold after 5 minutes), else settings.coldCacheMinutes.
 */
export function coldMinutes(i: ColdInput): number | null {
  if (i.state === 'working' || i.state === 'ended' || i.lastAssistantAt === null) return null;
  const idleMs = i.now - i.lastAssistantAt;
  if (idleMs < 0) return null;
  const idleMin = Math.floor(idleMs / 60_000);
  const pc = i.promptCache;
  if (i.settings.coldCacheUseTtl) {
    if (pc && typeof pc.expires_at === 'number') return i.now >= pc.expires_at * 1000 ? idleMin : null;
    if (pc && pc.warm === false && pc.caching_observed) return idleMin;
    const ttl = (pc?.ttl as string | undefined) ?? i.transcriptTtl ?? null;
    if (ttl === '1h') return idleMin >= 60 ? idleMin : null;
    if (ttl === '5m') return idleMin >= 5 ? idleMin : null;
  }
  return idleMin >= i.settings.coldCacheMinutes ? idleMin : null;
}
