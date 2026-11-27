import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CONFIG, DEFAULT_PHASES, phaseConfigFor, resolveConfig, type PhaseConfig } from '../src/config.ts';
import { handleHook } from '../src/hooks/handle.ts';
import { cmdPhase, setSessionPhase } from '../src/phase-cli.ts';
import { setArchived } from '../src/prefs.ts';
import { notifyMerged } from '../src/phase-notify.ts';
import {
  advance, branchType, classifyEvent, compileRules, displayPhase, forgeFactsOf, knownEmoji, leadingEmoji, nameUpdate, parsePhaseArg,
  mergedIsCurrent, resolveAuto, rewriteName, setManualPhase, stripLeadingEmoji, tabEmoji, type GitFacts, type PhaseFacts, type PhaseState,
} from '../src/phase.ts';
import { gitFactsOf } from '../src/phase-hook.ts';
import { parseGlabMerged, refreshForge, readForgeCache, needsRefresh, viewOf } from '../src/project/forge.ts';
import { gitInfoSync } from '../src/project/git.ts';
import { parseHead, parseOriginUrl, readGitFs, type GitFs } from '../src/project/gitfs.ts';
import { reconcile, type Snapshot } from '../src/reconcile.ts';
import { detailOf, displayTitle, formatRow } from '../src/render.ts';
import type { HookRecord, Session } from '../src/state/model.ts';
import { readRecord, writeRecord } from '../src/state/store.ts';
import { strWidth } from '../src/dash/text.ts';
import { tabTitle } from '../src/title.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

const FIX = join(import.meta.dirname, 'fixtures');
const payloads = JSON.parse(readFileSync(join(FIX, 'hook-payloads.real.json'), 'utf8'));
const mergedMr = () => JSON.parse(readFileSync(join(FIX, 'glab-mr-view.merged.real.json'), 'utf8'));

const pc: PhaseConfig = DEFAULT_PHASES;
const rules = compileRules(pc);
const EMOJI = pc.emoji;

let dir = '';
beforeEach(() => {
  dir = tempDir();
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  process.env.SWITCHBOARD_CLAUDE_DIR = join(dir, 'claude');
  process.env.SWITCHBOARD_CONFIG_DIR = join(dir, 'config');
  process.env.SWITCHBOARD_NO_SPAWN = '1';
});
afterEach(() => {
  cleanup(dir);
  for (const k of ['SWITCHBOARD_STATE_DIR', 'SWITCHBOARD_CLAUDE_DIR', 'SWITCHBOARD_CONFIG_DIR', 'SWITCHBOARD_NO_SPAWN']) delete process.env[k];
});

const post = (tool: string, input: Record<string, unknown>, name = 'PostToolUse') => ({ ...payloads.postToolUseWrite, hook_event_name: name, tool_name: tool, tool_input: input });
const bash = (command: string, name = 'PostToolUse') => post('Bash', { command }, name);
const kind = (name: string, payload: Record<string, any>) => classifyEvent(rules, name, payload)?.kind ?? null;

/* ---------- the classifier: one case per signal ---------- */

test('classifier: Bash commands. harden = check:changed (full), coverage, mutate, screenshot; ship = git push, glab mr create; the rest is no signal', () => {
  const hardenOnly = ['pnpm check:changed --fix', 'pnpm check:changed --coverage', 'pnpm check:changed', 'pnpm cover-changed', 'pnpm mutate --diff -- apps/caisse-api/src/a.spec.ts', 'pnpm run mutate src/a.ts -- vitest', 'pnpm screenshot till'];
  for (const c of hardenOnly) assert.equal(kind('PostToolUse', bash(c)), 'harden', c);
  for (const c of payloads.commands.harden.filter((c: string) => /check:changed|mutate/.test(c))) assert.equal(kind('PostToolUse', bash(c)), 'harden', c);
  for (const c of payloads.commands.ship) assert.equal(kind('PostToolUse', bash(c)), 'shipping', c);
  for (const c of payloads.commands.neutral) assert.equal(kind('PostToolUse', bash(c)), null, c);
  assert.equal(kind('PostToolUse', bash('pnpm check:changed && git push')), 'shipping', 'a command that does both ends in shipping');
});

test('classifier: Build runs are not harden: plain vitest, test:e2e and check:changed --no-tests stay in the building phase', () => {
  for (const c of [
    'pnpm exec vitest run packages/caisse-core/src/money.spec.ts',
    'pnpm test:e2e e2e/till.spec.ts -g "refund"',
    'pnpm check:changed --no-tests --fix',
    'pnpm check:changed --fix --no-tests',
    'pnpm lint:files a.ts',
  ]) assert.equal(kind('PostToolUse', bash(c)), null, c);
  assert.equal(kind('PostToolUse', bash('pnpm check:changed --no-tests && pnpm check:changed --fix')), 'harden', 'a full check:changed after a Build one is still Harden');
  assert.equal(kind('PostToolUse', bash('pnpm check:changed --no-tests; pnpm exec vitest run a.spec.ts')), null, 'the --no-tests lookahead stops at the command separator');
});

test('classifier: a failed command still counts as a harden run, but a failed push is not shipping', () => {
  assert.equal(kind('PostToolUseFailure', bash('pnpm check:changed --fix', 'PostToolUseFailure')), 'harden');
  assert.equal(kind('PostToolUseFailure', bash('git push origin x', 'PostToolUseFailure')), null);
});

test('classifier: edits. a RECETTE sheet is acceptance, a source file is an edit, docs and scratch files are nothing', () => {
  const edit = (tool: string, file_path: string) => kind('PostToolUse', post(tool, { file_path }));
  assert.equal(edit('Write', '/r/docs/features/commande-client/RECETTE.md'), 'accept');
  assert.equal(edit('Edit', '/r/docs/features/commande-client/RECETTE-v2.md'), 'accept');
  assert.equal(edit('Edit', '/r/apps/caisse-api/src/sale/sale.service.ts'), 'edit');
  assert.equal(edit('MultiEdit', '/r/apps/caisse-desktop/src/App.tsx'), 'edit');
  assert.equal(edit('Write', '/r/docs/features/x/ETUDE.md'), null);
  assert.equal(edit('Write', '/r/.claude/HANDOFF.md'), null);
  assert.equal(edit('Write', '/private/tmp/claude-501/x/scratchpad/probe.ts'), null);
  assert.equal(kind('PostToolUseFailure', post('Edit', { file_path: '/r/src/a.ts' }, 'PostToolUseFailure')), null, 'a failed edit changed nothing');
  assert.equal(kind('PostToolUse', post('Read', { file_path: '/r/src/a.ts' })), null);
});

test('classifier: no review agent is configured by default, so no agent is harden; an empty rule is off, not match-everything', () => {
  assert.equal(DEFAULT_PHASES.reviewAgent, '');
  assert.equal(compileRules(DEFAULT_PHASES).review, null);
  const agent = (over: Record<string, unknown>) => kind('PostToolUse', post('Agent', { ...payloads.agentToolInput, ...over }));
  assert.equal(agent({ description: 'Review the returns lot' }), null);
  assert.equal(agent({ subagent_type: 'pr-review-toolkit:code-reviewer' }), null);
  assert.equal(agent({ prompt: 'Review this diff and report defects: ...' }), null);
  assert.equal(agent({}), null);
});

test('classifier: a configured reviewAgent regex classifies a review agent as harden (description, type or the start of the prompt); other agents are nothing', () => {
  const reviewRules = compileRules({ ...pc, reviewAgent: 'review' });
  const agent = (over: Record<string, unknown>) => classifyEvent(reviewRules, 'PostToolUse', post('Agent', { ...payloads.agentToolInput, ...over }))?.kind ?? null;
  assert.equal(agent({}), null, 'the real shape: an Explore agent');
  assert.equal(agent({ description: 'Review the returns lot' }), 'harden');
  assert.equal(agent({ subagent_type: 'pr-review-toolkit:code-reviewer' }), 'harden');
  assert.equal(agent({ prompt: 'Review this diff and report defects: ...' }), 'harden');
  assert.equal(agent({ prompt: 'x'.repeat(400) + ' review' }), null, 'only the start of the prompt is read');
  assert.equal(classifyEvent(reviewRules, 'PostToolUse', post('Task', { description: 'code review', prompt: '' }))?.kind, 'harden', 'the older tool name');
});

test('classifier: skills, by Skill tool call (namespaced as in a real transcript) and by a typed slash command', () => {
  assert.equal(kind('PostToolUse', post('Skill', payloads.skillToolInput)), 'shipping');
  assert.equal(kind('PostToolUse', post('Skill', { skill: 'etude', args: 'returns' })), 'exploring');
  assert.equal(kind('PostToolUse', post('Skill', { skill: 'recette' })), null);
  assert.equal(kind('UserPromptSubmit', { ...payloads.userPromptSubmit, prompt: '/etude returns rework' }), 'exploring');
  assert.equal(kind('UserPromptSubmit', { ...payloads.userPromptSubmit, prompt: '/ship-mr' }), 'shipping');
  assert.equal(kind('UserPromptSubmit', { ...payloads.userPromptSubmit, prompt: '/lokki:etude x' }), 'exploring');
  assert.equal(kind('UserPromptSubmit', payloads.userPromptSubmit), null);
  assert.equal(kind('Stop', bash('git push')), null, 'only tool events and prompts carry signals');
});

test('classifier: a broken regex in the config drops that pattern and nothing else', () => {
  const r = compileRules({ ...pc, hardenCommands: ['(', 'vitest'] });
  assert.equal(classifyEvent(r, 'PostToolUse', bash('vitest run'))?.kind, 'harden');
  assert.equal(r.harden.length, 1);
});

/* ---------- precedence and stickiness ---------- */

const facts = (over: Partial<PhaseFacts> = {}): PhaseFacts => ({ branch: 'feat/x', feature: true, forge: null, ...over });
const open = (pipeline: string, conflicts = false) => ({ open: { number: 218, pipeline, conflicts }, merged: null });
const merged = { number: 218, url: 'u', mergedAt: 1 };

test('precedence: merged > conflicts > red > shipping > accept > harden > building > exploring', () => {
  const d = (sticky: any, edits = true) => ({ edits, sticky });
  const id = (data: any, f: PhaseFacts, plan = false) => resolveAuto(pc, data, f, plan).id;
  assert.equal(id(d('harden'), facts({ forge: { open: { number: 218, pipeline: 'failed', conflicts: true }, merged } })), 'merged');
  assert.equal(id(d('harden'), facts({ forge: { open: { number: 1, pipeline: 'failed', conflicts: true }, merged } })), 'conflicts', 'a new MR on the branch: the old merge no longer speaks');
  assert.equal(id(d('harden'), facts({ forge: open('failed', true) })), 'conflicts');
  assert.equal(id(d('accept'), facts({ forge: open('failed') })), 'pipeline-red');
  assert.equal(id(d('accept'), facts({ forge: open('running') })), 'shipping');
  assert.equal(id(d('accept'), facts({ forge: open('pending') })), 'shipping');
  assert.equal(id(d('accept'), facts({ forge: open('success') })), 'accept', 'a green open MR does not outrank the owner sheet');
  assert.equal(id(d('shipping'), facts()), 'shipping');
  assert.equal(id(d('harden'), facts()), 'harden');
  assert.equal(id(d(null), facts()), 'building');
  assert.equal(id(d(null, false), facts({ feature: false, branch: 'master' })), 'exploring');
  assert.equal(id(d(null), facts(), true), 'exploring', 'plan mode is exploring even with edits');
  assert.equal(id(d('exploring'), facts()), 'exploring', 'the etude skill beats earlier edits');
  assert.equal(id(d('harden'), facts(), true), 'harden', 'a sticky tool signal outranks plan mode');
  assert.equal(id(undefined, facts({ feature: true })), 'building', 'a record from before phases: a feature branch counts as worked on');
  assert.equal(id(undefined, facts({ feature: false, branch: 'master' })), 'exploring');
});

test('branch types pick the building emoji: feat 👷, fix 🐛, chore and refactor 🧹, anything else 👷', () => {
  const b = (branch: string) => resolveAuto(pc, { edits: true, sticky: null }, facts({ branch }), false).emoji;
  assert.equal(b('feat/a'), '👷');
  assert.equal(b('fix/a'), '🐛');
  assert.equal(b('chore/a'), '🧹');
  assert.equal(b('refactor/a'), '🧹');
  assert.equal(b('claude/a'), '👷');
  assert.deepEqual(branchType(pc, 'refactor/x'), { emoji: '🧹', label: 'Refactor' });
  assert.equal(branchType(pc, 'master'), null);
});

function walk(steps: Array<[string, Record<string, any>, Partial<PhaseFacts>?]>, start: PhaseState = {}, f0: Partial<PhaseFacts> = {}): Array<{ id: string; since: number; state: PhaseState }> {
  let st = start;
  let t = T0;
  return steps.map(([name, payload, f]) => {
    t += 1000;
    st = advance(rules, st, { name, payload }, facts({ ...f0, ...f }), t);
    return { id: st.phase!, since: st.phaseSince!, state: st };
  });
}

test('stickiness: harden persists through reads, building returns on the next source edit, accept and shipping the same', () => {
  const ids = walk([
    ['SessionStart', { source: 'startup' }],
    ['PostToolUse', post('Read', { file_path: '/r/a.ts' })],
    ['PostToolUse', post('Edit', { file_path: '/r/src/a.ts' })],
    ['PostToolUse', bash('pnpm check:changed --fix')],
    ['PostToolUse', post('Read', { file_path: '/r/src/a.ts' })],
    ['PostToolUse', bash('ls')],
    ['PostToolUse', post('Edit', { file_path: '/r/src/a.ts' })],
    ['PostToolUse', post('Write', { file_path: '/r/docs/RECETTE.md' })],
    ['Stop', {}],
    ['PostToolUse', post('Edit', { file_path: '/r/src/a.ts' })],
    ['PostToolUse', bash('git push -u origin feat/x')],
    ['PostToolUse', bash('pnpm check:changed')],
  ], {}, { feature: false, branch: 'master' }).map((s) => s.id);
  assert.deepEqual(ids, ['exploring', 'exploring', 'building', 'harden', 'harden', 'harden', 'building', 'accept', 'accept', 'building', 'shipping', 'harden']);
});

test('stickiness: phaseSince moves only on a real transition; forge state supersedes a sticky shipping and comes back off with it', () => {
  const w = walk([
    ['PostToolUse', bash('git push -u origin feat/x')],
    ['PostToolUse', bash('ls')],
    ['PostToolUse', bash('ls'), { forge: open('running') }],
    ['PostToolUse', bash('ls'), { forge: open('failed') }],
    ['PostToolUse', bash('ls'), { forge: open('success', true) }],
    ['PostToolUse', bash('ls'), { forge: { open: null, merged } }],
    ['PostToolUse', bash('ls'), { forge: null }],
  ]);
  assert.deepEqual(w.map((s) => s.id), ['shipping', 'shipping', 'shipping', 'pipeline-red', 'conflicts', 'merged', 'shipping']);
  assert.equal(w[0].since, w[1].since, 'no transition, no new phaseSince');
  assert.equal(w[1].since, w[2].since, 'forge running agrees with the sticky shipping');
  assert.ok(w[3].since > w[2].since);
  assert.equal(w[3].state.phaseSource, 'forge:pipeline-failed');
  assert.equal(w[0].state.phaseSource, 'tool:bash:ship');
});

test('plan mode shows exploring while it lasts, then the phase the edits say; the etude skill is exploring until a source edit', () => {
  const w = walk([
    ['PostToolUse', post('Edit', { file_path: '/r/src/a.ts' })],
    ['PostToolUse', { ...post('Read', { file_path: '/r/a' }), permission_mode: 'plan' }],
    ['PostToolUse', post('Read', { file_path: '/r/a' })],
    ['UserPromptSubmit', { ...payloads.userPromptSubmit, prompt: '/etude returns' }],
    ['PostToolUse', post('Read', { file_path: '/r/a' })],
    ['PostToolUse', post('Edit', { file_path: '/r/src/b.ts' })],
  ]);
  assert.deepEqual(w.map((s) => s.id), ['building', 'exploring', 'building', 'exploring', 'exploring', 'building']);
  assert.equal(w[1].state.phaseSource, 'plan-mode');
});

test('SessionStart startup and clear restart the history; resume and compact keep it', () => {
  const edited = walk([['PostToolUse', post('Edit', { file_path: '/r/src/a.ts' })]], {}, { feature: false, branch: 'master' })[0].state;
  const ids = (source: string) => advance(rules, edited, { name: 'SessionStart', payload: { source } }, facts({ feature: false, branch: 'master' }), T0 + 9000).phase;
  assert.equal(ids('resume'), 'building');
  assert.equal(ids('compact'), 'building');
  assert.equal(ids('startup'), 'exploring');
  assert.equal(ids('clear'), 'exploring');
});

test('manual phase holds until the automatic result changes, then gives way; auto clears it', () => {
  const f = facts({ feature: false, branch: 'master' });
  const base = walk([['PostToolUse', bash('ls')]], {}, f)[0].state;
  const manual = setManualPhase(pc, base, { id: 'harden', emoji: EMOJI.harden }, f, T0 + 5000);
  assert.deepEqual([manual.phase, manual.phaseSource, manual.phaseSince], ['harden', 'manual', T0 + 5000]);
  const same = advance(rules, manual, { name: 'PostToolUse', payload: bash('ls') }, f, T0 + 6000);
  assert.deepEqual([same.phase, same.phaseSource, same.phaseSince], ['harden', 'manual', T0 + 5000], 'nothing changed: still manual');
  const moved = advance(rules, manual, { name: 'PostToolUse', payload: post('Edit', { file_path: '/r/src/a.ts' }) }, f, T0 + 7000);
  assert.equal(moved.phase, 'building', 'the automatic phase moved: the manual one is released');
  assert.equal(moved.phaseData!.manual, null);
  const cleared = setManualPhase(pc, manual, null, f, T0 + 8000);
  assert.equal(cleared.phase, 'exploring');
  assert.equal(cleared.phaseData!.manual, null);
  assert.deepEqual(parsePhaseArg(pc, 'review'), { id: 'harden', emoji: '🧪' });
  assert.deepEqual(parsePhaseArg(pc, '⚔'), { id: 'conflicts', emoji: '⚔️' }, 'a configured emoji written without its variation selector');
  assert.deepEqual(parsePhaseArg(pc, '🚀'), { id: 'custom', emoji: '🚀' });
  assert.equal(parsePhaseArg(pc, 'auto'), 'auto');
  assert.equal(parsePhaseArg(pc, 'nonsense'), null);
  assert.equal(parsePhaseArg(pc, '🚀🚀'), null);
});

test('per-project overrides: the project block wins key by key, arrays are replaced', () => {
  const cfg = resolveConfig({ phases: { emoji: { harden: '🔬' } }, projects: { '/m': { phases: { hardenCommands: ['make verify'], parkedHours: 2 } } } });
  const g = { repoRoot: '/m/.claude/worktrees/w', mainRoot: '/m' };
  const p = phaseConfigFor(cfg, g);
  assert.equal(p.emoji.harden, '🔬');
  assert.equal(p.emoji.building, '👷');
  assert.deepEqual(p.hardenCommands, ['make verify']);
  assert.equal(p.parkedHours, 2);
  assert.equal(phaseConfigFor(cfg, { repoRoot: '/other', mainRoot: '/other' }).parkedHours, 8);
  assert.equal(phaseConfigFor(DEFAULT_CONFIG, null).enabled, true);
});

/* ---------- the emoji at the start of a name ---------- */

test('leadingEmoji: plain, variation selector, ZWJ sequence, configured emoji without a space, and what is not an emoji', () => {
  const known = knownEmoji(pc);
  assert.deepEqual(leadingEmoji('👷 Feat - Multi-agent screen'), { emoji: '👷', rest: 'Feat - Multi-agent screen' });
  assert.deepEqual(leadingEmoji('⚔️ Feat - x'), { emoji: '⚔️', rest: 'Feat - x' });
  assert.deepEqual(leadingEmoji('🧑‍💻 Pairing'), { emoji: '🧑‍💻', rest: 'Pairing' }, 'a ZWJ sequence is one grapheme');
  assert.deepEqual(leadingEmoji('🚀'), { emoji: '🚀', rest: '' });
  assert.deepEqual(leadingEmoji('👷Feat', known), { emoji: '👷', rest: 'Feat' }, 'a configured emoji needs no space');
  assert.equal(leadingEmoji('🚀Feat'), null, 'an unknown emoji needs a space');
  assert.equal(leadingEmoji('Multi-agent screen'), null);
  assert.equal(leadingEmoji('© 2026 report'), null);
  assert.equal(leadingEmoji('✓ done'), null);
  assert.equal(leadingEmoji('1 Feat'), null);
  assert.equal(leadingEmoji(''), null);
  assert.equal(stripLeadingEmoji('⚔️ Feat - x'), 'Feat - x');
  assert.equal(stripLeadingEmoji('plain'), 'plain');
});

test('rewriteName replaces only the leading emoji and keeps the rest verbatim', () => {
  const known = knownEmoji(pc);
  assert.equal(rewriteName('👷 Feat - Multi-agent screen', '📦', known), '📦 Feat - Multi-agent screen');
  assert.equal(rewriteName('🧑‍💻 Pairing  with  spaces', '🧪', known), '🧪 Pairing  with  spaces');
  assert.equal(rewriteName('⚔️ Feat - x', '✅', known), '✅ Feat - x');
  assert.equal(rewriteName('🚀 Feat - x 🚀', '👷', known), '👷 Feat - x 🚀', 'an emoji inside the name stays');
  assert.equal(rewriteName('Multi-agent screen', '🔍', known), '🔍 Multi-agent screen', 'no emoji yet: the phase emoji is put in front');
  assert.equal(rewriteName('⚔ Feat', '👷', known), '👷 Feat', 'a configured emoji without its selector is replaced whole');
  assert.equal(rewriteName('', '🔍', known), '🔍');
});

const stateAt = (phase: string, since: number, data: any = {}): PhaseState => ({ phase, phaseEmoji: (EMOJI as any)[phase] ?? '👷', phaseSince: since, phaseData: { edits: true, sticky: null, ...data } });

test('nameUpdate: silent when the emoji already matches; rewrites the emoji of a name we or the user wrote', () => {
  const known = knownEmoji(pc);
  const a = nameUpdate('👷 Feat - x', stateAt('building', 5), known);
  assert.equal(a.name, null);
  assert.equal(a.data.applied, '👷');
  const b = nameUpdate('🔍 Feat - x', stateAt('building', 5), known);
  assert.equal(b.name, '👷 Feat - x');
  assert.equal(b.data.applied, '👷');
  const first = nameUpdate('🚀 Feat - x', stateAt('building', 5), known);
  assert.equal(first.name, '👷 Feat - x', 'a first rewrite is never an override: nothing was applied yet');
});

test('nameUpdate: a /rename with a different emoji is respected until the next transition, then replaced', () => {
  const known = knownEmoji(pc);
  const applied = nameUpdate('🔍 Feat - x', stateAt('building', 5), known).data; // we wrote 👷
  const renamed = nameUpdate('🚀 Feat - x', { ...stateAt('building', 5), phaseData: applied }, known);
  assert.equal(renamed.name, null, 'the user chose 🚀');
  assert.deepEqual(renamed.data.override, { emoji: '🚀', since: 5 });
  const again = nameUpdate('🚀 Feat - x', { ...stateAt('building', 5), phaseData: renamed.data }, known);
  assert.equal(again.name, null, 'still respected on the next prompt');
  assert.equal(tabEmoji({ ...stateAt('building', 5), phaseData: renamed.data }), '🚀', 'the tab follows the user');
  const moved = nameUpdate('🚀 Feat - x', { ...stateAt('harden', 9), phaseData: renamed.data }, known);
  assert.equal(moved.name, '🧪 Feat - x', 'a transition (phaseSince moved) ends the override');
  assert.equal(tabEmoji({ ...stateAt('harden', 9), phaseData: renamed.data }), '🧪');
  const back = nameUpdate('🚀 Feat - x', { ...stateAt('harden', 9), phaseData: moved.data }, known);
  assert.equal(back.name, '🧪 Feat - x', 'and the expired choice is not taken for a new one');
});

/* ---------- the tab title ---------- */

const recWith = (events: Array<[string, Record<string, any>?]>, phase: PhaseState = {}): HookRecord => ({ ...run(events), ...phase });

test('tab title: "[marker ]<phase emoji> <name without its leading emoji>", the marker only when it matters', () => {
  const ph = stateAt('building', 5);
  const idle = recWith([['SessionStart']], ph);
  assert.equal(tabTitle(idle, '👷 Feat - Multi-agent screen', true), '👷 Feat - Multi-agent screen');
  assert.equal(tabTitle(idle, '🔍 Feat - x', true), '👷 Feat - x', 'the name carries an old phase emoji: the tab shows the current one');
  assert.equal(tabTitle(idle, 'Feat - x', true), '👷 Feat - x');
  assert.equal(tabTitle(idle, 'Feat - x', false), null, 'Claude owns the title and nothing matters: leave it');
  assert.equal(tabTitle(recWith([['UserPromptSubmit']], ph), 'Feat - x', true), '◐ 👷 Feat - x');
  assert.equal(tabTitle(recWith([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }]], ph), '👷 Feat - x', true), '✋ 👷 Feat - x');
  assert.equal(tabTitle(recWith([['UserPromptSubmit'], ['Stop', {}]], ph), 'Feat - x', true), '• 👷 Feat - x');
  assert.equal(tabTitle(recWith([['UserPromptSubmit'], ['StopFailure', { error: 'rate_limit' }]], ph), 'Feat - x', true), '✗ 👷 Feat - x');
  assert.equal(tabTitle(recWith([['UserPromptSubmit']], stateAt('conflicts', 5)), '🧑‍💻 Pairing', true), '◐ ⚔️ Pairing', 'ZWJ and variation-selector emoji');
  assert.equal(tabTitle(recWith([['UserPromptSubmit']]), '👷 Feat - x', true), '◐ 👷 Feat - x', 'no phase on the record: the name is shown as it is');
  assert.equal(tabTitle(recWith([['SessionStart']], ph), 'x'.repeat(200), true)!.length < 70, true);
});

/* ---------- the hook: phases from real payload shapes ---------- */

let clock = T0;
const deps = (over: Record<string, any> = {}) => ({
  now: () => (clock += 1000),
  findClaude: () => ({ pid: process.pid, tty: 'ttys007' }),
  spawnNotify: () => {},
  env: {},
  config: { autoName: false },
  ...over,
});
const git = (branch: string | null, worktree: string | null = null): GitFs => ({ repoRoot: '/r/wt', mainRoot: '/r', worktree, branch, originUrl: 'git@gitlab.com:lokki-app/lokki-caisse.git' });
const hookWith = (g: GitFs | null, forge: any = null, refreshed: string[] = []) => (event: string, extra: Record<string, any>, opts = { title: true, own: true }) =>
  handleHook(event, JSON.stringify({ ...payloads.userPromptSubmit, session_title: undefined, hook_event_name: event, cwd: '/r/wt', ...extra }), opts, deps({ phase: { gitFs: () => g, readForge: () => forge, refresh: (_r: string, b: string) => { refreshed.push(b); } } }));
const out = (s: string | null) => (s ? JSON.parse(s) : {});

test('hook: the phase follows the tool calls and the record keeps phase, phaseSince and phaseSource', () => {
  const hook = hookWith(git('feat/x', 'x'));
  hook('SessionStart', { source: 'startup' });
  assert.equal(readRecord('abc123')!.phase, 'exploring');
  const rec = () => readRecord('abc123')!;
  hook('PostToolUse', post('Edit', { file_path: '/r/wt/src/a.ts' }));
  assert.deepEqual([rec().phase, rec().phaseEmoji, rec().phaseSource], ['building', '👷', 'edits']);
  const since = rec().phaseSince;
  hook('PostToolUse', post('Read', { file_path: '/r/wt/src/a.ts' }));
  assert.equal(rec().phaseSince, since);
  hook('PostToolUse', bash('pnpm check:changed --fix'));
  assert.deepEqual([rec().phase, rec().phaseSource], ['harden', 'tool:bash:harden']);
  assert.ok(rec().phaseSince! > since!);
  assert.equal(rec().phaseData!.edits, true);
});

test('hook: a phase change reaches the tab at once, through the PostToolUse fast path too', () => {
  const hook = hookWith(git('feat/x', 'x'));
  hook('SessionStart', { source: 'startup' });
  hook('UserPromptSubmit', { prompt: 'go', session_title: '🔍 Feat - x' });
  const quiet = hook('PostToolUse', post('Read', { file_path: '/r/wt/a' }));
  assert.equal(quiet, null, 'no change: the fast path prints nothing');
  const moved = out(hook('PostToolUse', post('Edit', { file_path: '/r/wt/src/a.ts' })));
  assert.equal(moved.terminalSequence, '\x1b]0;◐ 👷 Feat - x\x07');
});

test('hook: UserPromptSubmit returns sessionTitle only when the phase emoji differs from the name', () => {
  const hook = hookWith(git('master'));
  const first = out(hook('UserPromptSubmit', { prompt: 'hello', session_title: '👷 Feat - Multi-agent screen' }));
  assert.deepEqual(first.hookSpecificOutput, { hookEventName: 'UserPromptSubmit', sessionTitle: '🔍 Feat - Multi-agent screen' });
  assert.equal(readRecord('abc123')!.name, '🔍 Feat - Multi-agent screen');
  const second = out(hook('UserPromptSubmit', { prompt: 'again', session_title: '🔍 Feat - Multi-agent screen' }));
  assert.equal(second.hookSpecificOutput, undefined, 'already right: nothing to set');
  assert.ok(second.terminalSequence.includes('🔍'));
  const unnamed = out(hook('UserPromptSubmit', { prompt: 'x' }));
  assert.equal(unnamed.hookSpecificOutput, undefined, 'an unnamed session is not named by this');
  const asyncHook = hook('UserPromptSubmit', { prompt: 'x', session_title: '👷 Feat - y' }, { title: false, own: false });
  assert.equal(asyncHook, null, 'an async hook cannot print JSON, so it renames nothing');
  assert.equal(readRecord('abc123')!.phaseData!.applied ?? null, '🔍', 'and does not claim to have');
});

test('hook: edit, rename by hand, harden: the name follows the phase, a user emoji holds until the transition', () => {
  const hook = hookWith(git('feat/x', 'x'));
  hook('SessionStart', { source: 'startup' });
  const title = (extra: Record<string, any>) => out(hook('UserPromptSubmit', { prompt: 'p', ...extra })).hookSpecificOutput?.sessionTitle ?? null;
  assert.equal(title({ session_title: '🔍 Feat - Multi-agent screen' }), null, 'a worktree with no edit is still exploring');
  hook('PostToolUse', post('Edit', { file_path: '/r/wt/src/a.ts' }));
  assert.equal(title({ session_title: '🔍 Feat - Multi-agent screen' }), '👷 Feat - Multi-agent screen');
  assert.equal(title({ session_title: '🚀 Feat - Multi-agent screen' }), null, 'the user renamed it: respected');
  assert.equal(title({ session_title: '🚀 Feat - Multi-agent screen' }), null);
  const seq = out(hook('PostToolUse', post('Read', { file_path: '/r/a' })));
  assert.equal(seq.terminalSequence, undefined, 'fast path: nothing changed');
  hook('PostToolUse', bash('pnpm exec vitest run a.spec.ts'));
  assert.equal(title({ session_title: '🚀 Feat - Multi-agent screen' }), null, 'a Build vitest run is no transition: the override holds');
  hook('PostToolUse', bash('pnpm check:changed --fix'));
  assert.equal(title({ session_title: '🚀 Feat - Multi-agent screen' }), '🧪 Feat - Multi-agent screen', 'the transition ends the override');
});

test('hook: forge facts come from the cache, a due refresh starts once and is never waited for, merged beats the tool phase', () => {
  const refreshed: string[] = [];
  const entry = { fetchedAt: 1, status: 'ok', review: { kind: 'mr', number: 218, url: 'u', pipeline: 'success', review: 'none', conflicts: false }, merged: undefined };
  const hook = hookWith(git('feat/x', 'x'), entry, refreshed);
  hook('PostToolUse', bash('git push -u origin feat/x'));
  assert.equal(readRecord('abc123')!.phase, 'shipping');
  assert.deepEqual(refreshed, ['feat/x'], 'the cache is older than its time-to-live: one refresh asked for');
  const done = hookWith(git('feat/x', 'x'), { ...entry, review: null, merged: { number: 218, url: 'u', mergedAt: 5 } }, refreshed);
  done('PostToolUse', bash('ls'));
  assert.deepEqual([readRecord('abc123')!.phase, readRecord('abc123')!.phaseEmoji], ['merged', '✅']);
  const trunk = hookWith(git('master'), entry, refreshed);
  refreshed.length = 0;
  trunk('PostToolUse', bash('ls'));
  assert.deepEqual(refreshed, [], 'a trunk has no merge request to ask about');
});

test('hook: SessionStart names an unnamed session with the phase emoji, the branch type label and the worktree name', () => {
  const hook = (branch: string) => handleHook('SessionStart', JSON.stringify({ session_id: 'n1', cwd: '/r/wt', source: 'startup' }), { title: true, own: true },
    deps({ config: { autoName: true }, gitInfo: () => ({ worktree: 'multi-agent', branch }), phase: { gitFs: () => git(branch, 'multi-agent'), readForge: () => null, refresh: () => {} } }));
  assert.equal(out(hook('feat/multi-agent')).hookSpecificOutput.sessionTitle, '🔍 Feat - multi-agent');
  assert.equal(out(hook('fix/multi-agent')).hookSpecificOutput.sessionTitle, '🔍 Fix - multi-agent');
  assert.equal(out(hook('experiment')).hookSpecificOutput.sessionTitle, '🔍 multi-agent');
});

test('hook: phases switched off leave names and records alone and the title keeps its marker', () => {
  const off = (event: string, extra: Record<string, any>) => handleHook(event, JSON.stringify({ ...payloads.userPromptSubmit, hook_event_name: event, ...extra }), { title: true, own: true },
    deps({ config: { autoName: false, phases: { ...pc, enabled: false } } }));
  const o = out(off('UserPromptSubmit', { prompt: 'x', session_title: '🚀 Feat - x' }));
  assert.equal(o.hookSpecificOutput, undefined);
  assert.equal(o.terminalSequence, '\x1b]0;◐ 🚀 Feat - x\x07');
  assert.equal(readRecord('abc123')!.phase, undefined);
});

/* ---------- git facts without a process ---------- */

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });

test('readGitFs agrees with git on a main checkout and a linked worktree, and reads the origin url', () => {
  const main = join(dir, 'repo');
  mkdirSync(main);
  sh(main, 'init', '-q', '-b', 'main');
  sh(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  sh(main, 'remote', 'add', 'origin', 'git@gitlab.com:lokki-app/lokki-caisse.git');
  const wt = join(main, '.claude', 'worktrees', 'multi-agent');
  sh(main, 'worktree', 'add', '-q', '-b', 'feat/multi-agent', wt);
  mkdirSync(join(wt, 'apps', 'deep'), { recursive: true });
  for (const cwd of [main, join(wt, 'apps', 'deep'), wt]) {
    const mine = readGitFs(cwd)!;
    const theirs = gitInfoSync(cwd)!;
    assert.deepEqual({ repoRoot: mine.repoRoot, mainRoot: mine.mainRoot, worktree: mine.worktree, branch: mine.branch }, { repoRoot: theirs.repoRoot, mainRoot: theirs.mainRoot, worktree: theirs.worktree, branch: theirs.branch }, cwd);
    assert.equal(mine.originUrl, 'git@gitlab.com:lokki-app/lokki-caisse.git');
  }
  sh(wt, 'checkout', '-q', '--detach');
  assert.match(readGitFs(wt)!.branch!, /^HEAD@[0-9a-f]{7}$/);
  assert.equal(readGitFs(join(dir, 'nowhere')), null);
});

test('parseHead and parseOriginUrl: refs, detached heads and the origin section only', () => {
  assert.equal(parseHead('ref: refs/heads/feat/a-b\n'), 'feat/a-b');
  assert.equal(parseHead('5d41402abc4b2a76b9719d911017c592\n'), 'HEAD@5d41402');
  assert.equal(parseHead('garbage'), null);
  const cfg = '[core]\n\trepositoryformatversion = 0\n[remote "upstream"]\n\turl = https://x/up.git\n[remote "origin"]\n\turl = git@gitlab.com:a/b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n';
  assert.equal(parseOriginUrl(cfg), 'git@gitlab.com:a/b.git');
  assert.equal(parseOriginUrl('[core]\n'), null);
});

/* ---------- the forge: merged merge requests (real glab output) ---------- */

test('parseGlabMerged on a real merged "glab mr view -F json"; an opened MR is not merged', () => {
  const m = parseGlabMerged(mergedMr());
  assert.deepEqual(m, {
    number: 218, url: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/218', mergedAt: Date.parse('2026-11-26T12:55:39.962Z'),
    headSha: '22e9c2c70a515b2f95b7e29d856b67ddc18ac654', commitSha: 'f221d86b03c0ee4ecfbef08f402630eeed1643c7',
  }, 'head = glab "sha" (= diff_refs.head_sha); landed = squash_commit_sha since merge_commit_sha is ""');
  const noSha = { ...mergedMr(), sha: undefined };
  assert.equal(parseGlabMerged(noSha)!.headSha, '22e9c2c70a515b2f95b7e29d856b67ddc18ac654', 'diff_refs.head_sha when "sha" is missing');
  assert.equal(mergedMr().state, 'merged');
  assert.equal(mergedMr().detailed_merge_status, 'not_open');
  assert.equal(parseGlabMerged({ ...mergedMr(), state: 'opened' }), null);
  assert.equal(parseGlabMerged({ ...mergedMr(), state: 'closed' }), null);
  assert.equal(parseGlabMerged(null), null);
  assert.equal(parseGlabMerged({ state: 'merged' }), null);
});

test('refreshForge records a merged MR in the cache; its view and facts carry it; it is rechecked rarely', async () => {
  const run = async () => ({ code: 0, stdout: JSON.stringify(mergedMr()), stderr: '' });
  const e = await refreshForge('/r', 'feat/atelier-prestation-icons', 'gitlab', run, () => 1_000_000, 'glab');
  assert.equal(e.status, 'none');
  assert.equal(e.review, null);
  assert.equal(e.merged?.number, 218);
  assert.equal(readForgeCache('/r', 'feat/atelier-prestation-icons')?.merged?.number, 218);
  assert.equal(viewOf(e, 1_000_000 + 600_000, 60).merged?.number, 218);
  assert.equal(viewOf(e, 1_000_000, 60).stale, false, 'ten minutes on, a merged answer is still fresh');
  const cfg = { cacheSeconds: 60, authBackoffMinutes: 10 };
  assert.equal(needsRefresh(e, 1_000_000 + 120_000, cfg), false);
  assert.equal(needsRefresh(e, 1_000_000 + 31 * 60_000, cfg), true);
  assert.deepEqual(forgeFactsOf(e)!.merged, e.merged);
  assert.equal(forgeFactsOf({ review: null }), null);
});

/* ---------- merged: suggest archiving, once ---------- */

class FakeBackend {
  name = 'osascript' as const;
  posts: Array<{ group: string; title: string; message: string }> = [];
  async post(a: { group: string; title: string; message: string; persistent: boolean }) { this.posts.push(a); return {}; }
  async remove() {}
}

test('merged: one notification per session saying "merged — archive? sb archive N", never an archive; not twice, not for other branches', async () => {
  const mk = (id: string, cwd: string) => writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), sessionId: id, cwd });
  mk('a', '/r/wt');
  mk('b', '/r/other');
  mk('c', '/r/wt');
  mk('d', '/r/wt');
  setArchived('d');
  const gitFs = (cwd: string) => (cwd === '/r/wt' ? { repoRoot: '/r/wt', mainRoot: '/r', worktree: 'x', branch: 'feat/x', originUrl: null } : { repoRoot: '/r/other', mainRoot: '/r', worktree: 'o', branch: 'feat/o', originUrl: null });
  const backend = new FakeBackend();
  const sessions = async () => [{ id: 'a', number: 3, title: '✅ Feat - x' }, { id: 'c', number: 4, title: 'c' }] as Session[];
  const d = { adapter: {} as any, cfg: DEFAULT_CONFIG, backend: backend as any, sessions, gitFs };
  const first = await notifyMerged('/r/wt', 'feat/x', d);
  assert.deepEqual(first.sort(), ['a', 'c']);
  assert.deepEqual(backend.posts.map((p) => [p.group, p.message]), [['a', 'merged — archive? sb archive 3'], ['c', 'merged — archive? sb archive 4']]);
  assert.match(backend.posts[0].title, /is merged$/);
  assert.equal(readRecord('a')!.phaseData!.mergedNotified, true);
  assert.deepEqual(await notifyMerged('/r/wt', 'feat/x', d), [], 'a second refresh posts nothing');
  assert.equal(backend.posts.length, 2);
  assert.equal(readRecord('b')!.phaseData?.mergedNotified, undefined);
  assert.equal(readRecord('d')!.phaseData?.mergedNotified, undefined, 'an archived session is not asked to archive');
});

test('merged: two refreshes finishing together post one notification per session', async () => {
  writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), sessionId: 'r1', cwd: '/r/wt' });
  const backend = new FakeBackend();
  const gitFs = () => ({ repoRoot: '/r/wt', mainRoot: '/r', worktree: 'x', branch: 'feat/x', originUrl: null });
  const d = { adapter: {} as any, cfg: DEFAULT_CONFIG, backend: backend as any, sessions: async () => [{ id: 'r1', number: 1, title: 't' }] as Session[], gitFs };
  await Promise.all([notifyMerged('/r/wt', 'feat/x', d), notifyMerged('/r/wt', 'feat/x', d)]);
  assert.equal(backend.posts.length, 1);
});

test('merged: quiet mode and a disabled notification config post nothing but still count as told', async () => {
  writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), sessionId: 'q', cwd: '/r/wt' });
  const backend = new FakeBackend();
  const gitFs = () => ({ repoRoot: '/r/wt', mainRoot: '/r', worktree: 'x', branch: 'feat/x', originUrl: null });
  const off = resolveConfig({ notifications: { enabled: false } });
  assert.deepEqual(await notifyMerged('/r/wt', 'feat/x', { adapter: {} as any, cfg: off, backend: backend as any, sessions: async () => [], gitFs }), ['q']);
  assert.equal(backend.posts.length, 0);
});

/* ---------- sb phase ---------- */

test('sb phase forces a phase on the record, "auto" gives it back, a bad argument changes nothing', async () => {
  writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), sessionId: 'p1', cwd: '/w/p' });
  const sessions = async () => [{ id: 'p1', number: 1, title: 't' }] as Session[];
  const d = { adapter: { setTitle: async () => true } as any, cfg: DEFAULT_CONFIG, sessions, now: T0 + 50_000 };
  const log = console.log;
  const err = console.error;
  const lines: string[] = [];
  console.log = (s: string) => { lines.push(s); };
  console.error = (s: string) => { lines.push('ERR ' + s); };
  try {
    assert.equal(await cmdPhase(['1', 'review'], d), 0);
    const rec = readRecord('p1')!;
    assert.deepEqual([rec.phase, rec.phaseEmoji, rec.phaseSource, rec.phaseSince], ['harden', '🧪', 'manual', T0 + 50_000]);
    assert.match(lines[0], /harden until the next detected transition/);
    assert.equal(await cmdPhase(['1', '🚀'], d), 0);
    assert.equal(readRecord('p1')!.phase, 'custom');
    assert.equal(await cmdPhase(['1', 'nonsense'], d), 2);
    assert.equal(readRecord('p1')!.phase, 'custom', 'unchanged');
    assert.equal(await cmdPhase(['1', 'auto'], d), 0);
    assert.deepEqual([readRecord('p1')!.phase, readRecord('p1')!.phaseSource], ['exploring', 'default']);
    assert.equal(await cmdPhase(['9', 'review'], d), 1);
    assert.equal(await cmdPhase(['1'], d), 2);
  } finally {
    console.log = log;
    console.error = err;
  }
});

test('setSessionPhase (what the dashboard picker calls) is the whole of sb phase: same record, same codes, prints nothing', async () => {
  writeRecord({ ...run([['UserPromptSubmit'], ['Stop', {}]]), sessionId: 'p2', cwd: '/w/p' });
  const titles: string[] = [];
  const d = { adapter: { setTitle: async (_t: string, title: string) => { titles.push(title); return true; } } as any, cfg: DEFAULT_CONFIG, sessions: async () => [{ id: 'p2', number: 2, title: 't' }] as Session[], now: T0 + 50_000 };
  const log = console.log;
  const err = console.error;
  const seen: string[] = [];
  console.log = (s: string) => { seen.push(s); };
  console.error = (s: string) => { seen.push(s); };
  try {
    const ok = await setSessionPhase('p2', 'harden', d);
    assert.equal(ok.code, 0);
    assert.match(ok.message, /^2 🧪 harden until the next detected transition/);
    assert.deepEqual([readRecord('p2')!.phase, readRecord('p2')!.phaseSource], ['harden', 'manual']);
    assert.equal((await setSessionPhase('p2', 'red', d)).code, 0);
    assert.equal(readRecord('p2')!.phase, 'pipeline-red');
    assert.equal((await setSessionPhase('p2', 'nonsense', d)).code, 2);
    assert.equal((await setSessionPhase('nope', 'harden', d)).code, 1);
    assert.match((await setSessionPhase('p2', 'auto', d)).message, /automatic again/);
    assert.equal(readRecord('p2')!.phaseSource, 'default');
    assert.deepEqual(seen, [], 'it prints nothing: the dashboard shows the message as a flash');
  } finally {
    console.log = log;
    console.error = err;
  }
});

/* ---------- what the dashboards show ---------- */

const snap = (hook: HookRecord, over: Partial<Snapshot> = {}): Snapshot => ({
  now: hook.lastEventAt + 1000, hooks: [hook], procs: [], agents: [], alivePids: new Set(), deadPids: new Set(), ttyByPid: new Map(), transcriptMtimes: new Map(), tabs: [], ...over,
});

test('reconcile: Session.phase is the stored data re-resolved against today\'s forge facts, with 💤 only for an idle session', () => {
  const stored = advance(rules, {}, { name: 'PostToolUse', payload: bash('pnpm check:changed') }, facts({ feature: false, branch: 'master' }), T0);
  const hook: HookRecord = { ...run([['UserPromptSubmit'], ['Stop', {}]]), ...stored };
  const phases = (f: PhaseFacts) => new Map([[hook.sessionId, { pc, facts: f }]]);
  const at = (f: PhaseFacts, now = hook.lastEventAt + 1000, h = hook) => reconcile(snap(h, { now, phases: phases(f) }))[0].phase!;
  assert.deepEqual([at(facts()).id, at(facts()).emoji], ['harden', '🧪']);
  assert.equal(at(facts({ forge: { open: null, merged } })).id, 'merged', 'merged is read from the cache now, not from the last hook');
  assert.equal(at(facts(), hook.lastEventAt + 9 * 3_600_000).id, 'parked');
  assert.equal(at(facts(), hook.lastEventAt + 9 * 3_600_000).emoji, '💤');
  assert.equal(at(facts({ forge: { open: null, merged } }), hook.lastEventAt + 9 * 3_600_000).id, 'merged', 'merged stays in view while idle');
  const working = { ...run([['UserPromptSubmit']]), ...stored };
  assert.equal(at(facts(), working.lastEventAt + 9 * 3_600_000, working).id, 'harden', 'a working session is never parked');
  const stale = reconcile(snap(hook))[0].phase!;
  assert.equal(stale.id, 'harden', 'no facts in the snapshot: the stored phase is shown');
  assert.equal(reconcile(snap({ ...hook, phase: undefined, phaseEmoji: undefined }))[0].phase, undefined);
  const off = reconcile(snap(hook, { phases: new Map([[hook.sessionId, { pc: { ...pc, enabled: false }, facts: facts() }]]) }))[0];
  assert.equal(off.phase, undefined);
});

test('reconcile: titleOwned stops our ◐ and ✳ being read as Claude\'s working glyph', () => {
  const hook: HookRecord = { ...run([['UserPromptSubmit'], ['Stop', {}]]), pid: 9, tty: 'ttys002' };
  const tab = { windowId: 1, tabIndex: 1, tty: 'ttys002', title: '◐ 👷 Feat - x', selected: false, windowFrontmost: false, appFrontmost: false };
  const s = (titleOwned: boolean) => reconcile(snap(hook, { now: hook.lastEventAt + 60_000, tabs: [tab], titleOwned }))[0];
  assert.equal(s(false).healed, 'tab-working', 'Claude-owned titles: a ◐ is Claude saying working');
  assert.equal(s(true).state, 'done');
  assert.equal(s(true).healed, null);
});

test('rows: the phase emoji leads the name, the old leading emoji goes, a merged row suggests archiving', () => {
  const hook: HookRecord = { ...run([['UserPromptSubmit'], ['Stop', {}]]), name: '🔍 Feat - Multi-agent screen' };
  const phaseOf = (id: string, emoji: string) => ({ id, emoji, source: 't', since: T0 });
  const mk = (phase?: { id: string; emoji: string; source: string; since: number }) => ({ ...reconcile(snap(hook))[0], ...(phase ? { phase } : {}) });
  assert.equal(displayTitle(mk(phaseOf('building', '👷'))), '👷 Feat - Multi-agent screen');
  assert.equal(displayTitle({ title: 'lokki-caisse' }), 'lokki-caisse');
  assert.equal(displayTitle({ title: '⚔️ Feat - x', phase: phaseOf('merged', '✅') }), '✅ Feat - x');
  const row = mk(phaseOf('merged', '✅'));
  assert.match(detailOf({ ...row, number: 7 }), /^merged — archive\? sb archive 7/);
  assert.doesNotMatch(detailOf({ ...row, phase: phaseOf('building', '👷') }), /archive/);
  const line = formatRow({ ...row, number: 7 });
  assert.match(line, / ✅ Feat - Multi-agent screen/);
  assert.match(line, /sb archive 7/);
});

test('text width: an emoji with a variation selector is two cells wide, so rows stay aligned', () => {
  assert.equal(strWidth('⚔️'), 2);
  assert.equal(strWidth('👷'), 2);
  assert.equal(strWidth('⚔ '), 2, 'without the selector it is one cell and a space');
  assert.equal(strWidth('ab'), 2);
});


/* ---------- a merged MR is history once the branch moves on; a resumed session is not exploring ---------- */

// the !226 case: a sub-agent shipped a chore MR from the feature branch, it merged, the session keeps building on that branch
const M226 = () => parseGlabMerged(mergedMr())!; // real glab field names: sha / diff_refs.head_sha, merged_at
const HEAD226 = '22e9c2c70a515b2f95b7e29d856b67ddc18ac654';
const MERGED_AT = Date.parse('2026-11-26T12:55:39.962Z');
const g = (over: Partial<GitFacts> = {}): GitFacts => ({ head: HEAD226, dirty: false, ahead: 1, mergedAncestor: true, ...over });

test('merged holds only while the checkout is the merged work: HEAD = MR head, clean tree, no edit after the merge', () => {
  const f = (git: GitFacts | null, extra: Partial<PhaseFacts> = {}) => facts({ branch: 'feat/commissions-absences-equipe', forge: { open: null, merged: M226() }, git, ...extra });
  const id = (d: any, git: GitFacts | null) => resolveAuto(pc, d, f(git), false).id;
  assert.equal(id({ edits: true, sticky: null }, g()), 'merged', 'HEAD = merged head, clean, edits only before the merge');
  assert.equal(id({ edits: true, sticky: null, editedAt: MERGED_AT - 1 }, g()), 'merged');
  assert.equal(id({ edits: true, sticky: null }, g({ dirty: true })), 'building', 'dirty tree: the session is building on');
  assert.equal(id({ edits: true, sticky: null }, g({ head: 'aaaaaaa1', mergedAncestor: false })), 'building', 'HEAD moved past the merged head');
  assert.equal(id({ edits: true, sticky: null }, g({ head: 'aaaaaaa1', mergedAncestor: true })), 'merged', 'HEAD behind the merged head is still that work');
  assert.equal(id({ edits: true, sticky: null }, g({ head: 'aaaaaaa1', mergedAncestor: null, dirty: null })), 'building', 'HEAD moved since the git read: unknown ancestry is not the merged work');
  assert.equal(id({ edits: true, sticky: null, editedAt: MERGED_AT + 60_000 }, g()), 'building', 'a source edit after the merge');
  assert.equal(id({ edits: true, sticky: null }, null), 'merged', 'no git facts at all: the old answer');
  assert.equal(resolveAuto(pc, { edits: true, sticky: null }, f(g({ dirty: true })), false).emoji, '👷');
  // a new open MR on the same branch is not hidden by the old merge
  const both = facts({ forge: { open: { number: 230, pipeline: 'running', conflicts: false }, merged: M226() }, git: g() });
  assert.equal(resolveAuto(pc, { edits: true, sticky: null }, both, false).id, 'shipping');
  assert.equal(mergedIsCurrent(M226(), g(), undefined), true);
});

test('advance stamps editedAt on a source edit; an edit after the merge turns merged into building', () => {
  const merged226 = { open: null, merged: M226() };
  let st: PhaseState = advance(rules, {}, { name: 'UserPromptSubmit', payload: { prompt: 'go' } }, facts({ forge: merged226, git: g() }), MERGED_AT + 1000);
  assert.equal(st.phase, 'merged');
  st = advance(rules, st, { name: 'PostToolUse', payload: post('Edit', { file_path: '/r/src/a.ts' }) }, facts({ forge: merged226, git: g() }), MERGED_AT + 2000);
  assert.equal(st.phaseData!.editedAt, MERGED_AT + 2000);
  assert.equal(st.phase, 'building');
  st = advance(rules, st, { name: 'SessionStart', payload: { source: 'clear' } }, facts({ forge: merged226, git: g() }), MERGED_AT + 3000);
  assert.equal(st.phaseData!.editedAt, undefined, 'a /clear restarts the history');
});

test('resume: no edit yet in this process, but the branch is ahead of its target or dirty: building, not exploring', () => {
  const id = (git: GitFacts | null, feature = true) => resolveAuto(pc, { edits: false, sticky: null }, facts({ feature, git, branch: feature ? 'feat/x' : 'master' }), false);
  assert.equal(id(g({ ahead: 4, dirty: false })).id, 'building');
  assert.equal(id(g({ ahead: 4, dirty: false })).source, 'git:ahead');
  assert.equal(id(g({ ahead: 0, dirty: true })).id, 'building');
  assert.equal(id(g({ ahead: 0, dirty: false })).id, 'exploring', 'a fresh branch with nothing done yet');
  assert.equal(id(g({ ahead: null, dirty: null })).id, 'exploring', 'unknown (HEAD moved since the read): the default');
  assert.equal(id(null).id, 'exploring');
  assert.equal(id(g({ ahead: 3, dirty: true }), false).id, 'exploring', 'a trunk checkout is not a feature in progress');
  assert.equal(resolveAuto(pc, { edits: false, sticky: null }, facts({ git: g({ ahead: 2 }), branch: 'fix/y' }), true).id, 'exploring', 'plan mode still wins');
  assert.equal(id(g({ ahead: 4 })).emoji, '👷');
});

test('shipping yields to a source edit made after this session\'s last push, until the next push', () => {
  const running = facts({ forge: { open: { number: 230, pipeline: 'running', conflicts: false }, merged: null } });
  const id = (d: any) => resolveAuto(pc, d, running, false).id;
  assert.equal(id({ edits: true, sticky: null, pushedAt: 100, editedAt: 50 }), 'shipping');
  assert.equal(id({ edits: true, sticky: null, pushedAt: 100, editedAt: 150 }), 'building');
  assert.equal(id({ edits: true, sticky: null, editedAt: 150 }), 'shipping', 'no push in this session: the pipeline is not known to be older than the edit');
  const red = facts({ forge: { open: { number: 230, pipeline: 'failed', conflicts: false }, merged: null } });
  assert.equal(resolveAuto(pc, { edits: true, sticky: null, pushedAt: 100, editedAt: 150 }, red, false).id, 'pipeline-red', 'red stays until the fix is pushed');
});

test('gitFactsOf: the cached git read holds only while HEAD has not moved; needsRefresh re-reads when it moved', () => {
  const local = { head: 'aaaaaaa1', dirty: true, ahead: 2, mergedAncestor: false };
  const entry = { fetchedAt: 1_000_000, status: 'none' as const, review: null, local };
  assert.deepEqual(gitFactsOf(entry, 'aaaaaaa1'), local);
  assert.deepEqual(gitFactsOf(entry, 'bbbbbbb2'), { head: 'bbbbbbb2', dirty: null, ahead: null, mergedAncestor: null });
  assert.equal(gitFactsOf(null, null), null);
  const cfg = { cacheSeconds: 60, authBackoffMinutes: 10 };
  const merged = { ...entry, merged: { ...M226() } };
  assert.equal(needsRefresh(merged, 1_000_000 + 20_000, cfg, 'aaaaaaa1'), false);
  assert.equal(needsRefresh(merged, 1_000_000 + 20_000, cfg, 'bbbbbbb2'), true, 'a commit since the read');
  assert.equal(needsRefresh(merged, 1_000_000 + 5_000, cfg, 'bbbbbbb2'), false, 'not in a burst');
  const old = { fetchedAt: 1_000_000, status: 'none' as const, review: null, merged: { number: 1, url: 'u', mergedAt: 1 } };
  assert.equal(needsRefresh(old, 1_000_000 + 20_000, cfg), true, 'a cache from before head shas: read once more');
});

test('refreshForge stores the local git read next to the merged MR', async () => {
  const run = async () => ({ code: 0, stdout: JSON.stringify(mergedMr()), stderr: '' });
  const seen: unknown[] = [];
  const e = await refreshForge('/r', 'feat/atelier-prestation-icons', 'gitlab', run, () => 1_000_000, 'glab', async (root, target, head) => {
    seen.push([root, target, head]);
    return { head: HEAD226, dirty: true, ahead: 3, mergedAncestor: true };
  });
  assert.deepEqual(seen, [['/r', 'master', HEAD226]]);
  assert.equal(e.local?.dirty, true);
  assert.equal(readForgeCache('/r', 'feat/atelier-prestation-icons')?.local?.ahead, 3);
});
