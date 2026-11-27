/**
 * The release rail (owner-approved mock 2026-11-27): the top of a pinned project's release lane. The default branch's newest commits as a
 * rail — ● the head, │ a commit, ◆ a tagged one with its tag — and per commit: short sha · title · !MR · age · its pipeline (glyph and
 * CI time) · where it stands at the staging gate (‖ waiting / ↷ rides with <head> / ✓ approved hh:mm) · the build / deploy counts of
 * a pipeline whose chain started · [on staging] / [on production] chips; the chain's counts ("builds 6/6 ✓ · deploy 2/2 ✓", a failed job named). Data: the lane's own commits read (ReleaseData.rail), the tags, the
 * positions, the watcher's master runs (release.json) and lot 3's master pipeline list, matched by sha. No call of its own.
 * Under the head, its pipeline's failed jobs (not the chain's): v reads the log, r offers the manual retry.
 */
import { releaseProfile, type RailCommit } from '../gitlab/release.ts';
import { jobNamed, latestJobs, type MasterRun } from '../gitlab/release-watch.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { fmtDuration, type CiTone } from '../gitlab/session.ts';
import type { CiStatus, Job, PipelineRef } from '../gitlab/types.ts';
import { formatAge } from '../render.ts';
import type { RetryTarget } from '../gitlab/retry.ts';
import type { JobRef } from './gltab.ts';
import { clipW, padW, strWidth } from './text.ts';
import { ccSplit, GLYPH_CODE } from './glrow.ts';
import { readableTitle } from '../gitlab/release-read.ts';

/** What the rail reads of a lane (a structural slice of LaneView, so lane.ts and rail.ts do not import each other). */
export interface RailView {
  project: string;
  rail?: RailCommit[];
  runs?: MasterRun[];
  pipelines?: PipelineRef[] | null;
  master: { sha: string; status: CiStatus; jobs: Job[] | null; webUrl: string; createdAt: number | null } | null;
  tag: { sha: string; ref: string; jobs: Job[] | null } | null;
  tags: Array<{ name: string; sha: string }>;
  base: string | null;
  staging: { sha: string | null; at?: number };
  production: { sha: string | null };
  notOnStaging: Array<{ sha: string }>;
  notOnStagingKnown: boolean;
  /** Names of the chain jobs the lane's RELEASE IN FLIGHT block already shows. */
  chainJobs: string[];
  owners: Record<number, { id: string; number: number; title: string }>;
}

export interface RailRow {
  key: string | null;
  text: string;
  tone?: CiTone;
  dim?: boolean;
  bold?: boolean;
  url?: string | null;
  job?: JobRef;
  agent?: { id: string; number: number; title: string };
  retry?: { target: RetryTarget; verdict: string };
  /** Drawn as is: its columns line up (the lane's other lines collapse their spaces). */
  raw?: boolean;
  /** The text in painted pieces ([text, SGR code]): only glyphs coloured, sha / type / !mr / age dim. */
  spans?: Array<[string, string]>;
}

/** The rail's title column (the conventional-commit type has its own). */
export const RAIL_TITLE_W = 34;
/** Under this many columns the rail is drawn narrow. */
export const RAIL_WIDE = 110;

/** The gate cell: its leading glyph coloured, the words default. */
const gateSpans = (s: string): Array<[string, string]> => {
  const g = [...s][0] ?? '';
  return GLYPH_CODE[g] ? [[g, GLYPH_CODE[g]], [s.slice(g.length) + ' ', '']] : [[s + ' ', '']];
};

const sha8 = (s: string | null | undefined) => (s ? s.slice(0, 8) : '?');
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const clean = (s: string) => sanitize(s).replace(/\s+/g, ' ').trim();
// a pipeline that stops on its manual gate is green CI (the gate column says it waits)
const G: Record<string, string> = { success: '✓', failed: '✗', canceled: '⊘', skipped: '⊘', manual: '✓', running: '●', pending: '○', created: '○', preparing: '○', scheduled: '○', waiting_for_resource: '○' };
const glyph = (s: string | null | undefined) => (s ? G[s] ?? '?' : '·');

/** One group's count in words: "builds 6/6 ✓", "builds 4/6 ●", "builds 5/6 ✗ (build:ios)" (failed jobs named, two at most). Skipped jobs are not counted. */
function countCell(label: string, jobs: Job[]): string {
  const jobsIn = jobs.filter((j) => j.status !== 'skipped');
  if (!jobsIn.length) return '';
  const done = jobsIn.filter((j) => j.status === 'success').length;
  const failed = jobsIn.filter((j) => j.status === 'failed');
  const state = failed.length ? '✗ (' + failed.slice(0, 2).map((j) => j.name).join(', ') + (failed.length > 2 ? ' +' + (failed.length - 2) : '') + ')'
    : jobsIn.some((j) => j.status === 'running') ? '●' : done === jobsIn.length ? '✓' : jobsIn.some((j) => j.status === 'manual') ? '⏸' : '○';
  return label + ' ' + done + '/' + jobsIn.length + ' ' + state;
}

/** Build and deploy counts of a pipeline whose chain started ("builds 6/6 ✓ · deploy 2/2 ✓"); '' while they all wait. */
export function chainCells(jobs: Job[] | null | undefined): string {
  const latest = latestJobs(jobs);
  const pkg = latest.filter((j) => (j.stage === 'package' || /^build:(ios|android|macos|windows)\b/.test(j.name)) && !/preview/.test(j.name));
  const dep = latest.filter((j) => j.stage === 'deploy' || /^deploy:/.test(j.name));
  if (![...pkg, ...dep].some((j) => j.status !== 'created' && j.status !== 'manual' && j.status !== 'skipped')) return '';
  return [countCell('builds', pkg), countCell('deploy', dep)].filter(Boolean).join(' · ');
}

/** The verdict a master job's retry line names, from the earlier master runs of the same job. */
export function masterVerdict(name: string, runs: MasterRun[] | undefined, pipelineId: number | null): string {
  const before = (runs ?? []).filter((r) => r.id !== pipelineId).map((r) => r.jobs.find((j) => j.n === name)?.s).filter((s): s is CiStatus => !!s);
  if (before[0] === 'failed') return 'also red on master — not yours';
  if (before.slice(1).includes('failed') && before[0] === 'success') return 'known flake';
  return 'new failure';
}

/** Pure: the rail's lines (header, one per commit, the head's failed jobs). Keys "r:<sha>" and "rj:<job name>". */
export function railRows(v: RailView, now: number, w?: number): RailRow[] {
  // a pane under RAIL_WIDE columns drops the sha and type columns and narrows the title, so the gate and the [on staging] chips stay in view
  const narrow = w !== undefined && w < RAIL_WIDE;
  const titleW = narrow ? Math.max(12, Math.min(RAIL_TITLE_W, w - 40)) : RAIL_TITLE_W;
  const rail = v.rail ?? [];
  if (!rail.length) return [];
  const profile = releaseProfile(v.project);
  const gate = profile?.stagingGate;
  const out: RailRow[] = [];
  out.push({ key: null, text: 'RAIL  ' + (profile?.defaultBranch ?? 'master') + ' → staging → production  ([on staging] / [on production] mark where each stands)', bold: true });
  const head = rail[0];
  const sIdx = v.staging.sha ? rail.findIndex((c) => c.sha === v.staging.sha) : -1;
  const pIdx = v.production.sha ? rail.findIndex((c) => c.sha === v.production.sha) : -1;
  const waiting = new Set(v.notOnStaging.map((c) => c.sha));
  const headSnap = v.master && v.master.sha === head.sha ? v.master : null;
  for (let i = 0; i < rail.length; i++) {
    const c = rail[i];
    const tags = v.tags.filter((t) => t.sha === c.sha).map((t) => t.name);
    const run = (v.runs ?? []).filter((r) => r.sha === c.sha).sort((a, b) => b.id - a.id)[0];
    const listed = (v.pipelines ?? []).filter((p) => p.sha === c.sha).sort((a, b) => b.id - a.id)[0];
    const status: CiStatus | null = (i === 0 && headSnap ? headSnap.status : null) ?? run?.status ?? listed?.status ?? null;
    const ci = status ? glyph(status) + (run?.ciSecs != null ? ' ' + fmtDuration(run.ciSecs) : status === 'running' && (run?.createdAt ?? listed?.createdAt) ? ' ' + fmtDuration(Math.round((now - (run?.createdAt ?? listed!.createdAt!)) / 1000)) : '') : '·';
    // where it stands at the staging gate
    let gateText = '';
    let tone: CiTone | undefined;
    const notOnStaging = sIdx >= 0 ? i < sIdx : v.notOnStagingKnown && waiting.has(c.sha);
    if (gate) {
      if (i === 0 && headSnap && notOnStaging) {
        const g = jobNamed(headSnap.jobs, gate);
        if (!g) gateText = '‖ ' + gate + ' (jobs not read yet)';
        else if (g.status === 'manual') { gateText = '‖ ' + gate + ' waiting'; tone = 'wait'; }
        else if (g.status === 'success') { gateText = '✓ approved' + (g.finishedAt ? ' ' + hhmm(g.finishedAt) : '') + ' · deploying'; tone = 'wait'; }
        else gateText = glyph(g.status) + ' ' + gate + ' ' + g.status;
      } else if (notOnStaging) gateText = '↷ rides with ' + sha8(head.sha);
      else if (i === sIdx) tone = 'ok'; // the [on staging] chip says it
      else if (sIdx >= 0 && i > sIdx) gateText = status === 'manual' ? '↷ not approved' : status === 'success' ? '✓ approved' : '—';
    } else if (i === sIdx) tone = 'ok';
    // the package / deploy cells of a pipeline we hold the jobs of
    const cells = headSnap && headSnap.sha === c.sha ? chainCells(headSnap.jobs) : v.tag && v.tag.sha === c.sha ? chainCells(v.tag.jobs) : '';
    const marks = [i === sIdx ? '[on staging' + (gate && v.staging.at ? ' since ' + hhmm(v.staging.at) : '') + ']' : '', i === pIdx ? '[on production]' : ''].filter(Boolean).join(' ');
    const rail0 = i === 0 ? '●' : tags.length ? '◆' : '│';
    const mr = c.mrIid !== undefined ? '!' + c.mrIid : '';
    const age = c.at !== null ? formatAge(Math.max(0, now - c.at)) : '';
    const a = c.mrIid !== undefined ? v.owners[c.mrIid] : undefined;
    // a merge commit's "Merge branch 'x' into 'master'" reads as its branch; the conventional-commit type gets its own dim column
    const cc = ccSplit(clean(readableTitle(c.title)));
    // a type wider than its column ("refactor", "tolgee") stays in the title
    const { type, rest } = cc.type.length <= 5 ? cc : { type: '', rest: clean(readableTitle(c.title)) };
    const ciGlyph = status ? glyph(status) : '·';
    // what matters most first: a narrow pane clips from the right
    const spans: Array<[string, string]> = [
      [rail0 + ' ', rail0 === '│' ? '90' : ''], ...(narrow ? [] : [[sha8(c.sha) + ' ', '90'], [padW(type, 5) + ' ', '90']] as Array<[string, string]>), [padW(clipW(narrow ? cc.rest : rest, titleW), titleW) + ' ', ''],
      [padW(mr, 6) + ' ', '90'], [padW(age, 4) + ' ', '90'], [ciGlyph, GLYPH_CODE[ciGlyph] ?? ''], [padW(ci.slice(ciGlyph.length), 6) + ' ', '90'],
      ...gateSpans(narrow ? gateText : padW(gateText, !gateText && (tags.length || marks) ? 0 : 26)), // a tagged / chipped row with no gate text pulls its chips next to the CI cell: they are what matters, and a pane clips from the right
      ...(tags.length ? [[' ' + tags.join(' '), ''] as [string, string]] : []), ...(marks ? [[(tags.length ? '  ' : ' ') + marks, '1'] as [string, string]] : []),
      ...(cells ? [['  ' + cells, '90'] as [string, string]] : []), ...(a ? [['  ' + a.number + ' ' + clean(a.title), '36'] as [string, string]] : []),
    ];
    // a row too wide for the pane (tag, chips and the builds count): the builds count goes on its own line under the chips
    let wrapped: { at: number; cells: string } | null = null;
    const cellAt = cells ? spans.findIndex((s) => s[0] === '  ' + cells) : -1;
    if (cellAt > 0 && !narrow && w !== undefined && strWidth(spans.map(([t]) => t).join('')) > w) {
      spans.splice(cellAt, 1);
      const first = spans.findIndex((s) => (tags.length && s[0] === ' ' + tags.join(' ')) || (!!marks && s[0].endsWith(marks)));
      wrapped = { at: strWidth(spans.slice(0, Math.max(0, first)).map(([t]) => t).join('')) + 1, cells };
    }
    while (spans.length && !spans[spans.length - 1][0].trim()) spans.pop();
    const last = spans[spans.length - 1];
    if (last) last[0] = last[0].replace(/\s+$/, '');
    const text = spans.map(([t]) => t).join('');
    const url = v.base ? (c.mrIid !== undefined ? v.base + '/-/merge_requests/' + c.mrIid : v.base + '/-/commit/' + c.sha) : null;
    out.push({ key: 'r:' + c.sha, raw: true, text, spans, tone: status === 'failed' ? 'bad' : tone, url, ...(a ? { agent: a } : {}) });
    if (wrapped) { const t = '│' + ' '.repeat(Math.max(1, wrapped.at - 1)) + wrapped.cells; out.push({ key: null, raw: true, text: t, spans: [['│', '90'], [t.slice(1), '90']] }); }
    // the head's failed jobs (the chain's own show in RELEASE IN FLIGHT)
    if (i === 0 && headSnap) {
      for (const j of latestJobs(headSnap.jobs)) {
        if (j.status !== 'failed' || j.allowFailure || v.chainJobs.includes(j.name)) continue;
        const target: RetryTarget = { projectPath: v.project, jobId: j.id, name: j.name, stage: j.stage, status: j.status, manual: j.manual };
        const pid = run?.id ?? listed?.id ?? null;
        out.push({ key: 'rj:' + j.name, text: '│   ✗ ' + j.name + (j.duration !== null ? ' · failed after ' + fmtDuration(j.duration) : ' · failed') + (j.failureReason ? ' · ' + j.failureReason : '') + ' · v log · r retry', tone: 'bad', url: j.webUrl, job: { id: j.id, projectPath: v.project, name: j.name, status: j.status }, retry: { target, verdict: masterVerdict(j.name, v.runs, pid) } });
      }
    }
  }
  return out;
}
