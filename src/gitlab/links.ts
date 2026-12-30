/**
 * The link ledger: which Claude Code session owns which merge request, from evidence only. Append-only JSON lines in
 * <state>/links.jsonl, one record per observation: the PostToolUse hook writes "created" (glab mr create, or git push -o
 * merge_request.create) and "pushed" (git push printing GitLab's "View merge request for" lines); the dashboard writes "branch"
 * the first time a session's checkout sits on an MR's source branch and nobody owns that MR yet; the ? menu writes "manual"
 * links and unlinks (off), which win over everything. A session owns N MRs; a link outlives the merge and the branch.
 * Never from a mention: only the output of the two ship commands is read, never a view, a grep or a transcript.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stateDir } from '../paths.ts';
import type { MergedEntry } from './lot3-cache.ts';
import { blockerText, failedJobs, isActive, type CiTone } from './session.ts';
import type { Mr } from './types.ts';

export type LinkSource = 'created' | 'pushed' | 'branch' | 'manual';
export interface LinkRecord { session: string; project: string; iid: number; source: LinkSource; at: number; /** a manual unlink */ off?: true }

export function linksFile(): string { return join(stateDir(), 'links.jsonl'); }

/** The MR's identity across the ledger, the fleet and merged.json: GitLab paths are case-insensitive. */
export const linkKey = (project: string, iid: number): string => project.toLowerCase() + '!' + iid;

const SOURCES = new Set<LinkSource>(['created', 'pushed', 'branch', 'manual']);
function valid(r: any): r is LinkRecord {
  return !!r && typeof r.session === 'string' && r.session !== '' && typeof r.project === 'string' && r.project.includes('/') && Number.isInteger(r.iid) && r.iid > 0 && SOURCES.has(r.source) && typeof r.at === 'number';
}

export function appendLinks(recs: LinkRecord[], file = linksFile()): void {
  if (!recs.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export function readLinks(file = linksFile()): LinkRecord[] {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out: LinkRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (valid(r)) out.push(r); } catch { /* a torn line */ }
  }
  return out;
}

/* ---------- what the hook reads ---------- */

/** One shell command per segment: split on && || ; | and newlines (quotes are not parsed: a quoted separator only adds a segment that matches nothing). */
const segments = (cmd: string): string[] => cmd.split(/&&|\|\||[;|\n]/);
/** A segment's command word: drop a subshell paren, "bash -c '", env assignments, env / command / time / exec. */
function head(seg: string): string {
  let s = seg.trim().replace(/^[({]\s*/, '');
  for (let i = 0; i < 6; i++) {
    const n = s.replace(/^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+['"]?/, '').replace(/^(?:env|command|time|exec|nohup)\s+/, '').replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/, '');
    if (n === s) break;
    s = n;
  }
  return s;
}
const GIT_OPT = String.raw`(?:\s+(?:-C|-c|--git-dir|--work-tree)(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+)|\s+--no-pager|\s+-P)*`;
const GIT_PUSH = new RegExp(String.raw`^(?:\S*\/)?git` + GIT_OPT + String.raw`\s+push\b`);
const GLAB_CREATE = /^(?:\S*\/)?glab(?:\s+(?:-R|--repo)(?:=|\s+)\S+)*\s+mr\s+(?:create|new)\b/;
const MR_URL = /^(https?:\/\/[^\s/]+\/(\S+?))\/-\/merge_requests\/(\d+)$/;

export interface Shipped { project: string; iid: number; source: 'created' | 'pushed' }

/**
 * The MRs a Bash call's output shows being created or pushed, or [] for any other command. Only two shapes count:
 * - git push: GitLab's remote lines "remote: View merge request for <branch>:" then "remote:   <url>/-/merge_requests/<n>"
 *   ("pushed"; "created" when the push itself asked for one with -o merge_request.create). "To create a merge request for
 *   <branch>, visit: …/merge_requests/new?…" is no MR yet.
 * - glab mr create: the MR's url on a line of its own ("created"), as captured: "…\nhttps://gitlab.com/g/p/-/merge_requests/12".
 * - glab's own header "Creating merge request for <branch> into <target> in <group/project>" (what a wrapper such as
 *   lokki-caisse's ship-mr create-mr.mjs prints), then a line ending on that project's MR url ("CREATED iid=182 <url>").
 * - Claude Code's own annotation of the call, tool_response.gitOperation.pr { action: "created", url }.
 * Anything else (glab mr view, a grep that prints those lines, a transcript dump) links nothing, whatever its output says.
 */
export function parseShipped(command: string, output: string, gitOperation?: unknown): Shipped[] {
  const heads = segments(command).map(head);
  const push = heads.some((s) => GIT_PUSH.test(s));
  const create = heads.some((s) => GLAB_CREATE.test(s));
  const pr = (gitOperation as { pr?: { action?: unknown; url?: unknown } } | null | undefined)?.pr;
  const annotated = pr?.action === 'created' && typeof pr.url === 'string' ? pr.url : null;
  const header = /^Creating merge request for \S+ into \S+ in (\S+)\s*$/m.exec(output);
  if (!push && !create && !annotated && !header) return [];
  const found = new Map<string, Shipped>();
  const add = (url: string, source: Shipped['source']) => {
    const m = MR_URL.exec(url);
    if (!m) return;
    const s: Shipped = { project: m[2], iid: Number(m[3]), source };
    const k = linkKey(s.project, s.iid);
    if (!found.has(k) || source === 'created') found.set(k, s);
  };
  const lines = output.split(/\r?\n/);
  if (push) {
    const asked = /merge_request\.create\b/.test(command);
    for (let i = 0; i < lines.length - 1; i++) {
      if (!/^remote:\s+View merge request for\b.*:\s*$/.test(lines[i])) continue;
      const u = /^remote:\s+(\S+)\s*$/.exec(lines[i + 1]);
      if (u) add(u[1], asked ? 'created' : 'pushed');
    }
  }
  if (create) for (const l of lines) { const u = /^\s*(https?:\/\/\S+)\s*$/.exec(l); if (u) add(u[1], 'created'); }
  if (header) {
    const after = output.slice(header.index + header[0].length).split(/\r?\n/);
    for (const l of after) {
      const u = /(https?:\/\/\S+)\s*$/.exec(l);
      const m = u && !/^remote:/.test(l) ? MR_URL.exec(u[1]) : null;
      if (m && m[2].toLowerCase() === header[1].toLowerCase()) { add(u![1], 'created'); break; }
    }
  }
  if (annotated) add(annotated.replace(/[#?].*$/, ''), 'created');
  return [...found.values()];
}

/** The text of a Bash tool_response: { stdout, stderr } (stderr is usually merged into stdout already), or a plain string. */
export function toolOutput(resp: unknown): string {
  if (typeof resp === 'string') return resp;
  if (!resp || typeof resp !== 'object') return '';
  const r = resp as Record<string, unknown>;
  return [r.stdout, r.stderr, r.output].filter((x): x is string => typeof x === 'string').join('\n');
}

/** PostToolUse of a Bash call: the ledger records it adds (the hook appends them). */
export function hookLinks(sessionId: string, payload: Record<string, any>, now: number): LinkRecord[] {
  if (payload?.tool_name !== 'Bash') return [];
  const cmd = typeof payload.tool_input?.command === 'string' ? payload.tool_input.command : '';
  if (!cmd) return [];
  return parseShipped(cmd.slice(0, 8000), toolOutput(payload.tool_response).slice(-64_000), payload.tool_response?.gitOperation).map((s) => ({ session: sessionId, project: s.project, iid: s.iid, source: s.source, at: now }));
}

/* ---------- ownership ---------- */

export interface Link { session: string; project: string; iid: number; key: string; source: LinkSource; at: number }
export interface LinkIndex {
  /** MR key (linkKey) to the owning session's link. */
  owner: Map<string, Link>;
  /** Session id to the MRs it owns (ledger order). */
  bySession: Map<string, Link[]>;
  /** "session\0key" pairs the user unlinked: the branch fallback must not bring them back. */
  off: Set<string>;
}

const RANK: Record<LinkSource, number> = { manual: 0, created: 1, pushed: 2, branch: 3 };
export const pairKey = (session: string, key: string): string => session + '\0' + key;

/**
 * Pure. Per (session, MR): the latest manual record decides (an unlink removes the pair); else the best source, dated by its
 * first sighting. Per MR, one owner: a manual link (the latest), else created > pushed > branch, the latest of a rank.
 */
export function foldLinks(recs: LinkRecord[]): LinkIndex {
  const pairs = new Map<string, { manual?: LinkRecord; auto?: LinkRecord }>();
  for (const r of recs) {
    if (!valid(r)) continue;
    const k = pairKey(r.session, linkKey(r.project, r.iid));
    const p = pairs.get(k) ?? {};
    if (r.source === 'manual') { if (!p.manual || r.at >= p.manual.at) p.manual = r; }
    else if (!p.auto || RANK[r.source] < RANK[p.auto.source] || (r.source === p.auto.source && r.at < p.auto.at)) p.auto = r;
    pairs.set(k, p);
  }
  const off = new Set<string>();
  const cands = new Map<string, Link[]>();
  for (const [k, p] of pairs) {
    if (p.manual?.off) { off.add(k); continue; }
    const r = p.manual ?? p.auto!;
    const key = linkKey(r.project, r.iid);
    const l: Link = { session: r.session, project: r.project, iid: r.iid, key, source: r.source, at: r.at };
    cands.set(key, [...(cands.get(key) ?? []), l]);
  }
  const owner = new Map<string, Link>();
  const bySession = new Map<string, Link[]>();
  for (const [key, list] of cands) {
    const best = [...list].sort((a, b) => RANK[a.source] - RANK[b.source] || b.at - a.at)[0];
    owner.set(key, best);
    bySession.set(best.session, [...(bySession.get(best.session) ?? []), best]);
  }
  return { owner, bySession, off };
}

/**
 * Pure: the dashboard's branch matches (session → the MR on its checkout's branch) against the ledger. drop: sessions whose
 * match the user unlinked, or that another listed session owns; add: "branch" records for matches nobody owns yet (written
 * once: the next fold has an owner). An owner that is not listed (ended) does not take the CI line from the live session.
 */
export function joinBranch(idx: LinkIndex, branch: Array<{ session: string; project: string; iid: number }>, now: number, alive?: ReadonlySet<string>): { drop: string[]; add: LinkRecord[] } {
  const drop: string[] = [];
  const add: LinkRecord[] = [];
  const claimed = new Set<string>();
  for (const b of branch) {
    const key = linkKey(b.project, b.iid);
    if (idx.off.has(pairKey(b.session, key))) { drop.push(b.session); continue; }
    const o = idx.owner.get(key);
    if (o && o.session !== b.session && (!alive || alive.has(o.session))) { drop.push(b.session); continue; }
    if (!o && !claimed.has(key)) {
      claimed.add(key);
      add.push({ session: b.session, project: b.project, iid: b.iid, source: 'branch', at: now });
    }
  }
  return { drop, add };
}

/** Pure: "created" records for the merge requests that name a session in their description, once each: a link the user removed stays removed. */
export function joinNamed(recs: LinkRecord[], named: Array<{ session: string; project: string; iid: number }>, now: number): LinkRecord[] {
  const known = new Set(recs.map((r) => pairKey(r.session, linkKey(r.project, r.iid))));
  return named.filter((n) => !known.has(pairKey(n.session, linkKey(n.project, n.iid)))).map((n) => ({ ...n, source: 'created' as const, at: now }));
}

/**
 * Pure: the record a "link / unlink MR !…" prompt writes, or why it writes none. "!231" alone is looked up among the open and
 * merged MRs the watcher knows (the session's own project first); "group/project!231" is taken as typed. An unlink names one
 * of the session's MRs.
 */
export function manualLink(i: { session: string; text: string; off: boolean; sessionProject: string | null; owned: ReadonlyArray<Pick<RowLink, 'projectPath' | 'iid'>>; fleet: ReadonlyArray<Pick<Mr, 'projectPath' | 'iid'>>; merged: Record<string, Pick<MergedEntry, 'projectPath' | 'iid'>> }, now: number): { record: LinkRecord | null; flash: string } {
  const ref = parseMrRef(i.text);
  if (!ref) return { record: null, flash: 'not an MR: type !iid or group/project!iid' };
  const same = (p: string | null | undefined, q: string | null | undefined) => !!p && !!q && p.toLowerCase() === q.toLowerCase();
  const rec = (project: string): LinkRecord => ({ session: i.session, project, iid: ref.iid, source: 'manual', at: now, ...(i.off ? { off: true as const } : {}) });
  if (i.off) {
    const hit = i.owned.find((l) => l.iid === ref.iid && (!ref.project || same(l.projectPath, ref.project)));
    if (!hit && !ref.project) return { record: null, flash: '!' + ref.iid + ' is not linked to this session' };
    return { record: rec(hit?.projectPath ?? ref.project!), flash: 'unlinked !' + ref.iid + ' from this session (the branch match will not bring it back)' };
  }
  let project = ref.project;
  if (!project) {
    const known = [...i.fleet, ...Object.values(i.merged)].filter((m) => m.iid === ref.iid);
    const paths = [...new Map(known.map((m) => [m.projectPath.toLowerCase(), m.projectPath] as const)).values()];
    project = paths.find((p) => same(p, i.sessionProject)) ?? (paths.length === 1 ? paths[0] : null) ?? (paths.length === 0 ? i.sessionProject : null);
    if (!project) return { record: null, flash: paths.length ? 'several projects have !' + ref.iid + ': type group/project!' + ref.iid : 'unknown !' + ref.iid + ': type group/project!' + ref.iid };
  } else {
    project = [...i.fleet, ...Object.values(i.merged)].find((m) => same(m.projectPath, project))?.projectPath ?? project;
  }
  return { record: rec(project), flash: 'linked !' + ref.iid + ' (' + project + ') to this session · it wins over every other link' };
}

/* ---------- what a session's MRs look like ---------- */

/** red > needs action (conflicts, threads, changes requested) > running > on a train > merged > the rest. */
export type Urgency = 'red' | 'action' | 'running' | 'train' | 'merged' | 'rest';
export const URGENCY_RANK: Record<Urgency, number> = { red: 0, action: 1, running: 2, train: 3, merged: 4, rest: 5 };

export interface RowLink {
  key: string;
  projectPath: string;
  iid: number;
  title: string | null;
  url: string | null;
  urgency: Urgency;
  /** "red", "conflicts", "running", "train 2", "merged 16:02", "green", "open", "not in the fleet". */
  state: string;
  glyph: string;
  tone: CiTone;
  source: LinkSource;
  at: number;
  /** Open and in the fleet: the GitLab tab lists it. */
  open: boolean;
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Why a session owns an MR, as the details say it. */
export function whyText(source: LinkSource, at: number): string {
  switch (source) {
    case 'created': return 'created by this session ' + hhmm(at);
    case 'pushed': return 'pushed by this session ' + hhmm(at);
    case 'branch': return 'same branch';
    case 'manual': return 'linked by you';
  }
}

function needsAction(mr: Mr): string | null {
  if (mr.conflicts || mr.mergeStatus === 'conflict') return 'conflicts';
  if (blockerText(mr) === 'changes requested') return 'changes requested';
  if (mr.discussions.unresolved > 0) return mr.discussions.unresolved + ' thread' + (mr.discussions.unresolved === 1 ? '' : 's');
  return null;
}

/** One open MR's urgency, state text and glyph. */
export function openUrgency(mr: Mr): { urgency: Urgency; state: string; glyph: string; tone: CiTone } {
  const p = mr.pipeline;
  if (p && (p.status === 'failed' || (isActive(p.status) && failedJobs(p).length > 0))) return { urgency: 'red', state: 'red', glyph: '✗', tone: 'bad' };
  const act = needsAction(mr);
  if (act) return { urgency: 'action', state: act, glyph: '!', tone: 'bad' };
  if (mr.train) return { urgency: 'train', state: 'train ' + mr.train.position, glyph: '⇡', tone: 'wait' };
  if (p && isActive(p.status)) return { urgency: 'running', state: 'running', glyph: '●', tone: 'wait' };
  return p?.status === 'success' ? { urgency: 'rest', state: 'green', glyph: '✓', tone: 'ok' } : { urgency: 'rest', state: 'open', glyph: '○', tone: 'none' };
}

/** Pure: a session's links as rows, most urgent first (then newest link first). */
export function rowLinks(links: Link[], fleet: Mr[], merged: Record<string, MergedEntry>): RowLink[] {
  const open = new Map(fleet.map((m) => [linkKey(m.projectPath, m.iid), m] as const));
  const done = new Map(Object.values(merged).map((m) => [linkKey(m.projectPath, m.iid), m] as const));
  const out = links.map((l): RowLink => {
    const mr = open.get(l.key);
    if (mr) return { key: l.key, projectPath: mr.projectPath, iid: mr.iid, title: mr.title, url: mr.webUrl, ...openUrgency(mr), source: l.source, at: l.at, open: true };
    const m = done.get(l.key);
    if (m && m.stateKnown !== false) return { key: l.key, projectPath: m.projectPath, iid: m.iid, title: m.title, url: m.url, urgency: 'merged', state: 'merged' + (m.mergedAt ? ' ' + hhmm(m.mergedAt) : ''), glyph: '✓', tone: 'ok', source: l.source, at: l.at, open: false };
    return { key: l.key, projectPath: l.project, iid: l.iid, title: m?.title ?? null, url: m?.url ?? null, urgency: 'rest', state: 'not in the fleet', glyph: '·', tone: 'none', source: l.source, at: l.at, open: false };
  });
  return out.sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || b.at - a.at);
}

/** The ? menu's "link !iid" text: "!231", "231", "group/project!231". */
export function parseMrRef(text: string): { project: string | null; iid: number } | null {
  const m = /^\s*(?:([\w.-]+(?:\/[\w.-]+)+))?\s*!?\s*(\d+)\s*$/.exec(text);
  return m ? { project: m[1] ?? null, iid: Number(m[2]) } : null;
}
