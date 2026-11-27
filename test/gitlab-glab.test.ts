import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { FLEET_QUERY, durationsQuery, fetchFleet, fetchTraceTail } from '../src/gitlab/api.ts';
import { glabGraphql, glabRest, refusal, splitHeaders } from '../src/gitlab/glab.ts';
import type { CliResult, RunCli } from '../src/project/forge.ts';

const T = 1_795_700_000_000;
function fake(reply: (args: string[]) => CliResult): { run: RunCli; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (_bin, args) => { calls.push(args); return reply(args); } };
}
const http = (status: number, body: string, headers: Record<string, string> = {}) =>
  'HTTP/2.0 ' + status + ' X\r\n' + Object.entries(headers).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n' + body;

test('read-only fence: non-GET REST and GraphQL mutations are refused unless writeActions', () => {
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
    assert.match(refusal({ method: m, path: 'projects/1/pipelines/2/retry' }, false) ?? '', /disabled/);
    assert.equal(refusal({ method: m, path: 'projects/1/pipelines/2/retry' }, true), null);
  }
  assert.equal(refusal({ method: 'GET', path: 'todos' }, false), null);
  assert.match(refusal({ graphql: 'mutation { mergeRequestSetDraft(input: {}) { errors } }' }, false) ?? '', /mutation/);
  assert.match(refusal({ graphql: '  # c\nMutation X { a }' }, false) ?? '', /mutation/i);
  assert.match(refusal({ graphql: 'subscription { x }' }, false) ?? '', /disabled/);
  assert.equal(refusal({ graphql: FLEET_QUERY }, false), null);
  assert.match(refusal({ method: 'GET', path: '--paginate' }, false) ?? '', /bad path/);
  assert.match(refusal({ method: 'GET', path: 'graphql' }, false) ?? '', /glabGraphql/);
});

test('a refused call never reaches glab', async () => {
  const f = fake(() => ({ code: 0, stdout: '{}', stderr: '' }));
  const r = await glabRest('projects/1/pipelines/2/cancel', { run: f.run, bin: '/x/glab' }, 'POST');
  assert.equal(r.status, 'refused');
  const g = await glabGraphql('mutation { a }', { run: f.run, bin: '/x/glab' });
  assert.equal(g.status, 'refused');
  assert.deepEqual(f.calls, []);
});

test('REST always passes -X GET and -i; GraphQL sends the query as a raw -f field', async () => {
  const f = fake(() => ({ code: 0, stdout: http(200, '[]'), stderr: '' }));
  await glabRest('todos?state=pending', { run: f.run, bin: '/x/glab' });
  await glabGraphql(FLEET_QUERY, { run: f.run, bin: '/x/glab' });
  assert.deepEqual(f.calls[0], ['api', '-i', '-X', 'GET', 'todos?state=pending']);
  assert.deepEqual(f.calls[1], ['api', 'graphql', '-i', '-f', 'query=' + FLEET_QUERY]);
});

test('without an injected runner, tests never spawn the real glab', async () => {
  const r = await glabRest('todos', { bin: '/opt/homebrew/bin/glab' });
  assert.equal(r.status, 'refused');
});

test('splitHeaders reads status, headers and body; a bare body passes through', () => {
  const s = splitHeaders(http(200, '{"a":1}', { 'RateLimit-Remaining': '42' }));
  assert.equal(s.httpStatus, 200);
  assert.equal(s.headers['ratelimit-remaining'], '42');
  assert.equal(s.body, '{"a":1}');
  assert.deepEqual(splitHeaders('{"a":1}'), { httpStatus: null, headers: {}, body: '{"a":1}' });
  assert.equal(splitHeaders('HTTP/1.1 204 No Content\n\n').body, '');
});

test('failures are classified: 401 auth, 429 with Retry-After, 404, generic', async () => {
  const deps = (stdout: string, stderr: string, code = 1) => ({ run: fake(() => ({ code, stdout, stderr })).run, bin: '/x/glab', now: () => T });
  const auth = await glabRest('todos', deps(http(401, '{"message":"401 Unauthorized"}'), 'glab: 401 Unauthorized'));
  assert.equal(auth.status, 'auth');
  const noHeaders = await glabRest('todos', deps('', 'glab: 401 Unauthorized (HTTP 401)'));
  assert.equal(noHeaders.status, 'auth');
  const rl = await glabRest('todos', deps(http(429, '{}', { 'Retry-After': '120' }), 'HTTP 429'));
  assert.equal(rl.status, 'rate-limited');
  assert.equal(rl.holdUntil, T + 120_000);
  assert.equal((await glabRest('todos', deps(http(404, '{"message":"404 Not found"}'), ''))).status, 'not-found');
  assert.equal((await glabRest('todos', deps(http(403, '{}'), ''))).status, 'forbidden');
  assert.equal((await glabRest('todos', deps('', 'dial tcp: i/o timeout'))).status, 'error');
  const spent = await glabRest('todos', deps(http(200, '[]', { 'RateLimit-Remaining': '0', 'RateLimit-Reset': String((T + 60_000) / 1000) }), '', 0));
  assert.equal(spent.status, 'ok');
  assert.equal(spent.holdUntil, T + 60_000);
  assert.equal(spent.rateLimitRemaining, 0);
});

test('fetchFleet: a GraphQL answer without data is an error, never a parsed empty fleet', async () => {
  const run = fake(() => ({ code: 0, stdout: http(200, '{"errors":[{"message":"boom"}]}'), stderr: '' })).run;
  const r = await fetchFleet({ run, bin: '/x/glab' }, T);
  assert.equal(r.value, null);
  assert.equal(r.result.status, 'error');
});

test('fetchTraceTail returns plain text through the tail cleaner', async () => {
  const run = fake(() => ({ code: 0, stdout: http(200, '\x1b[31mred\x1b[0m\nsection_start:1:step_script\r\x1b[0Kdone token=abc\n'), stderr: '' })).run;
  const r = await fetchTraceTail('g/p', 5, { run, bin: '/x/glab' });
  assert.equal(r.value?.text, 'red\ndone token=[REDACTED]');
  assert.equal(r.result.body, null);
});

test('fetchFleet: errors[] next to data is a failed read, never a half-trusted fleet', async () => {
  const body = JSON.parse(readFileSync(new URL('./fixtures/gitlab/fleet.real.json', import.meta.url), 'utf8'));
  const run = fake(() => ({ code: 0, stdout: http(200, JSON.stringify({ ...body, errors: [{ message: 'partial failure' }] })), stderr: '' })).run;
  const r = await fetchFleet({ run, bin: '/x/glab' }, T);
  assert.equal(r.value, null);
  assert.equal(r.result.status, 'error');
  assert.match(r.result.error ?? '', /partial failure/);
  assert.ok((await fetchFleet({ run: fake(() => ({ code: 0, stdout: http(200, JSON.stringify(body)), stderr: '' })).run, bin: '/x/glab' }, T)).value, 'without errors the same payload parses');
});

test('GraphQL mutations and subscriptions are refused always, but only as operations: a word inside a string, alias or variable name is a read', async () => {
  assert.match(refusal({ graphql: 'mutation { a }' }, true) ?? '', /mutation/);
  assert.match(refusal({ graphql: 'subscription { x }' }, true) ?? '', /disabled/);
  assert.match(refusal({ graphql: 'query { a } mutation M { b }' }, false) ?? '', /mutation/, 'a second operation in the document');
  assert.match(refusal({ graphql: 'fragment F on T { a }\n  # c\nMutation X { a }' }, false) ?? '', /mutation/i);
  assert.equal(refusal({ graphql: 'query { project(fullPath: "g/mutation-app") { mr: pipelines(ref: "feat/subscription") { nodes { id } } } }' }, false), null);
  assert.equal(refusal({ graphql: '# mutation in a comment\nquery Q($mutation: String) { a(x: """ mutation { b } """) { mutation: id } }' }, false), null);
  assert.equal(refusal({ graphql: durationsQuery('g/mutation', ['feat/mutation-x', 'subscription']) }, false), null);
  const f = fake(() => ({ code: 0, stdout: '{}', stderr: '' }));
  const g = await glabGraphql('mutation { a }', { run: f.run, bin: '/x/glab', writeActions: true });
  assert.equal(g.status, 'refused');
  assert.deepEqual(f.calls, []);
  const r = await glabGraphql(durationsQuery('g/mutation', ['feat/mutation-x']), { run: fake(() => ({ code: 0, stdout: http(200, '{"data":{"project":{}}}'), stderr: '' })).run, bin: '/x/glab' });
  assert.equal(r.status, 'ok');
});
