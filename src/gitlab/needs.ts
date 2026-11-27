import { glabGraphql, type GlabDeps } from './glab.ts';
import type { Fetched } from './api.ts';
import { sanitize } from './sanitize.ts';
import type { JobNeeds, PipelineNeeds } from './types.ts';

/**
 * Job dependencies of one pipeline, a read-only GraphQL query. Verified against gitlab.com 2026-11-27 (lokki-caisse, LokkiApp):
 * Job.needs is a connection of CiBuildNeed { name }; Job.previousStageJobsOrNeeds is a connection of a union (CiBuildNeed | CiJob),
 * so its name needs an inline fragment on each member. Pipeline.stages { nodes { name } } is in pipeline order.
 */
export function needsQuery(projectPath: string, iid: number, after: string | null = null): string {
  return 'query PipelineNeeds { project(fullPath: ' + JSON.stringify(projectPath) + ') { pipeline(iid: ' + JSON.stringify(String(iid)) + ') { stages { nodes { name } } jobs(first: 100'
    + (after ? ', after: ' + JSON.stringify(after) : '')
    + ') { pageInfo { hasNextPage endCursor } nodes { name retried stage { name } needs { nodes { name } } previousStageJobsOrNeeds { nodes { ... on CiBuildNeed { name } ... on CiJob { name } } } } } } } }';
}

const rec = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null);
const names = (conn: unknown): string[] => {
  const nodes = rec(conn)?.nodes;
  return Array.isArray(nodes) ? nodes.flatMap((n) => (typeof rec(n)?.name === 'string' ? [sanitize(rec(n)!.name).trim()] : [])).filter(Boolean) : [];
};

export interface NeedsPage { stages: string[]; jobs: JobNeeds[]; hasNextPage: boolean; endCursor: string | null }

/** One page of the needs query -> the jobs (retried attempts left out). null when the answer holds no pipeline. */
export function parseNeedsPage(body: unknown): NeedsPage | null {
  const p = rec(rec(rec(rec(body)?.data)?.project)?.pipeline);
  const jobs = rec(p?.jobs);
  if (!p || !jobs || !Array.isArray(jobs.nodes)) return null;
  const out: JobNeeds[] = [];
  for (const n of jobs.nodes) {
    const j = rec(n);
    if (!j || typeof j.name !== 'string' || j.retried === true) continue;
    out.push({ name: sanitize(j.name).trim(), stage: sanitize(String(rec(j.stage)?.name ?? '')).trim(), needs: names(j.needs), after: names(j.previousStageJobsOrNeeds) });
  }
  const info = rec(jobs.pageInfo);
  return { stages: names(p.stages), jobs: out, hasNextPage: info?.hasNextPage === true, endCursor: typeof info?.endCursor === 'string' ? info.endCursor : null };
}

const MAX_PAGES = 5; // 500 jobs

/** Every job's dependencies of a pipeline (paginated), or null when any page failed: a partial graph is worse than none. */
export async function fetchPipelineNeeds(projectPath: string, pipelineId: number, iid: number, deps: GlabDeps, now: number): Promise<Fetched<PipelineNeeds>> {
  let after: string | null = null;
  let stages: string[] = [];
  const jobs = new Map<string, JobNeeds>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await glabGraphql(needsQuery(projectPath, iid, after), deps);
    const p = result.status === 'ok' ? parseNeedsPage(result.body) : null;
    if (!p) return { result, value: null };
    if (page === 0) stages = p.stages;
    for (const j of p.jobs) jobs.set(j.name, j);
    if (!p.hasNextPage || !p.endCursor) return { result, value: { fetchedAt: now, pipelineId, pipelineIid: iid, stages, jobs: [...jobs.values()] } };
    after = p.endCursor;
  }
  // more than MAX_PAGES pages: keep what was read rather than hammer the API every tick
  return { result: { status: 'ok', body: null, httpStatus: 200, headers: {}, holdUntil: null, rateLimitRemaining: null }, value: { fetchedAt: now, pipelineId, pipelineIid: iid, stages, jobs: [...jobs.values()] } };
}
