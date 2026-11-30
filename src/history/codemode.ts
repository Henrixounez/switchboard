/**
 * Code Mode detection for a session's transcript. Code Mode (env CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1) replaces the usual tools with
 * one "REPL" tool, and a session that ran in it blocks when resumed without the env. So a reopen reads the transcript, and a single
 * assistant tool_use named "REPL" says the session used it. Reads from the head in chunks and stops at the first hit, within a byte cap.
 */
import { closeSync, openSync, readSync } from 'node:fs';

export const CODE_MODE_ENV = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';
const CHUNK = 262_144;

/** Pure: does this one transcript line (a JSON object) hold an assistant tool_use named REPL? */
export function lineUsesCodeMode(line: string): boolean {
  if (!line.includes('"REPL"') || !line.includes('tool_use')) return false;
  try {
    const e = JSON.parse(line);
    const content = e?.message?.content;
    return e?.type === 'assistant' && Array.isArray(content) && content.some((c: any) => c?.type === 'tool_use' && c?.name === 'REPL');
  } catch {
    return false;
  }
}

/** True when the transcript at path shows Code Mode (first maxBytes only, stops at the first REPL tool_use). Unreadable or null: false. */
export function transcriptUsesCodeMode(path: string | null, maxBytes = 4_000_000): boolean {
  if (!path) return false;
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return false; }
  try {
    const buf = Buffer.alloc(CHUNK);
    let pos = 0;
    let rest = '';
    while (pos < maxBytes) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, maxBytes - pos), pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + buf.toString('utf8', 0, n)).split('\n');
      rest = lines.pop() ?? '';
      if (lines.some(lineUsesCodeMode)) return true;
    }
    return pos < maxBytes && lineUsesCodeMode(rest); // the last line, only when the file ended inside the cap
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** The argv that runs `claude args`, with the Code Mode env set through env(1) when asked: the same words work under fish, bash and the /bin/sh launcher. */
export function withCodeMode(argv: string[], codeMode: boolean): string[] {
  return codeMode ? ['env', CODE_MODE_ENV + '=1', ...argv] : argv;
}
