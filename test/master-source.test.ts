import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_GITLAB } from '../src/config.ts';
import { fetchMasterPipelines } from '../src/gitlab/api.ts';
import { gitlabSection } from '../src/gitlab/lot3.ts';
import { patchBeyond, readBeyond } from '../src/gitlab/lot3-cache.ts';
import { isBranchHealthPipeline, parseMasterPipelines, splitBranchPipelines } from '../src/gitlab/parse.ts';
import { masterHealth } from '../src/gitlab/rules.ts';
import type { GitlabProject } from '../src/gitlab/projects.ts';
import type { CliResult } from '../src/project/forge.ts';
import { cleanup, tempDir } from './helpers.ts';

// Real read of lokki-app/LokkiApp /pipelines?ref=master (2026-11-27 ~17:00 UTC+1, trimmed to 6): two hourly "La Purge" schedules
// (source "schedule", green) on top of the real master pipeline #12864 of the same commit d714de48, which FAILED.
const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
const RAW = readFileSync(FIX + 'pipelines-master-schedule.real.json', 'utf8');
const APP = 'lokki-app/LokkiApp';
const T = Date.parse('2026-11-27T17:00:00Z');

let dir: string;
beforeEach(() => { dir = tempDir('sb-msrc-'); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const http = (body: string) => 'HTTP/2.0 200 X\r\n\r\n' + body;
const glab = (body: string) => {
  const calls: string[] = [];
  return { calls, deps: { bin: '/fake/glab', run: async (_b: string, args: string[]): Promise<CliResult> => { calls.push(args[args.length - 1]); return { code: 0, stdout: http(body), stderr: '' }; } } };
};

test('parseMasterPipelines keeps GitLab\'s source; a scheduled pipeline is not the branch\'s health', () => {
  const all = parseMasterPipelines(JSON.parse(RAW));
  assert.deepEqual(all.map((p) => p.source), ['schedule', 'schedule', 'push', 'push', 'push', 'push']);
  assert.equal(isBranchHealthPipeline(all[0]), false);
  assert.equal(isBranchHealthPipeline(all[2]), true);
  assert.equal(isBranchHealthPipeline({ ...all[0], source: undefined }), true, 'an old cache entry with no source still counts');
  assert.equal(isBranchHealthPipeline({ ...all[2], source: 'parent_pipeline' }), false, 'a child pipeline does not judge the branch');
  const s = splitBranchPipelines(all);
  assert.deepEqual(s.pipelines.map((p) => [p.iid, p.status]), [[12864, 'failed'], [12862, 'manual'], [12860, 'manual'], [12859, 'manual']]);
  assert.equal(s.schedule?.iid, 12871);
  assert.equal(masterHealth(s.pipelines).tone, 'bad', 'LokkiApp master is red, not the green La Purge');
  assert.equal(masterHealth(all).tone, 'ok', 'the bug: the raw list reads green');
});

test('fetchMasterPipelines lists 20 and returns the branch\'s own pipelines, the newest schedule apart', async () => {
  const g = glab(RAW);
  const r = await fetchMasterPipelines(APP, g.deps);
  assert.match(g.calls[0], /pipelines\?ref=master&per_page=20$/);
  assert.equal(r.value![0].iid, 12864);
  assert.equal(r.value![0].status, 'failed');
  assert.ok(r.value!.every((p) => p.source !== 'schedule'));
  assert.equal(r.schedule?.iid, 12871);
});

test('readBeyond drops scheduled pipelines from a cached master list; the section shows a failed schedule apart, dim', () => {
  const all = parseMasterPipelines(JSON.parse(RAW));
  patchBeyond(APP, { master: { fetchedAt: T, ref: 'master', pipelines: all } });
  assert.equal(readBeyond()[APP].master!.pipelines[0].iid, 12864);
  const project: GitlabProject = { root: '/nowhere', projectPath: APP, cfg: {} as any };
  const section = () => gitlabSection({ projects: {}, gitlab: DEFAULT_GITLAB }, T, { projects: [project], fleet: null });
  const head = section().find((l) => l.ref?.kind === 'master')!;
  assert.equal(head.tone, 'bad');
  assert.equal(head.master!.head, 'failed');
  assert.ok(!section().some((l) => /schedule/.test(l.text)), 'a green schedule says nothing');
  patchBeyond(APP, { master: { fetchedAt: T, ref: 'master', pipelines: all.slice(2), schedule: { ...all[0], status: 'failed' } } });
  const line = section().find((l) => /schedule/.test(l.text))!;
  assert.equal(line.dim, true);
  assert.match(line.text, /^  schedule #12871 on master ✗ failed · .* ago \(a scheduled run, not master's health\)$/);
});
