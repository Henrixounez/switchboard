import { stripSgr } from './text.ts';

/** How far a test run in a job log has got: done of total, failed among the done. */
export interface TestProgress { done: number; total: number; failed: number }

/** What a log line carries besides its text: GitLab section markers, colour and erase codes, the CR of CRLF. */
function plain(line: string): string {
  return stripSgr(line.replace(/section_(?:start|end):\d+:[^\r\n\x1b]*/g, '')).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
}

const PW_HEADER = /\bRunning (\d+) tests?\b/;
// the list reporter: mark, then the 1-based index of the test in the run, then file:line:col
const PW_RESULT = /^\s*([✓✔√✘✗×-])\s+(\d+)\s+\S/;
const PW_FAIL = new Set(['✘', '✗', '×']);
const VT_TESTS = /^\s*Tests\s+(.*?)\((\d+)\)\s*$/;
const VT_FILES = /^\s*Test Files\s+(.*?)\((\d+)\)\s*$/;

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
 * order: done is the highest index seen, not a count; failed counts distinct ✘ indexes (a retry prints the failure again). vitest:
 * the closing "Tests  12 failed | 220 passed (232)" (else "Test Files ...") summary. Null without a known total or past it.
 */
export function parseTestProgress(lines: readonly string[]): TestProgress | null {
  let total: number | null = null;
  let max = 0;
  const failedIdx = new Set<number>();
  let tests: TestProgress | null = null;
  let files: TestProgress | null = null;
  for (const raw of lines) {
    const s = plain(raw);
    const h = PW_HEADER.exec(s);
    if (h) { total = Number(h[1]); continue; }
    const r = PW_RESULT.exec(s);
    if (r) {
      const i = Number(r[2]);
      if (i > max) max = i;
      if (PW_FAIL.has(r[1])) failedIdx.add(i);
      continue;
    }
    const t = VT_TESTS.exec(s);
    if (t) { const c = vitestCounts(t[1]); tests = { ...c, total: Number(t[2]) }; continue; }
    const f = VT_FILES.exec(s);
    if (f) { const c = vitestCounts(f[1]); files = { ...c, total: Number(f[2]) }; }
  }
  if (total !== null && max > 0) return max <= total ? { done: max, total, failed: failedIdx.size } : null;
  const vt = tests ?? files;
  return vt && vt.total > 0 && vt.done <= vt.total ? vt : null;
}

/** "94/231", or "94/231 ✘2" once something failed. */
export function testProgressText(p: TestProgress): string {
  return p.done + '/' + p.total + (p.failed ? ' ✘' + p.failed : '');
}
