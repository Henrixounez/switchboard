import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appendLinks, foldLinks, hookLinks, joinBranch, linkKey, manualLink, parseShipped, readLinks, rowLinks, whyText, type LinkRecord } from '../src/gitlab/links.ts';
import { handleHook } from '../src/hooks/handle.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { initialUi, itemKeys, menuEntries, reduceDash, type UiState } from '../src/dash/keys.ts';
import { renderDashboard, rowCols, rowLine, linkLines } from '../src/dash/layout.ts';
import { attentionQueue, buildFrame } from '../src/dash/cockpit.ts';
import { emptyHistory, glItems, glTargets, mrHead, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { editConfigText, projectPinDefs, REMOVE, settingDefs, settingValues, pinId } from '../src/dash/config-edit.ts';
import { knownProjects } from '../src/gitlab/projects.ts';
import { masterHealth, PAUSE } from '../src/gitlab/rules.ts';
import { afterFleetLot3 } from '../src/gitlab/lot3.ts';
import { DEFAULT_GITLAB } from '../src/config.ts';
import type { MergedEntry } from '../src/gitlab/lot3-cache.ts';
import type { Mr, Pipeline, PipelineRef } from '../src/gitlab/types.ts';
import type { Session } from '../src/state/model.ts';
import type { GitFs } from '../src/project/gitfs.ts';
import type { CliResult } from '../src/project/forge.ts';
import { cleanup, tempDir } from './helpers.ts';

// Hook payloads: test/fixtures/hook-mr-links.real.json, each tool_response copied from a transcript's toolUseResult (see its _about).
const FX = JSON.parse(readFileSync(new URL('./fixtures/hook-mr-links.real.json', import.meta.url), 'utf8'));
const NOW = 1_795_776_400_000;
const P = 'lokki-app/lokki-caisse';
const APP = 'lokki-app/LokkiApp';
const plain = (_c: string, s: string) => s;

let dir = '';
beforeEach(() => { dir = tempDir('sb-links-'); process.env.SWITCHBOARD_STATE_DIR = dir; process.env.SWITCHBOARD_CLAUDE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; });

// ---------- the hook: what links, what never links ----------

test('hook capture (real payloads): a push to an MR branch links "pushed", the skill and glab mr create link "created"', () => {
  assert.deepEqual(hookLinks('s1', FX.pushExisting, NOW), [{ session: 's1', project: P, iid: 182, source: 'pushed', at: NOW }]);
  assert.deepEqual(hookLinks('s1', FX.createViaSkill, NOW), [{ session: 's1', project: P, iid: 182, source: 'created', at: NOW }]);
  assert.deepEqual(hookLinks('s1', FX.glabCreate, NOW), [{ session: 's1', project: P, iid: 12, source: 'created', at: NOW }], 'push + glab mr create in one call: created wins');
});

test('hook capture: "To create a merge request" is no MR, glab mr update / view and a grep of those lines link nothing, nor does another tool', () => {
  assert.deepEqual(hookLinks('s1', FX.pushNewBranch, NOW), [], 'a new branch: GitLab only offers to create one');
  assert.deepEqual(hookLinks('s1', FX.glabUpdate, NOW), [], 'an edit annotated by Claude Code (gitOperation.pr edited) is not a creation');
  const out = FX.pushExisting.tool_response.stdout;
  assert.deepEqual(parseShipped('rg -n "git push" ~/.claude/projects', out), [], 'a grep that prints the remote lines (and names git push) is a mention');
  assert.deepEqual(parseShipped('glab mr view 182', 'https://gitlab.com/' + P + '/-/merge_requests/182'), [], 'a view');
  assert.deepEqual(parseShipped('cat push.log', out), [], 'a log of a push is not a push');
  assert.deepEqual(hookLinks('s1', { ...FX.pushExisting, tool_name: 'REPL' }, NOW), [], 'Bash only');
  assert.deepEqual(hookLinks('s1', { ...FX.pushExisting, tool_response: 'remote: View merge request for b:\nremote:   https://gitlab.com/g/p/-/merge_requests/3' }, NOW).map((l) => l.iid), [3], 'a plain string response is read too');
});

test('hook capture: git push -o merge_request.create is a creation; bash -c and env prefixes are seen through', () => {
  const lines = FX.pushExisting.tool_response.stdout;
  assert.deepEqual(parseShipped('git push -o merge_request.create -u origin HEAD', lines).map((s) => s.source), ['created']);
  assert.deepEqual(parseShipped("bash -c 'GIT_TRACE=0 /usr/bin/git -C /w push 2>&1 | tail -5'", lines).map((s) => s.iid), [182]);
  assert.deepEqual(parseShipped('cd /w && git -c core.x=1 --no-pager push', lines).map((s) => s.iid), [182]);
});

test('hook end to end: a sub-agent push (agent_id beside the parent session_id) lands in the ledger under the parent session', () => {
  const deps = { now: () => NOW, findClaude: () => ({ pid: 4242, tty: 'ttys007' }), spawnNotify: () => {}, onShip: () => {}, env: {} };
  handleHook('PostToolUse', JSON.stringify(FX.subagentPush), { title: false }, deps);
  handleHook('PostToolUse', JSON.stringify(FX.pushNewBranch), { title: false }, deps);
  assert.deepEqual(readLinks(), [{ session: '5c749365-2d4f-42ee-bac6-bf5feee6dd05', project: P, iid: 182, source: 'pushed', at: NOW }]);
});

// ---------- ownership ----------

const rec = (session: string, iid: number, source: LinkRecord['source'], at: number, o: Partial<LinkRecord> = {}): LinkRecord => ({ session, project: P, iid, source, at, ...o });

test('ownership: created > pushed > branch; a manual link wins over all; an unlink removes the pair; N MRs per session', () => {
  const recs = [rec('b', 1, 'branch', 1), rec('a', 1, 'pushed', 2), rec('c', 1, 'created', 3), rec('a', 2, 'created', 4), rec('a', 3, 'pushed', 5)];
  let idx = foldLinks(recs);
  assert.equal(idx.owner.get(linkKey(P, 1))?.session, 'c', 'created beats pushed and branch');
  assert.deepEqual(idx.bySession.get('a')?.map((l) => l.iid), [2, 3], 'a owns two MRs');
  idx = foldLinks([...recs, rec('b', 1, 'manual', 6)]);
  assert.equal(idx.owner.get(linkKey(P, 1))?.session, 'b', 'linked by you');
  idx = foldLinks([...recs, rec('b', 1, 'manual', 6), rec('b', 1, 'manual', 7, { off: true })]);
  assert.equal(idx.owner.get(linkKey(P, 1))?.session, 'c', 'the latest manual record decides: unlinked, the created link is back');
  assert.ok(idx.off.has('b\0' + linkKey(P, 1)));
  idx = foldLinks([rec('a', 9, 'pushed', 10), rec('a', 9, 'pushed', 20)]);
  assert.equal(idx.owner.get(linkKey(P, 9))?.at, 10, 'dated by its first sighting');
  assert.equal(foldLinks([rec('a', 9, 'pushed', 10), { project: 'x', iid: 1 } as any]).owner.size, 1, 'a malformed line is skipped');
});

test('ownership survives: the ledger is append-only on disk, case-insensitive on the project path', () => {
  appendLinks([rec('a', 228, 'created', 1)]);
  appendLinks([{ ...rec('a', 228, 'pushed', 2), project: 'Lokki-App/Lokki-Caisse' }]);
  const idx = foldLinks(readLinks());
  assert.equal(idx.bySession.get('a')?.length, 1);
  assert.equal(idx.owner.get(linkKey(P, 228))?.source, 'created');
});

test('branch fallback: recorded once when nobody owns the MR, dropped when unlinked or owned by another listed session, kept when its owner ended', () => {
  const idx = foldLinks([rec('a', 1, 'created', 1), rec('b', 2, 'manual', 2, { off: true })]);
  const j = joinBranch(idx, [{ session: 'b', project: P, iid: 1 }, { session: 'b', project: P, iid: 2 }, { session: 'c', project: P, iid: 3 }, { session: 'd', project: P, iid: 3 }], NOW, new Set(['a', 'b', 'c', 'd']));
  assert.deepEqual(j.drop, ['b', 'b']);
  assert.deepEqual(j.add, [{ session: 'c', project: P, iid: 3, source: 'branch', at: NOW }], 'one record for the first claimant');
  assert.deepEqual(joinBranch(idx, [{ session: 'b', project: P, iid: 1 }], NOW, new Set(['b'])), { drop: [], add: [] }, 'owner a ended: b keeps its CI line, and nothing is appended again');
});

test('manual link: !iid resolves in the session project first, an unknown or ambiguous one asks for group/project!iid, unlink names an owned MR', () => {
  const fleet = [{ projectPath: P, iid: 231 }, { projectPath: APP, iid: 231 }, { projectPath: APP, iid: 9709 }];
  const base = { session: 's', off: false, sessionProject: P, owned: [], fleet, merged: {} };
  assert.equal(manualLink({ ...base, text: '!231' }, NOW).record?.project, P);
  assert.equal(manualLink({ ...base, text: '9709' }, NOW).record?.project, APP);
  assert.match(manualLink({ ...base, sessionProject: null, text: '231' }, NOW).flash, /several projects have !231/);
  assert.equal(manualLink({ ...base, text: 'lokki-app/lokkiapp!231' }, NOW).record?.project, APP, 'the fleet spelling of the path');
  assert.equal(manualLink({ ...base, text: 'x' }, NOW).record, null);
  assert.equal(manualLink({ ...base, off: true, text: '!5' }, NOW).record, null);
  assert.deepEqual(manualLink({ ...base, off: true, owned: [{ projectPath: APP, iid: 9709 }], text: '9709' }, NOW).record, { session: 's', project: APP, iid: 9709, source: 'manual', at: NOW, off: true });
});

// ---------- rows ----------

function pipe(status: Pipeline['status']): Pipeline {
  return { id: 1, iid: 1, status, sha: 'a', createdAt: NOW - 600_000, startedAt: NOW - 590_000, finishedAt: status === 'failed' || status === 'success' ? NOW - 60_000 : null, duration: null, queuedDuration: null, stages: [{ name: 'test', status, jobs: [{ id: 1, name: 'test:unit', stage: 'test', status: status === 'failed' ? 'failed' : status === 'success' ? 'success' : 'running', startedAt: null, finishedAt: null, queuedDuration: null, duration: null, retried: false, allowFailure: false, manual: false, failureReason: null, webUrl: null }] }], downstream: [] };
}
function mr(iid: number, p: Pipeline | null, o: Partial<Mr> = {}): Mr {
  const pp = o.projectPath ?? P;
  return {
    key: pp + '!' + iid, iid, projectPath: pp, title: 'MR ' + iid, webUrl: 'https://gitlab.com/' + pp + '/-/merge_requests/' + iid, draft: false, sourceBranch: 'feat/b' + iid, targetBranch: 'master',
    diffHeadSha: 'c', mergeStatus: 'mergeable', conflicts: false, shouldBeRebased: false, approved: true, approvedBy: [], approvalsRequired: 0, approvalsLeft: 0,
    discussions: { user: 0, resolvable: 0, resolved: 0, unresolved: 0 }, updatedAt: NOW - iid, reviewers: [], labels: [], pipeline: p, train: null, ...o,
  };
}
const merged = (iid: number): MergedEntry => ({ iid, projectPath: P, sourceBranch: 'feat/m' + iid, targetBranch: 'master', title: 'Merged ' + iid, url: 'https://gitlab.com/' + P + '/-/merge_requests/' + iid, mergedAt: NOW - 3_600_000, seenAt: NOW, confirmed: true, checks: 1 });

test('rows: most urgent first — red > needs action > running > train > merged > the rest', () => {
  const fleet = [mr(1, pipe('success')), mr(2, pipe('running')), mr(3, pipe('failed')), mr(4, pipe('success'), { conflicts: true }), mr(5, pipe('running'), { train: { position: 2, carId: 1, status: 'fresh', pipelineId: 1, pipelineStatus: 'running' } })];
  const links = [1, 2, 3, 4, 5, 6, 7].map((iid, i) => ({ session: 's', project: P, iid, key: linkKey(P, iid), source: 'pushed' as const, at: i }));
  const rows = rowLinks(links, fleet, { [P + '!6']: merged(6) });
  assert.deepEqual(rows.map((r) => r.iid + ':' + r.urgency), ['3:red', '4:action', '2:running', '5:train', '6:merged', '7:rest', '1:rest'], 'within a rank, the newest link first');
  assert.deepEqual(rows.map((r) => r.state), ['red', 'conflicts', 'running', 'train 2', 'merged ' + new Date(NOW - 3_600_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }), 'not in the fleet', 'green']);
  assert.equal(rows[4].title, 'Merged 6', 'a merged MR keeps its title from merged.json');
  assert.equal(whyText('created', NOW).startsWith('created by this session '), true);
  assert.equal(whyText('manual', NOW), 'linked by you');
});

// ---------- the dashboard ----------

const sess = (n: number, title: string, extra: Partial<Session> = {}): Session => ({
  id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p', name: title, title, state: 'done', reason: null, since: NOW - 60_000, ageMs: 12 * 60_000,
  ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null, sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
});
const row = (s: Session, o: Partial<DashRow> = {}): DashRow => ({ ...buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW }), ...o });
const data = (mrs: GlMr[], o: Partial<GlTabData> = {}): GlTabData => ({ mrs, lines: [], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, ...o });

/** Session 6 owns !228 (red) and !225 (green); session 3 owns nothing. */
function world() {
  const m228 = mr(228, pipe('failed'));
  const m225 = mr(225, pipe('success'));
  const fleet = [m228, m225];
  const links = rowLinks([{ session: 'id-6', project: P, iid: 225, key: linkKey(P, 225), source: 'pushed', at: NOW - 7_200_000 }, { session: 'id-6', project: P, iid: 228, key: linkKey(P, 228), source: 'created', at: NOW - 3_600_000 }], fleet, {});
  const r6 = row(sess(6, 'CI whole-tree specs'), { links });
  const r3 = row(sess(3, 'Switchboard upgrades', { state: 'working' }));
  const d = data([{ mr: m228, ci: null, agent: { id: 'id-6', number: 6, title: 'CI whole-tree specs' }, why: { source: 'created', at: NOW - 3_600_000 } }, { mr: m225, ci: null, agent: { id: 'id-6', number: 6, title: 'CI whole-tree specs' }, why: { source: 'pushed', at: NOW - 7_200_000 } }], { pinned: [APP] });
  return { rows: [r3, r6], d, m228, m225 };
}
const frame = (w: ReturnType<typeof world>, ui: UiState) => buildFrame(w.rows, w.d.lines, ui, NOW, null, w.d);

test('m: a session with two open MRs opens a picker (most urgent first); a digit goes; m on the MR row comes back to the session', () => {
  const w = world();
  let ui: UiState = { ...initialUi(), selectedId: 'id-6' };
  let r = reduceDash(ui, { t: 'char', ch: 'm' }, frame(w, ui).ctx, NOW);
  assert.deepEqual(r.ui.mrPick, { id: 'id-6', keys: ['mr:' + w.m228.key, 'mr:' + w.m225.key], at: 'mr:' + w.m228.key });
  assert.equal(r.ui.tab, 'agents', 'still on the session until one is picked');
  const lines = renderDashboard({ items: frame(w, r.ui).av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: frame(w, r.ui).ctx }, r.ui, { cols: 140, rows: 20 }, false);
  assert.ok(lines.some((l) => /1 ✗ !228 MR 228 · red/.test(l)), 'the picker lists !228 first: ' + lines.join('\n'));
  ui = r.ui;
  r = reduceDash(ui, { t: 'char', ch: '2' }, frame(w, ui).ctx, NOW);
  assert.deepEqual([r.ui.tab, r.ui.glSel, r.ui.mrPick], ['gitlab', 'mr:' + w.m225.key, null]);
  ui = r.ui;
  r = reduceDash(ui, { t: 'char', ch: 'm' }, frame(w, ui).ctx, NOW);
  assert.deepEqual([r.ui.tab, r.ui.selectedId, r.ui.focus], ['agents', 'id-6', 'list'], 'm again: back on the owning session');
  // esc closes the picker where it was
  const open = reduceDash({ ...initialUi(), selectedId: 'id-6' }, { t: 'char', ch: 'm' }, frame(w, ui).ctx, NOW).ui;
  assert.deepEqual([reduceDash(open, { t: 'esc' }, frame(w, open).ctx, NOW).ui.mrPick, reduceDash(open, { t: 'esc' }, frame(w, open).ctx, NOW).ui.tab], [null, 'agents']);
  const go = reduceDash(open, { t: 'enter' }, frame(w, open).ctx, NOW).ui;
  assert.equal(go.glSel, 'mr:' + w.m228.key, 'enter goes to the highlighted (most urgent) one');
});

test('m: one open MR jumps straight there; none says so; an MR nobody owns says so; footer and ? menu offer it', () => {
  const w = world();
  const one = { ...w, rows: [row(sess(6, 'x'), { links: [w.rows[1].links![0]] }), w.rows[0]] };
  let ui: UiState = { ...initialUi(), selectedId: 'id-6' };
  const r = reduceDash(ui, { t: 'char', ch: 'm' }, frame(one, ui).ctx, NOW);
  assert.deepEqual([r.ui.tab, r.ui.glSel], ['gitlab', 'mr:' + w.m228.key]);
  assert.match(r.ui.flash ?? '', /→ !228 \(m goes back to 6\)/);
  ui = { ...initialUi(), selectedId: 'id-3' };
  assert.match(reduceDash(ui, { t: 'char', ch: 'm' }, frame(w, ui).ctx, NOW).ui.flash ?? '', /no MR linked to this session/);
  assert.deepEqual(itemKeys({ ...initialUi(), selectedId: 'id-6' }, frame(w, ui).ctx).map((k) => k.key + ' ' + k.label), ['m 2 MRs']);
  const menu = menuEntries({ ...initialUi(), selectedId: 'id-6' }, frame(w, ui).ctx);
  assert.ok(menu.some((e) => e.cmd === 'jump' && e.key === 'm'));
  assert.ok(menu.some((e) => e.cmd === 'link-mr') && menu.some((e) => e.cmd === 'unlink-mr' && /!228 !225/.test(e.label)));
  const free = { ...w, d: data([{ mr: w.m228, ci: null, agent: null }]) };
  const g: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'mr:' + w.m228.key };
  assert.match(reduceDash(g, { t: 'char', ch: 'm' }, frame(free, g).ctx, NOW).ui.flash ?? '', /no session owns !228/);
  assert.deepEqual(itemKeys(g, frame(w, g).ctx).map((k) => k.key), ['s', 'm', 'y'], 'red MR row: brief, then m agent 6');
});

test('link / unlink: the ? menu opens a prompt whose enter is a manual ledger action', () => {
  const w = world();
  let ui: UiState = { ...initialUi(), selectedId: 'id-3' };
  let ctx = frame(w, ui).ctx;
  ui = reduceDash({ ...ui, menu: { q: '', cmd: 'link-mr' } }, { t: 'enter' }, ctx, NOW).ui;
  assert.equal(ui.prompt?.kind, 'link');
  for (const ch of '!231') ui = reduceDash(ui, { t: 'char', ch }, ctx, NOW).ui;
  assert.deepEqual(reduceDash(ui, { t: 'enter' }, ctx, NOW).action, { t: 'mr-link', id: 'id-3', text: '!231', off: false });
  ui = { ...initialUi(), selectedId: 'id-6' };
  ctx = frame(w, ui).ctx;
  ui = reduceDash({ ...ui, menu: { q: '', cmd: 'unlink-mr' } }, { t: 'enter' }, ctx, NOW).ui;
  assert.equal(ui.prompt?.kind, 'unlink');
  assert.equal(reduceDash(ui, { t: 'enter' }, ctx, NOW).action, null, 'an empty prompt unlinks nothing');
});

test('row MR column: the most urgent MR and +N; the detail lists every MR with its state and why', () => {
  const w = world();
  const r6 = w.rows[1];
  const k = rowCols([r6, w.rows[0]]);
  assert.equal(k.mrW, 7, '✗!228+1');
  assert.match(rowLine(r6, false, 60, plain, { cols: k, beside: true }), /12m ✗!228\+1 $/);
  assert.match(rowLine(w.rows[0], false, 60, plain, { cols: k, beside: true }), /12m {9}$/, 'a row with no MR keeps the empty cell');
  const det = linkLines(r6, 70, plain, false, false);
  assert.equal(det[0], '2 MRs · m jumps');
  assert.match(det[1], /^✗ !228 MR 228 · red · created by this session \d\d:\d\d$/);
  assert.match(det[2], /^✓ !225 MR 225 · green · pushed by this session \d\d:\d\d$/);
});

test('MR detail names the owning session and why; a pinned project with 0 open MRs keeps a heading and a line', () => {
  const w = world();
  const head = mrHead(w.d.mrs[0], w.d, NOW).map((l) => l.text);
  assert.match(head[2], /^agent: 6 CI whole-tree specs · created by this session \d\d:\d\d · m jumps there$/);
  assert.match(mrHead({ ...w.d.mrs[0], why: null }, w.d, NOW)[2].text, /· same branch ·/);
  const items = glItems(w.d);
  const hdr = items.find((it) => it.kind === 'header' && it.label === 'LokkiApp');
  assert.ok(hdr && hdr.kind === 'header' && hdr.pinned, 'LokkiApp listed although it has no MR');
  const t = glTargets(items).find((x) => x.ref.kind === 'project');
  assert.deepEqual([t?.key, t?.text], ['project:' + APP, 'no open MR · default branch not read yet']);
  assert.ok(!items.some((it) => it.kind === 'header' && it.label === 'other'), 'only pinned projects are added');
  assert.equal(glItems({ ...w.d, pinned: [] }).some((it) => it.kind === 'header' && it.label === 'LokkiApp'), false, 'unpinned: no heading');
  // a pinned project that has its default-branch line gets no placeholder
  const withMaster = glItems({ ...w.d, lines: [{ text: 'LokkiApp master ✓', tone: 'ok', ref: { kind: 'master', id: APP }, project: APP }] });
  assert.equal(glTargets(withMaster).some((x) => x.ref.kind === 'project'), false);
});

test('P: pins the project of the line under the cursor through the settings writer; no known checkout says so', () => {
  const w = world();
  const defs = settingDefs([{ key: '~/delivery/lokki/LokkiApp', projectPath: APP }, { key: '~/delivery/lokki/lokki-caisse', projectPath: P }]);
  const base: UiState = { ...initialUi(), tab: 'gitlab', settingDefs: defs, settingValues: { [pinId(APP)]: true, [pinId(P)]: false } };
  const onMr = { ...base, glSel: 'mr:' + w.m228.key };
  assert.deepEqual(reduceDash(onMr, { t: 'char', ch: 'P' }, frame(w, onMr).ctx, NOW).action, { t: 'setting', id: 'pin:' + P, value: true });
  const onApp = { ...base, glSel: 'project:' + APP };
  assert.deepEqual(reduceDash(onApp, { t: 'char', ch: 'P' }, frame(w, onApp).ctx, NOW).action, { t: 'setting', id: 'pin:' + APP.toLowerCase(), value: false });
  const none = { ...onMr, settingDefs: settingDefs([]) };
  assert.match(reduceDash(none, { t: 'char', ch: 'P' }, frame(w, none).ctx, NOW).ui.flash ?? '', /no local checkout of lokki-app\/lokki-caisse known/);
});

test('settings: a Projects section lists known projects with pinned on / off; unpinning removes the key and an emptied block only', () => {
  const known = [{ key: '~/delivery/lokki/lokki-caisse', projectPath: P }, { key: '~/delivery/lokki/LokkiApp', projectPath: APP }];
  const defs = settingDefs(known);
  const pins = projectPinDefs(known);
  assert.deepEqual(pins[0].path, ['projects', '~/delivery/lokki/lokki-caisse', 'gitlab', 'pinned']);
  assert.equal(pins[0].section, 'Projects');
  const cfg = { projects: { '~/delivery/lokki/LokkiApp': { gitlab: { pinned: true } } } };
  assert.deepEqual([settingValues(cfg, defs)[pinId(APP)], settingValues(cfg, defs)[pinId(P)]], [true, false]);
  const ui: UiState = { ...initialUi(), settings: { at: pinId(APP) }, settingDefs: defs, settingValues: settingValues(cfg, defs) };
  const lines = renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0 }, ui, { cols: 120, rows: 40 }, false);
  const at = lines.findIndex((l) => /^ Projects\s*$/.test(l));
  assert.ok(at > 0, 'a Projects heading: ' + lines.join('\n'));
  assert.match(lines[at + 1], /lokki-app\/lokki-caisse\s+false/);
  assert.match(lines[at + 2], /▸ lokki-app\/LokkiApp\s+true\s+\*/);
  assert.deepEqual(reduceDash(ui, { t: 'enter' }, [], NOW).action, { t: 'setting', id: pinId(APP), value: false });
  // the writer: on, then off (REMOVE) — other keys of the project survive, a block left empty goes
  const text = JSON.stringify({ projects: { '~/delivery/lokki/lokki-caisse': { gitlab: { ciFailures: { command: ['x'] } } } }, autoName: true }, null, 2) + '\n';
  const on = editConfigText(text, pins[0].path, true);
  assert.ok(on.ok && JSON.parse(on.text).projects['~/delivery/lokki/lokki-caisse'].gitlab.pinned === true);
  const off = editConfigText(on.ok ? on.text : '', pins[0].path, REMOVE);
  assert.deepEqual(off.ok && JSON.parse(off.text), JSON.parse(text), 'back to the file as it was');
  const lone = editConfigText(null, pins[1].path, true);
  const loneOff = editConfigText(lone.ok ? lone.text : '', pins[1].path, REMOVE);
  assert.deepEqual(loneOff.ok && JSON.parse(loneOff.text), {}, 'a project block created by the pin goes with it');
});

test('known projects: config keys as written, then session checkouts as "~/…"; one per GitLab path; GitHub checkouts left out', () => {
  const home = process.env.HOME ?? '';
  const g = (root: string, origin: string): GitFs => ({ repoRoot: root, mainRoot: root, worktree: null, branch: 'master', originUrl: origin });
  const fs: Record<string, GitFs> = {
    '/abs/caisse': g('/abs/caisse', 'git@gitlab.com:lokki-app/lokki-caisse.git'),
    [home + '/delivery/lokki/LokkiApp']: g(home + '/delivery/lokki/LokkiApp', 'git@gitlab.com:lokki-app/LokkiApp.git'),
    '/w/wt': { ...g('/w/wt', 'git@gitlab.com:lokki-app/lokki-caisse.git'), mainRoot: '/abs/caisse' },
    '/gh': g('/gh', 'git@github.com:a/b.git'),
  };
  const list = knownProjects({ projects: { '/abs/caisse': {} } }, ['/w/wt', home + '/delivery/lokki/LokkiApp', '/gh'], (cwd) => fs[cwd] ?? null);
  assert.deepEqual(list, [{ key: '/abs/caisse', projectPath: P }, { key: '~/delivery/lokki/LokkiApp', projectPath: APP }]);
});

// ---------- master health: manual waiting is healthy ----------

test('master ⏸: a pipeline blocked on a manual job shows the measured pause glyph, tone ok, and never enters the attention queue', () => {
  assert.equal(PAUSE, '⏸', 'one column wide here (else "‖")');
  const refs = (s: PipelineRef['status'][]) => s.map((status, i) => ({ id: i, iid: i, status, sha: 's' + i, ref: 'master', webUrl: 'https://gitlab.com/' + P + '/-/pipelines/' + i, createdAt: NOW, updatedAt: NOW } as unknown as PipelineRef));
  const h = masterHealth(refs(['manual', 'success', 'failed']));
  assert.deepEqual([h.glyphs, h.tone], ['⏸ ✓ ✗', 'ok']);
  const t = { key: 'master:' + P, ref: { kind: 'master' as const, id: P }, url: undefined, text: 'lokki-caisse master ' + h.glyphs, tone: h.tone };
  assert.deepEqual(attentionQueue([], {}, [t]), [], 'healthy: not a red master');
  assert.equal(attentionQueue([], {}, [{ ...t, tone: masterHealth(refs(['failed', 'manual'])).tone }]).length, 1, 'a red head still is');
});

// ---------- the watcher: pinned projects first ----------

test('watcher: with 0 open MRs, a pinned project\'s default branch is read first within the read budget', async () => {
  const calls: string[] = [];
  const pipes = readFileSync(new URL('./fixtures/gitlab/pipelines-master5.real.json', import.meta.url), 'utf8');
  const glab = { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => {
    const last = args[args.length - 1];
    calls.push(last);
    const body = /pipelines/.test(last) ? pipes : '[]';
    return { code: 0, stdout: 'HTTP/2.0 200 X\r\n\r\n' + body, stderr: '' };
  } };
  const proj = (pp: string, pinned: boolean) => ({ root: '/nowhere/' + pp, projectPath: pp, cfg: pinned ? { pinned: true } : {} });
  const next = { username: 'me', fetchedAt: NOW, mrs: [] };
  await afterFleetLot3({ glab, now: NOW, prev: null, next, events: [], cfg: DEFAULT_GITLAB, projects: [proj('g/a', false), proj('g/b', false), proj(APP, true)] });
  const firstPipes = calls.find((c) => /pipelines/.test(c)) ?? '';
  assert.match(firstPipes, /lokki-app%2FLokkiApp/, 'pinned first: ' + calls.join(' | '));
});
