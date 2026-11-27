import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { alignedRow, ccSplit, headingLine, paintGlyphs, REF_W } from '../src/dash/glrow.ts';
import { headerLine, masterRowLine, mrRowLine, renderDashboard, type GlHealth } from '../src/dash/layout.ts';
import { emptyHistory, glItems, masterPhrase, type GlTabData } from '../src/dash/gltab.ts';
import { laneRows, laneViews, paintSpans, type LaneView } from '../src/dash/lane.ts';
import { commitTitle, readableTitle } from '../src/gitlab/release-read.ts';
import type { MasterFacts, SectionLine } from '../src/gitlab/lot3.ts';
import { initialUi, type UiState } from '../src/dash/keys.ts';
import { stripSgr, visibleWidth } from '../src/dash/text.ts';
import { caisseMr, NOW } from './glgraph-fixture.ts';
import { CAISSE, caisseWorld, failAs, masterRaw, ownerOf, settle, setJob } from './release-world.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir('sb-read-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const plain = (_c: string, s: string) => s;
/** A real SGR painter, and its output shown as "<32>✓</>" to assert on (widths stay true). */
const ansi = (c: string, s: string) => '\x1b[' + c + 'm' + s + '\x1b[0m';
const show = (s: string) => s.replace(/\x1b\[0m/g, '</>').replace(/\x1b\[([\d;]+)m/g, '<$1>');
const APP = 'lokki-app/LokkiApp';
const facts = (o: Partial<MasterFacts> = {}): MasterFacts => ({ ref: 'master', glyphs: '✓✓✗⏸⏸', head: 'success', at: NOW - 20 * 60_000, gates: [], ...o });
const masterLine = (p: string, f: MasterFacts): SectionLine => ({ text: p.split('/').pop() + ' master ' + f.glyphs, tone: 'ok', ref: { kind: 'master', id: p }, project: p, master: f });
const gl = (m = caisseMr()) => ({ mr: m, ci: null, agent: null });

test('paintGlyphs colours the status glyphs and nothing else (✗ bold red, ⏸ green: healthy); the rest in its own code or as is', () => {
  assert.equal(show(paintGlyphs('release ✗ 13 failed', ansi)), 'release <1;31>✗</> 13 failed');
  assert.equal(show(paintGlyphs('✓✓✗⏸⏸', ansi)), '<32>✓</><32>✓</><1;31>✗</><32>⏸</><32>⏸</>');
  assert.equal(show(paintGlyphs('lint ✓ test 4/12', ansi, false, '90')), '<90>lint </><32>✓</><90> test 4/12</>');
  assert.equal(show(paintGlyphs('✓ ●', ansi, true)), '<90>✓</> <90>●</>', 'stale data: every glyph grey');
});

test('ccSplit: the conventional-commit type apart from the rest; anything else whole', () => {
  assert.deepEqual(ccSplit('feat: Boutique en ligne Atelier'), { type: 'feat', rest: 'Boutique en ligne Atelier' });
  assert.deepEqual(ccSplit('fix(api)!: wait for the lock'), { type: 'fix', rest: 'wait for the lock' });
  assert.deepEqual(ccSplit('[BEL 2.0] Donner un lien'), { type: '', rest: '[BEL 2.0] Donner un lien' });
  assert.deepEqual(ccSplit('ratio: 3:2 crops'), { type: 'ratio', rest: '3:2 crops' });
});

test('list rows: the MR row and the default-branch row share their columns (glyph, ref, title, strip, age), exactly the width', () => {
  for (const w of [40, 48, 60, 72]) {
    const mr = mrRowLine(gl(caisseMr(null as never, { title: 'feat: Boutique en ligne Atelier', iid: 9709 })) as never, false, w, plain, { now: NOW });
    const ms = masterRowLine(masterLine(APP, facts()), 'release ✗ 13 failed', false, w, plain, { now: NOW });
    assert.equal(visibleWidth(mr), w, mr);
    assert.equal(visibleWidth(ms), w, ms);
    assert.equal(mr.indexOf('!9709'), ms.indexOf('master'), 'the ref column');
    assert.equal(mr.indexOf('Boutique'), ms.indexOf('release'), 'the title column: ' + mr + ' / ' + ms);
    assert.equal(mr.indexOf('Boutique') - mr.indexOf('!9709'), REF_W + 2);
    assert.doesNotMatch(mr, /feat:/, 'the conventional-commit prefix stays in the detail');
    assert.match(ms, /✓✓✗⏸⏸ {4}20m$/, 'the strip then the age, right-aligned');
    assert.doesNotMatch(ms, /= green|LokkiApp/, 'no inline legend, no project name repeated');
  }
});

test('list rows: only the status glyphs are coloured, titles default, strips and ages dim', () => {
  const p = caisseMr().pipeline!;
  const mr = mrRowLine(gl(caisseMr({ ...p, status: 'success', stages: [] }, { title: 'feat: Boutique en ligne Atelier', iid: 9709 })) as never, false, 60, ansi, { now: NOW });
  assert.equal(visibleWidth(mr), 60);
  assert.match(show(mr), /^ {3}<32>✓<\/> !9709 {3}Boutique en ligne Atelier +<90> +\S*<\/>/, show(mr));
  const ms = masterRowLine(masterLine(APP, facts()), 'release ✗ 13 failed · 30 not in prod', false, 72, ansi, { now: NOW });
  assert.match(show(ms), /<32>✓<\/> master {2}release <1;31>✗<\/> 13 failed <90>·<\/> 30 not in prod +<32>✓<\/><32>✓<\/><1;31>✗<\/><32>⏸<\/><32>⏸<\/> {2}<90> {2}20m<\/>/, show(ms));
  const sel = masterRowLine(masterLine(APP, facts()), '', true, 60, ansi, { now: NOW });
  assert.match(show(sel), /^ {2}<1;36>▸<\/>/, 'the cursor');
});

test('project heading: a bold name on a dim thin rule, "pinned" at its end, exactly the width', () => {
  assert.equal(headingLine('LokkiApp', true, 40, plain), ' LokkiApp ' + '─'.repeat(23) + ' pinned');
  assert.equal(headingLine('lokki-caisse', false, 30, plain), ' lokki-caisse ' + '─'.repeat(16));
  assert.equal(show(headingLine('LokkiApp', true, 40, ansi)), ' <1>LokkiApp</> <90>' + '─'.repeat(23) + ' pinned</>');
});

test('masterPhrase: a failed release first, then a running chain, the gates the newest pipeline waits on, then the lane counts', () => {
  const lane = (o: Record<string, unknown>) => ({ lane: { chainInFlight: [], notOnStaging: [], notOnStagingKnown: true, candidate: null, ...o }, master: null }) as unknown as LaneView;
  const failed = (job: string) => ({ job, status: 'failed', pipeline: 'tag' });
  const cand = { known: true, notOnProduction: Array(30).fill({ sha: 'x', title: 't' }) };
  assert.equal(masterPhrase(facts(), lane({ chainInFlight: [failed('a'), failed('b')], candidate: cand })), 'release ✗ 2 failed · 30 not in prod');
  assert.equal(masterPhrase(facts(), lane({ chainInFlight: [failed('deploy:api:prod')] })), '✗ deploy:api:prod failed');
  assert.match(masterPhrase(facts(), lane({ failedRelease: { pipeline: 'tag', version: 'v1.237.0', jobs: ['deploy:api:prod'], at: NOW - 3600_000 } })), /^release v1\.237\.0 ✗ deploy:api:prod failed \d\d:\d\d$/);
  assert.match(masterPhrase(facts(), lane({ failedRelease: { pipeline: 'tag', version: 'v1.237.0', jobs: ['a', 'b'], at: null } })), /^release v1\.237\.0 ✗ 2 failed$/);
  assert.equal(masterPhrase(facts(), lane({ chainInFlight: [{ job: 'b', status: 'running', pipeline: 'master' }, { job: 'c', status: 'created', pipeline: 'master' }] })), '→ staging ●○');
  assert.equal(masterPhrase(facts({ head: 'manual', gates: ['approve:staging'] }), lane({ chainInFlight: [{ job: 'b', status: 'running', pipeline: 'master' }] })), '→ staging ●', 'a played gate is no longer waited on: the chain says it');
  assert.equal(masterPhrase(facts({ head: 'manual', gates: ['approve:staging'] }), lane({ notOnStaging: [{ sha: 'a' }, { sha: 'b' }] })), 'waits on approve:staging · 2 not on staging');
  assert.equal(masterPhrase(facts({ head: 'manual' }), { ...lane({}), master: { jobs: [{ name: 'release', status: 'manual', allowFailure: false }, { name: 'build:ios:preview', status: 'manual', allowFailure: true }] } } as never), 'waits on release', 'the lane\'s own read of the gate; an optional job is no gate');
  assert.equal(masterPhrase(facts()), '');
});

test('the list: no manual / deploys rows (the detail carries them), a blank line between projects, the master row aligned; the header names each project\'s strip', () => {
  const lines: SectionLine[] = [
    masterLine(APP, facts()),
    { text: '  deploys: 9785 ✓ 20m ago', dim: true, project: APP, detailOnly: true },
    masterLine(CAISSE, facts({ glyphs: '⏸⏸⏸⏸⏸', head: 'manual', gates: ['approve:staging'] })),
    { text: '  manual waiting on master #1384: approve:staging — play it yourself in GitLab', tone: 'wait', ref: { kind: 'manual', id: CAISSE }, project: CAISSE, detailOnly: true },
  ];
  const d: GlTabData = { mrs: [gl(caisseMr(undefined, { projectPath: APP, key: APP + '!9709', iid: 9709, title: 'feat: Boutique en ligne Atelier' })) as never], lines, counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [APP, CAISSE] };
  const items = glItems(d);
  assert.ok(!items.some((it) => it.kind === 'line' && it.line.detailOnly), 'detail-only lines are no list rows');
  assert.equal(items.find((it) => it.kind === 'line' && it.key === 'master:' + CAISSE && it.phrase === 'waits on approve:staging') !== undefined, true);
  const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'master:' + APP };
  const health: GlHealth = { master: { glyphs: '✓ ✓ ✗ ⏸ ⏸', tone: 'ok' }, masters: [{ project: 'LokkiApp', glyphs: '✓✓✗⏸⏸', tone: 'ok' }, { project: 'lokki-caisse', glyphs: '⏸⏸⏸⏸⏸', tone: 'ok' }], reviews: 0, ageMs: 1000, stale: 'fresh', auth: false };
  const out = renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, health, glTab: { items, data: d } }, ui, { cols: 160, rows: 20 }, false).map((l) => stripSgr(l));
  const list = out.map((l) => l.split('│')[0]);
  const h2 = list.findIndex((l) => /^ lokki-caisse ─+ pinned/.test(l));
  assert.ok(h2 > 0 && list[h2 - 1].trim() === '', 'a blank line before the second project:\n' + list.join('\n'));
  assert.match(list.find((l) => /^ LokkiApp ─/.test(l)) ?? '', /^ LokkiApp ─+ pinned *$/);
  assert.ok(list.some((l) => /^ {2}▸✓ master {2}.*✓✓✗⏸⏸ +20m *$/.test(l)), list.join('\n'));
  assert.ok(list.some((l) => /^ {3}⏸ master {2}waits on approve:staging +⏸⏸⏸⏸⏸ +20m *$/.test(l)), list.join('\n'));
  assert.ok(list.some((l) => /^ .{2}✗ !9709 {3}Boutique en ligne Atelier/.test(l)), list.join('\n'));
  assert.ok(!out.some((l) => /deploys:|manual waiting on|= green/.test(l)));
  assert.match(out[0], /LokkiApp ✓✓✗⏸⏸ {2}lokki-caisse ⏸⏸⏸⏸⏸/, 'the header names each strip');
});

test('the ? menu of the GitLab tab carries the glyph legend the rows no longer spell out', () => {
  const d: GlTabData = { mrs: [], lines: [masterLine(APP, facts())], counts: { reviews: 0, todos: 0 }, history: emptyHistory(), masterReports: {}, pinned: [APP] };
  const ui: UiState = { ...initialUi(), tab: 'gitlab', glSel: 'master:' + APP, menu: { q: '', cmd: null } as never };
  const frame = (u: UiState) => renderDashboard({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, glTab: { items: glItems(d), data: d } }, u, { cols: 200, rows: 30 }, false).join('\n');
  assert.match(frame(ui), /⏸ green, stopped on a manual job/);
  assert.doesNotMatch(frame({ ...ui, tab: 'agents' }), /⏸ green, stopped on a manual job/);
});

test('header: a single project keeps "master" and its strip; several are named, and under pressure keep their newest glyph only', () => {
  const base = { rows: [], queue: 0, pending: false, quota: { five: null, seven: null } as never, now: NOW };
  const one: GlHealth = { master: { glyphs: '✓ ✓ ✗', tone: 'ok' }, masters: [{ project: 'LokkiApp', glyphs: '✓✓✗', tone: 'ok' }], reviews: 0, ageMs: 1000, stale: 'fresh', auth: false };
  assert.match(headerLine({ ...base, health: one }, 200, plain), /│ master ✓✓✗ │/);
  const two: GlHealth = { ...one, masters: [{ project: 'LokkiApp', glyphs: '✓✓✗', tone: 'ok' }, { project: 'caisse', glyphs: '⏸⏸', tone: 'ok' }] };
  assert.match(headerLine({ ...base, health: two }, 200, plain), /│ LokkiApp ✓✓✗ {2}caisse ⏸⏸ │/);
  assert.match(show(headerLine({ ...base, health: two }, 200, ansi)), /LokkiApp <32>✓<\/><32>✓<\/><1;31>✗<\/>/);
  assert.match(headerLine({ ...base, health: two }, 34, plain), /LokkiApp ✓ {2}caisse ⏸/);
});

test('merge commits: the MR title from the message body; a stored "Merge branch" title reads as its branch in words', () => {
  const msg = "Merge branch 'chore/bel-20-donner-un-lien-422686f6' into 'master'\n\n[BEL 2.0] Donner un lien à chaque famille\n\nSee merge request lokki-app/LokkiApp!9747";
  assert.equal(commitTitle({ title: "Merge branch 'chore/bel-20-donner-un-lien-422686f6' into 'master'", message: msg }), '[BEL 2.0] Donner un lien à chaque famille');
  assert.equal(commitTitle({ title: "Merge branch 'x' into 'master'", message: "Merge branch 'x' into 'master'\n\nSee merge request a/b!1" }), "Merge branch 'x' into 'master'", 'no body line: the subject');
  assert.equal(commitTitle({ title: 'feat: x', message: 'feat: x\n\nbody' }), 'feat: x', 'not a merge commit: its own subject');
  assert.equal(readableTitle("Merge branch 'fix/bug-rp-bel-impossible-3d6686f6' into 'master'"), 'fix: bug rp bel impossible');
  assert.equal(readableTitle("Merge branch 'claukki-doc/mr-9699' into 'master'"), 'claukki doc/mr 9699');
  assert.equal(readableTitle('fix: x'), 'fix: x');
});

test('a release chain whose failed jobs share one verdict says it once, under the block', async () => {
  const raw = masterRaw();
  setJob(raw, 'approve:staging', { status: 'success' });
  failAs(raw, 'build:android:staging', NOW - 30_000);
  failAs(raw, 'build:macos:staging', NOW - 30_000);
  const r = await settle(caisseWorld({ master: raw, masterStatus: 'failed' }), [CAISSE]);
  const w = caisseWorld({ master: raw, masterStatus: 'failed' });
  const v = laneViews([CAISSE], r.state, w.beyond, NOW, ownerOf)[CAISSE];
  const rows = laneRows(v, NOW);
  assert.equal(rows.filter((x) => x.text.includes('verdict')).length, 1, rows.map((x) => x.text).join('\n'));
  assert.equal(rows.find((x) => x.text.includes('verdict'))!.text, '    verdict (all 2): fix (script_failure): do not retry · v reads a job\'s log · o opens it');
  assert.ok(rows.findIndex((x) => x.text.startsWith('RELEASE IN FLIGHT')) < rows.findIndex((x) => x.key?.startsWith('r:')), 'what is abnormal first: the chain above the rail');
});

test('paintSpans: pieces painted, clipped to the width with an ellipsis', () => {
  const s: Array<[string, string]> = [['● ', ''], ['f0caaff3 ', '90'], ['title', '']];
  assert.equal(show(paintSpans(s, ansi, 40)), '● <90>f0caaff3 </>title');
  assert.equal(stripSgr(paintSpans(s, ansi, 8)), '● f0caa…');
  assert.equal(visibleWidth(paintSpans(s, ansi, 8)), 8);
});
