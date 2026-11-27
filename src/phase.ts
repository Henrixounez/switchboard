import type { PhaseConfig, PhaseId } from './config.ts';
import type { HookRecord, PhaseData, SessionPhase } from './state/model.ts';

/**
 * Lifecycle phases. Everything here is pure and cheap: the PostToolUse hook classifies a tool call with precompiled regexes only,
 * and the forge half of the answer comes from facts the caller read from the cache (never from glab).
 */

export interface ForgeFacts {
  /** The open merge request of the branch, if the cache has one. */
  open: { number: number; pipeline: string; conflicts: boolean } | null;
  /** headSha: the MR's head commit (glab "sha"); absent when the source did not say. */
  merged: { number: number; url: string; mergedAt: number | null; headSha?: string | null } | null;
}

/**
 * The local checkout, from the forge cache's git read (taken by the detached refresh, which may spawn) checked against HEAD read
 * from files. When HEAD moved since that read, every cached field is null (unknown): the hook never spawns git.
 */
export interface GitFacts {
  head: string | null;
  /** Tracked files modified or staged. */
  dirty: boolean | null;
  /** Commits on HEAD that the branch's target (origin/<target>) does not have. */
  ahead: number | null;
  /** HEAD is an ancestor of the merged MR's head commit. */
  mergedAncestor: boolean | null;
}

export interface PhaseFacts {
  branch: string | null;
  /** A linked worktree or a branch that is not a trunk or a detached HEAD. */
  feature: boolean;
  forge: ForgeFacts | null;
  git?: GitFacts | null;
}

/** The forge cache entry reduced to what the classifier reads. Pure. */
export function forgeFactsOf(entry: { review: { number: number; pipeline: string; conflicts: boolean } | null; merged?: { number: number; url: string; mergedAt: number | null; headSha?: string | null } } | null): ForgeFacts | null {
  if (!entry) return null;
  const open = entry.review ? { number: entry.review.number, pipeline: entry.review.pipeline, conflicts: entry.review.conflicts } : null;
  const merged = entry.merged ?? null;
  return open || merged ? { open, merged } : null;
}

export interface PhaseResult { id: string; emoji: string; source: string }

/** The fields a phase adds to a HookRecord. */
export type PhaseState = Pick<HookRecord, 'phase' | 'phaseEmoji' | 'phaseSince' | 'phaseSource' | 'phaseData'>;

const keyOf = (r: { id: string; emoji: string }): string => r.id + '|' + r.emoji;

/* ---------- configuration ---------- */

export interface PhaseRules {
  pc: PhaseConfig;
  harden: RegExp[];
  ship: RegExp[];
  review: RegExp | null;
  ignore: RegExp[];
  recette: RegExp;
}

function rx(src: string, flags = ''): RegExp | null {
  if (!src) return null; // empty = rule off; new RegExp('') would match everything
  try {
    return new RegExp(src, flags);
  } catch {
    return null; // a bad pattern in config.json drops that pattern, never the hook
  }
}

const compiled = (list: string[], flags = ''): RegExp[] => list.map((s) => rx(s, flags)).filter((r): r is RegExp => r !== null);

export function compileRules(pc: PhaseConfig): PhaseRules {
  return {
    pc,
    harden: compiled(pc.hardenCommands),
    ship: compiled(pc.shipCommands),
    review: rx(pc.reviewAgent, 'i'),
    ignore: compiled(pc.ignoreEditPaths, 'i'),
    recette: /(^|\/)RECETTE[^/]*\.md$/i,
  };
}

/** Every emoji the config can put at the start of a name. */
export function knownEmoji(pc: PhaseConfig): string[] {
  return [...Object.values(pc.emoji), ...pc.branchTypes.map((b) => b.emoji)];
}

export function branchType(pc: PhaseConfig, branch: string | null): { emoji: string; label: string } | null {
  if (!branch) return null;
  const t = pc.branchTypes.find((b) => branch.startsWith(b.prefix));
  return t ? { emoji: t.emoji, label: t.label } : null;
}

/* ---------- classifying one event ---------- */

export type SignalKind = 'harden' | 'accept' | 'shipping' | 'exploring' | 'edit';
export interface Signal { kind: SignalKind; source: string }

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

function skillSignal(rules: PhaseRules, name: string, via: string): Signal | null {
  const kind = rules.pc.skills[name];
  return kind ? { kind, source: via + name } : null;
}

/** The phase signal of a hook event, or null. PostToolUse(Failure) carries the tool; UserPromptSubmit carries a typed "/skill". */
export function classifyEvent(rules: PhaseRules, eventName: string, payload: Record<string, any>): Signal | null {
  if (eventName === 'UserPromptSubmit') {
    const m = /^\s*\/(?:[^\s:/]+:)?([\w.-]+)/.exec(typeof payload.prompt === 'string' ? payload.prompt : '');
    return m ? skillSignal(rules, m[1], 'prompt:/') : null;
  }
  if (eventName !== 'PostToolUse' && eventName !== 'PostToolUseFailure') return null;
  const ok = eventName === 'PostToolUse';
  const tool = String(payload.tool_name ?? '');
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};

  if (tool === 'Bash') {
    const cmd = String(input.command ?? '').slice(0, 4000);
    if (ok && rules.ship.some((r) => r.test(cmd))) return { kind: 'shipping', source: 'bash:ship' };
    if (rules.harden.some((r) => r.test(cmd))) return { kind: 'harden', source: 'bash:harden' };
    return null;
  }
  if (EDIT_TOOLS.has(tool)) {
    if (!ok) return null;
    const path = String(input.file_path ?? input.notebook_path ?? '');
    if (rules.recette.test(path)) return { kind: 'accept', source: 'edit:recette' };
    if (!path || rules.ignore.some((r) => r.test(path))) return null;
    return { kind: 'edit', source: 'edit:source' };
  }
  if (AGENT_TOOLS.has(tool)) {
    const text = [input.description, input.subagent_type, String(input.prompt ?? '').slice(0, 300)].join(' ');
    return rules.review?.test(text) ? { kind: 'harden', source: 'agent:review' } : null;
  }
  if (tool === 'Skill') {
    const name = String(input.skill ?? '').split(/[:/]/).pop() ?? '';
    return skillSignal(rules, name, 'skill:');
  }
  return null;
}

/* ---------- resolving the phase ---------- */

/**
 * Is the branch's merged MR the work in this checkout? A branch can ship a chore MR and keep going: then the merge is history.
 * Not current when the session edited a source file after the merge, the tree has modified tracked files, or HEAD is neither
 * the MR's head commit nor an ancestor of it. Unknown facts do not count against it. Pure.
 */
export function mergedIsCurrent(m: NonNullable<ForgeFacts['merged']>, git: GitFacts | null | undefined, editedAt: number | undefined): boolean {
  if (editedAt !== undefined && m.mergedAt !== null && editedAt > m.mergedAt) return false;
  if (git?.dirty === true) return false;
  if (m.headSha && git?.head && git.head !== m.headSha && git.mergedAncestor !== true) return false;
  return true;
}

/**
 * Precedence: merged > conflicts > pipeline red > shipping > accept > harden > building > exploring.
 * Forge state outranks everything; below it the latest tool signal (the "sticky" one) wins over what the edits alone say,
 * and a source edit clears the sticky signal, which is how harden returns to building.
 */
export function resolveAuto(pc: PhaseConfig, d: PhaseData | undefined, f: PhaseFacts, planMode: boolean): PhaseResult {
  const mk = (id: PhaseId, source: string, emoji = pc.emoji[id]): PhaseResult => ({ id, emoji, source });
  const forge = f.forge;
  // an open MR other than the merged one is a new round on the same branch: the merge no longer speaks for it
  if (forge?.merged && (!forge.open || forge.open.number === forge.merged.number) && mergedIsCurrent(forge.merged, f.git, d?.editedAt)) return mk('merged', 'forge:merged');
  if (forge?.open?.conflicts) return mk('conflicts', 'forge:conflicts');
  if (forge?.open?.pipeline === 'failed') return mk('pipeline-red', 'forge:pipeline-failed');
  // a source edit after this session's last push: the running pipeline tests older work, the session is building again until the next push
  const editedSincePush = d?.editedAt !== undefined && d.pushedAt !== undefined && d.editedAt > d.pushedAt;
  if (forge?.open && (forge.open.pipeline === 'running' || forge.open.pipeline === 'pending') && !editedSincePush) return mk('shipping', 'forge:pipeline-running');
  if (d?.sticky) return mk(d.sticky, d.stickySource ?? 'tool');
  if (planMode) return mk('exploring', 'plan-mode');
  if (d?.edits ?? f.feature) {
    const t = branchType(pc, f.branch);
    return mk('building', 'edits', t?.emoji ?? pc.emoji.building);
  }
  // no edit yet in this process (a resumed session): a branch already ahead of its target, or a dirty tree, is work in progress
  if (f.feature && f.git && ((f.git.ahead ?? 0) > 0 || f.git.dirty === true)) {
    const t = branchType(pc, f.branch);
    return mk('building', f.git.dirty === true ? 'git:dirty' : 'git:ahead', t?.emoji ?? pc.emoji.building);
  }
  return mk('exploring', 'default');
}

function withManual(d: PhaseData | undefined, auto: PhaseResult): PhaseResult {
  return d?.manual && d.manual.autoAtSet === keyOf(auto) ? { id: d.manual.id, emoji: d.manual.emoji, source: 'manual' } : auto;
}

/** Fold one hook event into the phase fields of a record. Pure. */
export function advance(rules: PhaseRules, prev: PhaseState, ev: { name: string; payload: Record<string, any> }, facts: PhaseFacts, now: number): PhaseState {
  const pc = rules.pc;
  const restart = ev.name === 'SessionStart' && (ev.payload.source === 'startup' || ev.payload.source === 'clear');
  // a record from before phases existed has no edit history: a feature branch is taken as already being worked on
  const d: PhaseData = { ...(prev.phaseData ?? { edits: ev.name === 'SessionStart' ? false : facts.feature, sticky: null }) };
  if (restart) {
    d.edits = false;
    d.sticky = null;
    d.stickySource = undefined;
    d.manual = null;
    d.editedAt = undefined;
  }
  const sig = classifyEvent(rules, ev.name, ev.payload);
  if (sig?.kind === 'edit') {
    d.edits = true;
    d.editedAt = now;
    d.sticky = null;
    d.stickySource = undefined;
  } else if (sig) {
    d.sticky = sig.kind;
    d.stickySource = 'tool:' + sig.source;
    if (sig.source === 'bash:ship') d.pushedAt = now;
  }
  const auto = resolveAuto(pc, d, facts, ev.payload.permission_mode === 'plan');
  const autoKey = keyOf(auto);
  if (d.manual && d.manual.autoAtSet !== autoKey) d.manual = null; // a detected transition ends a manual phase
  d.auto = autoKey;
  const result = withManual(d, auto);

  const changed = keyOf(result) !== (prev.phase !== undefined ? prev.phase + '|' + (prev.phaseEmoji ?? '') : '');
  return {
    phase: result.id,
    phaseEmoji: result.emoji,
    phaseSince: changed || prev.phaseSince === undefined ? now : prev.phaseSince,
    phaseSource: result.source,
    phaseData: d,
  };
}

/** What a dashboard shows now: the stored data re-resolved against current forge facts, with the idle "parked" overlay. */
export function displayPhase(pc: PhaseConfig, rec: PhaseState, facts: PhaseFacts, o: { state: string; lastActivityAt: number; now: number }): SessionPhase {
  const d = rec.phaseData;
  const auto = resolveAuto(pc, d, facts, rec.phaseSource === 'plan-mode');
  const r = withManual(d, auto);
  const same = rec.phase === r.id && rec.phaseEmoji === r.emoji;
  const since = same && rec.phaseSince !== undefined ? rec.phaseSince : o.lastActivityAt;
  const idle = o.state === 'idle' || o.state === 'done';
  if (pc.parkedHours > 0 && r.id !== 'merged' && idle && o.now - o.lastActivityAt > pc.parkedHours * 3_600_000) {
    return { id: 'parked', emoji: pc.emoji.parked, source: 'idle ' + pc.parkedHours + 'h', since: o.lastActivityAt };
  }
  const own = same && d?.override && d.override.since === rec.phaseSince ? d.override.emoji : null; // the user's /rename emoji is shown while respected
  return { id: r.id, emoji: own ?? r.emoji, source: r.source, since };
}

/** The emoji the tab shows: the user's own choice while it is respected, else the phase's. */
export function tabEmoji(rec: PhaseState): string | null {
  const ov = rec.phaseData?.override;
  if (ov && ov.since === rec.phaseSince) return ov.emoji;
  return rec.phaseEmoji ?? null;
}

/* ---------- the emoji at the start of a name ---------- */

let segmenter: Intl.Segmenter | null = null;
function firstGrapheme(s: string): string {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const part of segmenter.segment(s)) return part.segment;
  return '';
}

const norm = (e: string): string => e.replace(/\u{FE0F}/gu, '');
const PICTO = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;
const EMOJI_LOOK = /\p{Emoji_Presentation}|\u{FE0F}|\p{Regional_Indicator}/u;

/**
 * The emoji a name starts with, and the rest. A configured phase emoji counts with or without a space after it;
 * any other emoji grapheme (ZWJ sequences and variation selectors included) counts only when a space follows,
 * so "© 2026" or "✓done" are not taken for one. Pure.
 */
export function leadingEmoji(name: string, known: string[] = []): { emoji: string; rest: string } | null {
  const t = name.replace(/^\s+/, '');
  const g = firstGrapheme(t);
  if (!g) return null;
  const after = t.slice(g.length);
  const isKnown = known.some((k) => norm(k) === norm(g));
  const standalone = PICTO.test(g) && EMOJI_LOOK.test(g) && (after === '' || /^\s/.test(after));
  return isKnown || standalone ? { emoji: g, rest: after.replace(/^\s+/, '') } : null;
}

export function stripLeadingEmoji(name: string, known: string[] = []): string {
  return leadingEmoji(name, known)?.rest ?? name;
}

/** The name with its leading emoji replaced by `emoji` (or `emoji` put in front when it had none); the rest stays verbatim. */
export function rewriteName(name: string, emoji: string, known: string[] = []): string {
  const lead = leadingEmoji(name, known);
  const rest = lead ? lead.rest : name.trim();
  return rest ? emoji + ' ' + rest : emoji;
}

/**
 * UserPromptSubmit: should the session name change, and what to remember. `name` is the session's current custom title.
 * A leading emoji that is neither the phase's nor the one this tool last wrote was chosen by the user with /rename:
 * it is respected until the phase changes (phaseSince moves), then replaced like any other.
 */
export function nameUpdate(name: string, rec: PhaseState, known: string[]): { name: string | null; data: PhaseData } {
  const data: PhaseData = { ...(rec.phaseData ?? { edits: false, sticky: null }) };
  const emoji = rec.phaseEmoji;
  if (!emoji) return { name: null, data };
  const lead = leadingEmoji(name, known);
  if (lead && norm(lead.emoji) === norm(emoji)) {
    data.applied = emoji;
    return { name: null, data };
  }
  // an override belongs to the phase it was made in: once phaseSince has moved on it is expired and the name is rewritten
  const ov = data.override;
  const ownEmoji = !!lead && !!ov && norm(ov.emoji) === norm(lead.emoji);
  if (ownEmoji && ov!.since === rec.phaseSince) return { name: null, data };
  if (lead && !ownEmoji && data.applied && norm(lead.emoji) !== norm(data.applied)) {
    data.override = { emoji: lead.emoji, since: rec.phaseSince ?? 0 };
    return { name: null, data };
  }
  data.applied = emoji;
  return { name: rewriteName(name, emoji, known), data };
}

/* ---------- "sb phase" ---------- */

const ALIASES: Record<string, PhaseId> = {
  exploring: 'exploring', explore: 'exploring', scoping: 'exploring',
  building: 'building', build: 'building',
  harden: 'harden', hardening: 'harden', review: 'harden', test: 'harden',
  accept: 'accept', acceptance: 'accept', recette: 'accept', owner: 'accept',
  shipping: 'shipping', ship: 'shipping',
  red: 'pipeline-red', 'pipeline-red': 'pipeline-red', pipeline: 'pipeline-red',
  conflicts: 'conflicts', conflict: 'conflicts',
  merged: 'merged', done: 'merged',
  parked: 'parked', park: 'parked',
};

/** "sb phase <n> <emoji|name|auto>": a phase name or alias, a configured emoji, or any other emoji (kept as a custom phase). */
export function parsePhaseArg(pc: PhaseConfig, arg: string): { id: string; emoji: string } | 'auto' | null {
  const a = arg.trim();
  if (!a) return null;
  if (a.toLowerCase() === 'auto') return 'auto';
  const id = ALIASES[a.toLowerCase()];
  if (id) return { id, emoji: pc.emoji[id] };
  const hit = (Object.entries(pc.emoji) as Array<[PhaseId, string]>).find(([, e]) => norm(e) === norm(a));
  if (hit) return { id: hit[0], emoji: hit[1] };
  const g = firstGrapheme(a);
  return g === a && PICTO.test(g) ? { id: 'custom', emoji: a } : null;
}

/** Set (or clear, with null) the manual phase on a record. Pure; the caller supplies the facts for the automatic result. */
export function setManualPhase(pc: PhaseConfig, rec: PhaseState, want: { id: string; emoji: string } | null, facts: PhaseFacts, now: number): PhaseState {
  const d: PhaseData = { ...(rec.phaseData ?? { edits: facts.feature, sticky: null }) };
  const auto = resolveAuto(pc, d, facts, false);
  const result = want ?? auto;
  d.manual = want ? { id: want.id, emoji: want.emoji, autoAtSet: keyOf(auto) } : null;
  d.auto = keyOf(auto);
  d.override = null;
  return { phase: result.id, phaseEmoji: result.emoji, phaseSince: now, phaseSource: want ? 'manual' : auto.source, phaseData: d };
}
