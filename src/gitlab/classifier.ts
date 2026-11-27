import { execFile } from 'node:child_process';
import { logError } from '../state/store.ts';
import { writeVerdicts, type VerdictsCache } from './cache.ts';
import type { GitlabProject } from './projects.ts';
import { classifierArgv, parseClassifierOutput } from './session.ts';

export interface CmdResult { code: number; stdout: string; stderr: string }
export type RunCmd = (argv: string[], cwd: string, timeoutMs: number) => Promise<CmdResult>;

export const runCmd: RunCmd = (argv, cwd, timeoutMs) => new Promise((resolve) => {
  execFile(argv[0], argv.slice(1), {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 32_000_000,
    env: { ...process.env, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false', NO_COLOR: '1' },
  }, (err, stdout, stderr) => resolve({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
});

/**
 * Run the project's classifier for one red job and save its verdict. The classifier only reads (glab api GETs), and it is
 * the project's own code: it runs in the project's main checkout. "node" is replaced by this process's node: the watcher
 * is often started without the user's PATH (SwiftBar, a notification click).
 */
export async function classifyJob(project: GitlabProject, pipelineId: number, jobId: number, now: () => number, run?: RunCmd): Promise<VerdictsCache> {
  const cmd = project.cfg.ciFailures?.command ?? [];
  const base: VerdictsCache = { fetchedAt: now(), pipelineId, jobs: {} };
  if (cmd.length === 0) return base;
  if (!run && process.env.NODE_TEST_CONTEXT) return { ...base, error: 'the classifier is never run under tests' };
  const argv = classifierArgv(cmd, pipelineId, jobId).map((a, i) => (i === 0 && a === 'node' ? process.execPath : a));
  let res: CmdResult;
  try {
    res = await (run ?? runCmd)(argv, project.root, 180_000);
  } catch (e) {
    logError('ci-failures', e);
    res = { code: 1, stdout: '', stderr: String(e) };
  }
  const v = parseClassifierOutput(res.stdout).get(jobId);
  const out: VerdictsCache = v
    ? { ...base, fetchedAt: now(), jobs: { [String(jobId)]: { kind: v.kind, retry: v.retry, text: v.text } } }
    : { ...base, fetchedAt: now(), error: 'no verdict for job ' + jobId + ' (exit ' + res.code + '): ' + (res.stderr || res.stdout).replace(/\s+/g, ' ').trim().slice(0, 200) };
  writeVerdicts(out);
  return out;
}
