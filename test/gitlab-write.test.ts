import assert from 'node:assert/strict';
import { test } from 'node:test';
import { glabWrite, writeRefusal } from '../src/gitlab/glab.ts';
import { WRITES_OFF, openOrCopy, writeAction, writeRequest, type WriteKind } from '../src/gitlab/write.ts';
import type { CliResult, RunCli } from '../src/project/forge.ts';

const TITLE = "feat(catalogue): show each exemplaire's condition as a pill and let the item sheet record stock moves";
const PROJECT = 'lokki-app/lokki-caisse';
const ENC = encodeURIComponent(PROJECT);
const MR = { iid: 219, projectPath: PROJECT, title: TITLE, draft: false, webUrl: 'https://gitlab.com/lokki-app/lokki-caisse/-/merge_requests/219' };
const MR_DRAFT = { ...MR, draft: true, title: 'Draft: ' + TITLE };
const MR_PATH = 'projects/' + ENC + '/merge_requests/219';
const DISCUSSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function fake(reply: () => CliResult = () => ({ code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{}', stderr: '' })): { run: RunCli; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (_bin, args) => { calls.push(args); return reply(); } };
}
const deps = (f: { run: RunCli }, writeActions: boolean) => ({ glab: { run: f.run, bin: '/x/glab' }, writeActions });

const CASES: Array<{ kind: WriteKind; mr: typeof MR; arg: string | null; argv: string[]; flash: RegExp }> = [
  { kind: 'draft', mr: MR, arg: null, argv: ['api', '-i', '-X', 'PUT', MR_PATH, '-f', 'title=Draft: ' + TITLE], flash: /^!219 marked as draft$/ },
  { kind: 'reviewer', mr: MR, arg: '@bob', argv: ['api', '-i', '-X', 'POST', MR_PATH + '/notes', '-f', 'body=/assign_reviewer @bob'], flash: /^asked @bob to review !219$/ },
  { kind: 'label-add', mr: MR, arg: ' needs-qa ', argv: ['api', '-i', '-X', 'PUT', MR_PATH, '-f', 'add_labels=needs-qa'], flash: /^added label needs-qa to !219$/ },
  { kind: 'label-remove', mr: MR, arg: 'needs-qa', argv: ['api', '-i', '-X', 'PUT', MR_PATH, '-f', 'remove_labels=needs-qa'], flash: /^removed label needs-qa from !219$/ },
  { kind: 'resolve', mr: MR, arg: DISCUSSION, argv: ['api', '-i', '-X', 'PUT', MR_PATH + '/discussions/' + DISCUSSION, '-f', 'resolved=true'], flash: /^resolved thread on !219$/ },
];

for (const c of CASES) {
  test('writeAction ' + c.kind + ': off => no call and WRITES_OFF', async () => {
    const f = fake();
    const r = await writeAction(c.kind, c.mr, c.arg, deps(f, false));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(r, { ok: false, flash: WRITES_OFF });
  });
  test('writeAction ' + c.kind + ': on => exactly the expected argv', async () => {
    const f = fake();
    const r = await writeAction(c.kind, c.mr, c.arg, deps(f, true));
    assert.deepEqual(f.calls, [c.argv]);
    assert.equal(r.ok, true);
    assert.match(r.flash, c.flash);
  });
}

test('draft toggles: a draft title loses its prefix in every spelling and the flash says ready', async () => {
  for (const t of ['Draft: x', 'draft:x', '[Draft] x', '(DRAFT) x', '  Draft:   x']) {
    const req = writeRequest('draft', { ...MR_DRAFT, title: t }, null);
    assert.deepEqual(req, { method: 'PUT', path: MR_PATH, fields: { title: 'x' } });
  }
  const f = fake();
  const r = await writeAction('draft', MR_DRAFT, null, deps(f, true));
  assert.deepEqual(f.calls, [['api', '-i', '-X', 'PUT', MR_PATH, '-f', 'title=' + TITLE]]);
  assert.equal(r.flash, '!219 marked ready');
});

test('writeRequest: a bad or missing argument is an error and writeAction makes no call', async () => {
  const bad: Array<[WriteKind, string | null]> = [
    ['reviewer', null], ['reviewer', ''], ['reviewer', '@'], ['reviewer', 'bo b'], ['reviewer', 'bob\nx'], ['reviewer', '@@bob'], ['reviewer', 'a'.repeat(256)],
    ['label-add', null], ['label-add', '   '], ['label-add', 'a,b'], ['label-add', 'a\nb'],
    ['label-remove', null], ['label-remove', ''], ['label-remove', 'a,b'], ['label-remove', 'a\nb'],
    ['resolve', null], ['resolve', 'xyz'], ['resolve', 'abc123'], ['resolve', '../merge'], ['resolve', 'g'.repeat(16)], ['resolve', 'a'.repeat(65)],
  ];
  for (const [kind, arg] of bad) {
    const req = writeRequest(kind, MR, arg);
    assert.ok('error' in req && req.error.length > 0, kind + ' ' + JSON.stringify(arg));
    const f = fake();
    const r = await writeAction(kind, MR, arg, deps(f, true));
    assert.deepEqual(f.calls, [], kind + ' ' + JSON.stringify(arg));
    assert.equal(r.ok, false);
    assert.match(r.flash, /^could not /);
  }
});

test('writeRefusal allows exactly four endpoints (the fourth: the manual retry of one job, owner decision 2026-11-27)', () => {
  assert.equal(writeRefusal('PUT', MR_PATH), null);
  assert.equal(writeRefusal('POST', MR_PATH + '/notes'), null);
  assert.equal(writeRefusal('PUT', MR_PATH + '/discussions/' + DISCUSSION), null);
  assert.equal(writeRefusal('POST', 'projects/' + ENC + '/jobs/18434651140/retry'), null);
});

test('writeRefusal refuses merge, rebase, play, a pipeline retry, cancel, trains, other methods and look-alikes of the job retry', () => {
  const p = 'projects/' + ENC + '/';
  const refused: Array<[string, string]> = [
    ['POST', p + 'merge_requests/219/merge'],
    ['PUT', p + 'merge_requests/219/merge'],
    ['PUT', p + 'merge_requests/219/rebase'],
    ['POST', p + 'merge_requests/219/approve'],
    ['POST', p + 'jobs/1/play'],
    ['PUT', p + 'jobs/1/retry'],
    ['GET', p + 'jobs/1/retry'],
    ['POST', p + 'jobs/1/retry/'],
    ['POST', p + 'jobs/1/retry?force=true'],
    ['POST', p + 'jobs/abc/retry'],
    ['POST', p + 'jobs/1/cancel'],
    ['POST', p + 'jobs/1/erase'],
    ['POST', 'projects/group/project/jobs/1/retry'],
    ['POST', p + 'jobs/1/retry/../play'],
    ['post', p + 'jobs/1/retry'],
    ['POST', p + 'pipelines/1/cancel'],
    ['POST', p + 'pipelines/1/retry'],
    ['POST', p + 'merge_trains/merge_requests/219'],
    ['GET', MR_PATH],
    ['DELETE', MR_PATH],
    ['PATCH', MR_PATH],
    ['POST', MR_PATH],
    ['PUT', MR_PATH + '/notes'],
    ['POST', MR_PATH + '/discussions/' + DISCUSSION],
    ['PUT', MR_PATH + '?merge_when_pipeline_succeeds=true'],
    ['PUT', MR_PATH + '/'],
    ['PUT', 'projects/group/project/merge_requests/219'],
    ['PUT', 'projects/' + ENC + '/merge_requests/abc'],
    ['PUT', p + 'merge_requests/219/discussions/xyz'],
    ['PUT', 'graphql'],
    ['put', MR_PATH + '/merge'],
  ];
  for (const [m, path] of refused) assert.ok(writeRefusal(m, path), m + ' ' + path);
});

test('glabWrite: off never calls the runner; on still applies the endpoint fence', async () => {
  const f = fake();
  const off = await glabWrite('PUT', MR_PATH, { title: 'x' }, { run: f.run, bin: '/x/glab', writeActions: false });
  assert.equal(off.status, 'refused');
  const merge = await glabWrite('POST', MR_PATH + '/merge', {}, { run: f.run, bin: '/x/glab', writeActions: true });
  assert.equal(merge.status, 'refused');
  const retry = await glabWrite('POST', 'projects/1/jobs/1/retry', {}, { run: f.run, bin: '/x/glab', writeActions: true });
  assert.equal(retry.status, 'refused');
  assert.deepEqual(f.calls, []);
});

test('glabWrite: a value with a newline or NUL is refused, and a value starting with @ is sent raw with -f', async () => {
  const f = fake();
  for (const v of ['a\nb', 'a\rb', 'a\0b']) {
    const r = await glabWrite('PUT', MR_PATH, { title: v }, { run: f.run, bin: '/x/glab', writeActions: true });
    assert.equal(r.status, 'refused');
  }
  assert.deepEqual(f.calls, []);
  await glabWrite('POST', MR_PATH + '/notes', { body: '@/etc/passwd' }, { run: f.run, bin: '/x/glab', writeActions: true });
  assert.deepEqual(f.calls, [['api', '-i', '-X', 'POST', MR_PATH + '/notes', '-f', 'body=@/etc/passwd']]);
});

test('writeAction: a title with a newline is refused through the flash, no call', async () => {
  const f = fake();
  const r = await writeAction('draft', { ...MR, title: 'a\nb' }, null, deps(f, true));
  assert.deepEqual(f.calls, []);
  assert.equal(r.ok, false);
  assert.match(r.flash, /^could not /);
});

test('writeAction: an auth answer says so, once, with no retry; other failures carry the error', async () => {
  const auth = fake(() => ({ code: 1, stdout: 'HTTP/2.0 401 Unauthorized\r\n\r\n{"message":"401 Unauthorized"}', stderr: 'glab: 401 Unauthorized' }));
  const r = await writeAction('label-add', MR, 'x', deps(auth, true));
  assert.equal(auth.calls.length, 1);
  assert.equal(r.ok, false);
  assert.match(r.flash, /^could not add label x to !219: .*auth/i);
  const nf = fake(() => ({ code: 1, stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"404 Not found"}', stderr: '' }));
  const r2 = await writeAction('resolve', MR, DISCUSSION, deps(nf, true));
  assert.equal(nf.calls.length, 1);
  assert.match(r2.flash, /^could not resolve thread on !219: /);
});

test('openOrCopy works whatever writeActions says and never needs a runner', () => {
  assert.deepEqual(openOrCopy('open', MR).argv, ['open', MR.webUrl]);
  const c = openOrCopy('copy-url', MR);
  assert.deepEqual(c.argv, ['pbcopy']);
  assert.equal(c.stdin, MR.webUrl);
  assert.ok(c.flash.length > 0);
  for (const kind of ['open', 'copy-url'] as const) {
    for (const webUrl of ['http://gitlab.com/x', 'file:///etc/passwd', '-a Calc', '']) {
      const r = openOrCopy(kind, { iid: 219, webUrl });
      assert.deepEqual(r.argv, []);
      assert.ok(r.flash.length > 0);
    }
  }
});
