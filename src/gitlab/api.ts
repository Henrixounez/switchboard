import { glabGraphql, glabRest, type ApiResult, type GlabDeps } from './glab.ts';
import { parseBranchHead, parseCommitBranches, parseDeployments, parseJobHistory, parseProofText, parseTrainCars, parseTrainDone, parseTrainDurations, type Deployment, type JobRun, type ProofReport } from './parse.ts';
import { graphqlErrors, parseDurations, parseFleet, parseJobs, parseMasterPipelines, splitBranchPipelines, parseMrState, parseTestReport, parseThreads, parseTodos, parseTrains, traceTail, type TraceTail } from './parse.ts';
import type { Thread } from './cache.ts';
import type { BranchHead, Fleet, Job, MrState, PipelineRef, TestReport, Todo, TrainCar, TrainCarInfo, TrainDone } from './types.ts';

/** One request for every open MR the user authored, with the head pipeline down to its jobs. Verified against gitlab.com 2026-11-26; job id and webPath added (verified 2026-11-27: the id is "gid://gitlab/Ci::Build/N", webPath "/group/project/-/jobs/N"). */
export const FLEET_QUERY = 'query { currentUser { username authoredMergeRequests(state: opened, first: 20) { nodes { iid title description webUrl draft sourceBranch targetBranch diffHeadSha detailedMergeStatus conflicts shouldBeRebased approved approvedBy { nodes { username } } approvalsRequired approvalsLeft userDiscussionsCount resolvableDiscussionsCount resolvedDiscussionsCount updatedAt project { fullPath } reviewers { nodes { username } } labels { nodes { title } } headPipeline { iid id status sha mergeRequestEventType createdAt startedAt finishedAt duration queuedDuration stages { nodes { name status jobs { nodes { id webPath name status startedAt finishedAt queuedDuration duration retried allowFailure manualJob } } } } downstream { nodes { iid id status project { fullPath } } } } } } } }';

export interface Fetched<T> { result: ApiResult; value: T | null }

const proj = (path: string) => encodeURIComponent(path);

export async function fetchFleet(deps: GlabDeps, now: number): Promise<Fetched<Fleet>> {
  const result = await glabGraphql(FLEET_QUERY, deps);
  if (result.status !== 'ok') return { result, value: null };
  const value = parseFleet(result.body, now);
  // A 200 with errors[] (with or without data): an expired token answers this way on some instances, and a partial answer is not a fleet.
  if (!value) {
    const errs = graphqlErrors(result.body);
    return { result: { ...result, status: fleetFailureStatus(result.httpStatus, errs), error: errs.length ? 'GraphQL errors: ' + errs.join('; ').slice(0, 200) : 'no currentUser in the GraphQL answer' }, value: null };
  }
  return { result, value };
}

/** What GraphQL errors[] messages say when the token is refused (an expired token answers a 200 this way on some instances). */
const AUTH_MESSAGE = /unauthori[sz]ed|invalid token|authentication/i;

/**
 * Why a 200 answer without a fleet failed. 'auth' (which holds the poller for 15 minutes and shows "gl auth!") only from an
 * HTTP 401 or a parsed errors[] message that says so. A body that did not parse, or any other text that merely contains
 * "token" ("x-csrf-token" in an HTML page), is an ordinary 'error': the normal retry backoff applies.
 */
export function fleetFailureStatus(httpStatus: number | null, errorMessages: string[]): 'auth' | 'error' {
  return httpStatus === 401 || errorMessages.some((m) => AUTH_MESSAGE.test(m)) ? 'auth' : 'error';
}

/** Every job of a pipeline, retried attempts included (a retry hides the failed attempt otherwise). */
export async function fetchPipelineJobs(projectPath: string, pipelineId: number, deps: GlabDeps): Promise<Fetched<Job[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/pipelines/' + pipelineId + '/jobs?include_retried=true&per_page=100', deps);
  return { result, value: result.status === 'ok' ? parseJobs(result.body) : null };
}

export async function fetchTestReport(projectPath: string, pipelineId: number, deps: GlabDeps): Promise<Fetched<TestReport>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/pipelines/' + pipelineId + '/test_report', deps);
  // Megabytes of passing cases: keep only the parsed digest, drop the raw body.
  return { result: { ...result, body: null }, value: result.status === 'ok' ? parseTestReport(result.body) : null };
}

export async function fetchJob(projectPath: string, jobId: number, deps: GlabDeps): Promise<Fetched<Job>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/jobs/' + jobId, deps);
  return { result, value: result.status === 'ok' ? (parseJobs([result.body])[0] ?? null) : null };
}

export async function fetchTraceTail(projectPath: string, jobId: number, deps: GlabDeps, opts: { maxLines?: number; maxBytes?: number } = {}): Promise<Fetched<TraceTail>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/jobs/' + jobId + '/trace', deps);
  const raw = typeof result.body === 'string' ? result.body : result.body == null ? '' : JSON.stringify(result.body);
  return { result: { ...result, body: null }, value: result.status === 'ok' ? traceTail(raw, opts) : null };
}

/** The project's active train: our MRs' cars (value), and every car for the train diagram (cars) from the same answer. */
export async function fetchTrains(projectPath: string, deps: GlabDeps): Promise<Fetched<Map<number, TrainCar>> & { cars: TrainCarInfo[] | null }> {
  const result = await glabRest('projects/' + proj(projectPath) + '/merge_trains?scope=active&per_page=50', deps);
  const ok = result.status === 'ok';
  return { result, value: ok ? parseTrains(result.body) : null, cars: ok ? parseTrainCars(result.body) : null };
}

export async function fetchTodos(deps: GlabDeps): Promise<Fetched<Todo[]>> {
  const result = await glabRest('todos?state=pending&per_page=50', deps);
  return { result, value: result.status === 'ok' ? parseTodos(result.body) : null };
}

/**
 * The branch's own pipelines, newest first (at most 5): scheduled, child and downstream ones are left out (they say nothing of the
 * branch's health: a green hourly schedule hid a red master). 20 are listed so 5 remain behind a run of schedules. `schedule`: the
 * newest scheduled pipeline of the same read, shown apart only when it failed.
 */
export async function fetchMasterPipelines(projectPath: string, deps: GlabDeps, ref = 'master', status: string | null = null): Promise<Fetched<PipelineRef[]> & { schedule: PipelineRef | null }> {
  const result = await glabRest('projects/' + proj(projectPath) + '/pipelines?ref=' + encodeURIComponent(ref) + (status ? '&status=' + encodeURIComponent(status) : '') + '&per_page=20', deps);
  if (result.status !== 'ok') return { result, value: null, schedule: null };
  const s = splitBranchPipelines(parseMasterPipelines(result.body));
  return { result, value: s.pipelines, schedule: s.schedule };
}

/** Seconds of the last green pipelines: merge-request pipelines, and each target ref's. One GraphQL call per project. Verified against gitlab.com 2026-11-26. */
export function durationsQuery(projectPath: string, refs: string[]): string {
  const sel = '{ nodes { duration } }';
  return 'query { project(fullPath: ' + JSON.stringify(projectPath) + ') { mr: pipelines(source: "merge_request_event", status: SUCCESS, first: 10) ' + sel
    + refs.map((r, i) => ' r' + i + ': pipelines(ref: ' + JSON.stringify(r) + ', status: SUCCESS, first: 10) ' + sel).join('') + ' } }';
}

export async function fetchDurations(projectPath: string, refs: string[], deps: GlabDeps): Promise<Fetched<{ mr: number[]; byRef: Record<string, number[]> }>> {
  const result = await glabGraphql(durationsQuery(projectPath, refs), deps);
  return { result, value: result.status === 'ok' ? parseDurations(result.body, refs) : null };
}

export async function fetchMrPipelines(projectPath: string, iid: number, deps: GlabDeps): Promise<Fetched<PipelineRef[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/merge_requests/' + iid + '/pipelines?per_page=10', deps);
  return { result, value: result.status === 'ok' ? parseMasterPipelines(result.body) : null };
}

/** Unresolved review threads. Their text is untrusted: it is only ever shown, or handed on fenced as data. */
export async function fetchThreads(projectPath: string, iid: number, deps: GlabDeps): Promise<Fetched<Thread[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/merge_requests/' + iid + '/discussions?per_page=100', deps);
  return { result, value: result.status === 'ok' ? parseThreads(result.body) : null };
}

export async function fetchMrState(projectPath: string, iid: number, deps: GlabDeps): Promise<Fetched<MrState>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/merge_requests/' + iid, deps);
  return { result, value: result.status === 'ok' ? parseMrState(result.body) : null };
}


/* ---------- lot 3 ---------- */

/** Merged cars of the project's trains: the sample of the train ETA (value), and the same cars for the train history (done), from one read. */
export async function fetchTrainHistory(projectPath: string, deps: GlabDeps): Promise<Fetched<number[]> & { done: TrainDone[] | null }> {
  const result = await glabRest('projects/' + proj(projectPath) + '/merge_trains?scope=complete&per_page=20', deps);
  const ok = result.status === 'ok';
  return { result: { ...result, body: null }, value: ok ? parseTrainDurations(result.body) : null, done: ok ? parseTrainDone(result.body) : null };
}

export async function fetchBranchHead(projectPath: string, branch: string, deps: GlabDeps, now: number): Promise<Fetched<BranchHead>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/repository/branches/' + encodeURIComponent(branch), deps);
  return { result, value: result.status === 'ok' ? parseBranchHead(result.body, now) : null };
}

/** The branches that contain a commit: a merged MR's merge or squash commit must be on its target branch. */
export async function fetchCommitBranches(projectPath: string, sha: string, deps: GlabDeps): Promise<Fetched<string[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/repository/commits/' + encodeURIComponent(sha) + '/refs?type=branch&per_page=100', deps);
  return { result: { ...result, body: null }, value: result.status === 'ok' ? parseCommitBranches(result.body) : null };
}

export async function fetchDeployments(projectPath: string, deps: GlabDeps): Promise<Fetched<Deployment[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/deployments?order_by=updated_at&sort=desc&per_page=50', deps);
  return { result: { ...result, body: null }, value: result.status === 'ok' ? parseDeployments(result.body) : null };
}

/** Manual jobs of a pipeline: shown as a reminder, never played. */
export async function fetchManualJobs(projectPath: string, pipelineId: number, deps: GlabDeps): Promise<Fetched<Job[]>> {
  const result = await glabRest('projects/' + proj(projectPath) + '/pipelines/' + pipelineId + '/jobs?scope[]=manual&per_page=50', deps);
  return { result, value: result.status === 'ok' ? parseJobs(result.body) : null };
}

/** Pages of 100 finished runs read for the history: one page holds only ~3-4 runs of each job name, and a progress figure wants 5+ (PROGRESS_MIN_SAMPLES). */
export const JOB_HISTORY_PAGES = 3;

export async function fetchJobHistory(projectPath: string, deps: GlabDeps): Promise<Fetched<JobRun[]>> {
  const runs: JobRun[] = [];
  let first: ApiResult | null = null;
  for (let page = 1; page <= JOB_HISTORY_PAGES; page++) {
    // green, failed and canceled runs (the job grid shows the red ones; medians read the green ones only: splitJobHistory), same 3 pages
    const result = await glabRest('projects/' + proj(projectPath) + '/jobs?scope[]=success&scope[]=failed&scope[]=canceled&per_page=100' + (page > 1 ? '&page=' + page : ''), deps);
    first ??= result;
    // a later page that fails keeps the runs already read (the failure shows on the next poll); the first one failing is a failed read
    if (result.status !== 'ok') return page === 1 ? { result: { ...result, body: null }, value: null } : { result: { ...first, body: null }, value: runs };
    runs.push(...parseJobHistory(result.body));
    if (!Array.isArray(result.body) || result.body.length < 100) break;
  }
  return { result: { ...first!, body: null }, value: runs };
}

/** A job's text artifact by its path in the archive (the proof job's report). */
export async function fetchProof(projectPath: string, jobId: number, artifactPath: string, deps: GlabDeps): Promise<Fetched<ProofReport & { text: string }>> {
  const path = artifactPath.split('/').map(encodeURIComponent).join('/');
  const result = await glabRest('projects/' + proj(projectPath) + '/jobs/' + jobId + '/artifacts/' + path, deps);
  const text = typeof result.body === 'string' ? result.body : '';
  return { result: { ...result, body: null }, value: result.status === 'ok' ? { ...parseProofText(text), text: text.slice(0, 8000) } : null };
}
