import { statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ProjectInfo } from './types.ts';

/** First lines of the "## Next step" section (also "Next steps"), joined; null when the section is missing or empty. Pure. */
export function extractNextStep(md: string, maxChars = 240, maxLines = 3): string | null {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => /^#{1,3}\s+next\s+steps?\b/i.test(l));
  if (start < 0) return null;
  const picked: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,3}\s/.test(lines[i])) break;
    const t = lines[i].trim();
    if (t) picked.push(t.replace(/^[-*]\s+/, ''));
    if (picked.length >= maxLines) break;
  }
  if (picked.length === 0) return null;
  const text = picked.join(' ');
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

export function handoffCandidates(dirs: string[], path: string): string[] {
  const p = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  return isAbsolute(p) ? [p] : [...new Set(dirs)].map((d) => join(d, p));
}

/** The first existing handoff file among `dirs` (session cwd first, then the worktree root). */
export function handoffInfo(dirs: string[], path: string, staleHours: number, now: number): ProjectInfo['handoff'] {
  for (const file of handoffCandidates(dirs, path)) {
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      const ageMs = Math.max(0, now - st.mtimeMs);
      return { path: file, nextStep: extractNextStep(readFileSync(file, 'utf8')), ageMs, stale: ageMs > staleHours * 3600_000 };
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}
