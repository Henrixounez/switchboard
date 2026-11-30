import type { Config } from '../config.ts';
import { readFleetCache, readJobs, readThreads } from '../gitlab/cache.ts';
import { readBeyond, readTodos } from '../gitlab/lot3-cache.ts';
import { ciEntryFor, loadCiContext, type CiContext } from '../gitlab/rows.ts';
import { reviewRequests, visibleTodos } from '../gitlab/rules.ts';
import { sanitize } from '../gitlab/sanitize.ts';
import { fmtDuration, type CiLine } from '../gitlab/session.ts';
import type { Job, Mr, Todo } from '../gitlab/types.ts';
import { clipW } from './text.ts';
import type { GlTarget } from './gltarget.ts';

/** A peek line; `wrap` marks free text (a todo body) the panel may fold onto a few lines instead of clipping. */
export type GlLine = CiLine & { wrap?: boolean };
export interface GlPeek { title: string; lines: GlLine[] }

/**
 * The peek panel of one GitLab line. Reads the watcher's caches only (fleet, beyond, todos, jobs, reports, threads): it never
 * calls glab, so what the watcher has not fetched yet is said so rather than waited for. Every text from GitLab is sanitized.
 */
export function glPeek(t: GlTarget, cfg: Pick<Config, 'projects' | 'gitlab'>, now: number): GlPeek {
  try {
    switch (t.ref.kind) {
      case 'mr': return mrPeek(t.ref.id, cfg, now);
      case 'todo': return todoPeek(t.ref.id, cfg, now);
      case 'todos': return otherTodosPeek(cfg);
      case 'train': return { title: clean(t.text), lines: [{ text: 'a merge train: → opens its cars, their pipelines, ready to board and the history', dim: true }] };
      default: return masterPeek(t.ref.id, now);
    }
  } catch {
    return { title: clean(t.text), lines: [{ text: 'could not read the cached details', dim: true }] };
  }
}

const clean = (s: string): string => sanitize(s).replace(/\s+/g, ' ').trim();
const shortPath = (p: string): string => p.split('/').pop() || p;
const ago = (now: number, at: number | null): string => (at === null ? '' : fmtDuration(Math.max(0, now - at) / 1000) + ' ago');
const NOT_YET = 'not fetched yet (the watcher reads it on its next poll)';

const STATUS_GLYPH: Record<string, string> = { success: '✓', failed: '✗', canceled: '⊘', skipped: '·', manual: '⏸', running: '▶', pending: '▶', created: '▶', preparing: '▶', scheduled: '▶', waiting_for_resource: '▶' };
const glyph = (status: string): string => STATUS_GLYPH[status] ?? '?';
const toneOf = (status: string): CiLine['tone'] => (status === 'failed' ? 'bad' : status === 'success' ? 'ok' : status === 'manual' || status === 'skipped' || status === 'canceled' ? 'none' : 'wait');

/** The cached merge request view, built like a session row's but keyed on the MR itself (no session needed). */
function mrView(mr: Mr, ctx: CiContext) {
  return ciEntryFor({ id: 'gitlab:' + mr.key, cwd: '' }, ctx, { git: { projectPath: mr.projectPath, branch: mr.sourceBranch, headSha: mr.diffHeadSha, mainRoot: null }, pushedAt: null })?.view ?? null;
}

/** Lines of the row's own peek that name a session key (s, m, r, c, M copy something for a session): wrong on a line with no session. */
const SESSION_HINT = /^[smrcM] copies\b/;

function stageLines(mr: Mr): GlLine[] {
  const p = mr.pipeline;
  if (!p) return [{ text: 'no pipeline yet', dim: true }];
  const out: GlLine[] = [];
  for (const s of p.stages) {
    const jobs = s.jobs.filter((j) => !j.retried);
    const counted = jobs.filter((j) => j.status !== 'skipped' && j.status !== 'manual');
    if (jobs.length === 0) continue;
    const done = counted.filter((j) => j.status === 'success' || j.status === 'failed' || j.status === 'canceled').length;
    const failed = counted.filter((j) => j.status === 'failed' && !j.allowFailure);
    const running = counted.filter((j) => j.status === 'running' || j.status === 'pending' || j.status === 'created').length;
    const manual = jobs.filter((j) => j.status === 'manual');
    const more = [running ? running + ' running' : '', manual.length ? manual.length + ' manual' : ''].filter(Boolean).join(', ');
    const st = failed.length ? 'failed' : s.status;
    out.push({ text: '  ' + glyph(st) + ' ' + s.name + ' ' + done + '/' + counted.length + (more ? ' · ' + more : '') + (failed.length ? '  ✗ ' + failed.slice(0, 4).map((j) => j.name).join(', ') + (failed.length > 4 ? ' +' + (failed.length - 4) : '') : ''), tone: toneOf(st) });
  }
  return out;
}

function mrPeek(key: string, cfg: Pick<Config, 'projects' | 'gitlab'>, now: number): GlPeek {
  const bang = '!' + (key.split('!').pop() ?? '?');
  const fleet = readFleetCache()?.fleet ?? null;
  const mr = fleet?.mrs.find((m) => m.key === key) ?? null;
  if (!mr) return { title: bang, lines: [{ text: 'not in the fleet cache: merged, closed, or ' + NOT_YET, dim: true }] };
  const lines: GlLine[] = [{ text: bang + ' ' + mr.title + (mr.draft ? '  [draft]' : '') }];
  lines.push({ text: mr.sourceBranch + ' → ' + mr.targetBranch + ' · ' + mr.projectPath + (mr.reviewers.length ? ' · reviewers ' + mr.reviewers.map((r) => '@' + r).join(' ') : '') + (mr.labels.length ? ' · ' + mr.labels.join(', ') : ''), dim: true });
  lines.push(...stageLines(mr));
  let view = null;
  try { view = mrView(mr, loadCiContext(cfg, now)); } catch { /* the lines below still say what the fleet knows */ }
  if (view) lines.push(...view.details.filter((d) => !SESSION_HINT.test(d.text)));
  else lines.push({ text: 'CI details ' + NOT_YET, dim: true });
  if (mr.approvalsRequired) lines.push({ text: 'approvals: ' + Math.max(0, mr.approvalsRequired - (mr.approvalsLeft ?? 0)) + '/' + mr.approvalsRequired + (mr.approvedBy.length ? ' (' + mr.approvedBy.join(', ') + ')' : '') });
  const th = readThreads(mr.key);
  if (th?.threads.length) {
    lines.push({ text: 'unresolved threads (' + th.threads.length + '):', tone: 'wait' });
    th.threads.slice(0, 5).forEach((x, i) => lines.push({ text: '  ' + (i + 1) + '. @' + x.author + ' ' + (x.path ? x.path + (x.line ? ':' + x.line : '') + ' ' : '') + '— ' + clipW(x.body, 160) + (x.replies ? ' (+' + x.replies + ')' : ''), tone: 'wait' }));
    if (th.threads.length > 5) lines.push({ text: '  … ' + (th.threads.length - 5) + ' more', dim: true });
  } else if (mr.discussions.unresolved > 0) lines.push({ text: 'threads: ' + NOT_YET, dim: true });
  else lines.push({ text: 'no unresolved threads', dim: true });
  return { title: bang + ' ' + shortPath(mr.projectPath), lines: lines.map(cleanLine) };
}

const cleanLine = (l: GlLine): GlLine => ({ ...l, text: clean(l.text) });

function jobsByStage(jobs: Job[]): GlLine[] {
  const stages = new Map<string, Job[]>();
  for (const j of jobs.filter((x) => !x.retried)) stages.set(j.stage, [...(stages.get(j.stage) ?? []), j]);
  return [...stages].map(([stage, js]) => ({ text: '  ' + stage + ': ' + js.map((j) => glyph(j.status) + ' ' + j.name + (j.allowFailure && j.status !== 'success' ? ' (optional)' : '')).join(', '), tone: js.some((j) => j.status === 'failed' && !j.allowFailure) ? 'bad' as const : undefined }));
}

function masterPeek(projectPath: string, now: number): GlPeek {
  const name = shortPath(projectPath);
  const b = readBeyond()[projectPath];
  if (!b?.master) return { title: name + ' master', lines: [{ text: 'master pipelines ' + NOT_YET, dim: true }] };
  const list = b.master.pipelines;
  const lines: GlLine[] = [{ text: name + ' ' + b.master.ref + ': last ' + list.length + ' pipelines, read ' + ago(now, b.master.fetchedAt), dim: true }];
  for (const p of list.slice(0, 5)) lines.push({ text: '  ' + glyph(p.status) + ' #' + (p.iid ?? p.id) + ' ' + p.status + ' ' + p.sha.slice(0, 8) + ' ' + ago(now, p.createdAt), tone: toneOf(p.status) });
  const top = list[0];
  if (top) {
    const label = '#' + (top.iid ?? top.id);
    const jobs = readJobs(top.id)?.jobs;
    lines.push({ text: 'jobs of ' + label + (jobs ? ' by stage:' : ' ' + NOT_YET), dim: !jobs });
    if (jobs) lines.push(...jobsByStage(jobs));
  }
  if (b.manual?.jobs.length) {
    lines.push({ text: 'manual waiting on #' + (b.manual.pipelineIid ?? b.manual.pipelineId) + ': ' + b.manual.jobs.map((j) => j.stage + ' › ' + j.name + (j.allowFailure ? ' (optional)' : '')).join(', '), tone: 'wait' });
    lines.push({ text: 'play it yourself in GitLab: nothing here plays a job', dim: true });
  } else if (top?.status === 'manual') lines.push({ text: 'manual jobs ' + NOT_YET, dim: true });
  return { title: name + ' ' + b.master.ref, lines: lines.map(cleanLine) };
}

function todoPeek(id: string, cfg: Pick<Config, 'projects' | 'gitlab'>, now: number): GlPeek {
  const td: Todo | undefined = readTodos()?.todos.find((x) => String(x.id) === id);
  if (!td) return { title: 'todo', lines: [{ text: 'this todo is no longer pending (or the list is not fetched yet)', dim: true }] };
  const lines: GlLine[] = [
    { text: td.action.replace(/_/g, ' ') + (td.author ? ' by @' + td.author : '') + (td.createdAt ? ' · ' + ago(now, td.createdAt) : ''), tone: 'wait' },
    { text: td.targetType + (td.targetIid !== null ? ' !' + td.targetIid : '') + ' · ' + td.projectPath },
    { text: td.title },
  ];
  const body = td.body === undefined ? '' : clean(td.body);
  if (body) lines.push({ text: body, wrap: true });
  else lines.push({ text: td.body === undefined ? 'body ' + NOT_YET : '(no text)', dim: true });
  const mr = td.targetIid !== null ? readFleetCache()?.fleet?.mrs.find((m) => m.key === td.projectPath + '!' + td.targetIid) : undefined;
  if (mr) {
    let v = null;
    try { v = mrView(mr, loadCiContext(cfg, now)); } catch { /* the todo itself is shown */ }
    lines.push({ text: 'in your fleet: ' + (v ? v.line : '!' + mr.iid), tone: v?.tone }, { text: 'o opens it in GitLab', dim: true });
  }
  return { title: 'todo' + (td.targetIid !== null ? ' !' + td.targetIid : '') + ' ' + shortPath(td.projectPath), lines: lines.map(cleanLine) };
}

function otherTodosPeek(cfg: Pick<Config, 'projects' | 'gitlab'>): GlPeek {
  const cache = readTodos();
  if (!cache) return { title: 'todos', lines: [{ text: 'todos ' + NOT_YET, dim: true }] };
  const fleet = readFleetCache()?.fleet ?? null;
  const all = visibleTodos(cache.todos, cfg.gitlab?.todos ?? 'own', fleet?.username ?? '');
  const reviews = new Set(reviewRequests(all).slice(0, 5).map((t) => t.id));
  const rest = all.filter((t) => !reviews.has(t.id));
  const lines: GlLine[] = rest.slice(0, 10).map((t) => ({ text: t.action.replace(/_/g, ' ') + (t.author ? ' by @' + t.author : '') + ': ' + (t.targetIid !== null ? '!' + t.targetIid + ' ' : '') + shortPath(t.projectPath) + ' ' + t.title }));
  if (rest.length > 10) lines.push({ text: '… ' + (rest.length - 10) + ' more', dim: true });
  if (!lines.length) lines.push({ text: 'no other pending todo', dim: true });
  lines.push({ text: 'o opens the todo list in GitLab', dim: true });
  return { title: 'todos: ' + rest.length + ' other pending', lines: lines.map(cleanLine) };
}
