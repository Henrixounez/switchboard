import type { ProjectInfo } from './types.ts';

export interface TreeState {
  id: string;
  repoRoot: string;
  branch: string | null;
  /** Paths changed in the session's checkout (git status), relative to its root. */
  files: string[];
}

/**
 * A session collides with another when both work in the same checkout on the same branch (they share every file),
 * or when their checkouts have uncommitted changes to the same relative path. Pure.
 */
export function computeCollision(self: TreeState, others: TreeState[]): ProjectInfo['collision'] {
  const ids: string[] = [];
  const shared = new Set<string>();
  for (const o of others) {
    if (o.id === self.id) continue;
    if (o.repoRoot === self.repoRoot && o.branch === self.branch) {
      ids.push(o.id);
      for (const f of self.files) shared.add(f);
      continue;
    }
    const mine = new Set(self.files);
    const overlap = o.files.filter((f) => mine.has(f));
    if (overlap.length > 0) {
      ids.push(o.id);
      for (const f of overlap) shared.add(f);
    }
  }
  return ids.length ? { otherSessionIds: ids, sharedFiles: [...shared].sort() } : null;
}
