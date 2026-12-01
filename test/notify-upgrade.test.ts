import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, resolveConfig, type Config } from '../src/config.ts';
import { decide, needsBody, subtitleFor, type DecideInput } from '../src/notify/decide.ts';
import { burstStep, burstSummary, BURST_GROUP } from '../src/notify/burst.ts';
import { escalationDue, processEscalations } from '../src/notify/escalate.ts';
import { afplayArgs, soundFile, speakText } from '../src/notify/sound.ts';
import { appendInbox, markInboxRead, parseInbox, readInbox, unreadCount } from '../src/notify/inbox.ts';
import { focusOnFrom, sharingFrom, smartQuiet } from '../src/notify/smart-quiet.ts';
import { AlerterBackend, alerterArgs, alerterOutcome, runAlertAct, TerminalNotifierBackend, type AlertAct, type NotifyBackend, type PostArgs } from '../src/notify/backend.ts';
import { runNotify } from '../src/notify/run.ts';
import { alerterCheck, smartQuietCheck } from '../src/install/doctor.ts';
import { reviewNudges, waitedText, workingMs } from '../src/gitlab/rules.ts';
import { processLot3Alerts } from '../src/gitlab/lot3-alerts.ts';
import { appendFleetEvents } from '../src/gitlab/cache.ts';
import { writeTodos } from '../src/gitlab/lot3-cache.ts';
import type { FleetEvent, Todo } from '../src/gitlab/types.ts';
import { readShown, writeShown } from '../src/state/runtime.ts';
import { writeRecord } from '../src/state/store.ts';
import type { TabInfo } from '../src/reconcile.ts';
import type { TerminalAdapter } from '../src/terminal/adapter.ts';
import { initialUi, reduceDash, toCtx, type DashCtx, type UiState } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { newToast } from '../src/dash/toast.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { SETTINGS } from '../src/dash/config-edit.ts';
import type { InboxEntry } from '../src/notify/inbox.ts';
import { cleanup, run, T0, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; process.env.SWITCHBOARD_CLAUDE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; delete process.env.SWITCHBOARD_CLAUDE_DIR; });

class FakeBackend implements NotifyBackend {
  readonly name = 'terminal-notifier' as const;
  posts: PostArgs[] = [];
  removes: string[] = [];
  async post(a: PostArgs) { this.posts.push(a); return {}; }
  async remove(g: string) { this.removes.push(g); }
}

const base: DecideInput = { state: 'needs-you', reason: { kind: 'permission', detail: 'pnpm test:e2e --shard 3', tool: 'Bash' }, unseen: false, since: 5, title: 'caisse-refund', lastMessage: null, tabFrontmost: false, quiet: false, cfg: DEFAULT_CONFIG, shown: null };

/* ---------- 1. richer banner ---------- */

test('banner: subtitle "project · branch · 14m turn", needs-you body names the tool and its command, done = first line', () => {
  const d = decide({ ...base, context: { project: 'lokki-caisse', branch: 'fix/refund-method', turnMs: 14 * 60_000 } });
  assert.ok(d.action === 'post');
  if (d.action !== 'post') return;
  assert.equal(d.subtitle, 'lokki-caisse · fix/refund-method · 14m turn');
  assert.equal(d.message, 'permission · Bash: pnpm test:e2e --shard 3');
  assert.equal(d.title, 'caisse-refund needs you');
  const done = decide({ ...base, state: 'done', unseen: true, reason: null, lastMessage: '\n  Refund method fixed,   specs green  \nmore', context: { project: 'p' } });
  assert.ok(done.action === 'post' && done.message === 'Refund method fixed, specs green' && done.subtitle === 'p');
  assert.equal(decide(base).action === 'post' && 'subtitle' in decide(base), false, 'no context: no subtitle');
  assert.equal(subtitleFor({ project: null, branch: null, turnMs: 400 }), null, 'nothing known, under a second: no subtitle');
  assert.equal(subtitleFor({ turnMs: 65 * 60_000 }), '1h05 turn');
  assert.equal(needsBody({ kind: 'permission', detail: 'Bash {"x":1}', tool: 'Bash' }), 'permission · Bash {"x":1}', 'a detail that already names the tool is not prefixed twice');
  assert.equal(needsBody({ kind: 'question', detail: 'Which base?', tool: 'AskUserQuestion' }), 'question · Which base?');
  assert.ok(needsBody({ kind: 'permission', detail: 'x'.repeat(400) }).length <= 175, 'a long command is clipped');
});

/* ---------- 2. burst grouping ---------- */

test('burst: the first alert posts alone with its sound; the next ones within the window fold into one summary, one sound per urgency', () => {
  const W = 10_000;
  const a = burstStep(null, { id: 's1', kind: 'done', name: 'api', at: T0 }, T0, W);
  assert.equal(a.mode, 'single');
  assert.equal(a.playSound, true);
  const b = burstStep(a.next, { id: 's2', kind: 'done', name: 'web', at: T0 + 3000 }, T0 + 3000, W);
  assert.equal(b.mode, 'summary');
  assert.equal(b.playSound, false, 'a done after a done: no second sound');
  assert.deepEqual(b.removeGroups, ['s1'], 'the banner posted alone goes, the summary replaces it');
  const c = burstStep(b.next, { id: 's3', kind: 'needs-you', name: 'caisse-refund', at: T0 + 6000 }, T0 + 6000, W);
  assert.equal(c.playSound, true, 'more urgent than anything sounded: it sounds');
  assert.deepEqual(c.removeGroups, [], 'removed once');
  const s = burstSummary(c.next.items);
  assert.equal(s.title, '1 needs you (caisse-refund) · 2 done');
  assert.equal(s.focus, 's3', 'a click goes to the most urgent');
  assert.equal(s.message, 'caisse-refund, web, api');
  const again = burstStep(c.next, { id: 's1', kind: 'done', name: 'api', at: T0 + 7000 }, T0 + 7000, W);
  assert.equal(again.next.items.length, 3, 'a session posting again replaces its own item');
  const later = burstStep(c.next, { id: 's4', kind: 'done', name: 'x', at: T0 + 30_000 }, T0 + 30_000, W);
  assert.equal(later.mode, 'single', 'past the window: a new burst');
});

const tab = (over: Partial<TabInfo> = {}): TabInfo => ({ windowId: 1, tabIndex: 1, tty: 'ttys009', title: 'x', selected: true, windowFrontmost: false, appFrontmost: true, ...over });
const adapter = (): TerminalAdapter => ({ name: 'fake', async listTabs() { return [tab()]; }, async focusTab() { return true; }, async setTitle() { return true; }, async frontmostTty() { return null; } } as TerminalAdapter);

test('runNotify: two sessions done within the window → the second posts the summary (one sound), both reach the inbox', async () => {
  const b = new FakeBackend();
  const sounds: Array<string | null> = [];
  const cfg = resolveConfig({ notifications: { settleSeconds: 0 } });
  const mk = (id: string) => { const r = { ...run([['UserPromptSubmit'], ['Stop', { last_assistant_message: id + ' finished' }]]), sessionId: id, pid: 1, tty: 'ttys00' + id.slice(1) }; writeRecord(r); return r; };
  const r1 = mk('s1');
  const r2 = mk('s2');
  const deps = { adapter: adapter(), backend: b, cfg, sleep: async () => {}, sound: (n: string | null) => { sounds.push(n); }, branchOf: () => 'feat/x', now: () => Date.now() };
  await runNotify('s1', r1.since, deps);
  await runNotify('s2', r2.since, deps);
  assert.deepEqual(b.posts.map((p) => p.group), ['s1', BURST_GROUP]);
  assert.equal(b.posts[0].subtitle, 'proj · feat/x · 1s turn');
  assert.match(b.posts[1].title, /^2 done$/);
  assert.deepEqual(b.removes, ['s1']);
  assert.deepEqual(sounds, ['Glass'], 'one sound for the burst');
  assert.deepEqual(readInbox().map((e) => [e.kind, e.session]), [['done', 's1'], ['done', 's2']]);
  assert.equal(readShown().s2.kind, 'done', 'each session still owns its shown entry');
  const off = new FakeBackend();
  const r3 = mk('s3');
  await runNotify('s3', r3.since, { ...deps, backend: off, cfg: resolveConfig({ notifications: { settleSeconds: 0, burstSeconds: 0 } }) });
  assert.deepEqual(off.posts.map((p) => p.group), ['s3'], 'burstSeconds 0: never folded');
});

/* ---------- 3. escalation ---------- */

test('escalationDue: 3 then 10 minutes, each once, a late check posts only the latest step, never loops', () => {
  const m = [3, 10];
  assert.equal(escalationDue(2 * 60_000, m, 0), null);
  assert.equal(escalationDue(3 * 60_000, m, 0), 1);
  assert.equal(escalationDue(5 * 60_000, m, 1), null);
  assert.equal(escalationDue(10 * 60_000, m, 1), 2);
  assert.equal(escalationDue(60 * 60_000, m, 2), null);
  assert.equal(escalationDue(12 * 60_000, m, 0), 2, 'watcher came up late: one post, the latest step');
  assert.equal(escalationDue(60 * 60_000, [], 0), null);
});

test('processEscalations: an unanswered needs-you re-posts at 3 and 10 min with the escalation sound, then stops; an answered one never does', async () => {
  const r = { ...run([['UserPromptSubmit'], ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm x' } }]]), pid: 1, tty: 'ttys002' };
  writeRecord(r);
  writeShown({ s1: { kind: 'needs-you', since: r.since, backend: 'x', postedAt: r.since, message: 'permission · Bash: pnpm x' } });
  const b = new FakeBackend();
  const sounds: Array<string | null> = [];
  const said: string[] = [];
  const cfg = resolveConfig({ notifications: { speak: true } });
  const at = (min: number) => processEscalations({ backend: b, cfg, now: r.since + min * 60_000, quiet: false, sound: (n) => { sounds.push(n); }, say: (t) => { said.push(t); } });
  assert.deepEqual(await at(2), []);
  assert.deepEqual(await at(3), ['s1']);
  assert.deepEqual(await at(4), [], 'step 1 posted once');
  assert.deepEqual(await at(10), ['s1']);
  assert.deepEqual(await at(30), [], 'no step after the last');
  assert.equal(b.posts.length, 2);
  assert.match(b.posts[0].title, /still needs you \(3m\)/);
  assert.equal(b.posts[0].message, 'permission · Bash: pnpm x');
  assert.equal(b.posts[0].group, 's1', 'replaces the session\'s own banner');
  assert.deepEqual(sounds, ['Funk', 'Funk']);
  assert.equal(said.length, 2);
  assert.equal(readShown().s1.escalated, 2);
  // answered: the record left needs-you
  writeShown({ s1: { kind: 'needs-you', since: r.since, backend: 'x', postedAt: r.since } });
  writeRecord({ ...r, state: 'working', since: r.since + 1 });
  assert.deepEqual(await at(5), []);
  // switched off
  writeRecord(r);
  assert.deepEqual(await processEscalations({ backend: b, cfg: resolveConfig({ notifications: { escalate: false } }), now: r.since + 5 * 60_000, quiet: false }), []);
  // quiet without needs-you in quietAllows holds it
  assert.deepEqual(await processEscalations({ backend: b, cfg: resolveConfig({ quietAllows: [] }), now: r.since + 5 * 60_000, quiet: true }), []);
});

/* ---------- 4. sounds ---------- */

test('sounds: system first, then ~/Library/Sounds (aiff, wav, m4a, caf); names only; volume becomes afplay -v; say gets words only', () => {
  const files = new Set(['/System/Library/Sounds/Hero.aiff', '/h/Library/Sounds/Ding.wav', '/h/Library/Sounds/Hero.m4a']);
  const exists = (p: string) => files.has(p);
  assert.equal(soundFile('Hero', { exists, home: '/h' }), '/System/Library/Sounds/Hero.aiff');
  assert.equal(soundFile('Ding', { exists, home: '/h' }), '/h/Library/Sounds/Ding.wav');
  assert.equal(soundFile('Nope', { exists, home: '/h' }), null);
  assert.equal(soundFile('../../etc/x', { exists: () => true, home: '/h' }), null, 'never a path');
  assert.equal(soundFile(null), null);
  assert.deepEqual(afplayArgs('/f.aiff', 1), ['/f.aiff']);
  assert.deepEqual(afplayArgs('/f.aiff', 0.4), ['-v', '0.40', '/f.aiff']);
  assert.deepEqual(afplayArgs('/f.aiff', 7), ['/f.aiff']);
  assert.equal(speakText('caisse-refund needs you'), 'caisse refund needs you');
  assert.equal(speakText('--rm -rf; $(x)'), 'rm rf x', 'no option, no shell text');
  const d = DEFAULT_CONFIG.notifications.sounds;
  assert.deepEqual([d.pipelineFailed, d.mrMerged, d.deployedStaging, d.releasedProduction, d.escalation], ['Basso', 'Purr', 'Pop', 'Hero', 'Funk']);
});

test('gitlab sounds: deployed to staging, released to production and merged each play their own; a review request waiting too long is nudged once a day', async () => {
  const b = new FakeBackend();
  const sounds: Array<string | null> = [];
  const NOW = Date.UTC(2026, 10, 30, 10); // a Monday
  // every kind as a banner, none folded: this test is about each banner's own sound and badge
  const loud = resolveConfig({ notifications: { burstSeconds: 0, banners: { merged: 'banner', review: 'banner', 'release-staging': 'banner' } } }) as Config;
  const d = { backend: b, cfg: loud, records: [], projects: [], sound: (n: string | null) => { sounds.push(n); }, now: NOW };
  await processLot3Alerts(d); // first run: sets the cursor
  const evs: FleetEvent[] = [
    { id: 'r1', at: NOW, type: 'release-deployed', mr: '', projectPath: 'g/caisse', env: 'staging', version: 'v1', job: 'deploy:staging', url: 'https://gitlab.com/g/caisse/-/jobs/1' },
    { id: 'r2', at: NOW, type: 'release-deployed', mr: '', projectPath: 'g/app', env: 'production', version: 'v2', job: 'deploy:prod', url: 'https://gitlab.com/g/app/-/jobs/2' },
    { id: 'm1', at: NOW, type: 'mr-merge-confirmed', mr: 'g/app!5', iid: 5, title: 'feat', url: 'https://gitlab.com/g/app/-/merge_requests/5', projectPath: 'g/app', sourceBranch: 'feat/x', targetBranch: 'master' },
  ];
  appendFleetEvents(evs, 100);
  const todo = (over: Partial<Todo>): Todo => ({ id: 1, action: 'review_requested', targetType: 'MergeRequest', targetIid: 9781, projectPath: 'g/caisse', title: 'Refund method', url: 'https://gitlab.com/g/caisse/-/merge_requests/9781', state: 'pending', createdAt: NOW - 5 * 86_400_000, author: 'bob', targetAuthor: 'bob', ...over });
  writeTodos({ fetchedAt: NOW, todos: [todo({}), todo({ id: 2, targetIid: 1, createdAt: NOW - 3600_000 }), todo({ id: 3, action: 'mentioned', targetIid: 2 })] });
  await processLot3Alerts(d);
  assert.deepEqual(sounds, ['Pop', 'Hero', 'Purr']);
  const nudges = b.posts.filter((p) => /for your review/.test(p.title));
  assert.equal(nudges.length, 1, 'only the review request older than reviewNudgeHours');
  assert.match(nudges[0].title, /^!9781 has waited \d+[dh] for your review$/);
  assert.equal(nudges[0].open, 'https://gitlab.com/g/caisse/-/merge_requests/9781');
  assert.deepEqual(b.posts[0].link, { url: 'https://gitlab.com/g/caisse/-/jobs/1', label: 'Open' });
  assert.deepEqual(b.posts.slice(0, 3).map((p) => (p.image ?? '').split('/').pop()), ['deployed-staging.png', 'released-production.png', 'merged.png'], 'each GitLab banner carries the badge of what happened');
  assert.equal((nudges[0].image ?? '').split('/').pop(), 'review.png');
  await processLot3Alerts({ ...d, now: NOW + 3600_000 });
  assert.equal(b.posts.filter((p) => /for your review/.test(p.title)).length, 1, 'once a day per MR');
  assert.deepEqual(readInbox().map((e) => e.kind), ['release', 'release', 'merged', 'review'], 'every GitLab banner reaches the inbox');
  const off = new FakeBackend();
  await processLot3Alerts({ ...d, backend: off, cfg: resolveConfig({ notifications: { reviewNudgeHours: 0, banners: { review: 'banner' } } }), now: NOW + 2 * 86_400_000 });
  assert.equal(off.posts.length, 0, 'reviewNudgeHours 0: no nudge');
});

test('review wait: weekends left out when asked; text in hours then days', () => {
  const fri18 = Date.UTC(2026, 10, 27, 18);
  const mon10 = Date.UTC(2026, 10, 30, 10);
  assert.equal(workingMs(fri18, mon10, true, 0), 16 * 3600_000);
  assert.equal(workingMs(fri18, mon10, false, 0), 64 * 3600_000);
  assert.equal(workingMs(mon10, fri18, true, 0), 0);
  assert.equal(waitedText(5 * 3600_000), '5h');
  assert.equal(waitedText(50 * 3600_000), '2d');
  const t = (id: number, createdAt: number | null): Todo => ({ id, action: 'review_requested', targetType: 'MergeRequest', targetIid: id, projectPath: 'g/p', title: 't', url: '', state: 'pending', createdAt, author: '', targetAuthor: '' });
  assert.deepEqual(reviewNudges([t(1, fri18), t(2, mon10 - 3600_000), t(3, null)], 12, true, mon10, 0).map((x) => x.todo.id), [1]);
  assert.deepEqual(reviewNudges([t(1, fri18)], 24, true, mon10, 0), [], '16 working hours is under 24');
  assert.deepEqual(reviewNudges([t(1, fri18)], 0, true, mon10, 0), []);
});

/* ---------- 6. inbox ---------- */

test('inbox: appended newest last, capped, read flags, a torn line skipped', () => {
  for (let i = 0; i < 5; i++) appendInbox({ at: T0 + i, kind: 'done', title: 't' + i, body: 'b', session: 's' + i }, 3);
  const list = readInbox();
  assert.deepEqual(list.map((e) => e.title), ['t2', 't3', 't4']);
  assert.equal(unreadCount(list), 3);
  assert.equal(markInboxRead([list[0].id]), 1);
  assert.equal(unreadCount(readInbox()), 2);
  assert.equal(markInboxRead('all'), 2);
  assert.equal(unreadCount(readInbox()), 0);
  assert.deepEqual(parseInbox('{"id":"a","at":1,"title":"x"}\n{oops\n').map((e) => e.id), ['a']);
});

/* ---------- 7. action buttons ---------- */

test('alerter: Focus plus Open MR / Open job buttons, runs detached through sb alert-act, and acts on what was pressed', async () => {
  const a: AlertAct = { bin: '/opt/homebrew/bin/alerter', group: 'ci:s1', title: 'T', message: 'M', subtitle: 'S', focus: 's1', link: { url: 'https://gitlab.com/x/-/jobs/1', label: 'Open job' }, persistent: false };
  const args = alerterArgs(a);
  assert.deepEqual(args.slice(0, 8), ['-title', 'T', '-message', 'M', '-group', 'ci:s1', '-subtitle', 'S']);
  assert.equal(args[args.indexOf('-actions') + 1], 'Focus,Open job');
  assert.ok(args.includes('-timeout'), 'a banner that is not persistent ends its waiting process');
  assert.ok(!alerterArgs({ ...a, persistent: true }).includes('-timeout'));
  assert.deepEqual(alerterOutcome('Focus\n', a), { t: 'focus', id: 's1' });
  assert.deepEqual(alerterOutcome('@CONTENTCLICKED', a), { t: 'focus', id: 's1' });
  assert.deepEqual(alerterOutcome('Open job', a), { t: 'open', url: 'https://gitlab.com/x/-/jobs/1' });
  assert.deepEqual(alerterOutcome('@CONTENTCLICKED', { link: a.link }), { t: 'open', url: a.link!.url }, 'no session: a click opens the page');
  assert.equal(alerterOutcome('@TIMEOUT', a), null);
  assert.equal(alerterOutcome('Dismiss', a), null);
  const launched: AlertAct[] = [];
  const be = new AlerterBackend('/bin/alerter', (p) => launched.push(p));
  await be.post({ group: 'ci:s1', title: 'T', message: 'M', persistent: false, focus: 's1', link: { url: 'https://gitlab.com/mr/1', label: 'Open MR' } });
  await be.post({ group: 'gl:x', title: 'T', message: 'M', persistent: false, open: 'javascript:alert(1)' });
  assert.equal(launched[0].focus, 's1');
  assert.deepEqual(launched[0].link, { url: 'https://gitlab.com/mr/1', label: 'Open MR' });
  assert.equal(launched[1].link, undefined, 'only http(s) links');
  await be.post({ group: 'gl:todo:7', title: 'T', message: 'M', persistent: false });
  await be.post({ group: 'sess-9', title: 'T', message: 'M', persistent: false });
  assert.equal(launched[2].focus, undefined, 'a GitLab group is not a session to focus');
  assert.equal(launched[3].focus, 'sess-9');
  // the payload's binary is never trusted: without the alerter this module finds, nothing runs
  let ran = false;
  assert.equal(runAlertAct(Buffer.from(JSON.stringify({ ...a, bin: '/tmp/evil' })).toString('base64'), { run: () => { ran = true; return ''; } }), 2);
  assert.equal(ran, false);
  assert.equal(runAlertAct('%%%'), 2);
  assert.match(alerterCheck(null).detail, /brew install vjeantet\/tap\/alerter/);
  assert.equal(alerterCheck('/opt/homebrew/bin/alerter').level, 'ok');
});

test('terminal-notifier gets -subtitle when there is one', async () => {
  const calls: string[][] = [];
  const b = new TerminalNotifierBackend('/bin/tn', (_b, args) => { calls.push(args); return 0; }, { name: 'osascript', async post() { throw new Error('no fallback'); }, async remove() {} });
  await b.post({ group: 'g', title: 'T', message: 'M', persistent: false, subtitle: 'proj · main' });
  await b.post({ group: 'g', title: 'T', message: 'M', persistent: false });
  assert.equal(calls[0][calls[0].indexOf('-subtitle') + 1], 'proj · main');
  assert.ok(!calls[1].includes('-subtitle'));
});

/* ---------- 8. smart quiet ---------- */

test('smart quiet: a Focus assertion or a sharing process makes it quiet; unreadable Focus degrades and sb doctor says so', () => {
  const on = JSON.stringify({ data: [{ storeAssertionRecords: [{ assertionDetails: { assertionDetailsModeIdentifier: 'com.apple.donotdisturb.mode.default' } }] }] });
  const off = JSON.stringify({ data: [{ storeInvalidationRecords: [{}] }] });
  assert.equal(focusOnFrom(on), true);
  assert.equal(focusOnFrom(off), false);
  assert.equal(focusOnFrom('not json'), false);
  assert.equal(sharingFrom(['/sbin/launchd', '/Applications/zoom.us.app/Contents/Frameworks/CptHost.app/Contents/MacOS/CptHost']), 'Zoom screen share');
  assert.equal(sharingFrom(['/System/Library/PrivateFrameworks/RemoteManagement.framework/XPCServices/ScreenSharingSubscriber.xpc/Contents/MacOS/ScreenSharingSubscriber']), null, 'the always-on subscriber is not a share');
  const cfg = DEFAULT_CONFIG;
  assert.equal(smartQuiet(cfg, T0, { readFile: () => on, ps: () => [] }), 'Focus is on');
  assert.equal(smartQuiet(cfg, T0, { readFile: () => off, ps: () => ['/x/screensharingd'] }), 'screen sharing');
  assert.equal(smartQuiet(cfg, T0, { readFile: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); }, ps: () => [] }), null, 'unreadable: not quiet');
  assert.equal(smartQuiet(resolveConfig({ notifications: { smartQuiet: false } }), T0, { readFile: () => on, ps: () => [] }), null, 'off in config');
  assert.equal(smartQuiet(cfg, T0), null, 'a test run never probes the real machine');
  assert.equal(smartQuietCheck(true, { focus: null, sharing: null, focusError: 'EPERM' }).level, 'warn');
  assert.match(smartQuietCheck(true, { focus: null, sharing: null, focusError: 'EPERM' }).detail, /Full Disk Access/);
  assert.match(smartQuietCheck(true, { focus: true, sharing: null }).detail, /quiet now: Focus is on/);
});

/* ---------- 5 / 6. the dashboard: toast, bell, inbox ---------- */

const entry = (over: Partial<InboxEntry>): InboxEntry => ({ id: 'e1', at: T0, kind: 'needs-you', title: 'caisse-refund needs you', body: 'permission · Bash: pnpm test', session: 's1', read: false, ...over });

test('toast: the newest new notification toasts once; a needs-you rings the bell once; older than the dashboard never toasts', () => {
  const shown = new Set<string>();
  const n = { toastSeconds: 5, bell: true };
  const list = [entry({ id: 'e2', at: T0 + 10, kind: 'done', title: 'api is done' }), entry({ id: 'e1', at: T0 + 5 }), entry({ id: 'old', at: T0 - 1 })];
  const a = newToast(list, shown, T0, T0 + 20, n);
  assert.equal(a.toast?.id, 'e2');
  assert.equal(a.toast?.until, T0 + 20 + 5000);
  assert.equal(a.bell, true);
  const b = newToast(list, shown, T0, T0 + 30, n);
  assert.deepEqual(b, { toast: null, bell: false }, 'each notification once');
  assert.equal(newToast([entry({ id: 'e3', kind: 'done', at: T0 + 40 })], shown, T0, T0 + 41, n).bell, false, 'only a needs-you rings');
  assert.equal(newToast([entry({ id: 'e4', at: T0 + 50 })], shown, T0, T0 + 51, { toastSeconds: 5, bell: false }).bell, false, 'bell off');
  assert.equal(newToast([entry({ id: 'e5', at: T0 + 60 })], shown, T0, T0 + 61, { toastSeconds: 0, bell: true }).toast, null, 'toast off');
});

const ctxWith = (inbox: InboxEntry[]): DashCtx => ({ ...toCtx([]), inbox });

test('toast keys: enter goes there (marks it read via the action), esc dismisses; an expired toast leaves enter alone', () => {
  const toast = { id: 'e1', kind: 'needs-you', title: 't', body: 'b', session: 's1', until: T0 + 5000 };
  const ui: UiState = { ...initialUi(), toast };
  const go = reduceDash(ui, { t: 'enter' }, ctxWith([]), T0 + 1000);
  assert.deepEqual(go.action, { t: 'inbox-open', id: 'e1', session: 's1', url: null });
  assert.equal(go.ui.toast, null);
  const esc = reduceDash(ui, { t: 'esc' }, ctxWith([]), T0 + 1000);
  assert.equal(esc.action, null);
  assert.equal(esc.ui.toast, null);
  const late = reduceDash(ui, { t: 'enter' }, ctxWith([]), T0 + 9000);
  assert.notDeepEqual(late.action, go.action, 'expired: enter does what it always does');
  const other = reduceDash(ui, { t: 'char', ch: 'j' }, ctxWith([]), T0 + 1000);
  assert.ok(other.ui.toast, 'other keys leave the toast up');
});

test('inbox: N opens it on the newest, ↓ moves, enter goes there, a marks all read, esc / N close; listed in the ? menu and the ACTIONS panel', () => {
  const list = [entry({ id: 'e2', title: 'api is done', kind: 'done', session: 's2' }), entry({ id: 'e1', session: undefined, url: 'https://gitlab.com/mr/1', read: true })];
  const ctx = ctxWith(list);
  const open = reduceDash(initialUi(), { t: 'char', ch: 'N' }, ctx, T0);
  assert.deepEqual(open.ui.inbox, { at: 'e2' });
  const down = reduceDash(open.ui, { t: 'down' }, ctx, T0);
  assert.deepEqual(down.ui.inbox, { at: 'e1' });
  const go = reduceDash(down.ui, { t: 'enter' }, ctx, T0);
  assert.deepEqual(go.action, { t: 'inbox-open', id: 'e1', session: null, url: 'https://gitlab.com/mr/1' });
  assert.equal(go.ui.inbox, null);
  assert.deepEqual(reduceDash(open.ui, { t: 'char', ch: 'a' }, ctx, T0).action, { t: 'inbox-read-all' });
  assert.equal(reduceDash(open.ui, { t: 'esc' }, ctx, T0).ui.inbox, null);
  assert.equal(reduceDash(open.ui, { t: 'char', ch: 'N' }, ctx, T0).ui.inbox, null);
  assert.ok(panelEntries(initialUi(), ctx).some((e) => e.key === 'N' && e.short === 'inbox'), 'the ACTIONS panel lists N');
});

test('dashboard frame: "✉ 1" in the header, the toast as a top line, the inbox full width with unread in bold', () => {
  const list = [entry({ id: 'e2', title: 'api is done', kind: 'done', session: 's2' }), entry({ id: 'e1', read: true })];
  const ctx = ctxWith(list);
  const inp: LayoutInput = { items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now: T0, peek: [], hiddenArchived: 0, ctx };
  const withToast = layoutFrame(inp, { ...initialUi(), toast: { id: 'e2', kind: 'done', title: 'api is done', body: 'all green', session: 's2', until: T0 + 5000 } }, { cols: 100, rows: 20 }, false);
  assert.match(withToast.lines[0], /✉ 1/);
  assert.match(withToast.lines[1], /● api is done · all green\s+⏎ go {2}esc ✕/);
  const expired = layoutFrame({ ...inp, now: T0 + 6000 }, { ...initialUi(), toast: { id: 'e2', kind: 'done', title: 'api is done', body: '', until: T0 + 5000 } }, { cols: 100, rows: 20 }, false);
  assert.ok(!expired.lines.some((l) => /● api is done/.test(l)), 'gone once expired');
  const inbox = layoutFrame(inp, { ...initialUi(), inbox: { at: null } }, { cols: 100, rows: 20 }, true);
  assert.equal(inbox.geo.overlay, 'inbox');
  const body = inbox.lines.join('\n');
  assert.match(body, /\x1b\[1mapi is done/, 'unread in bold');
  assert.ok(!/\x1b\[1mcaisse-refund needs you/.test(body), 'read entries are not bold');
  assert.equal(inbox.geo.entries.length, 2);
});

test('settings screen lists every new notification setting', () => {
  const ids = SETTINGS.map((d) => d.id);
  for (const k of ['backend', 'volume', 'speak', 'burstSeconds', 'escalate', 'smartQuiet', 'bell', 'toastSeconds', 'reviewNudgeHours', 'reviewNudgeWorkingHours']) assert.ok(ids.includes('notifications.' + k), k);
});
