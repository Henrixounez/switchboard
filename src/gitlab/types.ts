/**
 * Normalised GitLab model. Every status is lowercase here: GraphQL sends pipelines and jobs UPPERCASE,
 * stages lowercase, detailedMergeStatus UPPERCASE; REST sends lowercase. Times are epoch ms, durations seconds.
 */

export type CiStatus =
  | 'created' | 'waiting_for_resource' | 'preparing' | 'pending' | 'running' | 'canceling'
  | 'success' | 'failed' | 'canceled' | 'skipped' | 'manual' | 'scheduled' | 'unknown';

export interface Job {
  /** Numeric build id (REST "id", GraphQL gid "gid://gitlab/Ci::Build/N"). Null in a fleet cached before the query selected it. */
  id: number | null;
  name: string;
  stage: string;
  status: CiStatus;
  startedAt: number | null;
  finishedAt: number | null;
  queuedDuration: number | null;
  duration: number | null;
  /** A retried job is superseded by a newer job of the same name: never judge a pipeline on it. */
  retried: boolean;
  allowFailure: boolean;
  manual: boolean;
  /** REST only (failure_reason, e.g. "script_failure"). */
  failureReason: string | null;
  /** REST web_url; GraphQL: the MR's instance origin + the job's webPath. */
  webUrl: string | null;
  /** REST only: the coverage % the job's regex captured (null: none). Absent from GraphQL jobs and older caches. */
  coverage?: number | null;
}

export interface Stage { name: string; status: CiStatus; jobs: Job[] }

/**
 * What a job waits for, from the GraphQL job list (needs do not change within a pipeline: read once per pipeline id).
 * needs: the names the job declares with needs: (empty = none declared). after: previousStageJobsOrNeeds, GitLab's own
 * answer to "what must finish first" (the declared needs, else every job of the previous stage).
 */
export interface JobNeeds { name: string; stage: string; needs: string[]; after: string[] }
export interface PipelineNeeds {
  fetchedAt: number;
  pipelineId: number;
  pipelineIid: number | null;
  /** Stage names in pipeline order. */
  stages: string[];
  /** The latest attempt of each job (retried attempts left out). */
  jobs: JobNeeds[];
}

export interface Downstream {
  iid: number | null;
  status: CiStatus;
  projectPath: string;
  /** Numeric pipeline id, what REST needs to read its jobs. Absent in fleets cached before it was selected. */
  id?: number | null;
}

export interface Pipeline {
  /** Numeric id (GraphQL sends "gid://gitlab/Ci::Pipeline/123"). Used by every REST call. */
  id: number | null;
  iid: number | null;
  status: CiStatus;
  sha: string;
  createdAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  duration: number | null;
  queuedDuration: number | null;
  stages: Stage[];
  downstream: Downstream[];
  /** mergeRequestEventType lowercased: "detached", "merged_result", "merge_train"; null when not sent. Only a detached pipeline runs the branch head's sha. */
  eventType?: string | null;
}

export interface TrainCar {
  /** 1-based rank among the project's active cars for that target branch, oldest first. */
  position: number;
  carId: number;
  status: string;
  pipelineId: number | null;
  pipelineStatus: CiStatus;
  /** When the car joined the train (REST created_at); the train ETA counts from it. */
  createdAt?: number | null;
}

/**
 * Every active car of a project's merge train (the same REST read as TrainCar, kept whole for the train diagram): in train order,
 * oldest first, per target branch. user is who put the MR on the train.
 */
export interface TrainCarInfo {
  carId: number;
  iid: number;
  title: string;
  user: string;
  target: string;
  status: string;
  pipelineId: number | null;
  pipelineStatus: CiStatus;
  /** When the car's pipeline was created (its progress counts from it), else when the car joined. */
  startedAt: number | null;
  createdAt: number | null;
  /** The car's MR page (REST merge_request.web_url); absent in caches written before the train detail. */
  url?: string | null;
}

/** A merged car of a project's train (REST merge_trains?scope=complete): the train history. secs: joined → merged. */
export interface TrainDone {
  iid: number;
  title: string;
  user: string;
  target: string;
  secs: number;
  mergedAt: number | null;
  /** The car's pipeline status when it merged (always success in practice). */
  pipelineId: number | null;
}

/**
 * A car seen on the active train on one poll and gone on the next: merged, restarted under a new car id (a car ahead dropped) or dropped.
 * Which one is decided when it is shown (trainview.ts), from the merged cars and the cars riding then. lastPipeline: its pipeline's
 * status when last seen ("failed" is the telltale of a drop); the failing job's name comes from the car pipeline's cached jobs, when held.
 */
export interface TrainLeft {
  carId: number;
  iid: number;
  title: string;
  user: string;
  target: string;
  at: number;
  lastPipeline: CiStatus;
  pipelineId: number | null;
  /**
   * The job that failed on the car's pipeline (first failure, retried attempts and allowed failures left out), recorded from the jobs the
   * watcher had read when the car left; null: read after it left, nothing had failed; absent: not attributed (yet, or older ledger). Feeds the JAM alert.
   */
  failedJob?: { name: string; id: number | null; url: string | null } | null;
}

/** The head commit of a target branch, read while one of our MRs rides a train or just merged. */
export interface BranchHead { sha: string; title: string; at: number }

export interface Mr {
  /** "group/project!iid": unique across projects. */
  key: string;
  iid: number;
  projectPath: string;
  title: string;
  webUrl: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  diffHeadSha: string;
  /** The Claude cloud session the description names on a "Session cloud: <url>" line, as session_…. */
  cloudSession?: string | null;
  /** detailedMergeStatus lowercased ("mergeable", "unchecked", "conflict", ...); "unknown" when absent. */
  mergeStatus: string;
  conflicts: boolean;
  shouldBeRebased: boolean;
  approved: boolean;
  approvedBy: string[];
  approvalsRequired: number | null;
  approvalsLeft: number | null;
  discussions: { user: number; resolvable: number; resolved: number; unresolved: number };
  updatedAt: number | null;
  reviewers: string[];
  labels: string[];
  pipeline: Pipeline | null;
  /**
   * mergeStatus with the transient values (checking, unchecked) replaced by the last settled one, set by carryForward.
   * null = never seen settled. Diffing the raw value would alert on every recheck GitLab runs.
   */
  settledMergeStatus?: string | null;
  /** undefined = trains not looked up (no event may be derived from it); null = not on a train. */
  train?: TrainCar | null;
  /** Target branch head sha when the car was first seen; carried while the MR stays on the train. */
  trainBaseSha?: string | null;
  /** The car last seen on the train while the train reads since say it is gone; polls = consecutive reads without it. Cleared when it is back. */
  trainGone?: { car: TrainCar; polls: number };
}

export interface Fleet {
  username: string;
  fetchedAt: number;
  mrs: Mr[];
  /** Target branch heads by headKey(project, branch); carried forward when not read this tick. */
  heads?: Record<string, BranchHead>;
  /** Active merge-train cars per project (only projects whose train had cars on the last read). */
  trains?: Record<string, TrainCarInfo[]>;
}

export const headKey = (projectPath: string, branch: string): string => projectPath + '#' + branch;

export interface FailedCase { suite: string; name: string; classname: string; status: 'failed' | 'error'; output: string | null }

export interface TestReport {
  total: number;
  failed: number;
  errors: number;
  suites: Array<{ name: string; total: number; failed: number; errors: number }>;
  /** Only the failing cases are kept: a full report is megabytes. */
  failedCases: FailedCase[];
}

export interface PipelineRef {
  id: number; iid: number | null; status: CiStatus; sha: string; ref: string; createdAt: number | null; webUrl: string;
  /** GitLab's pipeline source ("push", "web", "schedule", "parent_pipeline", …); absent in caches written before it was read. */
  source?: string;
}

export interface Todo { id: number; action: string; targetType: string; targetIid: number | null; projectPath: string; title: string; url: string; state: string; createdAt: number | null; author: string; /** Username of whoever wrote the merge request the todo is about ('' when unknown or not an MR). */ targetAuthor: string; /** The todo's own text (GitLab's `body`), clipped; absent in caches written before the dashboard showed it. */ body?: string }

export interface MrState {
  state: string;
  mergedAt: number | null;
  /** Merge-commit projects: the commit that landed on the target branch. null for a fast-forward or squash merge. */
  mergeCommitSha: string | null;
  /** Squash merges (merge train included): the single commit that landed on the target branch. */
  squashCommitSha: string | null;
}

/** One transition. Lot 2 consumes these from events.jsonl. */
export interface FleetEvent {
  id: string;
  at: number;
  type: FleetEventType;
  mr: string;
  [k: string]: unknown;
}

export type FleetEventType =
  | 'mr-opened' | 'mr-left' | 'mr-merged' | 'mr-closed'
  | 'pipeline-started' | 'first-job-failed' | 'job-failed' | 'pipeline-failed' | 'pipeline-succeeded' | 'pipeline-canceled'
  | 'pipeline-sha-mismatch'
  | 'merge-status-changed' | 'conflicts-appeared' | 'conflicts-resolved'
  | 'new-unresolved-thread' | 'approval-changed' | 'draft-changed'
  | 'train-position-changed'
  | 'train-joined' | 'train-car-dropped' | 'train-pipeline-canceled' | 'target-moved-on-train' | 'mr-merge-confirmed'
  | 'todo-new'
  /** Release lane (lot 4): a gated chain's deploy jobs all turned green; a chain job failed. mr is ''. */
  | 'release-deployed' | 'release-job-failed'
  /** Audit line: the user retried a failed job from sb dash (r, confirmed with y). mr is ''. No alert reads it. */
  | 'job-retried';
