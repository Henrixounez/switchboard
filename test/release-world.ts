import { parseMasterPipelines } from '../src/gitlab/parse.ts';
import { readReleaseState, releaseTick, writeReleaseState, type ReleaseState } from '../src/gitlab/release-watch.ts';
import type { BeyondEntry } from '../src/gitlab/lot3-cache.ts';
import type { JobRun } from '../src/gitlab/parse.ts';
import type { GlabDeps } from '../src/gitlab/glab.ts';
import { APP, APP_MASTER_AND_STAGING, APP_PROD, CAISSE, appRoutes, caisseRoutes, json, router, type Route } from './gitlab-release-fixtures.ts';

/** Release-lane worlds built from the real answers (test/fixtures/gitlab/release-*.real.*): values changed, never fields added. */

export const NOW = Date.parse('2026-11-27T15:30:00Z');
export const iso = (ms: number) => new Date(ms).toISOString();
export const masterRaw = (): any => json('release-jobs-master-caisse.real.json');
export const tagRaw = (): any => json('release-jobs-tag-caisse.real.json');
export const setJob = (raw: any, name: string, patch: Record<string, unknown>) => {
  const j = raw.jobs.find((x: any) => x.name === name);
  if (!j) throw new Error('no job ' + name);
  for (const k of Object.keys(patch)) if (!(k in j)) throw new Error('fixture has no field ' + k + ': values change, fields are never added');
  Object.assign(j, patch);
};
/** The job `name` failed: a real failed REST job (jobs-failed.real.json, with its failure_reason) carrying that job's identity. */
export const failAs = (raw: any, name: string, finishedAt: number, reason = 'script_failure') => {
  const i = raw.jobs.findIndex((x: any) => x.name === name);
  if (i < 0) throw new Error('no job ' + name);
  const o = raw.jobs[i];
  const real = JSON.parse(JSON.stringify(json('jobs-failed.real.json').find((j: any) => j.status === 'failed')));
  Object.assign(real, { id: o.id, name: o.name, stage: o.stage, allow_failure: o.allow_failure, web_url: o.web_url, started_at: iso(finishedAt - 240_000), finished_at: iso(finishedAt), duration: 240, failure_reason: reason, pipeline: o.pipeline });
  raw.jobs[i] = real;
};
export const runs = (name: string, secs: number, n = 5): JobRun[] => Array.from({ length: n }, (_, i) => ({ name, duration: secs, pipelineId: i }));

/** A REST pipeline list entry: the real lot 3 list's first entry carrying `p`'s values. */
export function pipelineEntry(p: { id: number; iid: number; status: string; sha: string; ref: string }, createdAt: number, project: string): any {
  const e = JSON.parse(JSON.stringify(json('master-pipelines.real.json')[0]));
  Object.assign(e, { id: p.id, iid: p.iid, status: p.status, sha: p.sha, ref: p.ref, created_at: iso(createdAt), updated_at: iso(createdAt), web_url: 'https://gitlab.com/' + project + '/-/pipelines/' + p.id });
  return e;
}

const esc = (p: string) => p.split('/').pop()!;
function pipeRoutes(project: string, m: any, mStatus: string, t: any | null, tStatus: string, createdAt: { m: number; t: number }): { routes: Route[]; entry: any } {
  const entry = pipelineEntry({ ...m.pipeline, status: mStatus }, createdAt.m, project);
  const routes: Route[] = [
    [new RegExp(esc(project) + '/pipelines\\?ref=master&per_page=20$'), { body: [entry] }],
    [new RegExp(esc(project) + '/pipelines\\?scope=tags&per_page=1$'), { body: t ? [pipelineEntry({ ...t.pipeline, status: tStatus }, createdAt.t, project)] : [] }],
    [new RegExp(esc(project) + '/pipelines/' + m.pipeline.id + '/jobs'), { body: m.jobs }],
  ];
  if (t) routes.push([new RegExp(esc(project) + '/pipelines/' + t.pipeline.id + '/jobs'), { body: t.jobs }]);
  return { routes, entry };
}

export interface World { routes: Route[]; beyond: Record<string, BeyondEntry> }

/** lokki-caisse as read on 2026-11-27: master blocked on approve:staging, production on v1.107.0 (the tag pipeline done). */
export function caisseWorld(o: { master?: any; masterStatus?: string; tag?: any; tagStatus?: string; history?: JobRun[]; tags?: any[] } = {}): World {
  const m = o.master ?? masterRaw();
  const t = o.tag ?? tagRaw();
  const r = pipeRoutes(CAISSE, m, o.masterStatus ?? m.pipeline.status, t, o.tagStatus ?? t.pipeline.status, { m: NOW - 25 * 60_000, t: NOW - 6 * 3600_000 });
  const over: Route[] = o.tags ? [[/lokki-caisse\/repository\/tags\?per_page=10$/, { body: o.tags }]] : [];
  return { routes: caisseRoutes([...over, ...r.routes]), beyond: { [CAISSE]: { master: { fetchedAt: NOW - 60_000, ref: 'master', pipelines: parseMasterPipelines([r.entry]) }, ...(o.history ? { jobHistory: { fetchedAt: NOW, runs: o.history } } : {}) } } };
}

/** LokkiApp: its master pipeline green with the manual `release` job (production gate), staging deployed by itself. */
export function appMaster(): any {
  const raw = masterRaw();
  raw.pipeline.sha = APP_MASTER_AND_STAGING;
  raw.pipeline.id = 3124000001;
  raw.pipeline.iid = 9001;
  raw.jobs = raw.jobs.filter((j: any) => ['release', 'verify:staging', 'deploy:staging', 'approve:staging'].includes(j.name));
  setJob(raw, 'release', { status: 'manual', web_url: 'https://gitlab.com/lokki-app/LokkiApp/-/jobs/18434651137' });
  setJob(raw, 'approve:staging', { name: 'build:api', status: 'success', finished_at: iso(NOW - 40 * 60_000) });
  setJob(raw, 'deploy:staging', { name: 'deploy:api:staging', status: 'success', started_at: iso(NOW - 33 * 60_000), finished_at: iso(NOW - 31 * 60_000), duration: 120 });
  setJob(raw, 'verify:staging', { name: 'deploy:frontend:staging', status: 'success', started_at: iso(NOW - 33 * 60_000), finished_at: iso(NOW - 31 * 60_000), duration: 90 });
  return raw;
}
export function appTag(): any {
  const raw = tagRaw();
  raw.pipeline.sha = APP_PROD;
  raw.pipeline.ref = 'v1.236.0';
  raw.pipeline.id = 3121000002;
  raw.jobs = raw.jobs.filter((j: any) => j.name === 'deploy:production' || j.name === 'verify:production');
  setJob(raw, 'deploy:production', { name: 'deploy:api:prod', web_url: 'https://gitlab.com/lokki-app/LokkiApp/-/jobs/18423202659' });
  setJob(raw, 'verify:production', { name: 'deploy:frontend:prod', web_url: 'https://gitlab.com/lokki-app/LokkiApp/-/jobs/18423202660' });
  return raw;
}
export function appWorld(o: { master?: any; masterStatus?: string; tag?: any; tagStatus?: string } = {}): World {
  const m = o.master ?? appMaster();
  const t = o.tag ?? appTag();
  const r = pipeRoutes(APP, m, o.masterStatus ?? 'success', t, o.tagStatus ?? 'success', { m: NOW - 38 * 60_000, t: NOW - 7 * 3600_000 });
  return { routes: appRoutes(r.routes), beyond: { [APP]: { master: { fetchedAt: NOW - 60_000, ref: 'master', pipelines: parseMasterPipelines([r.entry]) } } } };
}

/** Ticks until a tick reads nothing (at most `max`), from an empty state unless `keep`. */
export async function settle(w: World, pinned: string[], now = NOW, o: { keep?: boolean; max?: number } = {}): Promise<{ state: ReleaseState; ticks: string[][]; deps: GlabDeps; calls: string[][] }> {
  if (!o.keep) writeReleaseState({ lanes: {}, watch: {} });
  const r = router(w.routes);
  const ticks: string[][] = [];
  for (let i = 0; i < (o.max ?? 8); i++) {
    const t = await releaseTick({ glab: r.deps, now: now + i * 1000, pinned, beyond: w.beyond });
    ticks.push(t.reads);
    if (!t.reads.length) break;
  }
  return { state: readReleaseState(), ticks, deps: r.deps, calls: r.calls };
}

export const OWNER = { id: 'id-6', number: 6, title: 'CI whole-tree specs' };
/** !228 is owned by session 6 (the link ledger); nothing else is. */
export const ownerOf = (_p: string, iid: number) => (iid === 228 ? OWNER : null);
export { APP, CAISSE };
