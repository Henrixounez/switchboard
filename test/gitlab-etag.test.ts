import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FLEET_QUERY } from '../src/gitlab/api.ts';
import { ETAG_MAX_BODY, ETAG_MAX_ENTRIES, etagDir, etagEligible, readEtag, writeEtag } from '../src/gitlab/etag.ts';
import { glabRest } from '../src/gitlab/glab.ts';
import { parseFleet } from '../src/gitlab/parse.ts';
import type { CliResult, RunCli } from '../src/project/forge.ts';

process.env.SWITCHBOARD_STATE_DIR = mkdtempSync(join(tmpdir(), 'sb-etag-'));
beforeEach(() => rmSync(etagDir(), { recursive: true, force: true }));

const T = 1_795_700_000_000;
function fake(reply: (args: string[], n: number) => CliResult): { run: RunCli; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (_bin, args) => { calls.push(args); return reply(args, calls.length); } };
}
const http = (status: number, body: string, headers: Record<string, string> = {}) =>
  'HTTP/2.0 ' + status + ' X\r\n' + Object.entries(headers).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n' + body;
// what glab 1.x really does on a conditional GET that matches (measured 2026-12-09): exit 1, the status line and headers, no body, "glab: HTTP 304" on stderr
const NOT_MODIFIED: CliResult = { code: 1, stdout: http(304, '', { Etag: 'W/"abc"', 'Ratelimit-Remaining': '1940' }), stderr: 'glab: HTTP 304\n' };

const BRANCH = 'projects/lokki-app%2Flokki-caisse/repository/branches/master';
const BRANCH_BODY = { name: 'master', commit: { id: 'c71c5528355f4ad39102a739e5de2ada00000000' } };
const ok200 = (body: unknown, etag = 'W/"abc"') => ({ code: 0, stdout: http(200, JSON.stringify(body), { Etag: etag, 'Ratelimit-Remaining': '1943' }), stderr: '' });

test('a 304 gives back the stored body as the same ok result a full answer gives, with the fresh headers', async () => {
  const f = fake((_a, n) => (n === 1 ? ok200(BRANCH_BODY) : NOT_MODIFIED));
  const first = await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  assert.equal(first.status, 'ok');
  assert.ok(!f.calls[0].includes('-H'), 'nothing stored yet: no If-None-Match');
  const second = await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 60_000 });
  const i = f.calls[1].indexOf('-H');
  assert.deepEqual(f.calls[1].slice(i, i + 2), ['-H', 'If-None-Match: W/"abc"']);
  assert.equal(f.calls[1].at(-1), BRANCH);
  assert.equal(second.status, 'ok');
  assert.equal(second.httpStatus, 200);
  assert.deepEqual(second.body, BRANCH_BODY);
  assert.equal(second.headers['ratelimit-remaining'], '1940', 'the headers are the 304 ones');
  assert.equal(second.rateLimitRemaining, 1940);
  assert.equal(second.error, undefined);
});

test('a 304 that carries a spent rate limit still sets holdUntil', async () => {
  const f = fake((_a, n) => (n === 1 ? ok200(BRANCH_BODY) : { code: 1, stdout: http(304, '', { Etag: 'W/"abc"', 'Ratelimit-Remaining': '0', 'Ratelimit-Reset': '1795700600' }), stderr: '' }));
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  const r = await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 1000 });
  assert.equal(r.status, 'ok');
  assert.equal(r.holdUntil, 1_795_700_600_000);
});

test('a 200 after a stored answer replaces it (the next conditional read uses the new etag)', async () => {
  const f = fake((_a, n) => ok200({ n }, 'W/"e' + n + '"'));
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  const second = await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 1000 });
  assert.deepEqual(second.body, { n: 2 });
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 2000 });
  assert.ok(f.calls[2].includes('If-None-Match: W/"e2"'));
});

test('only the exact path is revalidated', async () => {
  const f = fake(() => ok200(BRANCH_BODY));
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  await glabRest(BRANCH.replace('master', 'staging'), { run: f.run, bin: 'glab', now: () => T });
  assert.ok(!f.calls[1].includes('-H'));
});

test('outside the allowlist, or with a Range header, or in a moving time window: no validator is sent or stored', async () => {
  const f = fake(() => ok200(BRANCH_BODY));
  const mr = 'projects/lokki-app%2Flokki-caisse/merge_requests/277';
  const win = 'projects/lokki-app%2Flokki-caisse/pipelines?ref=master&updated_after=2026-12-01T00:00:00Z&per_page=100';
  for (const p of [mr, win]) {
    await glabRest(p, { run: f.run, bin: 'glab', now: () => T });
    await glabRest(p, { run: f.run, bin: 'glab', now: () => T });
  }
  const trace = 'projects/lokki-app%2Flokki-caisse/jobs/18809032828/trace';
  await glabRest(trace, { run: f.run, bin: 'glab', now: () => T }, 'GET', { Range: 'bytes=-1000' });
  await glabRest(trace, { run: f.run, bin: 'glab', now: () => T }, 'GET', { Range: 'bytes=-1000' });
  assert.ok(f.calls.every((a) => !a.some((x) => x.startsWith('If-None-Match'))));
  assert.equal(existsSync(etagDir()), false, 'nothing was stored');
  for (const p of [mr, win, trace]) assert.equal(etagEligible('GET', p, p === trace ? { Range: 'bytes=-1' } : {}), false);
});

test('the allowlist covers the polled reads', () => {
  const P = 'projects/lokki-app%2Flokki-caisse/';
  for (const p of [P + 'repository/branches/master', P + 'pipelines?ref=master&per_page=20', P + 'pipelines?scope=tags&per_page=1', P + 'deployments?order_by=updated_at&sort=desc&per_page=50',
    P + 'repository/commits?ref_name=master&per_page=100&first_parent=true', P + 'repository/commits/abc123/refs?type=branch&per_page=100', P + 'merge_trains?scope=active&per_page=50',
    P + 'jobs/18809032828/trace', P + 'merge_requests/277/pipelines?per_page=10', P + 'pipelines/3175897965/jobs?include_retried=true&per_page=100', 'todos?state=pending&per_page=50']) {
    assert.equal(etagEligible('GET', p, {}), true, p);
  }
  for (const p of [P + 'merge_requests/277', P + 'merge_requests/277/discussions?per_page=100', P + 'pipelines/1/test_report', P + 'jobs/1/artifacts/proof.md', P + 'jobs?scope[]=success&per_page=100']) {
    assert.equal(etagEligible('GET', p, {}), false, p);
  }
  assert.equal(etagEligible('POST', P + 'merge_trains?scope=active', {}), false);
});

test('never stored: a non-200, an answer without an etag, a body over 1 MB', async () => {
  const miss = await glabRest(BRANCH, { run: fake(() => ({ code: 1, stdout: http(404, '{"message":"404 Branch Not Found"}', { Etag: 'W/"x"' }), stderr: '' })).run, bin: 'glab', now: () => T });
  assert.equal(miss.status, 'not-found');
  await glabRest(BRANCH, { run: fake(() => ({ code: 0, stdout: http(200, JSON.stringify(BRANCH_BODY)), stderr: '' })).run, bin: 'glab', now: () => T });
  await glabRest(BRANCH, { run: fake(() => ok200({ pad: 'x'.repeat(ETAG_MAX_BODY) })).run, bin: 'glab', now: () => T });
  await glabRest(BRANCH, { run: fake(() => ({ code: 0, stdout: http(206, JSON.stringify(BRANCH_BODY), { Etag: 'W/"p"' }), stderr: '' })).run, bin: 'glab', now: () => T });
  assert.equal(readEtag(BRANCH, T), null);
  assert.equal(existsSync(etagDir()) ? readdirSync(etagDir()).length : 0, 0);
});

test('a failure with a stored answer is a failure, never the stored body', async () => {
  const f = fake((_a, n) => (n === 1 ? ok200(BRANCH_BODY) : { code: 1, stdout: http(404, '{"message":"404 Branch Not Found"}'), stderr: '' }));
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  const r = await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 1000 });
  assert.equal(r.status, 'not-found');
  assert.notDeepEqual(r.body, BRANCH_BODY);
});

test('a corrupt, foreign or 24 h old entry is ignored and the read is a plain one', async () => {
  const f = fake(() => ok200(BRANCH_BODY));
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T });
  const file = join(etagDir(), readdirSync(etagDir())[0]);
  assert.ok(readEtag(BRANCH, T + 1000));
  assert.equal(readEtag(BRANCH, T + 24 * 3_600_000 + 1), null, 'older than 24 h');
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 25 * 3_600_000 });
  assert.ok(!f.calls[1].includes('-H'), 'the old answer is not offered for revalidation');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, T + 25 * 3_600_000, 'a 200 refreshes it');
  writeFileSync(file, '{not json');
  assert.equal(readEtag(BRANCH, T + 25 * 3_600_000), null);
  await glabRest(BRANCH, { run: f.run, bin: 'glab', now: () => T + 25 * 3_600_000 });
  assert.ok(!f.calls[2].includes('-H'));
  writeFileSync(file, JSON.stringify({ etag: 'W/"x"', body: {}, at: T, path: 'another/path' }));
  assert.equal(readEtag(BRANCH, T), null, 'written for another path');
  writeFileSync(file, JSON.stringify({ etag: 'W/"x"\r\nHost: evil', body: {}, at: T, path: BRANCH }));
  assert.equal(readEtag(BRANCH, T), null, 'an etag that is not one header value is never sent back');
});

test('at most 300 entries: the oldest one is evicted when a new one is written', () => {
  for (let i = 0; i < ETAG_MAX_ENTRIES; i++) writeEtag('todos?page=' + i, 'W/"e"', { i }, T);
  assert.equal(readdirSync(etagDir()).length, ETAG_MAX_ENTRIES);
  const old = new Date(T - 3_600_000);
  utimesSync(join(etagDir(), readdirSync(etagDir())[7]), old, old);
  const doomed = readdirSync(etagDir())[7];
  writeEtag('todos?page=new', 'W/"e"', { i: 'new' }, T);
  const names = readdirSync(etagDir());
  assert.equal(names.length, ETAG_MAX_ENTRIES);
  assert.ok(!names.includes(doomed));
  assert.ok(readEtag('todos?page=new', T));
  writeEtag('todos?page=new', 'W/"f"', { i: 'again' }, T); // an update of a stored key evicts nothing
  assert.equal(readdirSync(etagDir()).length, ETAG_MAX_ENTRIES);
});

test('a trace (plain text) round-trips through the store', async () => {
  const trace = 'projects/lokki-app%2Flokki-caisse/jobs/18809032828/trace';
  const text = 'Running with gitlab-runner 17.0\nsection_start:1:step\r\n$ npm test\n';
  const f = fake((_a, n) => (n === 1 ? { code: 0, stdout: http(200, text, { Etag: '"2c6f"' }), stderr: '' } : NOT_MODIFIED));
  await glabRest(trace, { run: f.run, bin: 'glab', now: () => T });
  const r = await glabRest(trace, { run: f.run, bin: 'glab', now: () => T + 1000 });
  assert.equal(r.status, 'ok');
  assert.equal(r.body, text);
  assert.ok(f.calls[1].includes('If-None-Match: "2c6f"'));
});

// ---- the fleet query: every field the parser reads is selected ----

/** The field names a GraphQL selection set selects, as a tree (arguments skipped). */
function selection(q: string): Record<string, any> {
  let i = 0;
  const set = (): Record<string, any> => {
    const out: Record<string, any> = {};
    i++; // {
    while (i < q.length && q[i] !== '}') {
      if (/\s/.test(q[i])) { i++; continue; }
      const m = /^[A-Za-z_]\w*/.exec(q.slice(i))!;
      i += m[0].length;
      while (/\s/.test(q[i])) i++;
      if (q[i] === '(') { let d = 0; do { if (q[i] === '(') d++; if (q[i] === ')') d--; i++; } while (d > 0); while (/\s/.test(q[i])) i++; }
      out[m[0]] = q[i] === '{' ? set() : true;
    }
    i++; // }
    return out;
  };
  while (q[i] !== '{') i++;
  return set();
}
const onQuery = (raw: any, q: string) => ({ data: project(raw.data, selection(q)) });
function project(v: any, sel: any): any {
  if (Array.isArray(v)) return v.map((x) => project(x, sel));
  if (v === null || typeof v !== 'object' || sel === true) return v;
  const out: Record<string, any> = {};
  for (const k of Object.keys(sel)) if (k in v) out[k] = project(v[k], sel[k]);
  return out;
}

/** The recorded answer of the fleet query (test/fixtures/gitlab/fleet.real.json), plus the fields added to the query after it was recorded, in the shapes api.ts documents. */
function rawFleet(): any {
  const raw = JSON.parse(readFileSync(new URL('./fixtures/gitlab/fleet.real.json', import.meta.url), 'utf8'));
  let n = 18808858011;
  for (const mr of raw.data.currentUser.authoredMergeRequests.nodes) {
    const p = mr.headPipeline;
    if (!p) continue;
    p.mergeRequestEventType = 'DETACHED';
    p.downstream = { nodes: [{ iid: '9', id: 'gid://gitlab/Ci::Pipeline/3175897999', status: 'RUNNING', project: { fullPath: mr.project.fullPath } }] };
    for (const st of p.stages.nodes) for (const j of st.jobs.nodes) {
      j.id = 'gid://gitlab/Ci::Build/' + n;
      j.webPath = '/' + mr.project.fullPath + '/-/jobs/' + n++;
    }
  }
  return raw;
}

test('FLEET_QUERY selects every field the answer carries and the parser reads: projecting the answer on the query changes nothing', () => {
  const raw = rawFleet();
  const full = parseFleet(raw, T);
  assert.ok(full && full.mrs.length >= 2);
  assert.ok(full.mrs.some((m) => m.pipeline && m.pipeline.stages.some((s) => s.jobs.some((j) => j.id !== null && j.webUrl && j.duration !== null))), 'the fixture exercises jobs');
  assert.ok(full.mrs.some((m) => m.pipeline?.downstream.length && m.pipeline.eventType === 'detached'));
  assert.deepEqual(parseFleet(onQuery(raw, FLEET_QUERY), T), full);
});

test('the projection test is sensitive: a query that drops a read field parses to a different fleet', () => {
  const raw = rawFleet();
  const full = parseFleet(raw, T);
  for (const drop of ['approvalsLeft', 'manualJob', 'webPath', 'mergeRequestEventType', 'diffHeadSha']) {
    assert.ok(FLEET_QUERY.includes(drop), drop);
    assert.notDeepEqual(parseFleet(onQuery(raw, FLEET_QUERY.replace(drop, '')), T), full, drop);
  }
});
