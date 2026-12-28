/**
 * r in the GitLab tab, or on Ship in the Patchbay look: the manual retry of a failed job (owner decision 2026-11-27). Only here, only on a job under the detail cursor
 * (stage columns, the tree, the release rail's head jobs), only after a y on the confirm line; the guards and the POST live in
 * src/gitlab/retry.ts. Nothing else produces the 'retry-job' action: not space / the attention queue, not a channel, not a subcommand.
 */
import { retryQuestion, retryRefusal, retryVerdict, type RetryTarget } from '../gitlab/retry.ts';
import type { Job } from '../gitlab/types.ts';
import { jobRefs, triageVerdict, type GlMr, type GlTabData, type TreeCtx } from './gltab.ts';
import type { DashCtx, Reduced, UiState } from './keys.ts';

/** The failed jobs of an MR's detail that r may offer, by tree key, with the triage verdict the confirm line names. */
export function mrRetry(m: GlMr, d: Pick<GlTabData, 'masterReports'>): NonNullable<TreeCtx['retry']> {
  const out: NonNullable<TreeCtx['retry']> = {};
  const head = new Map<string, Job>();
  for (const j of m.mr.pipeline?.stages.flatMap((s) => s.jobs) ?? []) if (!j.retried) head.set(j.name, j);
  const red = m.ci?.view.red ?? null;
  for (const [key, ref] of Object.entries(jobRefs(m))) {
    if (ref.status !== 'failed') continue;
    const at = key.lastIndexOf('@');
    const child = at > 0 ? Number(key.slice(at + 1)) : null;
    const j = child !== null ? (m.childJobs?.[child] ?? []).find((x) => x.name === ref.name && !x.retried) ?? null : head.get(ref.name) ?? null;
    const target: RetryTarget = { projectPath: ref.projectPath, jobId: ref.id, name: ref.name, stage: j?.stage ?? '', status: ref.status, manual: j?.manual ?? false };
    const triaged = red && red.job === ref.name && child === null ? triageVerdict(red.cases, d.masterReports[m.mr.projectPath] ?? false, red.masterJob ?? null) : null;
    out[key] = { target, verdict: triaged ?? 'new failure' };
  }
  return out;
}

/** r: the confirm line for the failed job under the cursor, or a flash saying why not. */
export function retryKey(ui: UiState, ctx: DashCtx, cursor: string | null): Reduced {
  const flash = (f: string): Reduced => ({ ui: { ...ui, flash: f }, action: null });
  if (ui.tab !== 'gitlab' || ui.focus !== 'detail' || !ctx.tree) return flash('r: retries a failed job — put the cursor on it in a pipeline\'s jobs (→ into the detail)');
  const info = cursor ? ctx.tree.retry?.[cursor] : undefined;
  if (!info) {
    const ref = cursor ? ctx.tree.jobs?.[cursor] : undefined;
    if (!ui.writeActions) return flash(retryRefusal({ projectPath: '', jobId: null, name: ref?.name ?? 'a job', stage: '', status: 'failed', manual: false }, false)!);
    return flash(ref ? 'r: only a failed job can be retried (' + ref.name + ' is ' + ref.status + ')' : 'r: put the cursor on a failed job');
  }
  const why = retryRefusal(info.target, ui.writeActions);
  if (why) return flash(why);
  return { ui: { ...ui, flash: null, confirm: retryConfirm(info) }, action: null };
}

/** The question both looks ask before a retry, with the action a y runs: the only place that builds it. */
export function retryConfirm(info: { target: RetryTarget; verdict: string }): NonNullable<UiState['confirm']> {
  return { text: retryQuestion(info.target, retryVerdict(info.verdict, null)), action: { t: 'retry-job', target: info.target } };
}
