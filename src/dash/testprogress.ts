import { stripSgr } from './text.ts';

/** How far a test run in a job log has got: done of total, failed among the done. Counted in tests unless `unit` says files. */
export interface TestProgress { done: number; total: number; failed: number; unit?: 'files' }

/** What a log line carries besides its text: GitLab section markers, colour and erase codes, the CR of CRLF. */
function plain(line: string): string {
  return stripSgr(line.replace(/section_(?:start|end):\d+:[^\r\n\x1b]*/g, '')).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
}

const PW_HEADER = /\bRunning (\d+) tests?\b/;
// the list reporter: mark, then the 1-based index of the test in the run, then file:line:col
const PW_RESULT = /^\s*([✓✔√✘✗×-])\s+(\d+)\s+(\S.*)$/;
const PW_TIME = /\s*\((?:\d+(?:\.\d+)?(?:ms|s|m))\)\s*$/;
const PW_RETRY = /\s*\(retry #\d+\)\s*$/;
const PW_FAIL = new Set(['✘', '✗', '×']);
const VT_TESTS = /^\s*Tests\s+(.*?)\((\d+)\)\s*$/;
const VT_FILES = /^\s*Test Files\s+(.*?)\((\d+)\)\s*$/;
// a vitest run split into lanes (lokki-caisse, apps/caisse-api/scripts/e2e-lanes.mjs): the plan up front, then every line prefixed
const LANE_PLAN = /^\[lanes\] \d+ discovered, \d+ selected: \d+ lane\(s\) \[([^\]]*)\], serial (\d+)/;
const LANE_LINE = /^\[(?:shard (\d+)|serial)\](.*)$/;
const LANE_FILE = /^\s+([✓✔❯✘✗×↓])\s+(\S+\.(?:spec|test)\.[cm]?[jt]sx?) \((\d+ tests?[^)]*)\)/;

function vitestCounts(body: string): { done: number; failed: number } {
  let done = 0, failed = 0;
  for (const part of body.split('|')) {
    const m = /(\d+)\s+(\w+)/.exec(part);
    if (!m) continue;
    done += Number(m[1]);
    if (m[2] === 'failed') failed += Number(m[1]);
  }
  return { done, failed };
}

/**
 * Progress of the Playwright or vitest run a job log shows, or null when it cannot be told. Playwright: "Running N tests" gives the
 * total, and the list reporter numbers each result in the order the tests are scheduled, so with several workers they print out of
 * order: done is the highest index seen, not a count; failed counts the tests whose LAST attempt failed: a retry prints as a new
 * index ("(retry #1)"), so a ✘ whose retry passed (a flaky test, the job stays green) is not a failure. vitest:
 * the closing "Tests  12 failed | 220 passed (232)" (else "Test Files ...") summary. vitest in lanes: finished files of the files
 * planned for the lanes this job runs. Null without a known total or past it.
 */
export function parseTestProgress(lines: readonly string[]): TestProgress | null {
  let total: number | null = null;
  let max = 0;
  const failedIdx = new Set<number>();
  // a test's title -> the index of its first attempt (the one failedIdx holds), to settle it when a retry prints
  const root = new Map<string, number>();
  let tests: TestProgress | null = null;
  let files: TestProgress | null = null;
  let plan: { lanes: number[]; serial: number } | null = null;
  const lanesRun = new Set<number>();
  const laneFiles = new Set<string>();
  const laneRed = new Set<string>();
  for (const raw of lines) {
    const s = plain(raw);
    const p = LANE_PLAN.exec(s);
    if (p) { plan = { lanes: [...p[1].matchAll(/(\d+) files/g)].map((m) => Number(m[1])), serial: Number(p[2]) }; continue; }
    const l = LANE_LINE.exec(s);
    if (l) {
      if (l[1]) lanesRun.add(Number(l[1]));
      const f = LANE_FILE.exec(l[2]);
      if (f) {
        laneFiles.add(f[2]);
        if (PW_FAIL.has(f[1]) || /\bfailed\b/.test(f[3])) laneRed.add(f[2]);
      }
      continue;
    }
    const h = PW_HEADER.exec(s);
    if (h) { total = Number(h[1]); continue; }
    const r = PW_RESULT.exec(s);
    if (r) {
      const i = Number(r[2]);
      if (i > max) max = i;
      const fail = PW_FAIL.has(r[1]);
      const title = r[3].replace(PW_TIME, '');
      if (PW_RETRY.test(title)) {
        const at = root.get(title.replace(PW_RETRY, '')) ?? i;
        if (fail) failedIdx.add(at); else failedIdx.delete(at);
      } else {
        root.set(title, i);
        if (fail) failedIdx.add(i);
      }
      continue;
    }
    const t = VT_TESTS.exec(s);
    if (t) { const c = vitestCounts(t[1]); tests = { ...c, total: Number(t[2]) }; continue; }
    const f = VT_FILES.exec(s);
    if (f) { const c = vitestCounts(f[1]); files = { ...c, total: Number(f[2]) }; }
  }
  if (total !== null && max > 0) return max <= total ? { done: max, total, failed: failedIdx.size } : null;
  if (plan && lanesRun.size) {
    // this job runs the lanes its lines name; the serial files go with the first one
    const all = [...lanesRun].reduce((n, i) => n + (plan.lanes[i - 1] ?? 0), lanesRun.has(1) ? plan.serial : 0);
    return all > 0 && laneFiles.size <= all ? { done: laneFiles.size, total: all, failed: laneRed.size, unit: 'files' } : null;
  }
  const vt = tests ?? files;
  return vt && vt.total > 0 && vt.done <= vt.total ? vt : null;
}

/** Two reads of one job's count: the one further along (the log pane's may be old once the cursor has left the job). */
export function furthest(a: TestProgress | null, b: TestProgress | null): TestProgress | null {
  return a && b ? (b.done > a.done ? b : a) : a ?? b;
}

/** "94/231", or "94/231 ✘2" once something failed; "120/161 files" where only files can be counted. */
export function testProgressText(p: TestProgress): string {
  return p.done + '/' + p.total + (p.unit ? ' ' + p.unit : '') + (p.failed ? ' ✘' + p.failed : '');
}
