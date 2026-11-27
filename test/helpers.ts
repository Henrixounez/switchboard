import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookEvent, HookRecord } from '../src/state/model.ts';
import { applyEvent } from '../src/state/machine.ts';

export function tempDir(prefix = 'sb-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export const T0 = 1_700_000_000_000;

export function ev(name: string, payload: Record<string, any> = {}, now = T0): HookEvent {
  return { name, now, payload: { session_id: 's1', cwd: '/work/proj', transcript_path: '/t/s1.jsonl', ...payload } };
}

/** Fold events into a record, advancing 1s per event unless a time is given. */
export function run(events: Array<[string, Record<string, any>?, number?]>, start: HookRecord | null = null): HookRecord {
  let rec = start;
  let t = T0;
  for (const [name, payload, at] of events) {
    t = at ?? t + 1000;
    rec = applyEvent(rec, ev(name, payload ?? {}, t));
  }
  return rec as HookRecord;
}
