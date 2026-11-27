/**
 * A real-shaped red merge-request pipeline for the stage-column tests and renders: the stages, job names and needs of the
 * recorded lokki-caisse pipeline (fixtures/gitlab/pipeline-needs-caisse.real.json, iid 1375, 28 jobs), the job duration history
 * of fixtures/gitlab/project-jobs-success.real.json, and statuses set here: one e2e shard red, the rest of e2e still running.
 */
import { readFileSync } from 'node:fs';
import { parseNeedsPage } from '../src/gitlab/needs.ts';
import { parseJobHistory, type JobRun } from '../src/gitlab/parse.ts';
import type { Job, Mr, Pipeline, PipelineNeeds, Stage } from '../src/gitlab/types.ts';
import { emptyHistory, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { followLines } from '../src/gitlab/trace-follow.ts';

export const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
export const NOW = Date.parse('2026-11-27T10:00:00Z');
export const CAISSE = 'lokki-app/lokki-caisse';
export const PIPELINE_ID = 3123237682;

export function caisseNeeds(): PipelineNeeds {
  const p = parseNeedsPage(JSON.parse(readFileSync(FIX + 'pipeline-needs-caisse.real.json', 'utf8')))!;
  return { fetchedAt: NOW - 60_000, pipelineId: PIPELINE_ID, pipelineIid: 1375, stages: p.stages, jobs: p.jobs };
}

export function history(): JobRun[] {
  return parseJobHistory(JSON.parse(readFileSync(FIX + 'project-jobs-success.real.json', 'utf8')));
}

/** The job a status rule gives: one e2e shard failed, the api e2e shards and two e2e shards running, everything else green. */
export function statusOf(name: string): Job['status'] {
  if (name === 'test:e2e 3/6') return 'failed';
  if (/^test:e2e [56]\/6$/.test(name) || /^test:e2e:api /.test(name) || name === 'test:unit:desktop 4/4' || name === 'test:unit:desktop:coverage') return 'running';
  return 'success';
}

export function caissePipeline(needs = caisseNeeds(), status: (n: string) => Job['status'] = statusOf): Pipeline {
  let id = 13_000_000_000;
  const stages: Stage[] = needs.stages.map((s) => ({ name: s, status: 'running', jobs: [] }));
  for (const j of needs.jobs) {
    const st = status(j.name);
    const job: Job = {
      id: ++id, name: j.name, stage: j.stage, status: st,
      startedAt: st === 'created' || st === 'pending' ? null : NOW - 400_000, finishedAt: st === 'success' || st === 'failed' ? NOW - 100_000 : null,
      queuedDuration: 3, duration: st === 'success' || st === 'failed' ? 300 : null, retried: false, allowFailure: false, manual: false,
      failureReason: st === 'failed' ? 'script_failure' : null, webUrl: 'https://gitlab.com/' + CAISSE + '/-/jobs/' + id,
    };
    stages.find((s) => s.name === j.stage)!.jobs.push(job);
  }
  return { id: PIPELINE_ID, iid: 1375, status: 'running', sha: 'da65dc677f649e5ce646aad3f2060cb654d617c3', createdAt: NOW - 500_000, startedAt: NOW - 480_000, finishedAt: null, duration: null, queuedDuration: 8, stages, downstream: [], eventType: 'merged_result' };
}

export function caisseMr(p: Pipeline = caissePipeline(), o: Partial<Mr> = {}): Mr {
  return {
    key: CAISSE + '!227', iid: 227, projectPath: CAISSE, title: 'test(infra): rebalance the till e2e shards from measured timings', webUrl: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/227',
    draft: false, sourceBranch: 'feat/e2e-shards', targetBranch: 'master', diffHeadSha: 'c1558ca8f1e8ca0271041017bcaf39177496e545', mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false,
    approved: false, approvedBy: [], approvalsRequired: 1, approvalsLeft: 1, discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - 60_000, reviewers: [], labels: [], pipeline: p, train: null, ...o,
  };
}

export function caisseGl(o: Partial<GlMr> = {}): GlMr {
  const mr = caisseMr();
  const jobs = mr.pipeline!.stages.flatMap((s) => s.jobs);
  return { mr, ci: null, agent: null, jobs, childJobs: {}, needs: caisseNeeds(), childNeeds: {}, ...o };
}

export function glData(mrs: GlMr[], o: Partial<GlTabData> = {}): GlTabData {
  const h = emptyHistory();
  h.jobs[CAISSE] = history();
  return { mrs, lines: [], counts: { reviews: 0, todos: 0 }, history: h, masterReports: {}, ...o };
}

/** The lines of a recorded job log, as the log pane gets them from fetchTraceFollow. */
export function traceLines(f = 'trace-finished.real.txt'): string[] {
  return followLines(readFileSync(FIX + f, 'utf8'), 1000, false).lines;
}
