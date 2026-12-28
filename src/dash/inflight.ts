import type { Action } from './keys.ts';

/**
 * What two actions may not do at the same time, as a name; null for an action that ends at once (a pin, a setting) and may
 * repeat freely. Two different answers to one permission request share a name, and so do all session reopenings: "reopen all"
 * while one of them is opening would open it twice.
 */
export function lockOf(a: NonNullable<Action>): string | null {
  switch (a.t) {
    case 'focus': case 'phase': case 'rename': case 'suggest-name': case 'channel-say':
      return a.t + ':' + a.id;
    case 'channel-verdict': return 'verdict:' + a.id + ':' + a.requestId;
    case 'write': return 'write:' + a.id + ':' + a.kind;
    case 'ci': return 'ci:' + a.id + ':' + a.kind;
    case 'retry-job': return 'retry:' + a.target.jobId;
    case 'resume': return 'resume';
    case 'service': return 'service:' + a.root;
    case 'teardown-plan': case 'teardown-run': return 'teardown:' + a.id;
    case 'tidy-scan': case 'tidy-close': return 'tidy';
    case 'update-check': case 'update-apply': return 'update';
    case 'slack': return a.op === 'roll' || a.op === 'check' ? null : a.op === 'fresh' ? 'slack:fresh' : 'slack';
    case 'link': case 'gl-link': case 'copy': case 'copy-recap': case 'inbox-open':
      return JSON.stringify(a);
    default: return null;
  }
}

/**
 * Runs the dashboard's actions beside the screen: a key never waits for the one before it, and a second press of the same
 * thing is refused while the first still runs, so nothing is written twice.
 */
export class Inflight {
  private names = new Set<string>();

  /** How many are still running: a reload would cut them off. */
  get size(): number { return this.names.size; }

  /** Starts `job` and returns true, or returns false when its name is taken. `settled` runs once it ends, with its error if it threw. */
  run(name: string | null, job: () => Promise<void>, settled: (err: Error | null) => void): boolean {
    if (name !== null) {
      if (this.names.has(name)) return false;
      this.names.add(name);
    }
    const end = (err: Error | null) => {
      if (name !== null) this.names.delete(name);
      settled(err);
    };
    job().then(() => end(null), (e: unknown) => end(e instanceof Error ? e : new Error(String(e))));
    return true;
  }
}
