/**
 * Release profiles: where each pinned project's staging and production positions are read, and which manual jobs gate
 * them. Pure data, so a config override can replace it later (releaseProfile takes the override map). Read-only: nothing
 * here plays a job; the lane only shows what ships (ROADMAP standing decision, PERMANENT).
 */

export interface GitopsTarget {
  kind: 'gitops';
  /** GitLab project holding the values file. Omitted on production: same as staging. */
  project?: string;
  /** Values file path inside the project. */
  file: string;
  /** Branch the file is read from. Omitted on production: same as staging. */
  ref?: string;
  /** Dotted YAML key holding the deployed image tag (a short sha on staging, a release tag on production). */
  key?: string;
}
export interface DeploymentsTarget { kind: 'deployments'; environment: string }
export type ReleaseTarget = GitopsTarget | DeploymentsTarget;

export interface ReleaseProfile {
  staging: ReleaseTarget;
  production: ReleaseTarget;
  defaultBranch: string;
  /** Manual job that gates the staging chain, on the default-branch pipeline. */
  stagingGate?: string;
  /** Manual job that gates production, and which pipeline carries it. */
  productionGate?: string;
  productionGateOn: 'master' | 'tag';
  /**
   * What the next production release is. 'tag': the newest release tag above the production tag (created by the release job
   * at the end of staging). 'staging': whatever is on staging and not on production (production is cut from master by hand).
   */
  candidate: 'tag' | 'staging';
}

export const RELEASE_PROFILES: Record<string, ReleaseProfile> = {
  'lokki-app/lokki-caisse': {
    staging: { kind: 'gitops', project: 'lokki-app/infrastructure/gitops', file: 'caisse-api/values-staging.yaml', ref: 'master', key: 'image.tag' },
    production: { kind: 'gitops', file: 'caisse-api/values-production.yaml' },
    defaultBranch: 'master',
    stagingGate: 'approve:staging',
    productionGate: 'approve:production',
    productionGateOn: 'tag',
    candidate: 'tag',
  },
  'lokki-app/LokkiApp': {
    staging: { kind: 'deployments', environment: 'staging' },
    production: { kind: 'deployments', environment: 'prod' },
    defaultBranch: 'master',
    productionGate: 'release',
    productionGateOn: 'master',
    candidate: 'staging',
  },
};

/** The profile of a project path ("group/name"), or null: no release lane. An override entry replaces the built-in one; null removes it. */
export function releaseProfile(project: string, overrides?: Record<string, ReleaseProfile | null>): ReleaseProfile | null {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, project)) return overrides[project];
  return Object.prototype.hasOwnProperty.call(RELEASE_PROFILES, project) ? RELEASE_PROFILES[project] : null;
}

/** A gitops target with the production side's omitted project, ref and key taken from staging. */
export function gitopsTarget(profile: ReleaseProfile, side: 'staging' | 'production'): Required<GitopsTarget> | null {
  const t = profile[side];
  if (t.kind !== 'gitops') return null;
  const base = profile.staging.kind === 'gitops' ? profile.staging : null;
  const project = t.project ?? base?.project;
  if (!project) return null;
  return { kind: 'gitops', project, file: t.file, ref: t.ref ?? base?.ref ?? profile.defaultBranch, key: t.key ?? base?.key ?? 'image.tag' };
}
