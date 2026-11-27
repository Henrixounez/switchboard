// Contract between the dashboard (lot 2) and project integrations (lot 3). Add optional fields only.
export interface ProjectInfo {
  repoRoot: string | null;          // git toplevel of the session cwd
  branch: string | null;
  worktree: string | null;          // linked worktree name, null for the main checkout
  devStack?: { ports: Record<string, number>; running: boolean; startedBy: 'this-session' | 'other-session' | 'unknown' } | null;
  review?: { kind: 'mr' | 'pr'; number: number; url: string; pipeline: 'success' | 'failed' | 'running' | 'pending' | 'none'; review: 'approved' | 'changes' | 'pending' | 'none'; conflicts: boolean } | null;
  handoff?: { path: string; nextStep: string | null; ageMs: number; stale: boolean } | null;
  collision?: { otherSessionIds: string[]; sharedFiles: string[] } | null;
  actions?: QuickAction[];
  /** The branch's merge request has been merged. */
  merged?: { number: number; url: string; mergedAt: number | null } | null;
  /** Why `review` is null or old: pending = first fetch running in the background, auth-error = glab/gh refused, error = other failure, disabled = no forge for this remote. */
  reviewStatus?: 'fresh' | 'stale' | 'pending' | 'none' | 'auth-error' | 'error' | 'disabled';
  /** Epoch ms of the forge answer shown in `review`. */
  reviewFetchedAt?: number | null;
}
export interface QuickAction {
  key: string;
  label: string;
  command: string[];  // argv, run without a shell
  /** Written to the command's stdin (pbcopy). */
  stdin?: string;
}
