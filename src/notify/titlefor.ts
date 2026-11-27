import { basename } from 'node:path';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeSessionsDir } from '../paths.ts';
import type { HookRecord } from '../state/model.ts';

/** Best display name without a terminal round trip: the hook's session title, Claude's own name for the process, else the folder. */
export function claudeTitleFor(rec: HookRecord): string {
  if (rec.pendingName?.name) return rec.pendingName.name;
  if (rec.name) return rec.name;
  if (rec.pid) {
    try {
      const j = JSON.parse(readFileSync(join(claudeSessionsDir(), rec.pid + '.json'), 'utf8'));
      if (j.sessionId === rec.sessionId && typeof j.name === 'string' && j.name) return j.name;
    } catch {
      /* fall through */
    }
  }
  return basename(rec.cwd) || 'claude';
}
