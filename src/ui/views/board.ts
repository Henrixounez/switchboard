/**
 * The Board: what needs the user, one line per session, the sessions to resume and the releases; beside the list, the selected
 * row in full, its conversation first. Pure: model() turns the collector's facts into a small screen model; the queue, the ship track, the
 * release lanes and the group order are the existing ones, not worked out again.
 */
import { DEFAULT_PHASES, type PhaseId } from '../../config.ts';
import { channelLive, channelRequest } from '../../dash/channel.ts';
import { phaseChoices, type Cmd, type Key, type PhaseChoice } from '../../dash/keys.ts';
import { MIN_SAMPLES, type GlMr } from '../../dash/gltab.ts';
import { chainEta, playCommand, type LaneView } from '../../dash/lane.ts';
import { dashSettings } from '../../dash/settings.ts';
import { jobProgress } from '../../dash/shipping.ts';
import { shipOf, type Ship } from '../../dash/ship.ts';
import { stationsOf, nowPhrase } from '../../dash/board.ts';
import { clipW, strWidth } from '../../dash/text.ts';
import { layoutItems, rowState, type DashRow } from '../../dash/view.ts';
import { linkKey, rowLinks, type RowLink } from '../../gitlab/links.ts';
import { jobNamed } from '../../gitlab/release-watch.ts';
import type { CiEntry } from '../../gitlab/rows.ts';
import { isBotAuthor } from '../../gitlab/rules.ts';
import { median } from '../../gitlab/session.ts';
import type { Mr } from '../../gitlab/types.ts';
import type { Recap } from '../../dash/recap.ts';
import { cleanNext, type ResumeEntry } from '../../history/resume.ts';
import { formatAge, formatDuration } from '../../render.ts';
import { stripLeadingEmoji } from '../../phase.ts';
import type { ChannelPending } from '../../channel/state.ts';
import { sanitize } from '../../gitlab/sanitize.ts';
import { Canvas } from '../canvas.ts';
import { divide, drawRows, heading, row, split, type Row, type Seg } from '../list.ts';
import { CORD, INK } from '../theme.ts';
import type { Act, Command, Drawn, Hit, Source, Step, View, ViewId } from '../view.ts';
import {
  actionItems, drawDetail, fitTitle, hardWrap, hhmm, jobBar, lineCommands, money, one, plural, replyAct, sendAct, toneColor,
  type Cord, type JobBar, type LineInfo, type MrView, type RedView, type RequestView, type ResumeInfo, type Target, type Tone,
} from './line.ts';

export interface Call {
  id: string;
  type: 'ask' | 'gate' | 'red' | 'failed' | 'master' | 'reviews';
  /** The line the card is about: highlighted with it, opened by the right arrow. */
  lineId: string | null;
  head: string;
  age: string;
  sub: string;
  main: string;
  request: RequestView | null;
  copy: { text: string; label: string } | null;
  url: string | null;
  project: string | null;
  reviews: Array<{ who: string; title: string; url: string | null }>;
  /** A gate: where it deploys, the job to play and what waits behind it. */
  gate?: { where: string; job: string; items: Array<{ iid: number | null; title: string }> };
}

export interface StatusInfo {
  workMs: number | null;
  cost: number | null;
  unread: number;
  update: string | null;
  /** "3 services on" from the services page's reading, else the sessions' running dev stacks; null when neither knows. */
  services: string | null;
  gitlab: { text: string; tone: 'mut' | 'wait' | 'bad' };
  warning: string | null;
  quiet: boolean;
}

type Ordered = Array<{ header: string } | { id: string }>;

/** Where one project's release stands, in a line; its detail lists what waits. */
export interface Release {
  project: string;
  name: string;
  /** "prod v1.2.0", empty when the tag is not read. */
  prod: string;
  say: string;
  tone: Tone;
  /** Jobs of the deployment in flight. */
  jobs: Array<{ job: string; status: string }>;
  url: string | null;
  staging: Array<{ iid: number | null; title: string }>;
  production: Array<{ iid: number | null; title: string }>;
}

export interface BoardModel {
  now: number;
  grouping: 'state' | 'project';
  lines: LineInfo[];
  /** The session order for each grouping, with and without archived sessions, as the current list lays it out. */
  orders: Record<string, Ordered>;
  resume: ResumeInfo[];
  calls: Call[];
  releases: Release[];
  status: StatusInfo;
  phases: PhaseChoice[];
  /** gitlab.writeActions: whether the merge request edits can run. */
  writes: boolean;
  peek: Source['peek'];
}

export interface BoardState {
  sel: string | null;
  /** The item the user moved to, opened or called; null or another than `sel` while the view picked for them. */
  chosen: string | null;
  /** Where the selection was in the list: it moves to the neighbour when its item leaves. */
  at: number;
  /** The id whose detail has the keys (a session, "mr:<key>" or "res:<id>"): drawn in place, alone on a narrow window. */
  open: string | null;
  /** The opened line's action list, shown by `;`. */
  menu: boolean;
  action: number;
  /** Lines of the conversation scrolled up from the newest. */
  scroll: number;
  /** The last draw folded the sessions to resume, or the merge requests with no session, into one row: they did not fit. */
  foldResume: boolean;
  foldLoose: boolean;
  filter: string;
  showArchived: boolean;
  showDismissed: boolean;
  group: 'state' | 'project' | null;
  /** The permission request whose whole text the last draw put on screen: a and d answer no other. */
  shown: string | null;
}

// ---------- model ----------

const short = (p: string) => p.split('/').pop() || p;
const redAt = (mr: Mr | null) => mr?.pipeline?.finishedAt ?? mr?.pipeline?.createdAt ?? null;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** The call as it will run. Incomplete when the preview was cut, is not the arguments, or holds characters that do not show. */
export function requestView(p: ChannelPending): RequestView {
  let parsed: unknown = null;
  try { parsed = JSON.parse(p.input_preview); } catch { /* cut mid-string: not the whole call */ }
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  let text = p.input_preview;
  let cut = !obj;
  if (obj) {
    const str = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
    const command = typeof obj.command === 'string' ? obj.command : null;
    const rest = Object.entries(obj).filter(([k, v]) => !(command !== null && (k === 'command' || (k === 'description' && v === p.description))));
    text = [...(command !== null ? [command] : []), ...rest.map(([k, v]) => k + ': ' + str(v))].join('\n');
    cut = !text || Object.values(obj).some((v) => str(v).endsWith('…'));
  }
  const clean = sanitize(text);
  return { id: p.request_id, tool: one(p.tool_name), text: clean, complete: !cut && clean === text };
}

function jobsOf(mr: Mr, gl: GlMr | null): JobBar[] {
  const rest = [...(gl?.jobs ?? []), ...Object.values(gl?.childJobs ?? {}).flat()];
  const listed = (mr.pipeline?.stages ?? []).flatMap((s) => s.jobs);
  const names = new Set(listed.map((j) => j.name));
  const children = Object.values(gl?.childJobs ?? {}).flat().filter((j) => !names.has(j.name));
  return [...listed, ...children].filter((j) => !j.retried && j.status !== 'skipped').map((j) => {
    const r = rest.find((x) => x.id !== null && x.id === j.id);
    return { stage: one(j.stage), name: one(j.name), status: j.status, startedAt: j.startedAt ?? r?.startedAt ?? null, duration: j.duration ?? r?.duration ?? null };
  });
}

function redView(ci: CiEntry | null, gl: GlMr | null, mr: Mr | null): RedView | null {
  const red = ci?.view.red;
  if (!red || !mr) return null;
  const c = red.cases[0];
  return {
    job: one(red.job) + (red.more ? ' and ' + red.more + ' more' : ''),
    verdict: one(red.verdict.text),
    alsoOnMaster: red.masterJob === true || red.cases.some((x) => x.masterFails > 0),
    alsoOn: red.alsoOn,
    spec: c ? one(c.classname || c.name) : null,
    trace: gl?.trace ?? [],
    jobs: jobsOf(mr, gl),
    failedAt: redAt(mr),
  };
}

function mrView(link: RowLink, gl: GlMr | null, own: { id: string; ci: CiEntry | null } | null): MrView {
  const mine = own?.ci && linkKey(own.ci.mr.projectPath, own.ci.mr.iid) === link.key ? own.ci : null;
  const ci = mine ?? gl?.ci ?? null;
  const mr = gl?.mr ?? mine?.mr ?? null;
  return {
    key: mr?.key ?? link.key,
    iid: link.iid,
    title: one(link.title ?? mr?.title),
    url: link.url ?? mr?.webUrl ?? null,
    state: one(link.state),
    open: link.open,
    project: link.projectPath,
    ciId: mine ? own!.id : gl?.ci ? 'mr:' + gl.mr.key : null,
    snoozed: !!ci?.snoozed,
    retryAllowed: !!ci?.view.red?.retryCmd,
    unresolved: mr?.discussions.unresolved ?? 0,
    red: redView(ci, gl, mr),
    jobs: mr ? jobsOf(mr, gl) : [],
    progress: jobProgress(mr?.pipeline),
  };
}

/** How long the pipeline still has, by the project's green runs; else how many of its jobs are done. */
function progressNote(mr: Mr, history: number[] | undefined, now: number): string {
  const p = mr.pipeline;
  const from = p?.startedAt ?? p?.createdAt ?? null;
  const usual = history && history.length >= MIN_SAMPLES ? median(history) : null;
  if (usual !== null && from !== null) {
    const left = usual - (now - from) / 1000;
    if (left > 60) return 'about ' + Math.round(left / 60) + ' min left';
    if (left > 0) return 'under a minute left';
  }
  const done = jobProgress(p);
  return done ? done.done + ' of ' + done.total + ' jobs done' : 'checks running';
}

/** Where a merge request's cord ends and what happens next, from the ship track (the Board's stations) and the fleet's facts. */
export function cordOfMr(link: RowLink, ship: Ship | null, mr: Mr | null, o: { now: number; etaAt?: number | null; history?: number[]; red?: RedView | null }): Cord {
  const [, ci, train, master, staging, prod] = stationsOf(link, ship).map((s) => s.g);
  const c = (at: number, end: Cord['end'], note: string, tone: Tone = end === '✗' ? 'bad' : end === '◐' ? 'run' : null): Cord => ({ at, end, note, bad: end === '✗', dashed: false, tone });
  if (link.open) {
    if (mr?.train || train === '◐') return c(3, '◐', o.etaAt ? 'lands ' + hhmm(o.etaAt) : 'on the train' + (mr?.train ? ', car ' + mr.train.position : ''));
    if (ci === '✗' || link.urgency === 'red') return c(1, '✗', o.red?.alsoOnMaster ? 'also red on master' : 'checks failed');
    if (mr?.conflicts) return c(1, '‖', 'conflicts, needs a rebase', 'bad');
    if (ci === '◐') return c(1, '◐', mr ? progressNote(mr, o.history, o.now) : 'checks running');
    if (ci === '‖') return c(1, '‖', 'waits on a manual job');
    if (ci === '✓') {
      if (mr?.draft) return c(2, '‖', 'still a draft');
      const open = mr?.discussions.unresolved ?? 0;
      if (open) return c(2, '‖', plural(open, 'thread') + ' to answer', 'wait');
      if (mr?.approved) return c(2, '‖', 'approved, ready to merge', 'ok');
      return c(2, '●', 'waits for a reviewer');
    }
    return c(1, '○', 'no pipeline yet');
  }
  if (link.urgency !== 'merged' || !ship) return c(0, '○', one(link.state));
  if (ship.onProduction === true) return c(5, '●', 'on production');
  if (prod === '‖') return c(5, '‖', 'production waits for you', 'wait');
  if (prod === '◐') return c(5, '◐', 'releasing');
  if (staging === '✓') return c(4, '●', 'on staging');
  if (staging === '‖') return c(4, '‖', 'waits for you', 'wait');
  if (staging === '◐') return c(4, '◐', 'deploying to staging');
  if (staging === '✗') return c(4, '✗', 'staging deploy failed');
  if (master === '✗') return c(3, '✗', 'master failed');
  if (master === '◐') return c(3, '◐', 'master pipeline running');
  return c(3, '●', 'merged');
}

function askWords(kind: string | undefined, tool: string | undefined): string {
  if (kind === 'question' || kind === 'elicitation') return 'asks a question';
  if (kind === 'plan') return 'waits for plan approval';
  if (tool === 'Bash' || (kind === 'permission' && !tool)) return 'asks to run a command';
  return tool ? 'asks to use ' + tool : 'needs you';
}

function subOf(r: DashRow, request: RequestView | null, now: number): string {
  const s = r.s;
  if (r.shipping) return one(r.shipping.detail);
  // a cloud session's own words say more than "finished" or "working"
  if (s.cloud && s.state !== 'needs-you' && s.lastMessage) return one(s.lastMessage);
  if (s.state === 'needs-you') return askWords(s.reason?.kind, request?.tool ?? s.reason?.tool);
  if (s.state === 'idle') return 'idle for ' + formatAge(Math.max(0, now - s.since));
  if (s.state === 'done') return 'finished';
  if (s.state === 'failed' || s.state === 'stuck') return s.state + (s.reason?.detail ? ': ' + one(s.reason.detail) : '');
  return one(nowPhrase(r));
}

/** A cloud session's phase: what its merge request says, else the emoji its title carries (nothing of what it does reaches sb). */
function cloudPhase(link: RowLink | null, mr: Mr | null, titled: string, emoji: Record<PhaseId, string>): string {
  if (link && !link.open && link.urgency === 'merged') return emoji.merged;
  if (link?.open) return mr?.conflicts ? emoji.conflicts : link.urgency === 'red' ? emoji['pipeline-red'] : emoji.shipping;
  return titled;
}

function sessionLine(r: DashRow, src: Source, fleet: Map<string, GlMr>): LineInfo {
  const s = r.s;
  const links = r.links ?? [];
  const ship = r.ship?.[0] ?? null;
  const link = (ship ? links.find((l) => l.key === ship.key) : links.find((l) => l.open)) ?? null;
  const own = { id: s.id, ci: r.ci ?? null };
  const mrs = links.map((l) => mrView(l, fleet.get(l.key) ?? null, own));
  const mr = link ? mrs[links.indexOf(link)] : null;
  const pending = channelLive(r) ? channelRequest(r) : null;
  const request = pending ? requestView(pending) : null;
  const raw = link ? fleet.get(link.key)?.mr ?? (r.ci && linkKey(r.ci.mr.projectPath, r.ci.mr.iid) === link.key ? r.ci.mr : null) : null;
  const state = rowState(r);
  const cord: Cord = link
    ? cordOfMr(link, ship, raw, { now: src.now, etaAt: r.etaAt, history: raw ? src.gl?.history.pipelines[raw.projectPath] : undefined, red: mr?.red })
    : { at: 0, end: s.state === 'idle' ? '○' : s.state === 'failed' || s.state === 'stuck' ? '✗' : s.state === 'needs-you' ? '‖' : '●', note: '', bad: s.state === 'failed' || s.state === 'stuck', dashed: s.state === 'idle', tone: null };
  const emoji = s.cloud ? cloudPhase(link, raw, s.cloud.phase ?? '', { ...DEFAULT_PHASES.emoji, ...src.cfg.phases?.emoji }) : s.phase?.emoji ?? '';
  return {
    id: s.id, kind: 'session', n: s.number, emoji,
    // the column says the phase: an emoji still in the name (Claude Code renames only at the next prompt) would be a second, older one
    title: one(emoji ? stripLeadingEmoji(s.title) : s.title),
    cloud: !!s.cloud, about: s.cloud ? one(s.lastMessage) : '', project: r.groupLabel, worktree: r.info?.worktree ?? null, branch: r.info?.branch ? one(r.info.branch) : null, state, stateWord: state, sub: subOf(r, request, src.now),
    doing: s.state === 'working' ? one(s.reason?.kind === 'background' ? s.reason.detail : s.summary) : '',
    cost: r.costUsd, ctxPct: r.ctxPct, ctxTokens: r.ctxTokens, coldInMs: r.coldInMs ?? null, coldMin: r.coldMin,
    since: s.since, lastActivityAt: s.lastActivityAt, helpers: s.workers, background: s.backgroundTasks,
    ports: Object.values(r.info?.devStack?.ports ?? {}).map((p) => ':' + p),
    next: cleanNext(r.info?.handoff?.nextStep), phase: s.phase?.id ?? null, unseen: s.unseen, pinned: r.pinned, archived: r.archived,
    channel: channelLive(r), channelUnproven: !!r.channel && !channelLive(r), shares: r.info?.collision?.sharedFiles.length ? r.info.collision.otherSessionIds.length : 0, request,
    wants: s.state === 'needs-you' && !request
      ? { what: 'It ' + askWords(s.reason?.kind, s.reason?.tool), text: sanitize(s.reason?.detail ?? '') || (s.cloud ? 'Read it in the Claude app.' : 'Read it in its tab.') }
      : null,
    cord, mr, mrs,
  };
}

function mrLine(id: string, view: MrView, cord: Cord, sub: string): LineInfo {
  return {
    id, kind: 'mr', n: null, emoji: '', title: view.title || '!' + view.iid, project: short(view.project), worktree: null, branch: null,
    state: 'mr', stateWord: view.state, sub, doing: '', cost: null, ctxPct: null, ctxTokens: null, coldInMs: null, coldMin: null, since: null, lastActivityAt: null,
    helpers: 0, background: 0, ports: [], next: null, phase: null, unseen: false, pinned: false, archived: false, channel: false, channelUnproven: false, shares: 0,
    request: null, wants: null, cord, mr: view, mrs: [view],
  };
}

const weekday = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'long' });
const endedOn = (at: number, now: number) => (new Date(at).toDateString() === new Date(now).toDateString() ? 'session ended today' : 'session ended ' + weekday(at));

/** The own merge requests no listed session carries: the open ones of the fleet, then merged ones a session left short of staging. */
function orphanLines(src: Source, rows: DashRow[]): LineInfo[] {
  const now = src.now;
  const owned = new Set(rows.flatMap((r) => (r.links ?? []).map((l) => l.key)));
  const ended = new Map(src.col.resume.flatMap((e) => e.mrs.map((m) => [m.key, e] as const)));
  const out: LineInfo[] = [];
  for (const g of src.gl?.mrs ?? []) {
    const key = linkKey(g.mr.projectPath, g.mr.iid);
    if (g.agent || owned.has(key)) continue;
    owned.add(key);
    const link = rowLinks([{ session: '', project: g.mr.projectPath, iid: g.mr.iid, key, source: 'branch', at: now }], [g.mr], {})[0];
    const view = mrView(link, g, null);
    const cord = cordOfMr(link, shipOf({ link, mr: g.mr, merged: null, lane: null, masterPipes: null, now }), g.mr, { now, history: src.gl?.history.pipelines[g.mr.projectPath], red: view.red });
    const e = ended.get(key);
    out.push(mrLine('mr:' + view.key, view, cord, e ? endedOn(e.endedAt, now) : 'no session'));
  }
  for (const e of src.col.resume) {
    for (const m of e.mrs) {
      if (m.status !== 'merged-not-staging' || owned.has(m.key)) continue;
      owned.add(m.key);
      const project = m.key.slice(0, m.key.lastIndexOf('!'));
      const lane = Object.values(src.gl?.lanes ?? {}).find((v) => v.project.toLowerCase() === project)?.lane;
      const gate = lane?.master.gate?.status === 'manual' && lane.notOnStaging.some((c) => c.mrIid === m.iid);
      const failed = m.tone === 'bad';
      const cord: Cord = failed ? { at: 4, end: '✗', note: 'staging failed', bad: true, dashed: false, tone: 'bad' }
        : gate ? { at: 4, end: '‖', note: 'waits for you', bad: false, dashed: false, tone: 'wait' }
        : { at: 3, end: '●', note: 'merged, not on staging', bad: false, dashed: false, tone: null };
      const view: MrView = { key: m.key, iid: m.iid, title: one(m.title), url: m.url, state: 'merged', open: false, project, ciId: null, snoozed: false, retryAllowed: false, unresolved: 0, red: null, jobs: [], progress: null };
      out.push(mrLine('mr:' + m.key, view, cord, endedOn(e.endedAt, now)));
    }
  }
  return out;
}

/** A manual gate with merges behind it waits on the user. Its play command is copied, never run. */
function gateCalls(lanes: Record<string, LaneView>, now: number): Call[] {
  const out: Call[] = [];
  for (const v of Object.values(lanes)) {
    const cand = v.lane.candidate;
    const sides = [
      { gate: v.lane.master.gate, behind: v.lane.notOnStaging, where: 'staging', pipes: [v.master] },
      // the production gate sits on the candidate's tag pipeline, or on the default branch's
      { gate: cand?.gate ?? null, behind: cand?.notOnProduction ?? [], where: 'production', pipes: [v.tag && v.tag.ref === cand?.tag ? v.tag : null, v.master] },
    ];
    for (const { gate, behind, where, pipes } of sides) {
      const n = behind.length;
      if (gate?.status !== 'manual' || !n) continue;
      const pipe = pipes.find((p) => p && jobNamed(p.jobs, gate.job)) ?? null;
      const job = jobNamed(pipe?.jobs, gate.job);
      const at = pipe?.createdAt ?? pipes.find((p) => p)?.createdAt ?? null;
      out.push({
        id: 'call:gate:' + where + ':' + v.project, type: 'gate', lineId: null, head: short(v.project), age: at === null ? '' : formatAge(Math.max(0, now - at)),
        main: n === 1 ? '1 merge is ready' : n + ' merges ready', sub: 'for ' + where, request: null, url: job?.webUrl ?? pipe?.webUrl ?? null, project: v.project, reviews: [],
        copy: job && job.id !== null ? { text: playCommand(v.project, job.id), label: 'the play command of ' + one(gate.job) } : null,
        gate: { where, job: one(gate.job), items: behind.map((c) => ({ iid: c.mrIid ?? null, title: one(c.title) })) },
      });
    }
  }
  return out;
}

/**
 * The review requests people made: a bot's never counts. The recap holds them all; without it only the GitLab section's first
 * five are known, and the card says how many it could not list.
 */
function reviewCall(src: Source, recap: Recap | null): Call | null {
  if (!src.gl) return null;
  const lines = src.gl.lines.filter((l) => l.ref?.kind === 'todo');
  const asked = recap
    ? recap.forMe.map((t) => ({ who: t.author, title: t.ref + ' ' + one(t.title), url: t.url || null }))
    : lines.flatMap((l) => {
      const m = /^todo: !(\S+) (\S+) (.*?) — .*? by @(\S+)$/.exec(l.text);
      return m ? [{ who: m[4], title: '!' + m[1] + ' ' + one(m[3]), url: l.url ?? null }] : [];
    });
  const people = asked.filter((r) => !isBotAuthor(r.who));
  const unlisted = recap ? 0 : Math.max(0, src.gl.counts.reviews - lines.length);
  if (!people.length && !unlisted) return null;
  return {
    id: 'call:reviews', type: 'reviews', lineId: null, age: '', request: null, copy: null, url: null, project: null, reviews: people,
    head: people.length ? people.length + (unlisted ? '+ reviews' : people.length === 1 ? ' review' : ' reviews') : 'Reviews',
    main: people.length ? [...new Set(people.map((p) => p.who).filter(Boolean))].join(', ') : unlisted + ' not listed',
    sub: !people.length ? 'asked of you' : unlisted ? unlisted + ' more not listed' : 'asked by people',
  };
}

/** One lane in a few words: a failure, a deployment on its way, else how much waits to ship. */
function release(v: LaneView): Release {
  const L = v.lane;
  const commits = (list: ReadonlyArray<{ mrIid?: number; title: string }>) => list.map((c) => ({ iid: c.mrIid ?? null, title: one(c.title) }));
  const flight = L.chainInFlight;
  const failed = flight.find((j) => j.status === 'failed')?.job ?? L.failedRelease?.jobs[0];
  const waiting = L.notOnStaging.length;
  const unprod = L.candidate?.known ? L.candidate.notOnProduction.length : 0;
  let say = waiting ? waiting + ' to ship' : unprod ? unprod + ' not in prod' : L.notOnStagingKnown ? 'staging up to date' : L.staging.tag ? 'staging ' + L.staging.tag : '';
  let tone: Tone = null;
  if (failed) { say = one(failed) + ' failed'; tone = 'bad'; }
  else if (flight.length) {
    const eta = chainEta(flight);
    say = 'deploying to ' + (flight.some((j) => j.pipeline === 'tag') ? 'production' : 'staging') + (eta !== null ? ', ' + formatDuration(eta * 1000) + ' left' : '');
    tone = 'run';
  }
  return {
    project: v.project, name: short(v.project), prod: L.production.tag ? 'prod ' + one(L.production.tag) : '', say, tone,
    jobs: flight.map((j) => ({ job: one(j.job), status: j.status })), url: v.master?.webUrl ?? null,
    staging: commits(L.notOnStaging), production: commits(L.candidate?.known ? L.candidate.notOnProduction : []),
  };
}

/** The calls, in the order the cards stand: what a session asks, release gates, red checks, failures, people's reviews. */
function buildCalls(src: Source, lines: LineInfo[], recap: Recap | null): Call[] {
  const now = src.now;
  const byId = new Map(lines.map((l) => [l.id.toLowerCase(), l]));
  const seen = new Set<string>();
  const age = (at: number | null) => (at === null ? '' : formatAge(Math.max(0, now - at)));
  const asks: Call[] = [];
  const reds: Call[] = [];
  const base = { request: null, copy: null, url: null, project: null, reviews: [] };
  for (const e of src.ctx.queue) {
    if (e.kind === 'needs-you' || e.kind === 'unseen-failed') {
      const l = byId.get(e.id.toLowerCase());
      if (!l || seen.has(l.id)) continue;
      seen.add(l.id);
      const ask = e.kind === 'needs-you';
      asks.push({
        ...base, id: 'call:' + l.id, type: ask ? 'ask' : 'failed', lineId: l.id, head: l.n + ' ' + l.title, age: age(l.since),
        sub: ask ? (l.request?.tool === 'Bash' || l.sub === 'asks to run a command' ? 'wants to run' : l.sub) : 'session ' + l.state,
        main: ask ? l.request?.text ?? l.wants?.text ?? '' : l.sub, request: l.request,
      });
    } else if (e.kind === 'red-mr') {
      const id = e.id.toLowerCase();
      const l = byId.get(id) ?? lines.find((x) => x.mrs.some((m) => 'mr:' + m.key.toLowerCase() === id));
      if (!l || seen.has(l.id)) continue;
      seen.add(l.id);
      const m = l.mrs.find((x) => 'mr:' + x.key.toLowerCase() === id) ?? l.mr;
      if (!m) continue;
      const g = src.gl?.mrs.find((x) => x.mr.key === m.key);
      reds.push({
        ...base, id: 'call:' + l.id, type: 'red', lineId: l.id, head: '!' + m.iid + ' ' + m.title, age: age(redAt(g?.mr ?? null)), main: 'checks failed',
        sub: m.red?.alsoOnMaster ? 'also red on master' : l.n === null ? 'no session owns it' : 'session ' + l.n, url: m.url,
      });
    } else if (e.kind === 'red-master') {
      const project = e.id.slice(e.id.indexOf(':') + 1);
      const target = src.ctx.gl.find((t) => t.key === e.id);
      reds.push({ ...base, id: 'call:' + e.id, type: 'master', lineId: null, head: short(project), age: '', main: target?.releaseFailed ? 'release failed' : 'master is red', sub: target?.releaseFailed ? one(target.releaseFailed) : 'the default branch', url: target?.url ?? null, project });
    }
  }
  const review = reviewCall(src, recap);
  return [...asks, ...gateCalls(src.gl?.lanes ?? {}, now), ...reds, ...(review ? [review] : [])];
}

function statusInfo(src: Source, rows: DashRow[], recap: Recap | null): StatusInfo {
  const col = src.col;
  const costs = rows.flatMap((r) => (typeof r.costToday === 'number' ? [r.costToday] : []));
  const stacks = new Set(rows.filter((r) => r.info?.devStack?.running).map((r) => r.s.cwd)).size;
  const h = col.health;
  const age = h?.ageMs ?? null;
  const gitlab: StatusInfo['gitlab'] = !src.gl && !h ? { text: 'GitLab off', tone: 'mut' }
    : h?.auth ? { text: '✗ GitLab sign-in failed', tone: 'bad' }
    : age === null ? { text: 'GitLab not read yet', tone: 'wait' }
    : h!.stale === 'fresh' ? { text: 'GitLab read ' + formatAge(age) + ' ago', tone: 'mut' }
    : { text: '‖ GitLab data ' + formatAge(age) + ' old', tone: 'wait' };
  return {
    workMs: recap ? recap.activeMs : null,
    cost: recap?.costUsd ?? (costs.length ? costs.reduce((a, b) => a + b, 0) : null),
    unread: col.inbox.filter((e) => !e.read).length,
    update: col.codeChanged ? 'reload ready' : (col.update?.behind ?? 0) > 0 ? 'update ready' : null,
    services: col.services ? plural(col.services.rows.filter((r) => r.state === 'up').length, 'service') + ' on' : stacks ? plural(stacks, 'dev stack') + ' up' : null,
    gitlab,
    warning: col.warning,
    quiet: col.quiet,
  };
}

function orders(rows: DashRow[]): Record<string, Ordered> {
  const out: Record<string, Ordered> = {};
  for (const group of ['state', 'project'] as const) {
    for (const archived of [false, true]) {
      out[group + ':' + archived] = layoutItems(rows, group, archived).flatMap((it): Ordered =>
        it.kind === 'header' ? [{ header: group === 'state' || it.label === 'PINNED' ? cap(it.label) : it.label }] : it.kind === 'row' ? [{ id: it.row.s.id }] : []);
    }
  }
  return out;
}

function resumeInfo(e: ResumeEntry): ResumeInfo {
  const emoji = e.phase ?? '';
  return {
    id: e.id, title: one(emoji ? stripLeadingEmoji(e.title) : e.title), emoji, folder: short(e.cwd), endedAt: e.endedAt, next: cleanNext(e.next),
    mrText: e.mr ? one(e.mr.text) : null, mrBad: e.mr?.tone === 'bad', lastState: e.lastState, dismissed: e.dismissed,
    mr: e.mr ? { key: e.mr.key, iid: e.mr.iid, url: e.mr.url } : null,
  };
}

function model(src: Source): BoardModel {
  const rows = src.col.rows.filter((r) => r.s.state !== 'ended');
  const fleet = new Map((src.gl?.mrs ?? []).map((g) => [linkKey(g.mr.projectPath, g.mr.iid), g]));
  const lines = [...rows.map((r) => sessionLine(r, src, fleet)), ...orphanLines(src, rows)];
  const recap = src.recap();
  return {
    now: src.now,
    grouping: dashSettings(src.cfg).grouping,
    lines,
    orders: orders(rows),
    resume: src.col.resume.map(resumeInfo),
    calls: buildCalls(src, lines, recap),
    releases: Object.values(src.gl?.lanes ?? {}).map((v) => release(v)),
    status: statusInfo(src, rows, recap),
    phases: phaseChoices({ ...DEFAULT_PHASES.emoji, ...src.cfg.phases?.emoji }),
    writes: src.cfg.gitlab?.writeActions === true,
    peek: (id) => src.peek(id),
  };
}

/** What space walks: exactly the cards, in card order, each as an id `board.open` takes. */
export function calls(m: BoardModel): Array<{ view: ViewId; id: string }> {
  return m.calls.map((c) => ({ view: 'board', id: c.lineId ?? c.id }));
}

/** The line the user deliberately stands on (a session id or "mr:<key>"), for the shell to mark as seen; null for the view's own choice. */
export function seen(s: BoardState): string | null {
  if (s.open) return s.open.startsWith('res:') ? null : s.open;
  if (s.chosen === null || s.chosen !== s.sel) return null;
  const id = /^(?:line|call):(.*)$/.exec(s.chosen)?.[1];
  return id && !/^(gate:|master:|project:|reviews$)/.test(id) ? id : null;
}

// ---------- the page: what is listed, in order ----------

/** A row of the list, and what its detail holds that the arrows can go into. */
interface Head { key: string; kids: string[] }

export interface Page {
  calls: Call[];
  sessions: Array<{ header?: string; line: LineInfo }>;
  resume: ResumeInfo[];
  dismissed: number;
  /** Own merged requests short of staging, by project, that no release gate already holds. */
  merged: Array<{ key: string; project: string; lines: LineInfo[] }>;
  /** Open merge requests no session owns and no card shows. */
  loose: LineInfo[];
  /** Archived sessions, folded or shown. */
  archived: LineInfo[];
  releases: Release[];
  /** What a release gate's card holds of the user's own merges. */
  yours: Map<string, LineInfo[]>;
  reviews: number[];
  heads: Head[];
  order: string[];
}

const sessionsOf = (m: BoardModel) => m.lines.filter((l) => l.kind === 'session');
/** The morning screen: nothing is live. */
const morning = (m: BoardModel) => !m.lines.some((l) => l.kind === 'session');

function matches(q: string, ...fields: Array<string | number | null | undefined>): boolean {
  const t = q.trim().toLowerCase();
  return !t || fields.some((f) => String(f ?? '').toLowerCase().includes(t));
}

const lineMatches = (q: string, l: LineInfo): boolean => matches(q, l.n, l.title, l.project, l.branch, l.sub, l.cord.note, ...l.mrs.map((x) => '!' + x.iid));
const entryMatches = (q: string, e: ResumeInfo): boolean => matches(q, e.title, e.folder, e.mrText, e.next);

/** What "Reopen all" reopens: with a filter on, only the matches. */
const toReopen = (m: BoardModel, q: string): ResumeInfo[] => m.resume.filter((e) => !e.dismissed && entryMatches(q, e));

export function page(m: BoardModel, s: BoardState): Page {
  const q = s.filter;
  const byId = new Map(m.lines.map((l) => [l.id, l]));
  const called = new Set(m.calls.flatMap((c) => (c.lineId ? [c.lineId] : [])));
  const free = m.lines.filter((l) => l.kind === 'mr' && !called.has(l.id));

  const yours = new Map<string, LineInfo[]>();
  const merged: Page['merged'] = [];
  for (const l of free.filter((x) => !x.mr!.open)) {
    const project = l.mr!.project.toLowerCase();
    const gate = l.cord.tone === 'wait' ? m.calls.find((c) => c.gate?.where === 'staging' && c.project!.toLowerCase() === project) : undefined;
    if (gate) { yours.set(gate.id, [...(yours.get(gate.id) ?? []), l]); continue; }
    if (!lineMatches(q, l)) continue;
    const at = merged.find((g) => g.key === 'merged:' + project);
    if (at) at.lines.push(l);
    else merged.push({ key: 'merged:' + project, project: l.project, lines: [l] });
  }

  const cards = m.calls.filter((c) => {
    const l = c.lineId ? byId.get(c.lineId) : undefined;
    return (l && lineMatches(q, l)) || (yours.get(c.id) ?? []).some((x) => lineMatches(q, x))
      || matches(q, c.head, c.sub, c.main, c.project, c.gate?.where, ...c.reviews.flatMap((r) => [r.who, r.title]));
  });

  const sessions: Page['sessions'] = [];
  const away: Page['sessions'] = [];
  let header: string | undefined;
  const group = s.group ?? m.grouping;
  for (const it of m.orders[group + ':' + s.showArchived] ?? []) {
    // by state, each line already says its state: only projects need a header
    if ('header' in it) { header = group === 'project' ? it.header : undefined; continue; }
    const line = byId.get(it.id);
    if (!line || called.has(line.id) || !lineMatches(q, line)) continue;
    if (line.cloud) { away.push({ line }); continue; }
    sessions.push({ line, header });
    header = undefined;
  }
  sessions.push(...away);
  const kept = new Set((m.orders[group + ':false'] ?? []).flatMap((it) => ('id' in it ? [it.id] : [])));
  const archived = m.lines.filter((l) => l.kind === 'session' && l.archived && !kept.has(l.id) && !called.has(l.id) && lineMatches(q, l));

  const resume = m.resume.filter((e) => (s.showDismissed || !e.dismissed) && entryMatches(q, e));
  const dismissed = m.resume.filter((e) => e.dismissed && entryMatches(q, e)).length;
  const open_ = free.filter((l) => l.mr!.open && lineMatches(q, l));
  const loose = [...new Set(open_.map((l) => l.project))].flatMap((name) => open_.filter((l) => l.project === name));
  // what a gate's card already says is not said again on the project's release line
  const releases = m.releases.filter((r) => matches(q, r.name, r.prod, r.say))
    .map((r) => (!r.tone && m.calls.some((c) => c.type === 'gate' && c.project === r.project) ? { ...r, say: '' } : r));

  const card = m.calls.find((c) => c.type === 'reviews');
  const hit = card ? card.reviews.flatMap((r, i) => (matches(q, r.who, r.title) ? [i] : [])) : [];
  // a filter that matched the card itself keeps them all
  const reviews = hit.length ? hit : (card?.reviews.map((_, i) => i) ?? []);

  const one_ = (key: string): Head => ({ key, kids: [] });
  const heads: Head[] = cards.map((c) => ({
    key: c.id,
    kids: c.type === 'reviews' ? reviews.map((i) => 'review:' + i) : (yours.get(c.id) ?? []).map((l) => 'line:' + l.id),
  }));
  heads.push(...sessions.map((x) => one_('line:' + x.line.id)));
  if (resume.length || dismissed) {
    const entries = resume.map((e) => 'res:' + e.id);
    const all = toReopen(m, q).length > 1 ? ['resume-all'] : [];
    const hidden = dismissed ? ['show-dismissed'] : [];
    if (s.foldResume) heads.push({ key: 'resume', kids: [...entries, ...all, ...hidden] });
    else heads.push(...[...all, ...entries, ...hidden].map(one_));
  }
  for (const g of merged) heads.push({ key: g.key, kids: g.lines.map((l) => 'line:' + l.id) });
  const mrs = loose.map((l) => 'line:' + l.id);
  if (s.foldLoose && loose.length) heads.push({ key: 'loose', kids: mrs });
  else heads.push(...mrs.map(one_));
  if (archived.length) heads.push(one_('archived'));
  heads.push(...releases.map((r) => one_('rel:' + r.project)));
  return { calls: cards, sessions, resume, dismissed, merged, loose, archived, releases, yours, reviews, heads, order: heads.flatMap((h) => [h.key, ...h.kids]) };
}

const headOf = (p: Page, sel: string | null): Head | null => p.heads.find((h) => h.key === sel || h.kids.includes(sel ?? '')) ?? null;
const folded = (key: string): boolean => key === 'resume' || key === 'loose' || key.startsWith('merged:');

/** The selection as it stands: the chosen item, else what became of it, else the neighbour of where it was. */
function settle(p: Page, s: BoardState): BoardState {
  const ids = p.order;
  const keep = (sel: string | null, at: number): BoardState => ({ ...s, sel, at, chosen: s.chosen !== null && s.chosen === s.sel ? sel : s.chosen });
  if (s.sel === null) {
    // the first thing, never "reopen all"; after a filter the first match, even one that is folded away
    const first = p.heads.find((h) => h.key !== 'resume-all');
    const sel = first ? (s.filter && folded(first.key) && first.kids.length ? first.kids[0] : first.key) : null;
    return { ...s, sel, at: Math.max(0, ids.indexOf(sel ?? '')) };
  }
  const i = ids.indexOf(s.sel);
  if (i >= 0) return { ...s, at: i };
  // a card that left (answered, or seen) leaves the user on its line, and a line that calls takes them with it
  const other = s.sel.startsWith('call:') ? ids.indexOf('line:' + s.sel.slice(5)) : s.sel.startsWith('line:') ? ids.indexOf('call:' + s.sel.slice(5)) : -1;
  if (other >= 0) return keep(ids[other], other);
  const at = Math.max(0, Math.min(s.at, ids.length - 1));
  return { ...s, sel: ids[at] ?? null, at };
}

const callOf = (m: BoardModel, sel: string | null): Call | null => m.calls.find((c) => c.id === sel) ?? (sel?.startsWith('line:') ? m.calls.find((c) => 'line:' + c.lineId === sel) ?? null : null);

function targetOf(m: BoardModel, id: string | null): Target | null {
  if (!id) return null;
  const call = m.calls.find((c) => c.id === id);
  if (call) id = call.lineId ? 'line:' + call.lineId : null;
  if (!id) return null;
  if (id.startsWith('res:')) {
    const entry = m.resume.find((e) => 'res:' + e.id === id);
    return entry ? { kind: 'resume', entry } : null;
  }
  const line = m.lines.find((l) => 'line:' + l.id === id);
  return line ? { kind: 'line', line } : null;
}

const openTarget = (m: BoardModel, open: string): Target | null => targetOf(m, open.startsWith('res:') ? open : 'line:' + open);

// ---------- the list ----------

const seg = (text: string, color: string = INK.ink, w?: number): Seg => (w === undefined ? { text, color } : { text, color, w });
const pad = (text: string, w: number): string => text + ' '.repeat(Math.max(0, w - strWidth(text)));
const padLeft = (text: string, w: number): string => ' '.repeat(Math.max(0, w - strWidth(text))) + text;

/** What the list shows beside a title, by the width it has: the title keeps its room first. */
const WORD_FROM = 60;
const COST_FROM = 54;
const MARKS_FROM = 70;
/** From here the sessions are a table with headings: what each is doing, and its merge request in words. */
const TABLE_FROM = 100;

/** The widths of the table's columns, from the sessions it lists. */
interface Cols { title: number; stands: number; word: number }

const standsOf = (l: LineInfo): { text: string; color: string } => (l.mr ? { text: one('!' + l.mr.iid + ' ' + l.cord.note), color: l.cord.tone ? toneColor(l.cord.tone) : INK.mut } : { text: l.cloud ? 'not linked' : 'no MR yet', color: INK.dim });
const doingOf = (l: LineInfo): string => { const t = l.doing || l.sub; return t === l.state ? '' : one(t); };

/** Six places from coding to production: passed, where it is, still ahead. */
function marks(c: Cord): Seg[] {
  return [0, 1, 2, 3, 4, 5].map((i) => (i < c.at ? seg('●', INK.mut) : i === c.at ? seg(c.end, toneColor(c.tone)) : seg('·', INK.dim)));
}

/** A session's state: a word, a sign for a narrow list, and the colour of what it asks. */
function stateOf(l: LineInfo): { word: string; sign: string; color: string } {
  if (l.state === 'needs-you') return { word: 'waits for you', sign: '‖', color: CORD.sun };
  if (l.state === 'failed' || l.state === 'stuck') return { word: l.state, sign: '✗', color: CORD.red };
  if (l.state === 'working') return { word: 'working', sign: '●', color: CORD.sky };
  if (l.state === 'idle') return { word: 'idle', sign: '○', color: INK.dim };
  return { word: l.state, sign: l.state === 'done' ? '✓' : '⇡', color: INK.mut };
}

const ASK_WORD: Record<string, string> = { 'asks a question': 'question', 'waits for plan approval': 'plan to approve', 'needs you': 'waits for you' };
const askWord = (sub: string): string => ASK_WORD[sub] ?? one(sub).replace(/^asks to /, 'wants to ');

function sessionRow(key: string, l: LineInfo, state: { word: string; sign: string; color: string }, wordW: number, w: number, now: number, cols: Cols | null = null): Row {
  const full = w >= WORD_FROM;
  const stands = standsOf(l);
  const right: Seg[] = cols ? [seg(pad(clipW(stands.text, cols.stands), cols.stands), stands.color), seg('  '), seg(pad(state.word, cols.word), state.color)] : full ? [seg(pad(state.word, wordW), state.color)] : [];
  if (!cols && w >= MARKS_FROM && w < TABLE_FROM) right.push(seg('  '), ...(l.mr ? marks(l.cord) : [seg('      ')]));
  right.push(seg((full ? '  ' : '') + padLeft(l.since === null ? '' : formatAge(Math.max(0, now - l.since)), 3), INK.mut));
  if (w >= COST_FROM) right.push(seg(padLeft(l.cost === null ? '' : '$' + Math.round(l.cost), 6), INK.dim));
  return {
    key, indent: full ? 8 : 10,
    segs: [seg(l.unseen ? '•' : '', CORD.sun, 2), seg(String(l.n), INK.mut, 3), ...(full ? [] : [seg(state.sign, state.color, 2)]), seg(l.emoji, INK.ink, 3),
      ...(cols ? [seg(clipW(l.title, cols.title - 2), INK.ink, cols.title), seg(doingOf(l), INK.mut)] : [seg(l.title)])],
    right,
  };
}

/** The headings of the sessions' table, over its columns. */
const tableHead = (cols: Cols): Row => ({
  key: null,
  segs: [seg('', INK.dim, 2), seg('#', INK.dim, 3), seg('', INK.dim, 3), seg('session', INK.dim, cols.title), seg('now', INK.dim)],
  right: [seg(pad('merge request', cols.stands), INK.dim), seg('  '), seg(pad('state', cols.word), INK.dim), seg('  age', INK.dim), seg('  cost', INK.dim)],
});

/** A row with no session number: it starts where the numbers start. */
const plain = (key: string, text: string, right?: Seg): Row => ({ key, indent: 2, segs: [seg('', INK.ink, 2), seg(text)], ...(right?.text ? { right: [right] } : {}) });

/** A merge request no session owns, or short of staging, as one row; `projectW`: with its project in a column of its own. */
const mrRow = (l: LineInfo, w: number, note: Seg, projectW = 0): Row => ({
  key: 'line:' + l.id, indent: 2,
  segs: [seg('', INK.ink, 2), ...(projectW ? [seg(l.project, INK.mut, projectW)] : []), seg('!' + l.mr!.iid, INK.mut, 8), seg(fitTitle('', l.title, Math.max(8, w - 12 - projectW - strWidth(note.text))))], right: [note],
});

/** On the row's own line when it fits, else under it. */
function withExtra(r: Row, extra: Seg, w: number): Row {
  const used = r.segs.reduce((n, c) => n + Math.max(strWidth(c.text), c.w ?? 0), 0) + (r.right ?? []).reduce((n, c) => n + strWidth(c.text), 0) + 2;
  return used + 2 + strWidth(extra.text) <= w ? { ...r, segs: [...r.segs, seg('  '), extra] } : { ...r, tall: [extra] };
}

const firstLine = (text: string): string => {
  const lines = sanitize(text).split('\n').filter((x) => x.trim());
  return one(lines[0]) + (lines.length > 1 ? ' …' : '');
};

function cardRow(m: BoardModel, c: Call, wordW: number, w: number): Row {
  const l = c.lineId ? m.lines.find((x) => x.id === c.lineId) : undefined;
  if (c.type === 'gate') return withExtra(plain(c.id, c.head + ' ' + c.gate!.where, seg('waits for you', CORD.sun)), seg(c.main, INK.mut), w);
  if (c.type === 'master') return plain(c.id, c.head, seg(c.main, CORD.red));
  if (c.type === 'reviews') {
    if (!c.reviews.length) return plain(c.id, 'Reviews asked of you', seg(c.main, INK.mut));
    // who asks is in the detail: worth the row's free room, never a second line
    const named = withExtra(plain(c.id, c.head + ' asked of you'), seg(c.main, INK.mut), w);
    return named.tall ? plain(c.id, c.head + ' asked of you') : named;
  }
  if (c.type === 'red') {
    const mr = l?.mrs.find((x) => x.red) ?? l?.mr;
    const master = mr?.red?.alsoOnMaster ? 'also red on master' : '';
    if (l?.kind === 'session') return withExtra(sessionRow(c.id, l, { word: 'checks failed', sign: '✗', color: CORD.red }, wordW, w, m.now), seg('!' + mr?.iid + (master ? ' ' + master : mr?.red ? ' ' + mr.red.job : ''), INK.mut), w);
    const row_: Row = { key: c.id, indent: 2, segs: [seg('', INK.ink, 2), seg('!' + mr?.iid, INK.mut, 6), seg(fitTitle('', l?.title ?? '', Math.max(8, w - 24)))], right: [seg('checks failed', CORD.red)] };
    return withExtra(row_, seg(master || 'no session owns it', INK.mut), w);
  }
  if (!l) return plain(c.id, c.head);
  if (c.type === 'failed') return withExtra(sessionRow(c.id, l, { ...stateOf(l) }, wordW, w, m.now), seg(one(c.main), INK.mut), w);
  return withExtra(sessionRow(c.id, l, { word: askWord(c.sub), sign: '‖', color: CORD.sun }, wordW, w, m.now), seg(firstLine(c.main) || 'Read it in its tab.'), w);
}

/** What a session not in the calls still asks: its merge request wants something, or it failed. */
function asksToo(m: BoardModel, l: LineInfo): Seg | undefined {
  if (l.state === 'failed' || l.state === 'stuck') return seg(one(l.sub), CORD.red);
  const mr = l.mr;
  if (!mr || mr.snoozed || !l.cord.tone || l.cord.tone === 'run') return undefined;
  // a release gate has its own card: its merges do not ask again one by one
  if (!mr.open && m.calls.some((c) => c.type === 'gate' && c.project!.toLowerCase() === mr.project.toLowerCase())) return undefined;
  return seg('!' + mr.iid + ' ' + l.cord.note, toneColor(l.cord.tone));
}

const worstOf = (lines: LineInfo[]): Seg | undefined => {
  const bad = lines.filter((l) => l.cord.tone === 'bad').length;
  const ready = lines.filter((l) => l.cord.tone === 'ok').length;
  const wait = lines.filter((l) => l.cord.tone === 'wait').length;
  return bad ? seg(bad + ' blocked', CORD.red) : wait ? seg(wait + ' to answer', CORD.sun) : ready ? seg(ready + ' ready to merge', INK.mut) : undefined;
};

function entryRow(e: ResumeInfo, w: number, now: number, titleW = 0): Row {
  const note = e.dismissed ? 'dismissed' : w >= WORD_FROM ? (e.mrText ?? '').replace(' merged · ', ' ') : '';
  const title = seg(titleW ? clipW(e.title, titleW - 2) : e.title, e.dismissed ? INK.dim : INK.ink, titleW || undefined);
  return {
    key: 'res:' + e.id, indent: 2,
    segs: [seg('', INK.ink, 2), ...(titleW ? [seg('', INK.ink, 3)] : []), seg(e.emoji, INK.ink, 3), title, ...(titleW && e.next ? [seg('next: ' + one(e.next), INK.dim)] : [])],
    right: [seg(note, e.mrBad && !e.dismissed ? CORD.red : INK.dim), seg(padLeft(formatAge(Math.max(0, now - e.endedAt)), 5), INK.mut)],
  };
}

const dismissedRow = (s: BoardState, p: Page): Row => ({ key: 'show-dismissed', segs: [seg('', INK.ink, 2), seg(s.showDismissed ? 'Hide dismissed' : 'Show ' + p.dismissed + ' dismissed', INK.mut)] });

function listRows(m: BoardModel, s: BoardState, p: Page, w: number): Row[] {
  const words = [
    ...p.sessions.map((x) => (x.line.archived ? 'archived' : stateOf(x.line).word)),
    ...p.calls.filter((c) => c.lineId).map((c) => (c.type === 'ask' ? askWord(c.sub) : c.type === 'red' ? 'checks failed' : 'failed')),
  ];
  const wordW = Math.max(0, ...words.map(strWidth));
  const listed = p.sessions.map((x) => x.line);
  const cols: Cols | null = w >= TABLE_FROM && listed.length ? {
    title: Math.min(Math.floor(w * 0.34), 2 + Math.max(7, ...listed.map((l) => strWidth(l.title)), ...p.resume.map((e) => strWidth(e.title)))),
    stands: Math.min(34, Math.max('merge request'.length, ...listed.map((l) => strWidth(standsOf(l).text)))),
    word: Math.max('state'.length, wordW),
  } : null;
  const sections: Row[][] = [];
  if (p.calls.length) sections.push([heading('Needs you', w), ...p.calls.map((c) => cardRow(m, c, wordW, w))]);
  else if (!s.filter) sections.push([row('Nothing needs you.', INK.dim)]);

  // local sessions, then the cloud ones under their own heading; the column names are said once
  let named = false;
  for (const [name, part] of [['Sessions', p.sessions.filter((x) => !x.line.cloud)], ['Cloud', p.sessions.filter((x) => x.line.cloud)]] as const) {
    if (!part.length) continue;
    const out: Row[] = part[0].header ? [] : [heading(name, w)];
    if (cols && !named) { out.push(tableHead(cols)); named = true; }
    for (const x of part) {
      if (x.header) out.push(row(x.header));
      const l = x.line;
      const r = sessionRow('line:' + l.id, l, l.archived ? { word: 'archived', sign: '·', color: INK.dim } : stateOf(l), wordW, w, m.now, cols);
      // the table already says where its merge request stands
      const asks = cols && l.state !== 'failed' && l.state !== 'stuck' ? undefined : asksToo(m, l);
      out.push(asks ? withExtra(r, asks, w) : r);
    }
    sections.push(out);
  }

  if (p.resume.length || p.dismissed) {
    const n = p.resume.filter((e) => !e.dismissed).length;
    const title = n ? 'To resume (' + n + ')' : 'Dismissed (' + p.dismissed + ')';
    if (s.foldResume) sections.push([plain('resume', title)]);
    else {
      const all = p.heads.some((h) => h.key === 'resume-all');
      sections.push([
        { key: all ? 'resume-all' : null, bold: true, segs: [seg(title + ' ', INK.ink), seg('─'.repeat(Math.max(0, w - strWidth(title) - (all ? strWidth('Reopen all ' + n) + 3 : 1))), INK.line)], ...(all ? { right: [seg('Reopen all ' + n)] } : {}) },
        ...p.resume.map((e) => entryRow(e, w, m.now, w >= TABLE_FROM ? cols?.title ?? Math.floor(w * 0.3) : 0)),
        ...(p.dismissed ? [dismissedRow(s, p)] : []),
      ]);
    }
  }

  const rest: Row[] = [];
  for (const g of p.merged) {
    const bad = g.lines.filter((l) => l.cord.tone === 'bad').length;
    rest.push(plain(g.key, g.lines.length + ' merged, waiting for staging', bad ? seg(bad + ' failed', CORD.red) : seg(g.project, INK.dim)));
  }
  if (p.loose.length) {
    if (s.foldLoose) rest.push(plain('loose', plural(p.loose.length, 'merge request') + ' with no session', worstOf(p.loose)));
    // a narrow list keeps the title and says the note in a word
    else {
      const projectW = w >= WORD_FROM ? 2 + Math.max(0, ...p.loose.map((l) => strWidth(l.project))) : 0;
      rest.push(heading('Merge requests with no session (' + p.loose.length + ')', w), ...p.loose.map((l) => mrRow(l, w, seg(w >= WORD_FROM ? l.cord.note : l.cord.note.replace(/^approved, |, needs a rebase$/g, ''), toneColor(l.cord.tone)), projectW)));
    }
  }
  if (p.archived.length) rest.push(plain('archived', (s.showArchived ? 'Hide ' : '') + p.archived.length + ' archived'));
  if (rest.length) sections.push(rest);

  if (p.releases.length) {
    sections.push([heading('Releases', w), ...p.releases.map((r): Row => ({
      key: 'rel:' + r.project, indent: 2,
      segs: [seg('', INK.ink, 2), seg(r.name, INK.ink, 16), ...(w >= COST_FROM || !r.say ? [seg(r.prod, INK.dim)] : [])],
      right: [seg(r.say, toneColor(r.tone))],
    }))]);
  }
  if (!p.order.length && s.filter) sections.push([row('Nothing matches "' + s.filter + '".', INK.dim)]);
  return sections.flatMap((rows, i) => (i ? [row(), ...rows] : rows));
}

const heightOf = (rows: Row[]): number => rows.reduce((n, r) => n + (r.tall ? 2 : 1), 0);

// ---------- the detail of what is not a conversation ----------

interface Pane {
  title: string;
  sub: Seg[];
  rows: Row[];
  /** Under the rows: what there is to say about the kid selected in them. */
  foot?: Seg[];
}

const text = (value: string, color: string = INK.ink): Row => ({ key: null, segs: [seg(value, color)] });
const head = (value: string): Row => ({ key: null, segs: [seg(value, INK.mut)] });
const commit = (x: { iid: number | null; title: string }): Row => ({ key: null, segs: [seg(x.iid === null ? '' : '!' + x.iid, INK.dim, 8), seg(x.title, INK.mut)] });

function gatePane(c: Call, p: Page, w: number): Pane {
  const g = c.gate!;
  const yours = p.yours.get(c.id) ?? [];
  const own = new Set(yours.map((l) => l.mr!.iid));
  const others = g.items.filter((x) => x.iid === null || !own.has(x.iid));
  const rows: Row[] = [...hardWrap(c.copy ? 'y copies the play command of ' + g.job + '. Nothing runs from here.' : 'o opens the pipeline, to play ' + g.job + ' there.', w).map((x) => text(x)), row()];
  if (yours.length) rows.push(heading('Your merges waiting', w), ...yours.map((l) => mrRow(l, w, seg(l.sub.replace('session ', ''), INK.dim))), row());
  if (others.length) rows.push(heading(yours.length ? 'Also waiting' : 'Waiting', w), ...others.map(commit));
  return { title: c.head + ' ' + g.where, sub: [seg(c.main + ' for ' + g.where, CORD.sun), seg(c.age ? '  ' + c.age + ' old' : '', INK.dim)], rows };
}

function reviewsPane(c: Call, p: Page): Pane {
  const rows: Row[] = p.reviews.map((i): Row => ({ key: 'review:' + i, segs: [seg(c.reviews[i].title)], right: [seg(c.reviews[i].who, INK.mut)] }));
  if (!c.reviews.length) rows.push(text('None is listed here. → opens Ship, where your todos are.', INK.mut));
  else if (c.sub !== 'asked by people') rows.push(row(), text(c.sub, INK.dim));
  return { title: 'Reviews asked of you', sub: [seg(c.reviews.length ? 'from ' + c.main : c.main, INK.mut)], rows };
}

function releasePane(r: Release): Pane {
  const rows: Row[] = r.jobs.map((j): Row => ({
    key: null,
    segs: [seg(j.status === 'success' ? '✓' : j.status === 'failed' ? '✗' : j.status === 'running' ? '◐' : '○', j.status === 'failed' ? CORD.red : j.status === 'running' ? CORD.sky : INK.mut, 3), seg(j.job, j.status === 'success' ? INK.mut : INK.ink)],
  }));
  if (r.jobs.length) rows.push({ key: null, segs: jobBar(r.jobs.filter((j) => j.status === 'success').length, r.jobs.length, 40) }, row());
  if (r.staging.length) rows.push(head('Waiting for staging (' + r.staging.length + ')'), ...r.staging.map(commit), row());
  if (r.production.length) rows.push(head('Not in production yet (' + r.production.length + ')'), ...r.production.map(commit));
  if (!rows.length) rows.push(text('Nothing waits to ship.', INK.mut));
  return { title: r.name + (r.prod ? '  ' + r.prod : ''), sub: [seg(r.say || 'waits for you', r.say ? toneColor(r.tone) : CORD.sun)], rows };
}

const whenEnded = (e: ResumeInfo): string => weekday(e.endedAt).slice(0, 3) + ' ' + hhmm(e.endedAt);

const entriesPane = (title: string, sub: string, entries: ResumeInfo[]): Pane => ({
  title, sub: [seg(sub, INK.mut)],
  rows: entries.map((e): Row => ({ key: null, segs: [seg(e.emoji, INK.ink, 3), seg(e.title)], right: [seg(whenEnded(e), INK.dim)] })),
});

/** The sessions to resume when they do not fit in the list: the list to go into. */
function resumePane(m: BoardModel, s: BoardState, p: Page, w: number): Pane {
  const rows: Row[] = p.resume.map((e) => entryRow(e, w, m.now));
  const n = toReopen(m, s.filter).length;
  if (n > 1 || p.dismissed) rows.push(row());
  if (n > 1) rows.push({ key: 'resume-all', segs: [seg('Reopen all ' + n)] });
  if (p.dismissed) rows.push(dismissedRow(s, p));
  const e = p.resume.find((x) => 'res:' + x.id === s.sel);
  const foot = e ? [
    seg(e.mrText ?? LEFT[e.lastState] ?? 'Left ' + e.lastState, e.mrBad ? CORD.red : INK.mut),
    ...hardWrap(e.next ? 'Next: ' + one(e.next) : 'No next step written down.', w).slice(0, 3).map((x) => seg(x)),
  ] : undefined;
  return { title: 'To resume', sub: [seg(plural(p.resume.filter((x) => !x.dismissed).length, 'session') + ' ended', INK.mut)], rows, ...(foot ? { foot } : {}) };
}

function loosePane(s: BoardState, title: string, sub: string, lines: LineInfo[], w: number): Pane {
  const rows = lines.map((l) => mrRow(l, w, l.mr!.open ? seg(l.cord.note, toneColor(l.cord.tone)) : l.cord.tone === 'bad' ? seg(l.cord.note, CORD.red) : seg(l.sub.replace('session ', ''), INK.dim)));
  const l = lines.find((x) => 'line:' + x.id === s.sel);
  return { title, sub: [seg(sub, INK.mut)], rows, ...(l ? { foot: [seg(l.project + ', ' + l.sub, INK.mut)] } : {}) };
}

function paneOf(m: BoardModel, s: BoardState, p: Page, key: string, w: number): Pane | null {
  const c = m.calls.find((x) => x.id === key);
  if (c?.type === 'gate') return gatePane(c, p, w);
  if (c?.type === 'reviews') return reviewsPane(c, p);
  if (c?.type === 'master') return { title: c.head, sub: [seg(c.main, CORD.red)], rows: [text(c.sub, INK.mut), row(), text('o opens it in GitLab, → shows it in Ship', INK.dim)] };
  if (key === 'resume') return resumePane(m, s, p, w);
  if (key === 'resume-all') { const all = toReopen(m, s.filter); return entriesPane('Reopen all ' + all.length, 'enter asks first, then a new Terminal tab each', all); }
  if (key === 'show-dismissed') return entriesPane('Dismissed', 'enter ' + (s.showDismissed ? 'hides' : 'shows') + ' them', m.resume.filter((e) => e.dismissed));
  if (key === 'loose') return loosePane(s, 'Merge requests with no session', plural(p.loose.length, 'open request'), p.loose, w);
  if (key === 'archived') return { title: 'Archived', sub: [seg('enter ' + (s.showArchived ? 'hides them from' : 'shows them in') + ' the list', INK.mut)], rows: p.archived.map((l) => text(l.n + '  ' + l.title, INK.mut)) };
  const rel = p.releases.find((r) => 'rel:' + r.project === key);
  if (rel) return releasePane(rel);
  const g = p.merged.find((x) => x.key === key);
  return g ? loosePane(s, g.project, g.lines.length + ' merged, waiting for staging', g.lines, w) : null;
}

// ---------- drawing ----------

const LEFT: Record<string, string> = { done: 'Finished its turn', idle: 'Left idle', working: 'Stopped while working', 'needs-you': 'Left waiting for you', failed: 'Left failed', stuck: 'Left stuck' };

/** The day's figures in one quiet line; the least needed go first when there is no room. */
function statusLine(cv: Canvas, s: StatusInfo, w: number): void {
  interface Part { text: string; color: string; rank: number }
  const parts: Part[] = [];
  if (s.warning) parts.push({ text: '✗ ' + one(s.warning), color: CORD.red, rank: 0 });
  if (s.quiet) parts.push({ text: '‖ quiet mode', color: CORD.sun, rank: 1 });
  if (s.unread) parts.push({ text: s.unread + ' new in the inbox', color: CORD.sun, rank: 3 });
  if (s.update) parts.push({ text: s.update, color: INK.mut, rank: 4 });
  parts.push({ text: s.gitlab.text, color: s.gitlab.tone === 'bad' ? CORD.red : s.gitlab.tone === 'wait' ? CORD.sun : INK.dim, rank: 2 });
  if (s.workMs !== null) parts.push({ text: 'today ' + formatDuration(s.workMs), color: INK.dim, rank: 5 });
  if (s.cost !== null) parts.push({ text: '$' + Math.round(s.cost), color: INK.dim, rank: 6 });
  if (s.services !== null) parts.push({ text: s.services, color: INK.dim, rank: 7 });
  const width = () => parts.reduce((a, p) => a + strWidth(p.text) + 3, 0);
  while (width() > w && parts.length > 1) {
    const worst = Math.max(...parts.map((p) => p.rank));
    parts.splice(parts.findIndex((p) => p.rank === worst), 1);
  }
  let x = 2;
  for (const p of parts) x = cv.text(x, cv.h - 1, p.text, p.color, { max: Math.max(0, cv.w - x - 1) }) + 3;
}

const greeting = (now: number) => {
  const d = new Date(now);
  const part = d.getHours() < 12 ? 'morning' : d.getHours() < 18 ? 'afternoon' : 'evening';
  return 'Good ' + part + '. It is ' + weekday(now) + ' ' + d.getDate() + ' ' + d.toLocaleDateString('en-GB', { month: 'long' }) + '.';
};

function welcome(cv: Canvas, m: BoardModel): void {
  const left = m.resume.filter((e) => !e.dismissed);
  const at = left.length ? Math.max(...left.map((e) => e.endedAt)) : null;
  const when = at === null ? '' : new Date(at).toDateString() === new Date(m.now).toDateString() ? 'earlier today' : 'on ' + weekday(at);
  const x = cv.text(2, 0, greeting(m.now), INK.ink, { bold: true, max: cv.w - 4 });
  cv.text(x + 1, 0, left.length ? 'You left ' + plural(left.length, 'session') + ' ' + when + '.' : 'No session is running.', INK.mut, { max: Math.max(0, cv.w - x - 2) });
}

/** The list, folding what does not fit: first the sessions to resume, then the merge requests with no session. */
function fit(m: BoardModel, s0: BoardState, w: number, h: number): { s: BoardState; p: Page } {
  let s = { ...s0, foldResume: false, foldLoose: false };
  let p = page(m, s);
  const over = () => heightOf(listRows(m, s, p, w)) > h;
  if (p.resume.length > 1 && over()) { s = { ...s, foldResume: true }; p = page(m, s); }
  if (p.loose.length > 1 && over()) { s = { ...s, foldLoose: true }; p = page(m, s); }
  return { s: settle(p, s), p };
}

function draw(m: BoardModel, s0: BoardState, w: number, h: number): Drawn<BoardState> {
  const cv = new Canvas(w, h);
  const hits: Hit[] = [];
  // the sessions' table takes what a wide window leaves beside the conversation
  const sp = split(w, Math.min(128, w - 110));
  const top = morning(m) && (sp.two || !s0.open) ? 1 : 0;
  const listH = Math.max(1, h - top - 1 - (s0.filter ? 1 : 0));
  const { s: fitted, p } = fit(m, s0, sp.list.w, listH);
  // what was open is gone (ended, merged): back to the list
  const opened = fitted.open ? openTarget(m, fitted.open) : null;
  const s = fitted.open && !opened ? { ...fitted, open: null, menu: false } : fitted;
  // a narrow window shows one side only
  const alone = !sp.two && opened !== null;
  const at = headOf(p, s.sel);
  const inside = at !== null && at.key !== s.sel;
  const listShown = sp.two || (!alone && !inside);
  // a warning is worth the whole bottom row; the day's figures stay under the list
  const wide = !sp.two || !!m.status.warning || m.status.quiet;
  if (top) welcome(cv, m);
  if (listShown) {
    hits.push(...drawRows(cv, listRows(m, s, p, sp.list.w), { ...sp.list, y: top, h: listH }, at?.key ?? null, !inside && !opened));
    if (s.filter) cv.text(2, h - 2, 'filter: ' + s.filter + '  (esc clears)', CORD.sun, { max: sp.list.w });
  }
  if (sp.two) divide(cv, sp, top, h - top - (wide ? 1 : 0));

  let shown: string | null = null;
  let scroll = s.scroll;
  let action = s.action;
  const box = { x: sp.detail.x, y: top, w: sp.detail.w, h: h - top - (wide ? 1 : 0) };
  const target = opened ?? (at && (sp.two || inside) ? targetOf(m, at.key) : null);
  if (target) {
    const state = opened ? { action: s.action, scroll: s.scroll, menu: s.menu } : { action: 0, scroll: 0, menu: false };
    const actions = opened && s.menu ? actionItems(target, m.phases, sessionsOf(m), m.writes) : [];
    const d = drawDetail(cv, { now: m.now, target, peek: m.peek(target.kind === 'line' ? target.line.id : target.entry.id), actions, state, box });
    hits.push(...d.hits);
    shown = d.shown;
    if (opened) { scroll = d.scroll; action = d.action; }
  } else if (at && (sp.two || inside)) {
    const pane = paneOf(m, s, p, at.key, box.w);
    if (pane) {
      cv.text(box.x, box.y, pane.title, INK.ink, { bold: true, max: box.w });
      let x = box.x;
      for (const c of pane.sub) x = cv.text(x, box.y + 1, c.text, c.color, { max: Math.max(0, box.x + box.w - x) });
      const room = box.h - 3;
      const foot = pane.foot && room > pane.foot.length + 4 ? pane.foot : [];
      const rowsH = room - (foot.length ? foot.length + 1 : 0);
      hits.push(...drawRows(cv, pane.rows, { x: box.x, y: box.y + 3, w: box.w, h: rowsH }, inside ? s.sel : null, true));
      // right under the rows, not stranded at the foot of the window
      const used = Math.min(rowsH, heightOf(pane.rows));
      foot.forEach((c, i) => cv.text(box.x, box.y + 4 + used + i, c.text, c.color, { max: box.w }));
    }
  }
  // a warning or a narrow window: the whole row, else the list's column only
  if (!alone || wide) statusLine(cv, m.status, wide ? w - 3 : sp.list.w);
  return { cv, hits, hints: opened ? openHints(opened, s, shown) : listHints(m, s, p, shown), state: { ...s, shown, scroll, action } };
}

function openHints(t: Target, s: BoardState, shown: string | null): Array<[string, string]> {
  if (s.menu) return [['↑↓', 'choose'], ['enter', 'run it'], ['←', 'close']];
  const out: Array<[string, string]> = shown ? [['a', 'allow'], ['d', 'deny']] : [];
  const does = t.kind === 'resume' ? 'reopen it' : t.line.kind === 'session' ? (t.line.cloud ? 'open in Claude' : 'go to its tab') : t.line.mr?.url ? 'open in GitLab' : '';
  if (does) out.push(['enter', does]);
  out.push([';', 'actions'], ['←', 'back']);
  if (t.kind === 'resume' || t.line.kind === 'session') out.push(['↑↓', 'scroll']);
  return out.slice(0, 5);
}

function listHints(m: BoardModel, s: BoardState, p: Page, shown: string | null): Array<[string, string]> {
  const call = callOf(m, s.sel);
  const t = targetOf(m, s.sel);
  const at = headOf(p, s.sel);
  const inside = at !== null && at.key !== s.sel;
  const back: Array<[string, string]> = inside ? [['←', 'back']] : [];
  const out: Array<[string, string]> = [];
  if (s.sel?.startsWith('review:')) out.push(['enter', 'open it'], ['y', 'copy link']);
  else if (s.sel === 'resume-all') out.push(['enter', 'reopen all']);
  else if (s.sel === 'show-dismissed') out.push(['enter', s.showDismissed ? 'hide them' : 'show them']);
  else if (s.sel === 'archived') out.push(['enter', s.showArchived ? 'hide them' : 'show them']);
  else if (s.sel?.startsWith('rel:')) out.push(['enter', 'see in Ship'], ['o', 'open pipeline']);
  else if (s.sel && folded(s.sel)) out.push(['→', 'go in']);
  else if (call?.type === 'gate') out.push(['y', 'copy command'], ['→', at?.kids.length ? 'your merges' : 'see in Ship'], ['o', 'open pipeline']);
  else if (call?.type === 'reviews') out.push(['→', call.reviews.length ? 'choose one' : 'see in Ship']);
  else if (call?.type === 'master') out.push(['o', 'open'], ['→', 'see in Ship']);
  else if (t?.kind === 'resume') out.push(['enter', 'reopen it'], ['→', 'read it'], ['x', t.entry.dismissed ? 'bring it back' : 'dismiss']);
  else if (t?.kind === 'line' && t.line.kind === 'session') {
    if (shown) out.push(['a', 'allow'], ['d', 'deny']);
    out.push(['enter', t.line.cloud ? 'open in Claude' : 'go to its tab'], ['→', 'read it'], ...(t.line.channel ? [['r', 'write to it'] as [string, string]] : []));
  } else if (t) out.push(['→', call?.type === 'red' ? 'see the log' : 'open it'], ['o', 'open in GitLab']);
  out.push(...back, ['↑↓', 'move']);
  if (s.filter) out.push(['esc', 'clear filter']);
  if (m.calls.length) out.push(['space', 'next call']);
  out.push(['/', 'filter']);
  return out.slice(0, 5);
}

// ---------- keys ----------

const flash = (s: BoardState, text: string): Step<BoardState> => ({ state: s, act: { t: 'flash', text } });
/** The keys go to the detail: what it shows is what is selected, so `a` still answers the request on screen. */
const opened = (s: BoardState, id: string): BoardState => ({ ...s, open: id, menu: false, action: 0, scroll: 0 });
const stand = (s: BoardState, id: string): BoardState => ({ ...s, sel: id, chosen: id });

/** The view's own switches travel as "go to the board": they are applied here, everything else is the shell's. */
function step(m: BoardModel, s: BoardState, act: Act): Step<BoardState> {
  if (act.t === 'go' && act.view === 'board') return { state: openId(m, s, act.open ?? '') };
  return { state: s, act };
}

const KEYS: Record<string, Cmd> = {
  p: 'pin', G: 'group', e: 'phase', n: 'rename', s: 'ci:brief', C: 'ci:comments', c: 'ci:classifier', M: 'ci:merge', m: 'jump',
  z: 'snooze:time', Z: 'snooze:change', o: 'open', y: 'copy-url', R: 'resume', x: 'dismiss',
};

const resumeAll = (m: BoardModel, filter: string): Act => {
  const ids = toReopen(m, filter).map((e) => e.id);
  return ids.length
    ? { t: 'confirm', text: 'Reopen ' + (filter ? 'the ' + plural(ids.length, 'session') + ' matching "' + filter + '"' : 'all ' + plural(ids.length, 'session')) + ' (claude --resume, a new Terminal tab each)?', action: { t: 'resume', ids } }
    : { t: 'flash', text: 'nothing to resume' };
};

const linkAct = (kind: 'open' | 'copy-url', url: string | null, label: string): Act => (url ? { t: 'do', action: { t: 'gl-link', kind, url, label } } : { t: 'flash', text: 'no link for this one' });

/** o and y on one of the reviews. */
function reviewAct(m: BoardModel, sel: string, kind: 'open' | 'copy-url'): Act {
  const r = m.calls.find((c) => c.type === 'reviews')?.reviews[Number(sel.slice(7))];
  return linkAct(kind, r?.url ?? null, r?.title.split(' ')[0] ?? '');
}

const shipAct = (c: Call): Act => ({ t: 'go', view: 'ship', open: 'master:' + c.project });
const railAct = (id: string): Act => ({ t: 'go', view: 'ship', open: 'rail:' + id.slice(4) });

/** The right arrow (or a second click): into what the row holds, or the line opens. */
function goIn(m: BoardModel, s: BoardState, p: Page, id: string | null): Step<BoardState> {
  if (!id) return { state: s };
  const call = m.calls.find((c) => c.id === id);
  if (call?.lineId) return { state: opened(s, call.lineId) };
  if (id === 'resume-all') return { state: s, act: resumeAll(m, s.filter) };
  if (id === 'show-dismissed') return { state: { ...s, showDismissed: !s.showDismissed } };
  if (id === 'archived') return { state: { ...s, showArchived: !s.showArchived } };
  if (id.startsWith('review:')) return { state: s, act: reviewAct(m, id, 'open') };
  if (id.startsWith('rel:')) return { state: s, act: railAct(id) };
  const kid = p.heads.find((h) => h.key === id)?.kids[0];
  if (kid) return { state: stand(s, kid) };
  if (call) return { state: s, act: call.type === 'reviews' ? { t: 'go', view: 'ship' } : shipAct(call) };
  if (id.startsWith('res:')) return { state: opened(s, id) };
  if (id.startsWith('line:')) return { state: opened(s, id.slice(5)) };
  return { state: s };
}

/** enter: go to the thing itself (a session's Terminal tab, a reopen after a yes), else what → does. */
function enter(m: BoardModel, s: BoardState, p: Page, id: string | null): Step<BoardState> {
  const t = targetOf(m, id);
  if (t?.kind === 'line' && t.line.kind === 'session') return { state: s, act: { t: 'do', action: { t: 'focus', id: t.line.id } } };
  if (t?.kind === 'resume') return { state: s, act: lineCommands(t, m.phases, m.writes).find((c) => c.cmd === 'resume')!.act };
  return goIn(m, s, p, id);
}

function runKey(m: BoardModel, s: BoardState, ch: string, t: Target | null): Step<BoardState> | null {
  const cmd = KEYS[ch];
  if (!cmd) return null;
  if (cmd === 'group') return { state: openId(m, s, 'cmd:group') };
  if (!t) return flash(s, 'select a line first');
  const found = lineCommands(t, m.phases, m.writes).find((c) => c.cmd === cmd);
  if (found) return step(m, s, found.act);
  return flash(s, cmd === 'resume' || cmd === 'dismiss' ? ch + ' works on a session to resume' : ch + ': not on a session to resume');
}

function answer(s: BoardState, l: LineInfo | null | undefined, ch: 'a' | 'd'): Step<BoardState> {
  const req = l?.request;
  if (!l || !req) return flash(s, l?.wants ? 'no channel holds this request: answer in its tab (enter)' : 'nothing to allow or deny here');
  if (!req.complete || !l.channel || s.shown !== req.id) return flash(s, 'the whole call is not on screen: answer in its tab (enter)');
  return { state: { ...s, shown: null }, act: { t: 'do', action: { t: 'channel-verdict', id: l.id, requestId: req.id, behavior: ch === 'a' ? 'allow' : 'deny', tool: req.tool } } };
}

const write = (m: BoardModel, s: BoardState, t: Target | null): Step<BoardState> =>
  t?.kind !== 'line' ? flash(s, 'r writes to a session') : step(m, s, t.line.kind === 'session' ? replyAct(t.line) : sendAct(t.line, sessionsOf(m)));

/** o and y on a release line; y copies the play command when a gate of the project waits. */
function releaseAct(m: BoardModel, id: string, ch: 'o' | 'y'): Act {
  const r = m.releases.find((x) => 'rel:' + x.project === id)!;
  const gate = ch === 'y' ? m.calls.find((c) => c.type === 'gate' && c.project === r.project && c.copy) : undefined;
  return gate?.copy ? { t: 'do', action: { t: 'copy', ...gate.copy } } : linkAct(ch === 'o' ? 'open' : 'copy-url', r.url, r.name);
}

/** How far one arrow press scrolls the conversation. */
const SCROLL = 3;

function openKey(m: BoardModel, s: BoardState, k: Key, t: Target): Step<BoardState> | null {
  const back: Step<BoardState> = { state: s.menu ? { ...s, menu: false } : { ...s, open: null, scroll: 0, shown: null } };
  const actions = actionItems(t, m.phases, sessionsOf(m), m.writes);
  const move = (d: number): Step<BoardState> => ({ state: s.menu ? { ...s, action: Math.max(0, Math.min(actions.length - 1, s.action + d)) } : { ...s, scroll: Math.max(0, s.scroll - d * SCROLL) } });
  const run = (a: Act): Step<BoardState> => step(m, { ...s, menu: false }, a);
  const enterKey = (): Step<BoardState> => {
    if (s.menu) return actions[s.action] ? run(actions[s.action].act) : { state: s };
    const primary = t.kind === 'resume' ? 'resume' : t.line.kind === 'session' ? 'focus' : 'open';
    const found = lineCommands(t, m.phases, m.writes).find((c) => c.cmd === primary && c.ok) ?? actions[0];
    return found ? run(found.act) : { state: s };
  };
  switch (k.t) {
    case 'esc': case 'left': return back;
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return { state: { ...s, scroll: s.scroll + 10 } };
    case 'pgdn': return { state: { ...s, scroll: Math.max(0, s.scroll - 10) } };
    case 'enter': return enterKey();
    case 'right': return s.menu ? enterKey() : { state: s };
    case 'char':
      if (k.ch === ';') return { state: { ...s, menu: !s.menu, action: 0 } };
      if (k.ch === 'h') return back;
      if (k.ch === 'j') return move(1);
      if (k.ch === 'k') return move(-1);
      // answered from the text on screen, never from behind the action list
      if (k.ch === 'a' || k.ch === 'd') return answer(s, t.kind === 'line' ? t.line : null, k.ch);
      if (k.ch === 'r') return write(m, { ...s, menu: false }, t);
      return runKey(m, { ...s, menu: false }, k.ch, t);
    default: return null;
  }
}

function key(m: BoardModel, s0: BoardState, k: Key): Step<BoardState> | null {
  if (s0.open) {
    const t = openTarget(m, s0.open);
    if (t) return openKey(m, s0, k, t);
    s0 = { ...s0, open: null };
  }
  const p = page(m, s0);
  const s = settle(p, s0);
  const at = headOf(p, s.sel);
  const inside = at !== null && at.key !== s.sel;
  // the arrows stay on their side: the list, or what the selected row holds
  const near = inside ? at.kids : p.heads.map((x) => x.key);
  const move = (d: number): Step<BoardState> => {
    const to = near[Math.max(0, Math.min(near.length - 1, near.indexOf(s.sel ?? '') + d))];
    return { state: to === undefined ? s : { ...stand(s, to), at: p.order.indexOf(to) } };
  };
  const here = { ...s, chosen: s.sel };
  const back = (): Step<BoardState> | null => (inside ? { state: stand(s, at.key) } : s.filter ? { state: { ...s, filter: '' } } : null);
  switch (k.t) {
    case 'up': return move(-1);
    case 'down': return move(1);
    case 'pgup': return move(-5);
    case 'pgdn': return move(5);
    case 'home': return move(-near.length);
    case 'end': return move(near.length);
    case 'right': return goIn(m, here, p, s.sel);
    case 'left': case 'esc': return back();
    case 'enter': return enter(m, here, p, s.sel);
    case 'char': break;
    default: return null;
  }
  const ch = k.ch;
  if (ch === 'j') return move(1);
  if (ch === 'k') return move(-1);
  if (ch === 'l') return goIn(m, here, p, s.sel);
  if (ch === 'h') return back();
  if (ch === '/' || ch === 'f') return { state: s, act: { t: 'ask', label: 'filter', value: s.filter, empty: true, then: (q) => ({ t: 'go', view: 'board', open: 'filter:' + q }) } };
  if (s.sel?.startsWith('review:') && (ch === 'o' || ch === 'y')) return { state: s, act: reviewAct(m, s.sel, ch === 'o' ? 'open' : 'copy-url') };
  if (s.sel?.startsWith('rel:') && (ch === 'o' || ch === 'y')) return { state: s, act: releaseAct(m, s.sel, ch) };
  const call = callOf(m, s.sel);
  const t = targetOf(m, s.sel);
  if (ch === 'a' || ch === 'd') return answer(s, t?.kind === 'line' ? t.line : null, ch);
  if (ch === 'r') return write(m, s, t);
  if (call && !call.lineId) {
    if (ch === 'y' && call.copy) return { state: s, act: { t: 'do', action: { t: 'copy', ...call.copy } } };
    if (ch === 'm' && call.project) return { state: s, act: shipAct(call) };
    if (ch === 'o' || ch === 'y') {
      if (call.type === 'reviews') return goIn(m, here, p, call.id);
      return call.url ? { state: s, act: { t: 'do', action: { t: 'gl-link', kind: ch === 'o' ? 'open' : 'copy-url', url: call.url, label: call.head } } } : flash(s, 'no link on this card');
    }
  }
  return runKey(m, s, ch, t);
}

function click(m: BoardModel, s: BoardState, id: string): Step<BoardState> | null {
  if (id.startsWith('act:')) {
    const t = s.open ? openTarget(m, s.open) : null;
    const i = Number(id.slice(4));
    const a = t ? actionItems(t, m.phases, sessionsOf(m), m.writes)[i] : undefined;
    if (!a) return null;
    return i === s.action ? step(m, { ...s, menu: false }, a.act) : { state: { ...s, action: i } };
  }
  const p = page(m, s);
  const at = p.order.indexOf(id);
  if (at < 0) return null;
  // a click in the list while the detail has the keys gives them back
  if (s.open) return { state: { ...stand(s, id), at, open: null, menu: false, scroll: 0 } };
  return settle(p, s).sel === id ? goIn(m, stand(s, id), p, id) : { state: { ...stand(s, id), at } };
}

/** Shows one thing: a view switch ("cmd:…", "filter:…"), or the card or line of a session, a merge request or a release. */
function openId(m: BoardModel, s: BoardState, id: string): BoardState {
  if (id === 'cmd:group') return { ...s, group: (s.group ?? m.grouping) === 'state' ? 'project' : 'state' };
  if (id === 'cmd:show-archived') return { ...s, showArchived: !s.showArchived };
  if (id === 'cmd:show-dismissed') return { ...s, showDismissed: !s.showDismissed };
  if (id.startsWith('filter:')) return { ...s, filter: id.slice(7), open: null, sel: null, at: 0 };
  const card = m.calls.find((c) => c.id === id);
  const low = id.toLowerCase();
  const line = m.lines.find((l) => l.id.toLowerCase() === low) ?? m.lines.find((l) => l.mrs.some((x) => 'mr:' + x.key.toLowerCase() === low));
  const project = id.slice(id.indexOf(':') + 1);
  const call = card ?? m.calls.find((c) => c.id === 'call:' + id) ?? m.calls.find((c) => (line ? c.lineId === line.id : /^(master|project):/.test(id) && c.project === project));
  const entry = m.resume.find((e) => e.id === id);
  const release_ = /^(master|project):/.test(id) && m.releases.some((r) => r.project === project) ? 'rel:' + project : null;
  const sel = call?.id ?? (line ? 'line:' + line.id : entry ? 'res:' + id : release_);
  if (!sel) return s;
  const next = { ...s, open: null, menu: false, sel, chosen: sel };
  if (page(m, next).order.includes(sel)) return next;
  // hidden by the filter, archived or dismissed: show it
  return { ...next, filter: '', showArchived: s.showArchived || !!line?.archived, showDismissed: s.showDismissed || !!entry?.dismissed };
}

/** Every command of the Board, always listed: one that cannot be done now says why. */
const ALL: Array<[Cmd, string]> = [
  ['focus', 'Go to its tab'], ['phase', 'Set the phase'], ['rename', 'Rename'], ['suggest', 'Suggest a name'], ['pin', 'Pin or unpin'],
  ['archive', 'Archive or unarchive'], ['link-mr', 'Link a merge request'], ['unlink-mr', 'Unlink a merge request'], ['jump', 'Show the merge request in Ship'],
  ['ci:brief', 'Copy the failure brief'], ['ci:comments', 'Copy the review comments'], ['ci:classifier', 'Copy the ci-failures command'],
  ['ci:retry', 'Copy the retry command'], ['ci:merge', 'Copy the merge command'], ['snooze:time', 'Snooze its alerts'], ['snooze:change', 'Snooze until it changes'],
  ['write:draft', 'Toggle draft'], ['write:reviewer', 'Add a reviewer'], ['write:label-add', 'Add a label'], ['write:label-remove', 'Remove a label'], ['write:resolve', 'Resolve a thread'],
  ['open', 'Open in GitLab'], ['copy-url', 'Copy the link'], ['resume', 'Reopen a session'], ['dismiss', 'Dismiss a session to resume'],
];
const KEY_OF = Object.fromEntries(Object.entries(KEYS).map(([k, c]) => [c, k]));

function commands(m: BoardModel, s: BoardState): Command[] {
  const t = s.open ? openTarget(m, s.open) : targetOf(m, settle(page(m, s), s).sel);
  const mine = t ? lineCommands(t, m.phases, m.writes) : [];
  const out: Command[] = ALL.map(([cmd, label]) => {
    const c = mine.find((x) => x.cmd === cmd);
    const key = c?.key ?? KEY_OF[cmd];
    const why = cmd === 'resume' || cmd === 'dismiss' ? 'select a session to resume' : t?.kind === 'resume' ? 'not on a session to resume: reopen it first' : 'select a line first';
    const act: Act = c?.act ?? { t: 'flash', text: why };
    return { cmd, label: c?.ok ? c.label : label, act, onSelection: true, ...(key ? { key } : {}) };
  });
  const to = (open: string): Act => ({ t: 'go', view: 'board', open });
  out.push(
    { cmd: 'resume-all', label: 'Reopen all sessions to resume', act: resumeAll(m, s.filter) },
    { cmd: 'show-dismissed', label: s.showDismissed ? 'Hide dismissed sessions' : 'Show dismissed sessions', act: to('cmd:show-dismissed') },
    { cmd: 'show-archived', label: s.showArchived ? 'Hide archived sessions' : 'Show archived sessions', act: to('cmd:show-archived') },
    { cmd: 'group', label: (s.group ?? m.grouping) === 'state' ? 'Group by project' : 'Group by state', key: 'G', act: to('cmd:group') },
  );
  // each session by its number or name, once something is typed
  for (const l of sessionsOf(m)) {
    out.push({ cmd: 'open', label: '#' + l.n + ' ' + l.title, quiet: true, words: ['session line', l.project, l.branch].filter(Boolean).join(' '), act: to(l.id) });
  }
  for (const e of m.resume) {
    out.push({ cmd: 'open', label: 'To resume: ' + e.title + ' (ended ' + weekday(e.endedAt).slice(0, 3) + ' ' + hhmm(e.endedAt) + ')', quiet: true, words: 'session resume reopen reprendre rouvrir ' + e.folder, act: to(e.id) });
  }
  return out;
}

export const board: View<BoardModel, BoardState> = {
  id: 'board',
  title: 'Board',
  init: () => ({ sel: null, chosen: null, at: 0, open: null, menu: false, action: 0, scroll: 0, foldResume: false, foldLoose: false, filter: '', showArchived: false, showDismissed: false, group: null, shown: null }),
  model,
  draw,
  key,
  click,
  open: openId,
  commands,
};
