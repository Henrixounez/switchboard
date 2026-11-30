/**
 * The Release lane in the GitLab tab (lots 2 and 4): the detail of a pinned project's default-branch line. Where master,
 * staging and production sit, what is not on staging (with its MR and owning session), the gate that would ship it, what the
 * production candidate carries, and the chain a played gate started, as one block with its ETA. Read-only: o opens a job,
 * y copies the play command (never runs it), enter / o on a commit opens its MR, m jumps to the owning session.
 */
import type { BeyondEntry } from '../gitlab/lot3-cache.ts';
import { releaseProfile, type ChainJob, type LaneCommit, type ReleaseLane, type TagLite } from '../gitlab/release.ts';
import { jobNamed, laneFrom, latestJobs, type PipeSnap, type ReleaseState } from '../gitlab/release-watch.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { fmtDuration, heuristicVerdict, type CiTone } from '../gitlab/session.ts';
import type { Job } from '../gitlab/types.ts';
import { formatAge } from '../render.ts';
import type { GlAgent, JobRef, TreeCtx, TreeLine } from './gltab.ts';
import { graphBlocksFor, graphGrid, graphKeys, graphView, progressBar, type GBlock } from './glgraph.ts';
import { laneGraphInput, laneGraphRefs, lanePipeline, type LanePipe } from './lanegraph.ts';
import type { GlTabData } from './gltab.ts';
import { railRows } from './rail.ts';
import type { RetryTarget } from '../gitlab/retry.ts';
import type { MasterRun } from '../gitlab/release-watch.ts';
import type { RailCommit } from '../gitlab/release.ts';
import type { PipelineNeeds, PipelineRef } from '../gitlab/types.ts';
import { clipW, truncateVisible, visibleWidth } from './text.ts';
import { PAUSE } from '../gitlab/rules.ts';
import { readableTitle } from '../gitlab/release-read.ts';

export interface LaneView {
  project: string;
  lane: ReleaseLane;
  master: PipeSnap | null;
  tag: PipeSnap | null;
  /** https://host/group/project, for commit and MR links; null when no pipeline url was read yet. */
  base: string | null;
  /** MR iid -> the session that owns it (link ledger). */
  owners: Record<number, GlAgent>;
  tags: TagLite[];
  /** The release rail's commits (ReleaseData.rail), the watcher's master runs and lot 3's master pipeline list. */
  rail?: RailCommit[];
  runs?: MasterRun[];
  pipelines?: PipelineRef[] | null;
  /** needs/<pipeline id>.json of the master and tag pipelines the watcher read (the stage columns dim with them), by pipeline id. */
  needs?: Record<number, PipelineNeeds>;
}

/** A lane line: a TreeLine plus what its keys act on. */
export interface LaneRow extends TreeLine {
  job?: JobRef;
  agent?: GlAgent;
  /** y copies this instead of the url (a gate's play command). */
  copy?: { text: string; label: string };
  /** r offers the manual retry of this failed job (the rail's head jobs). */
  retry?: { target: RetryTarget; verdict: string };
  /** Drawn with its spaces kept (the rail's columns). */
  raw?: boolean;
  /** The text in painted pieces ([text, SGR code]; '' = default colour): only glyphs coloured, secondary facts dim. Joined, they are `text`. */
  spans?: Array<[string, string]>;
}

/** Lines shown per commit list; the rest is "… n more". */
export const LANE_LIST_MAX = 10;

const short = (p: string) => p.split('/').pop() || p;
const clean = (s: string) => sanitize(s).replace(/\s+/g, ' ').trim();
const sha8 = (s: string | null | undefined) => (s ? s.slice(0, 8) : '?');
const ago = (now: number, at: number | null | undefined) => (at == null ? '' : formatAge(Math.max(0, now - at)) + ' ago');
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** The project's web root from any pipeline url read ("https://gitlab.com/g/p/-/pipelines/1" -> "https://gitlab.com/g/p"). */
export function webBase(urls: Array<string | null | undefined>): string | null {
  for (const u of urls) {
    const m = u ? /^(https:\/\/[^\s]+?)\/-\//.exec(u) : null;
    if (m) return m[1];
  }
  return null;
}

/** The lanes of the pinned projects that have a release profile, from the watcher's state. */
export function laneViews(pinned: string[], st: ReleaseState, beyond: Record<string, BeyondEntry>, now: number, ownerOf: (project: string, iid: number) => GlAgent | null): Record<string, LaneView> {
  const out: Record<string, LaneView> = {};
  for (const p of pinned) {
    const lane = laneFrom(p, st, beyond[p], now);
    if (!lane) continue;
    const w = st.watch[p] ?? {};
    const owners: Record<number, GlAgent> = {};
    for (const c of [...lane.notOnStaging, ...(lane.candidate?.notOnProduction ?? []), ...(st.lanes[p]?.rail ?? [])]) {
      if (c.mrIid === undefined || c.mrIid in owners) continue;
      const a = ownerOf(p, c.mrIid);
      if (a) owners[c.mrIid] = a;
    }
    out[p] = { project: p, lane, master: w.master ?? null, tag: w.tag ?? null, base: webBase([w.master?.webUrl, w.tag?.webUrl, beyond[p]?.master?.pipelines[0]?.webUrl]), owners, tags: st.lanes[p]?.tags ?? [], rail: st.lanes[p]?.rail, runs: w.runs, pipelines: beyond[p]?.master?.pipelines ?? null };
  }
  return out;
}

const STATUS_GLYPH: Record<string, string> = { success: '✓', failed: '✗', canceled: '⊘', skipped: '·', manual: '⏸', running: '●', pending: '○', created: '○', preparing: '○', scheduled: '○', waiting_for_resource: '○' };
export const statusGlyph = (s: string | null | undefined): string => (s ? STATUS_GLYPH[s] ?? '?' : '?');
const toneOf = (s: string | null | undefined): CiTone | undefined => (s === 'failed' ? 'bad' : s === 'success' || s === 'manual' ? 'ok' : s ? 'wait' : undefined);

/** The play command of a manual job, to paste yourself: switchboard never runs it (owner decision, option A). */
export function playCommand(project: string, jobId: number): string {
  return 'glab api -X POST projects/' + encodeURIComponent(project) + '/jobs/' + jobId + '/play';
}

/** When a side was deployed: the deployment's time, else the deploy job of a cached pipeline that delivered that commit / tag. */
function deployedAt(v: LaneView, side: 'staging' | 'production'): number | null {
  const pos = v.lane[side];
  if (pos.at !== undefined) return pos.at;
  const p = side === 'staging' ? v.master : v.tag;
  if (!p || !pos.sha || (side === 'staging' ? p.sha !== pos.sha : p.ref !== pos.tag)) return null;
  const re = side === 'staging' ? /^deploy:.*staging$/ : /^deploy:.*(prod|production)$/;
  const d = latestJobs(p.jobs).filter((j) => re.test(j.name) && j.status === 'success').map((j) => j.finishedAt ?? 0);
  return d.length ? Math.max(...d) : null;
}

/** The ETA of a chain: its longest running job's time left plus the longest median still waiting. null without medians. */
export function chainEta(jobs: ChainJob[]): number | null {
  const run = jobs.filter((j) => j.status === 'running' && j.etaSecs !== null).map((j) => j.etaSecs!);
  const wait = jobs.filter((j) => j.status !== 'running' && j.status !== 'failed' && j.etaSecs !== null).map((j) => j.etaSecs!);
  if (!run.length && !wait.length) return null;
  return (run.length ? Math.max(...run) : 0) + (wait.length ? Math.max(...wait) : 0);
}

/** "▰▰▱▱ 1m40 / ~2m30" for a running chain job; "waiting ~30s" for one that has not started; the failure for a failed one. */
export function chainJobText(j: ChainJob): string {
  if (j.status === 'failed') return 'failed' + (j.duration !== undefined ? ' after ' + fmtDuration(j.duration) : '');
  if (j.status === 'running') {
    const e = j.elapsed ?? 0;
    if (j.median === null) return fmtDuration(e);
    if (e > j.median) return fmtDuration(e) + ' (+' + fmtDuration(e - j.median) + ' over its usual)';
    return progressBar(Math.round((100 * e) / j.median)) + ' ' + fmtDuration(e) + ' / ~' + fmtDuration(j.median);
  }
  return (j.status === 'created' ? 'waiting' : j.status) + (j.etaSecs !== null ? ' ~' + fmtDuration(j.etaSecs) : '');
}

const jobRef = (project: string, j: Job): JobRef => ({ id: j.id, projectPath: project, name: j.name, status: j.status });

/**
 * Pure: the lane's lines, in display order (readability pass 2026-11-27): the head, one summary line of counts, the gates, a release
 * chain in flight (what is abnormal first), the rail (it IS the not-on-staging / not-in-production list, with its markers), then the
 * three positions. Without a rail the two commit lists come back. Keys: "pos:master", "c:s:<sha>" / "c:p:<sha>" (commits),
 * "r:<sha>" (rail), "gate:staging" / "gate:production", "job:<name>@chain-<pipeline>".
 */
export function laneRows(v: LaneView, now: number, w?: number, graph = false): LaneRow[] {
  const L = v.lane;
  const out: LaneRow[] = [];
  const read = L.fetchedAt === null ? 'not read yet' : 'read ' + ago(now, L.fetchedAt) + (L.complete ? '' : ' (still reading)') + (L.stale ? ' · master moved since' : '');
  out.push({ key: null, text: short(v.project) + ' · release lane · ' + read, bold: true, spans: [[short(v.project) + ' · release lane', '1'], [' · ' + read, '90']] });
  for (const e of L.errors.slice(0, 2)) out.push({ key: null, text: '⚠ ' + clean(e), tone: 'wait' });
  const profile = releaseProfile(v.project);
  const cand = L.candidate;

  // one line of counts: what the two lists below the rail used to spell out
  const counts: string[] = [];
  if (L.notOnStagingKnown) counts.push(L.notOnStaging.length ? L.notOnStaging.length + ' not on staging' : 'staging = master');
  if (cand?.known) counts.push(cand.notOnProduction.length + ' not in production' + (cand.tag ? ' · candidate ' + cand.tag : ''));
  else if (!cand && L.production.sha) counts.push('nothing waiting for production' + (L.production.sha === L.staging.sha ? ' (production = staging)' : ''));
  if (counts.length) out.push({ key: null, text: counts.join(' · ') });

  const gateRow = (key: string, side: string, j: Job | null, gate: string | undefined, where: string): void => {
    if (!gate) return;
    if (!j) { out.push({ key: null, text: PAUSE + ' ' + gate + ' (manual) ' + where + ': its pipeline\'s jobs are not read yet', dim: true }); return; }
    const waiting = j.status === 'manual';
    const what = waiting ? 'waiting · o opens the job · y copies the play command (you run it)' : j.status === 'success' ? 'played' + (j.finishedAt ? ' ' + ago(now, j.finishedAt) : '') : j.status;
    out.push({ key, text: statusGlyph(j.status) + ' ' + j.name + (waiting ? ' (manual)' : '') + ' ' + where + ' · ' + what, tone: waiting ? 'wait' : toneOf(j.status), url: j.webUrl, job: jobRef(v.project, j), ...(waiting && j.id !== null ? { copy: { text: playCommand(v.project, j.id), label: 'the play command of ' + j.name + ' (' + side + ')' } } : {}) });
  };
  const sGate = profile?.stagingGate;
  if (sGate) gateRow('gate:staging', 'staging', v.master ? jobNamed(v.master.jobs, sGate) : null, sGate, 'on master #' + (v.master?.iid ?? v.master?.id ?? '?'));
  else if (L.notOnStaging.length) out.push({ key: null, text: 'staging deploys by itself after each master pipeline (no gate)', dim: true });
  const pg = cand && profile?.productionGate ? { name: profile.productionGate, on: profile.productionGateOn } : null;
  if (cand && pg) {
    const onTag = pg.on === 'tag';
    // the tag pipeline read is the candidate's only when its ref is the candidate's tag
    const pipe = onTag ? (v.tag && (!cand.tag || v.tag.ref === cand.tag) ? v.tag : null) : v.master;
    gateRow('gate:production', 'production', pipe ? jobNamed(pipe.jobs, pg.name) : null, pg.name, onTag ? 'on tag ' + (cand.tag ?? '?') + (pipe ? ' #' + (pipe.iid ?? pipe.id) : '') : 'on master #' + (v.master?.iid ?? v.master?.id ?? '?'));
  }

  // a chain in flight, as one block, before the rail: a failed release is the first thing to see
  const chain = L.chainInFlight;
  if (chain.length) {
    out.push({ key: null, text: '' });
    for (const side of ['master', 'tag'] as const) {
      const js = chain.filter((j) => j.pipeline === side);
      if (!js.length) continue;
      const p = side === 'master' ? v.master : v.tag;
      const eta = chainEta(js);
      const failed = js.filter((j) => j.status === 'failed');
      const over = !!p && ['success', 'failed', 'canceled', 'skipped'].includes(p.status) && js.every((j) => j.status === 'failed');
      const head = (over ? 'RELEASE FAILED → ' : 'RELEASE IN FLIGHT → ') + (side === 'master' ? 'staging' : 'production') + ' · ' + (side === 'master' ? 'master' : p?.ref ?? 'tag') + (p ? ' #' + (p.iid ?? p.id) : '') + ' · ' + js.map((j) => statusGlyph(j.status)).join('') + (failed.length ? ' · ' + failed.length + ' failed' : eta !== null ? ' · ETA ~' + fmtDuration(eta) + ' (' + hhmm(now + eta * 1000) + ')' : '');
      out.push({ key: null, text: head, bold: true, tone: failed.length ? 'bad' : 'wait' });
      const verdictOf = (j: ChainJob) => heuristicVerdict((p ? jobNamed(p.jobs, j.job) : null)?.failureReason ?? null).text;
      // one verdict for the lot when every failed job has the same one (13 identical lines buried the rail)
      const verdicts = new Set(failed.map(verdictOf));
      const shared = failed.length > 1 && verdicts.size === 1 ? [...verdicts][0] : null;
      for (const j of js) {
        const real = p ? jobNamed(p.jobs, j.job) : null;
        // stage columns above draw these jobs (cursor, log, retry): a failed one keeps its verdict line, the rest is the head's glyph strip
        if (graph) {
          if (j.status === 'failed' && shared === null) out.push({ key: null, text: '  ✗ ' + j.job + ' · verdict: ' + verdictOf(j) + ' · v reads its log · o opens the job', tone: 'bad' });
          continue;
        }
        out.push({ key: 'job:' + j.job + '@chain-' + side, text: '  ' + statusGlyph(j.status) + ' ' + j.job + '  ' + chainJobText(j), tone: j.status === 'failed' ? 'bad' : j.status === 'running' ? 'wait' : undefined, dim: j.status === 'created', url: j.webUrl, ...(real ? { job: jobRef(v.project, real) } : {}) });
        if (j.status === 'failed' && shared === null) {
          out.push({ key: null, text: '    verdict: ' + verdictOf(j) + ' · v reads its log · o opens the job', tone: 'bad' });
        }
      }
      if (shared !== null) out.push({ key: null, text: '    verdict (all ' + failed.length + '): ' + shared + ' · v reads a job\'s log · o opens it', tone: 'bad' });
    }
  }

  // a chain that ended red a while ago and whose version is not deployed: not in flight, still a failed release
  const fr = L.failedRelease;
  if (fr && !chain.some((j) => j.pipeline === fr.pipeline)) {
    const p = fr.pipeline === 'master' ? v.master : v.tag;
    out.push({ key: null, text: '' });
    out.push({ key: null, text: 'RELEASE FAILED → ' + (fr.pipeline === 'master' ? 'staging' : 'production') + ' · ' + (fr.version ?? 'master') + (p ? ' #' + (p.iid ?? p.id) : '') + ' · ' + (fr.jobs.length === 1 ? fr.jobs[0] : fr.jobs.length + ' jobs') + ' failed' + (fr.at !== null ? ' ' + hhmm(fr.at) : ''), bold: true, tone: 'bad', ...(p?.webUrl ? { url: p.webUrl } : {}) });
  }

  // the release rail (rail.ts): the commit lists as one picture, staging and production marked on it
  const rail = railRows({ project: v.project, rail: v.rail, runs: v.runs, pipelines: v.pipelines, master: v.master, tag: v.tag, tags: v.tags, base: v.base, staging: L.staging, production: L.production, notOnStaging: L.notOnStaging, notOnStagingKnown: L.notOnStagingKnown, chainJobs: L.chainInFlight.map((j) => j.job), owners: v.owners }, now, w);
  if (rail.length) {
    out.push({ key: null, text: '' }, ...rail);
    const onRail = new Set((v.rail ?? []).map((c) => c.sha));
    const off = cand?.known ? cand.notOnProduction.filter((c) => !onRail.has(c.sha)).length : 0;
    if (off) out.push({ key: null, text: '⋮ ' + off + ' more not in production', dim: true });
  }

  // positions
  out.push({ key: null, text: '' });
  const m = v.master;
  const mStatus = L.master.pipelineStatus;
  const gates = [...new Set(latestJobs(m?.jobs).filter((j) => j.status === 'manual' && !j.allowFailure).map((j) => j.name))];
  out.push({ key: 'pos:master', text: 'master      ' + statusGlyph(mStatus) + ' ' + sha8(L.master.sha) + (m ? ' #' + (m.iid ?? m.id) + (m.createdAt ? ' · ' + ago(now, m.createdAt) : '') : '') + (mStatus === 'manual' ? ' · waiting on ' + (gates.length ? gates.join(', ') : 'a manual job') + ' (manual · healthy)' : mStatus ? ' · ' + mStatus : ''), tone: toneOf(mStatus), url: m?.webUrl ?? null });
  const sAt = deployedAt(v, 'staging');
  const onStaging = L.notOnStagingKnown && L.notOnStaging.length === 0;
  const behind = L.notOnStagingKnown && L.notOnStaging.length ? ' · ' + L.notOnStaging.length + ' behind master' : '';
  out.push({ key: 'pos:staging', text: 'staging     ' + (L.staging.sha ? '✓ ' + sha8(L.staging.sha) + (L.staging.tag ? ' ' + L.staging.tag : '') + (sAt ? ' · ' + ago(now, sAt) : '') + behind : '? not read yet'), tone: L.staging.sha && onStaging ? 'ok' : undefined, dim: !L.staging.sha, url: L.staging.sha && v.base ? v.base + '/-/commit/' + L.staging.sha : null });
  const pAt = deployedAt(v, 'production');
  out.push({ key: 'pos:production', text: 'production  ' + (L.production.sha ? '✓ ' + (L.production.tag ?? sha8(L.production.sha)) + (L.production.tag ? ' ' + sha8(L.production.sha) : '') + (pAt ? ' · ' + ago(now, pAt) : '') : '? not read yet'), dim: !L.production.sha, url: L.production.tag && v.base ? v.base + '/-/tags/' + L.production.tag : L.production.sha && v.base ? v.base + '/-/commit/' + L.production.sha : null });
  if (mStatus === 'manual') out.push({ key: null, text: PAUSE + ' = passed, waiting on a manual gate you play (healthy)', dim: true });

  // no rail read yet: the two lists, as before it existed
  if (!rail.length) {
    const commit = (prefix: string, c: LaneCommit): LaneRow => {
      const a = c.mrIid !== undefined ? v.owners[c.mrIid] : undefined;
      const tail = (c.mrIid !== undefined ? '  !' + c.mrIid : '') + (a ? '  ' + a.number + ' ' + clean(a.title) : '');
      const url = v.base ? (c.mrIid !== undefined ? v.base + '/-/merge_requests/' + c.mrIid : v.base + '/-/commit/' + c.sha) : null;
      return { key: prefix + c.sha, text: '  ' + sha8(c.sha) + ' ' + clean(readableTitle(c.title)) + tail, url, ...(a ? { agent: a } : {}) };
    };
    const list = (prefix: string, cs: LaneCommit[]) => {
      for (const c of cs.slice(0, LANE_LIST_MAX)) out.push(commit(prefix, c));
      if (cs.length > LANE_LIST_MAX) out.push({ key: null, text: '  … ' + (cs.length - LANE_LIST_MAX) + ' more', dim: true });
    };
    out.push({ key: null, text: '' });
    if (!L.notOnStagingKnown) out.push({ key: null, text: 'NOT ON STAGING: ' + (L.staging.sha ? 'not worked out yet' : 'staging position unknown'), dim: true });
    else if (L.notOnStaging.length === 0) out.push({ key: null, text: 'NOT ON STAGING: nothing, master is on staging', tone: 'ok' });
    else {
      out.push({ key: null, text: 'NOT ON STAGING (' + L.notOnStaging.length + ')', bold: true });
      list('c:s:', L.notOnStaging);
    }
    out.push({ key: null, text: '' });
    if (!cand) out.push({ key: null, text: 'NOT ON PRODUCTION: ' + (L.production.sha ? 'nothing waiting' + (L.production.sha === L.staging.sha ? ' (production = staging)' : '') : 'production position unknown'), tone: L.production.sha ? 'ok' : undefined, dim: !L.production.sha });
    else {
      const label = cand.tag ? 'candidate ' + cand.tag : 'staging ' + sha8(cand.sha);
      if (!cand.known) out.push({ key: null, text: 'NOT ON PRODUCTION · ' + label + ': not worked out yet', dim: true });
      else {
        out.push({ key: null, text: 'NOT ON PRODUCTION (' + cand.notOnProduction.length + ') · ' + label, bold: true });
        list('c:p:', cand.notOnProduction);
      }
    }
  }
  return out;
}

/**
 * What the reducer needs of a lane: its selectable keys, urls, jobs (the log pane), owners (m) and play commands (y). With `graph`
 * (the pane is wide enough for stage columns and the lane has a pipeline with its jobs read) the keys are the columns' cells
 * ("job:<name>", "shard:<base>", the same keys the MR detail uses) then the lane's own lines below, and `grid` is the cursor's map:
 * the columns' blocks, then one more block holding the lane's lines (↓ from a column's last cell lands on the first of them).
 */
export function laneTreeCtx(v: LaneView, now: number, o: { graph?: boolean; d?: Pick<GlTabData, 'history' | 'testProgress'>; open?: readonly string[] } = {}): TreeCtx {
  const lp = o.graph ? lanePipeline(v) : null;
  const rows = laneRows(v, now, undefined, !!lp);
  const keys: string[] = [];
  const urls: Record<string, string> = {};
  const jobs: Record<string, JobRef> = {};
  const agents: Record<string, string> = {};
  const copies: Record<string, { text: string; label: string }> = {};
  const retry: NonNullable<TreeCtx['retry']> = {};
  for (const r of rows) {
    if (!r.key) continue;
    keys.push(r.key);
    if (r.url) urls[r.key] = r.url;
    if (r.job) jobs[r.key] = r.job;
    if (r.agent) agents[r.key] = r.agent.id;
    if (r.copy) copies[r.key] = r.copy;
    if (r.retry) retry[r.key] = r.retry;
  }
  // the cursor opens on what waits on you: a failed chain job, else a gate, else the first commit not on staging
  let initial = keys.find((k) => (k.startsWith('job:') || k.startsWith('rj:')) && rows.find((r) => r.key === k)?.tone === 'bad') ?? keys.find((k) => k.startsWith('gate:') && copies[k]) ?? keys.find((k) => k.startsWith('c:') || k.startsWith('r:')) ?? keys[0] ?? null;
  const base = { shards: [] as string[], parent: {} as Record<string, string>, urls, mrKey: 'lane:' + v.project, jobs, lane: v.project, agents, copies };
  if (!lp) return { keys, ...base, initial, ...(Object.keys(retry).length ? { retry } : {}) };
  const blocks = graphBlocksFor(laneGraphInput(v, lp), o.d ?? { history: { pipelines: {}, jobs: {}, trains: {} } }, o.open ?? [], now);
  const g = graphKeys(blocks);
  const refs = laneGraphRefs(v, lp);
  Object.assign(jobs, refs.jobs);
  Object.assign(urls, refs.urls);
  Object.assign(retry, refs.retry);
  // a manual gate in the columns copies its play command like its row below does (switchboard never plays it)
  const profile = releaseProfile(v.project);
  for (const j of refs.live) {
    if (j.status === 'manual' && j.id !== null && (j.name === profile?.stagingGate || j.name === profile?.productionGate)) copies['job:' + j.name] = { text: playCommand(v.project, j.id), label: 'the play command of ' + j.name };
  }
  const firstBad = blocks.flatMap((b) => b.columns.flatMap((c) => c.cells)).find((x) => x.tone === 'bad' && !x.member)?.key;
  initial = firstBad ?? initial;
  const grid = graphGrid(blocks);
  if (keys.length) grid.push([keys]);
  return { keys: [...g.keys, ...keys], ...base, shards: g.shards, parent: g.parent, initial, grid, ...(Object.keys(retry).length ? { retry } : {}) };
}

type Paint = (code: string, s: string) => string;
const CODE: Record<string, string> = { ok: '32', bad: '31', wait: '33' };

/** Painted pieces clipped to w columns (an ellipsis where they were cut). */
export function paintSpans(spans: Array<[string, string]>, c: Paint, w: number): string {
  const full = spans.map(([t, code]) => (code && t ? c(code, t) : t)).join('');
  const plain = spans.map(([t]) => t).join('');
  if (visibleWidth(plain) <= w) return full;
  return truncateVisible(full, w - 1).replace(/\x1b\[0m$/, '') + '…';
}

/** The lane as detail lines (cursor ▸ when focused), and the key of each line for the mouse. */
export function laneDetail(v: LaneView, o: { w: number; h: number; cursor: string | null; c: Paint; now: number; stale: boolean; hint?: string; graph?: boolean }): { lines: string[]; keys: Array<string | null> } {
  const { c } = o;
  const tw = Math.max(10, o.w - 3);
  const rows = laneRows(v, o.now, tw, o.graph);
  if (o.hint) rows.push({ key: null, text: '' }, { key: null, text: o.hint, dim: true });
  const clip = (s: string, raw?: boolean) => (!raw ? clipW(s, tw) : visibleWidth(s) <= tw ? s : truncateVisible(s, tw - 1).replace(/\x1b\[0m$/, '') + '…');
  const paint = (r: LaneRow, t: string) => {
    const code = r.dim || o.stale ? '90' : [r.bold ? '1' : '', (r.tone && CODE[r.tone]) || ''].filter(Boolean).join(';');
    return code ? c(code, t) : t;
  };
  // keep the cursor in view: it sits a third down once it would leave the pane
  const at = o.cursor ? rows.findIndex((r) => r.key === o.cursor) : -1;
  const room = Math.max(1, o.h);
  const start = at > room - 2 ? Math.min(at - Math.floor(room / 3), Math.max(0, rows.length - room)) : 0;
  const lines: string[] = [];
  const keys: Array<string | null> = [];
  for (const r of rows.slice(start, start + room)) {
    const cur = !!r.key && r.key === o.cursor;
    lines.push(' ' + (cur ? c('1;36', '▸') : ' ') + ' ' + (r.spans && !r.dim && !o.stale ? paintSpans(r.spans, c, tw) : paint(r, clip(r.text, r.raw))));
    keys.push(r.key);
  }
  return { lines, keys };
}

const STATE_WORDS: Record<string, string> = { success: '✓ passed', failed: '✗ failed', canceled: '⊘ canceled', skipped: '⊘ skipped', running: '● running' };

/** The pipeline the columns show, as the header of the lane detail: "lokki-caisse · master f0caaff3 #1395 · ● running · 4m ago". */
export function laneGraphHead(v: LaneView, lp: LanePipe, now: number): LaneRow {
  const s = lp.snap;
  const gates = [...new Set(latestJobs(s.jobs).filter((j) => j.status === 'manual' && !j.allowFailure).map((j) => j.name))];
  const state = s.status === 'manual' ? PAUSE + ' waiting on ' + (gates.length ? gates.join(', ') : 'a manual job') + ' (manual · healthy)' : STATE_WORDS[s.status] ?? '○ ' + s.status;
  const text = short(v.project) + ' · ' + (lp.side === 'tag' ? 'tag ' + s.ref : s.ref) + ' ' + sha8(s.sha) + (s.iid ?? s.id ? ' #' + (s.iid ?? s.id) : '') + ' · ' + state + (s.createdAt ? ' · ' + ago(now, s.createdAt) : '');
  return { key: null, text, bold: true, tone: toneOf(s.status) };
}

/** The graph's rows in the pane: at most 60 % of it (the rest is the lane), at least 3 rows. */
const graphRoom = (natural: number, room: number): number => Math.max(1, Math.min(natural, Math.max(3, Math.floor(room * 0.6)), room - 1));

/**
 * The lane detail when its pipeline is drawn as stage columns: the pipeline's header, the columns (glgraph.ts: cursor, shard
 * folding, needs dimming, progress and test counts like the MR detail), then the lane's own lines below (summary, gates, the
 * release chain folded to its head line, the RAIL, the positions). `cells` are the mouse's hit boxes of the columns.
 */
export function laneGraphDetail(v: LaneView, lp: LanePipe, d: Pick<GlTabData, 'history' | 'testProgress'>, o: { w: number; h: number; cursor: string | null; c: Paint; now: number; stale: boolean; open: readonly string[]; hint?: string }): { lines: string[]; keys: Array<string | null>; cells: Array<{ y: number; x0: number; x1: number; key: string }> } {
  const { c } = o;
  const tw = Math.max(10, o.w - 2);
  const head = laneGraphHead(v, lp, o.now);
  const code = o.stale ? '90' : [head.bold ? '1' : '', (head.tone && CODE[head.tone]) || ''].filter(Boolean).join(';');
  const lines: string[] = [' ' + (code ? c(code, clipW(head.text, tw)) : clipW(head.text, tw)), ''];
  const keys: Array<string | null> = [null, null];
  const blocks: GBlock[] = graphBlocksFor(laneGraphInput(v, lp), d, o.open, o.now);
  const gw = o.w - 1;
  const natural = graphView(blocks, { w: gw, h: 1000, cursor: null, c, stale: o.stale }).lines.length;
  const gh = graphRoom(natural, o.h - lines.length);
  // with the cursor elsewhere, the columns open on where the action is: the last stage with a running or failed job, else the manual gate waiting
  const profile = releaseProfile(v.project);
  const cells = blocks.flatMap((b) => b.columns.flatMap((col) => col.cells));
  const hot = [...cells].reverse().find((x) => !x.member && (x.tone === 'bad' || x.glyph === '●'))?.key ?? cells.find((x) => x.key === 'job:' + profile?.stagingGate || x.key === 'job:' + profile?.productionGate)?.key ?? null;
  const g = graphView(blocks, { w: gw, h: gh, cursor: o.cursor, c, stale: o.stale, scrollTo: hot });
  const y0 = lines.length;
  for (const l of g.lines) { lines.push(' ' + l); keys.push(null); }
  const hits = g.cells.map((x) => ({ ...x, y: x.y + y0, x0: x.x0 + 1, x1: x.x1 + 1 }));
  lines.push('');
  keys.push(null);
  const rest = laneDetail(v, { w: o.w, h: Math.max(1, o.h - lines.length), cursor: o.cursor, c, now: o.now, stale: o.stale, hint: o.hint, graph: true });
  lines.push(...rest.lines);
  keys.push(...rest.keys);
  return { lines: lines.slice(0, o.h), keys: keys.slice(0, o.h), cells: hits.filter((x) => x.y < o.h) };
}

/**
 * The Agents tab's line for a pinned project: "lokki-caisse   master ⏸ f0caaff3 12m  staging v1.107.0 · 6 waiting", and the
 * short form a list beside the detail can hold ("lokki-caisse ⏸ 12m · v1.107.0 · 6 waiting").
 */
export function releaseLine(v: LaneView, now: number): { text: string; short: string; tone: CiTone | undefined } {
  const full = releaseLineFull(v, now);
  const L = v.lane;
  const m = v.master;
  const st = full.staging.replace(/^staging /, '').replace(/^\? /, '');
  const short = short_(v.project) + ' ' + statusGlyph(L.master.pipelineStatus) + (m?.createdAt ? ' ' + formatAge(Math.max(0, now - m.createdAt)) : '') + ' · ' + st;
  return { text: full.text, short, tone: full.tone };
}
const short_ = (p: string) => p.split('/').pop() || p;

function releaseLineFull(v: LaneView, now: number): { text: string; staging: string; tone: CiTone | undefined } {
  const L = v.lane;
  const m = v.master;
  const parts = [short(v.project).padEnd(13), 'master ' + statusGlyph(L.master.pipelineStatus) + ' ' + sha8(L.master.sha) + (m?.createdAt ? ' ' + formatAge(Math.max(0, now - m.createdAt)) : '')];
  const flight = L.chainInFlight;
  const failed = flight.find((j) => j.status === 'failed');
  let tone: CiTone | undefined = L.master.pipelineStatus === 'failed' ? 'bad' : undefined;
  if (failed) { parts.push('✗ ' + failed.job + ' failed'); tone = 'bad'; }
  else if (flight.length) {
    const eta = chainEta(flight);
    parts.push('→ ' + (flight.some((j) => j.pipeline === 'tag') ? 'production' : 'staging') + ' ' + flight.map((j) => statusGlyph(j.status)).join('').slice(0, 8) + (eta !== null ? ' ~' + fmtDuration(eta) : ''));
    tone = 'wait';
  } else if (!L.notOnStagingKnown) parts.push('staging ' + (L.staging.tag ?? sha8(L.staging.sha)));
  else if (L.notOnStaging.length === 0) {
    const at = deployedAt(v, 'staging');
    parts.push('staging ✓' + (at ? ' ' + ago(now, at) : '') + (L.candidate?.known && L.candidate.notOnProduction.length ? ' · ' + L.candidate.notOnProduction.length + ' not in prod' : ''));
  } else parts.push('staging ' + (L.staging.tag ?? sha8(L.staging.sha)) + ' · ' + L.notOnStaging.length + ' waiting');
  return { text: parts.join('  '), staging: parts[parts.length - 1], tone };
}

/** The status of a job the lane lists (the log pane asks: running, waiting, done). */
export function laneJobStatus(views: Record<string, LaneView> | undefined, jobId: number): string | null {
  for (const v of Object.values(views ?? {})) {
    for (const p of [v.master, v.tag]) {
      const j = p?.jobs?.find((x) => x.id === jobId);
      if (j) return j.status;
    }
  }
  return null;
}
