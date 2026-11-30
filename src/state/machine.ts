import type { HookEvent, HookRecord, Reason, SessionState } from './model.ts';

/** Task types that do not keep a turn "working" (a Monitor may live for hours). */
const PASSIVE_TASK_TYPES = new Set(['monitor']);
const FINISHED_TASK_STATUS = new Set(['completed', 'failed', 'killed', 'cancelled', 'stopped', 'done']);

export function clip(s: unknown, n = 160): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export function summarizeToolInput(tool: string, input: any): string {
  if (!input || typeof input !== 'object') return tool;
  if (typeof input.command === 'string') return clip(input.command);
  if (typeof input.file_path === 'string') return clip(input.file_path);
  if (typeof input.url === 'string') return clip(input.url);
  if (typeof input.pattern === 'string') return clip(input.pattern);
  return clip(tool + ' ' + JSON.stringify(input), 120);
}

export function countBackgroundTasks(tasks: unknown): number {
  if (!Array.isArray(tasks)) return 0;
  return tasks.filter((t) => t && !PASSIVE_TASK_TYPES.has(String(t.type)) && !FINISHED_TASK_STATUS.has(String(t.status))).length;
}

export function blankRecord(ev: HookEvent): HookRecord {
  const p = ev.payload;
  return {
    sessionId: String(p.session_id),
    cwd: String(p.cwd ?? ''),
    transcriptPath: typeof p.transcript_path === 'string' ? p.transcript_path : null,
    pid: null,
    tty: null,
    name: null,
    state: 'idle',
    reason: null,
    since: ev.now,
    lastEvent: ev.name,
    lastEventAt: ev.now,
    startedAt: ev.now,
    turnStartedAt: null,
    workerIds: [],
    backgroundTasks: 0,
    lastMessage: null,
    seenAt: null,
    compactions: 0,
    endReason: null,
    healedBy: null,
  };
}

function enter(rec: HookRecord, state: SessionState, reason: Reason | null, now: number): void {
  if (rec.state !== state) rec.since = now;
  else if (state === 'needs-you' && rec.reason?.kind !== reason?.kind) rec.since = now;
  rec.state = state;
  rec.reason = reason;
  rec.healedBy = null;
}

/** The state to show once workers and background work are taken into account. */
export function effectiveState(rec: Pick<HookRecord, 'state' | 'reason' | 'workerIds' | 'backgroundTasks'>): { state: SessionState; reason: Reason | null } {
  if (rec.state === 'done' && (rec.workerIds.length > 0 || rec.backgroundTasks > 0)) {
    const n = rec.workerIds.length + rec.backgroundTasks;
    return { state: 'working', reason: { kind: 'background', detail: n + ' background' } };
  }
  return { state: rec.state, reason: rec.reason };
}

function needsFromNotification(p: Record<string, any>): Reason | null {
  const msg = clip(p.message ?? '');
  switch (p.notification_type) {
    case 'permission_prompt': return { kind: 'permission', detail: msg || 'permission requested' };
    case 'elicitation_dialog':
    case 'elicitation_url_dialog': return { kind: 'elicitation', detail: msg || 'an MCP server wants input' };
    case 'auth_storage_failure': return { kind: 'auth', detail: msg || 'sign-in could not be saved' };
    default: return null;
  }
}

/** A hook payload from inside a sub-agent: it names its agent, or runs in an Agent-tool worktree. */
export function isSubagentCwd(p: Record<string, any>): boolean {
  return typeof p.agent_id === 'string' || (typeof p.cwd === 'string' && /\/\.claude\/worktrees\/agent-[0-9a-f]+(\/|$)/.test(p.cwd));
}

/**
 * Pure transition: previous record (or null) + one hook event -> next record.
 * Never mutates `prev`. Unknown events only refresh lastEvent/lastEventAt.
 */
export function applyEvent(prev: HookRecord | null, ev: HookEvent): HookRecord {
  const p = ev.payload;
  const rec: HookRecord = prev ? { ...prev, workerIds: [...prev.workerIds] } : blankRecord(ev);
  // a sub-agent's events arrive under the parent session id with the sub-agent's cwd (an isolated worker runs in .claude/worktrees/agent-…):
  // they must not move the session's folder (its name, branch, project and the late auto-name all follow it)
  if (typeof p.cwd === 'string' && p.cwd && !isSubagentCwd(p)) rec.cwd = p.cwd;
  if (typeof p.transcript_path === 'string') rec.transcriptPath = p.transcript_path;
  if (typeof p.session_title === 'string' && p.session_title) rec.name = p.session_title;
  rec.lastEvent = ev.name;
  rec.lastEventAt = ev.now;

  if (rec.state === 'ended' && ev.name !== 'SessionStart') return rec;

  switch (ev.name) {
    case 'SessionStart': {
      // Compaction happens inside a running session, often mid-turn: nothing but the transcript path (refreshed above) changes.
      // resume, fork and clear start a conversation with nothing running yet, so they reset to idle.
      if (p.source === 'compact' && prev && prev.state !== 'ended') break;
      const fresh = blankRecord(ev);
      rec.workerIds = [];
      rec.backgroundTasks = 0;
      rec.endReason = null;
      rec.turnStartedAt = null;
      rec.startedAt = prev && prev.state !== 'ended' && p.source !== 'startup' ? rec.startedAt : fresh.startedAt;
      rec.seenAt = null;
      enter(rec, 'idle', null, ev.now);
      rec.since = ev.now;
      break;
    }
    case 'UserPromptSubmit':
      // a new turn starts with no subagent running: a lost SubagentStop must not outlive the turn it belonged to
      rec.workerIds = [];
      rec.turnStartedAt = ev.now;
      enter(rec, 'working', null, ev.now);
      break;
    case 'PreToolUse': {
      const tool = String(p.tool_name ?? '');
      if (tool === 'AskUserQuestion') {
        const q = p.tool_input?.questions?.[0]?.question ?? p.tool_input?.question ?? 'a question for you';
        enter(rec, 'needs-you', { kind: 'question', detail: clip(q), tool }, ev.now);
      } else if (tool === 'ExitPlanMode') {
        enter(rec, 'needs-you', { kind: 'plan', detail: clip(p.tool_input?.plan ?? 'plan ready for approval', 160), tool }, ev.now);
      }
      break;
    }
    case 'PermissionRequest': {
      const tool = String(p.tool_name ?? '');
      if (tool === 'AskUserQuestion' || tool === 'ExitPlanMode') break; // PreToolUse already described it
      enter(rec, 'needs-you', { kind: 'permission', detail: summarizeToolInput(tool, p.tool_input), tool }, ev.now);
      break;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied': {
      const tool = String(p.tool_name ?? '');
      if (rec.state === 'needs-you' && rec.reason?.tool && rec.reason.tool === tool) enter(rec, 'working', null, ev.now);
      break;
    }
    case 'Notification': {
      const t = String(p.notification_type ?? '');
      if (t === 'idle_prompt') {
        // Claude finished a minute ago and nothing happened since: a "working" record here means Esc/interrupt.
        if (rec.state === 'working' && rec.workerIds.length === 0 && rec.backgroundTasks === 0) {
          enter(rec, 'idle', { kind: 'interrupted', detail: 'turn ended without a Stop hook' }, ev.now);
          rec.healedBy = 'idle_prompt';
        }
        break;
      }
      if (t === 'elicitation_response' || t === 'elicitation_complete') {
        if (rec.state === 'needs-you' && rec.reason?.kind === 'elicitation') enter(rec, 'working', null, ev.now);
        break;
      }
      const need = needsFromNotification(p);
      if (!need) break;
      if (rec.state === 'needs-you' && rec.reason?.kind === need.kind) {
        // keep the richer detail captured by PermissionRequest
        break;
      }
      if (rec.state === 'working' || rec.state === 'needs-you') enter(rec, 'needs-you', need, ev.now);
      break;
    }
    case 'Stop':
      // When the task registry is reachable, Stop's background_tasks is the whole truth about what still runs (subagents included,
      // as type "subagent"): a foreground subagent cannot outlive its turn, so the SubagentStart list is dropped.
      if (Array.isArray(p.background_tasks)) rec.workerIds = [];
      rec.backgroundTasks = countBackgroundTasks(p.background_tasks);
      rec.lastMessage = p.last_assistant_message ? clip(p.last_assistant_message, 300) : rec.lastMessage;
      rec.lastTurnMs = rec.turnStartedAt ? ev.now - rec.turnStartedAt : null;
      rec.turnStartedAt = null;
      enter(rec, 'done', null, ev.now);
      break;
    case 'StopFailure': {
      const err = String(p.error ?? 'unknown');
      const detail = clip(p.last_assistant_message || p.error_details || err, 200);
      rec.lastTurnMs = rec.turnStartedAt ? ev.now - rec.turnStartedAt : null;
      rec.turnStartedAt = null;
      enter(rec, 'failed', { kind: 'error', detail: err + (detail && detail !== err ? ': ' + detail : '') }, ev.now);
      break;
    }
    case 'SubagentStart':
      if (typeof p.agent_id === 'string' && !rec.workerIds.includes(p.agent_id)) rec.workerIds.push(p.agent_id);
      break;
    case 'SubagentStop':
      if (typeof p.agent_id === 'string') rec.workerIds = rec.workerIds.filter((id) => id !== p.agent_id);
      if (Array.isArray(p.background_tasks)) rec.backgroundTasks = countBackgroundTasks(p.background_tasks);
      break;
    case 'PreCompact':
      rec.compactions += 1;
      break;
    case 'SessionEnd':
      rec.endReason = typeof p.reason === 'string' ? p.reason : 'other';
      enter(rec, 'ended', null, ev.now);
      break;
    default:
      break;
  }
  return rec;
}

/** Record that the user looked at the tab. Idempotent. */
export function markSeen(rec: HookRecord, now: number): HookRecord {
  return { ...rec, seenAt: now };
}

export function isUnseen(rec: Pick<HookRecord, 'state' | 'since' | 'seenAt' | 'workerIds' | 'backgroundTasks' | 'reason'>): boolean {
  const eff = effectiveState(rec as HookRecord);
  return (eff.state === 'done' || eff.state === 'failed') && (rec.seenAt ?? 0) < rec.since;
}
