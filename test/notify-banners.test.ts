import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, resolveConfig, type Config } from '../src/config.ts';
import { bannerMode, deliver } from '../src/notify/deliver.ts';
import { burstStep, burstSummary, BURST_GROUP } from '../src/notify/burst.ts';
import { readInbox } from '../src/notify/inbox.ts';
import type { NotifyBackend, PostArgs } from '../src/notify/backend.ts';
import { appendFleetEvents, writeFleetCache } from '../src/gitlab/cache.ts';
import { writeTodos } from '../src/gitlab/lot3-cache.ts';
import { isBotAuthor, reviewNudges } from '../src/gitlab/rules.ts';
import { processLot3Alerts } from '../src/gitlab/lot3-alerts.ts';
import type { FleetEvent, Todo } from '../src/gitlab/types.ts';
import { cleanup, T0, tempDir } from './helpers.ts';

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

const out = (over: Record<string, unknown> = {}) => ({ group: 'g', title: 't', message: 'm', persistent: false, kind: 'merged', sound: 'Purr', ...over });

test('banners: the defaults keep the FYI kinds in the inbox and every failure a banner', () => {
  const b = DEFAULT_CONFIG.notifications.banners;
  for (const k of ['merged', 'train-joined', 'train-slow', 'release-staging', 'review', 'stale', 'night']) assert.equal(bannerMode({ banners: b }, k), 'inbox', k);
  for (const k of ['needs-you', 'done', 'failed', 'ci-failed', 'train-dropped', 'train-jam', 'release-failed', 'release-production', 'todo', 'token']) assert.equal(bannerMode({ banners: b }, k), 'banner', k);
  assert.equal(bannerMode({}, 'merged'), 'banner', 'no table: a banner');
  assert.equal(bannerMode({ banners: { merged: 'bogus' } }, 'merged'), 'banner', 'an unknown value is a banner, never a lost alert');
  assert.equal(resolveConfig({ notifications: { banners: { done: 'inbox' } } }).notifications.banners.merged, 'inbox', 'a user table is merged over the defaults');
});

test('deliver: inbox keeps the line and drops the banner and the sound; off drops the inbox line too; policy overrides the kind', async () => {
  const sounds: Array<string | null> = [];
  const mk = (banners: Record<string, 'banner' | 'inbox' | 'off'>) => ({ backend: new FakeBackend(), cfg: resolveConfig({ notifications: { banners } }) as Config, now: T0, sound: (n: string | null) => { sounds.push(n); } });
  const a = mk({ merged: 'inbox' });
  const r = await deliver(out(), a);
  assert.equal(r.posted, 'inbox');
  assert.deepEqual([a.backend.posts.length, sounds, readInbox().map((e) => e.kind)], [0, [], ['merged']]);
  const b = mk({ merged: 'off' });
  assert.equal((await deliver(out({ title: 'x' }), b)).posted, 'off');
  assert.deepEqual([b.backend.posts.length, readInbox().length], [0, 1], 'off: nothing reached the inbox either');
  const c = mk({ release: 'off', 'release-production': 'banner' });
  assert.equal((await deliver(out({ kind: 'release', policy: 'release-production' }), c)).posted, 'single');
  assert.equal(c.backend.posts.length, 1);
  assert.deepEqual(sounds, ['Purr']);
});

test('burst: a GitLab alert folds with the others, one MR is one line, a click opens the most urgent, the summary takes down the banner by its own group', () => {
  const W = 10_000;
  const a = burstStep(null, { id: 'mr:g/app!5', kind: 'ci-failed', name: '!5', at: T0, group: 'ci:s1', focus: 's1', open: 'https://gitlab.com/job/1' }, T0, W);
  assert.equal(a.mode, 'single');
  const b = burstStep(a.next, { id: 'mr:g/app!6', kind: 'merged', name: '!6', at: T0 + 1000, group: 'gl:merged:g/app!6', focus: null, open: 'https://gitlab.com/mr/6' }, T0 + 1000, W);
  assert.equal(b.mode, 'summary');
  assert.deepEqual(b.removeGroups, ['ci:s1'], 'the CI banner is taken down by its group, not its MR id');
  assert.equal(b.playSound, false, 'a merge never sounds over a failure');
  const again = burstStep(b.next, { id: 'mr:g/app!5', kind: 'merged', name: '!5', at: T0 + 2000, group: 'gl:merged:g/app!5', focus: null }, T0 + 2000, W);
  assert.equal(again.next.items.length, 2, 'the same MR posting again replaces its own line');
  const s = burstSummary(b.next.items);
  assert.equal(s.title, '1 CI failed · 1 merged');
  assert.equal(s.focus, 's1', 'the click goes to the failing MR\'s session');
  const onlyUrl = burstSummary([{ id: 'mr:x', kind: 'ci-failed', name: '!9', at: T0, focus: null, open: 'https://gitlab.com/job/9' }, { id: 'mr:y', kind: 'merged', name: '!8', at: T0 + 1, focus: null }]);
  assert.deepEqual([onlyUrl.focus, onlyUrl.open], [undefined, 'https://gitlab.com/job/9'], 'no session: the click opens the page');
  assert.equal(burstSummary([{ id: 'a', kind: 'update', name: 'u', at: T0 }, { id: 'b', kind: 'done', name: 'x', at: T0 }]).title, '1 done · 1 other');
});

const NOW = Date.UTC(2026, 10, 30, 10);
const cache = (keys: string[]) => writeFleetCache({ fetchedAt: NOW, status: 'ok', fleet: { username: 'u', fetchedAt: NOW, mrs: keys.map((key) => ({ key })) as any }, attemptedAt: NOW, nextAt: NOW, holdUntil: null, consecutiveErrors: 0 });
const deps = (b: FakeBackend, banners: Record<string, 'banner' | 'inbox' | 'off'> = {}) => ({ backend: b, cfg: resolveConfig({ notifications: { banners } }) as Config, records: [], projects: [], sound: () => {}, now: NOW });

test('todo: a build-failed todo on an MR we watch is left to the CI alert; on an unknown MR, or any other todo, it posts', async () => {
  cache(['g/app!5']);
  const b = new FakeBackend();
  const d = deps(b);
  await processLot3Alerts(d);
  const todo = (id: string, action: string, mr: string): FleetEvent => ({ id, at: NOW, type: 'todo-new', mr, action, title: 'feat', url: 'https://gitlab.com/' + id, author: 'me', iid: 5 });
  appendFleetEvents([todo('t1', 'build_failed', 'g/app!5'), todo('t2', 'build_failed', 'g/other!9'), todo('t3', 'mentioned', 'g/app!5')], 100);
  const res = await processLot3Alerts(d);
  assert.deepEqual(res.map((a) => [a.event?.id, a.posted, a.why]), [['t1', false, 'ci alert'], ['t2', true, undefined], ['t3', true, undefined]].map(([i, p, w]) => [i, p, w]));
});

test('GitLab alerts folded: two production releases in one pass are one summary, the first banner goes, the inbox keeps both lines', async () => {
  cache([]);
  const b = new FakeBackend();
  const d = deps(b);
  await processLot3Alerts(d);
  const rel = (id: string, project: string): FleetEvent => ({ id, at: NOW, type: 'release-deployed', mr: '', projectPath: project, env: 'production', version: 'v1', job: 'deploy:prod', url: 'https://gitlab.com/' + project });
  appendFleetEvents([rel('r1', 'g/app'), rel('r2', 'g/caisse')], 100);
  await processLot3Alerts(d);
  assert.deepEqual(b.posts.map((p) => p.group), ['gl:release:r1', BURST_GROUP]);
  assert.equal(b.posts[1].title, '2 released');
  assert.deepEqual(b.removes, ['gl:release:r1']);
  assert.equal(readInbox().length, 2);
});

test('one MR is one banner: a todo then its merge in one pass leaves only the latest on screen', async () => {
  cache([]);
  const b = new FakeBackend();
  const d = deps(b, { merged: 'banner' });
  await processLot3Alerts(d);
  appendFleetEvents([
    { id: 't1', at: NOW, type: 'todo-new', mr: 'g/app!5', action: 'mentioned', title: 'feat', url: 'https://gitlab.com/t1', author: 'bob', iid: 5 },
    { id: 'm1', at: NOW, type: 'mr-merge-confirmed', mr: 'g/app!5', iid: 5, title: 'feat', url: 'https://gitlab.com/mr/5', projectPath: 'g/app', sourceBranch: 'feat/x', targetBranch: 'master' },
  ], 100);
  await processLot3Alerts(d);
  assert.deepEqual(b.posts.map((p) => p.group), ['gl:todo:t1', 'gl:merged:m1'], 'each posts alone: the burst has one line');
  assert.deepEqual(b.removes, ['gl:todo:t1'], 'the todo banner is taken down when its MR posts again');
  assert.equal(readInbox().length, 2);
});

test('release: staging is an inbox line by default, production a banner', async () => {
  cache([]);
  const b = new FakeBackend();
  const d = deps(b);
  await processLot3Alerts(d);
  appendFleetEvents([{ id: 'r1', at: NOW, type: 'release-deployed', mr: '', projectPath: 'g/app', env: 'staging', version: 'v1', job: 'deploy:staging' }], 100);
  await processLot3Alerts(d);
  assert.equal(b.posts.length, 0);
  assert.equal(readInbox().length, 1);
});

test('review nudges skip merge requests written by a bot', () => {
  assert.equal(isBotAuthor('project_75951082_bot_e2cfad7e6d1955'), true);
  assert.equal(isBotAuthor('group_12_bot_ab'), true);
  assert.equal(isBotAuthor('renovate-bot'), true);
  assert.equal(isBotAuthor('abbot'), false);
  assert.equal(isBotAuthor('henri'), false);
  const t = (id: number, over: Partial<Todo>): Todo => ({ id, action: 'review_requested', targetType: 'MergeRequest', targetIid: id, projectPath: 'g/p', title: 't', url: '', state: 'pending', createdAt: NOW - 5 * 86_400_000, author: 'bob', targetAuthor: 'bob', ...over });
  const got = reviewNudges([t(1, { targetAuthor: 'project_75951082_bot_e2cf', author: 'project_75951082_bot_e2cf' }), t(2, {}), t(3, { targetAuthor: '', author: 'group_1_bot_x' })], 24, true, NOW, 0);
  assert.deepEqual(got.map((x) => x.todo.id), [2]);
});
