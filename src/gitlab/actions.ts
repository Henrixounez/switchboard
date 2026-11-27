import { commentsBrief, failureBrief } from './brief.ts';
import type { Thread } from './cache.ts';
import type { CiEntry } from './rows.ts';

export type CiKey = 'brief' | 'comments' | 'classifier' | 'retry' | 'merge';

export interface CiActionResult {
  /** Text for the clipboard; null = nothing copied. */
  clipboard: string | null;
  /** Bring the owning session's tab to the front after copying (the user pastes; nothing is typed or sent). */
  focus: boolean;
  flash: string;
}

/**
 * What a dashboard CI key does. Terminal.app offers no way to type into a tab without sending it, so a brief goes to the
 * clipboard and the tab is focused: the user pastes and decides. Nothing here writes to GitLab: a retry is only copied.
 */
export function ciAction(kind: CiKey, e: CiEntry | null, threads: Thread[] = []): CiActionResult {
  const none = (flash: string): CiActionResult => ({ clipboard: null, focus: false, flash });
  if (!e) return none('no merge request for this row');
  const red = e.view.red;
  switch (kind) {
    case 'brief': {
      const text = failureBrief(e.mr, e.view, e.logPath);
      return text ? { clipboard: text, focus: true, flash: 'failure brief for !' + e.mr.iid + ' copied: paste it in the session (nothing was sent)' } : none('!' + e.mr.iid + ' has no red job');
    }
    case 'comments': {
      const text = commentsBrief(e.mr, threads);
      if (text) return { clipboard: text, focus: true, flash: threads.length + ' review thread(s) of !' + e.mr.iid + ' copied as data: paste them in the session' };
      return none(e.mr.discussions.unresolved ? 'threads of !' + e.mr.iid + ' not fetched yet: the watcher reads them on its next poll' : '!' + e.mr.iid + ' has no unresolved thread');
    }
    case 'classifier':
      if (!red) return none('!' + e.mr.iid + ' has no red job');
      return red.classifierCmd ? { clipboard: red.classifierCmd, focus: false, flash: 'copied: ' + red.classifierCmd } : none('no ciFailures command configured for ' + e.mr.projectPath);
    case 'retry': {
      if (red?.retryCmd) return { clipboard: red.retryCmd, focus: false, flash: 'copied (run it once, yourself): ' + red.retryCmd };
      if (e.view.coverage?.command) {
        const cmd = e.view.coverage.command;
        return { clipboard: cmd, focus: false, flash: 'copied the coverage job retry (run it once, yourself): ' + cmd + (red ? ' · ' + red.job + ' still needs a code fix (this does not retry it)' : '') };
      }
      if (red) return none('no retry offered for ' + red.job + ': verdict ' + red.verdict.kind + (red.verdict.kind === 'fix' ? ', fix the code' : ''));
      return none('!' + e.mr.iid + ' has nothing to retry');
    }
    case 'merge':
      // copied, never run: the merge command is the user's (or the owning session's) to run once the car ahead settled
      return e.mergeCmd ? { clipboard: e.mergeCmd, focus: false, flash: 'copied (run it once the car ahead settled): ' + e.mergeCmd } : none('no mergeCommand configured for ' + e.mr.projectPath);
  }
}
