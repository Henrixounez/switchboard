import { titleFromTail, transcriptFor } from './restore.ts';

const cache = new Map<string, string | null>();

/**
 * The name an ended session carries in its transcript (custom title, else the generated one): the live list no longer holds it. Read once
 * per session (a miss too), never throws.
 */
export function transcriptTitle(id: string, cwd: string): string | null {
  if (!cache.has(id)) {
    let t: string | null = null;
    try { const p = cwd ? transcriptFor(id, cwd) : null; t = p ? titleFromTail(p) : null; } catch { /* no transcript */ }
    cache.set(id, t);
  }
  return cache.get(id) ?? null;
}
