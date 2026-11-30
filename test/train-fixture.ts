/**
 * A merge train for the train-detail tests and renders: lokki-caisse with three cars (bob's !301 well on its way, mine !227 behind it,
 * carol's !240 not started), the pipelines of the recorded lokki-caisse shape (glgraph-fixture.ts), the merged-car history of the real
 * trains-complete.real.json shape, one car that left the train after a red e2e shard, and one MR ready to board.
 */
import type { Job, Pipeline, TrainCarInfo } from '../src/gitlab/types.ts';
import { emptyHistory, type GlMr, type GlTabData } from '../src/dash/gltab.ts';
import { CAISSE, NOW, caisseGl, caisseMr, caisseNeeds, caissePipeline, history } from './glgraph-fixture.ts';

export { CAISSE, NOW };
export const MIN = 60_000;

export const car = (iid: number, carId: number, user: string, o: Partial<TrainCarInfo> = {}): TrainCarInfo => ({
  carId, iid, title: 'car ' + iid, user, target: 'master', status: 'fresh', pipelineId: 7000 + carId, pipelineStatus: 'running', startedAt: NOW - 5 * MIN, createdAt: NOW - 6 * MIN,
  url: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/' + iid, ...o,
});

/** A pipeline's jobs by the statuses a rule gives (the recorded shape: 28 jobs over six stages). */
export function jobsOf(status: (name: string) => Job['status'], idBase: number): Job[] {
  const p = caissePipeline(caisseNeeds(), status);
  return p.stages.flatMap((s) => s.jobs).map((j, i) => ({ ...j, id: idBase + i }));
}
export const e2eRunning = (n: string): Job['status'] => (/^test:e2e/.test(n) ? 'running' : n === 'test:unit:desktop 4/4' ? 'running' : 'success');
export const allGreen = (): Job['status'] => 'success';
export const e2eRed = (n: string): Job['status'] => (n === 'test:e2e 3/6' ? 'failed' : /^test:e2e/.test(n) ? 'running' : 'success');

/** secs of twenty merged cars: median 14m. */
export const SAMPLES = [11, 12, 12, 13, 13, 13, 14, 14, 14, 14, 14, 15, 15, 15, 16, 16, 17, 18, 20, 24].map((m) => m * 60 + 7);

export function trainData(o: Partial<GlTabData> = {}): GlTabData {
  const mine: GlMr = caisseGl();
  const p: Pipeline = caissePipeline(caisseNeeds(), e2eRunning);
  mine.mr = caisseMr(p, { train: { position: 2, carId: 2, status: 'fresh', pipelineId: p.id, pipelineStatus: 'running', createdAt: NOW - 4 * MIN } });
  mine.jobs = p.stages.flatMap((s) => s.jobs);
  mine.agent = { id: 's-tests', number: 3, title: '🧪 Tests Refactor' };
  mine.mr.title = 'test(e2e): add an opt-in shop snapshot to the till suite';
  const ready = caisseGl({ mr: caisseMr(caissePipeline(caisseNeeds(), allGreen), { key: CAISSE + '!250', iid: 250, title: 'fix(till): keep the cash drawer open after a refund', approved: true, webUrl: 'https://gitlab.com/' + CAISSE + '/-/merge_requests/250' }) });
  ready.mr.pipeline!.status = 'success';
  const h = emptyHistory();
  h.jobs[CAISSE] = history();
  h.trains[CAISSE] = SAMPLES;
  const done = SAMPLES.slice(0, 9).map((secs, i) => ({ iid: 200 + i, title: 'merged car ' + (200 + i), user: i % 3 === 0 ? 'Henrixounez' : 'bob', target: 'master', secs, mergedAt: NOW - (i + 1) * 47 * MIN, pipelineId: 6000 + i }));
  const cars: TrainCarInfo[] = [
    car(301, 1, 'bob', { title: 'feat(catalogue): show each exemplaire’s condition as a pill and let the item sheet record stock moves', createdAt: NOW - 9 * MIN, startedAt: NOW - 8 * MIN, pipelineId: 7001 }),
    car(227, 2, 'Henrixounez', { title: mine.mr.title, pipelineId: p.id, createdAt: NOW - 4 * MIN, startedAt: NOW - 3 * MIN }),
    car(240, 3, 'carol', { title: 'chore(deps): bump the till printer driver', pipelineId: null, pipelineStatus: 'unknown', status: 'idle', startedAt: null, createdAt: NOW - 1 * MIN }),
  ];
  return {
    mrs: [mine, ready], lines: [], counts: { reviews: 0, todos: 0 }, history: h, masterReports: {}, pinned: [CAISSE],
    trains: { [CAISSE]: cars },
    trainHist: { [CAISSE]: { done, left: [{ carId: 90, iid: 233, title: 'refactor(stock): split the movement drawer', user: 'bob', target: 'master', at: NOW - 3 * 3600_000, lastPipeline: 'failed', pipelineId: 6900 }] } },
    carJobs: { 7001: jobsOf(e2eRunning, 14_000_000_000), 6900: jobsOf(e2eRed, 15_000_000_000) },
    ...o,
  };
}
