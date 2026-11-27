import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { clip, summarizeToolInput } from '../state/machine.ts';

/** What the peek panel shows from a transcript: assistant text, user prompts, tool calls, and the one call still waiting. */
export type PeekItem =
  | { k: 'assistant'; text: string }
  | { k: 'user'; text: string }
  | { k: 'tool'; text: string }
  | { k: 'pending'; text: string };

const TAIL_BYTES = 512 * 1024;

/** The last `maxBytes` of a file as whole lines (the first, possibly cut, line is dropped). */
export function readTailLines(path: string, maxBytes = TAIL_BYTES): string[] {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (size > len) lines.shift();
    return lines.filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

function describePending(name: string, input: any): string {
  if (name === 'AskUserQuestion' && Array.isArray(input?.questions) && input.questions[0]) {
    const q = input.questions[0];
    const opts = Array.isArray(q.options) ? q.options.map((o: any) => o?.label).filter(Boolean).join(' / ') : '';
    return '? ' + clip(q.question ?? '', 300) + (opts ? '  [' + clip(opts, 200) + ']' : '');
  }
  if (name === 'ExitPlanMode') return 'plan approval: ' + clip(input?.plan ?? '', 300);
  return 'waiting on ' + name + ': ' + summarizeToolInput(name, input);
}

/**
 * Pure: transcript lines (real shape: type "assistant" / "user", message.content blocks text / tool_use / tool_result)
 * to peek items. Sidechain lines are skipped. A tool_use with no tool_result after it is the pending item, always last.
 */
export function peekItems(lines: string[]): PeekItem[] {
  const items: PeekItem[] = [];
  const toolIdx = new Map<string, { idx: number; name: string; input: any }>();
  const answered = new Set<string>();
  for (const line of lines) {
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    // isVirtual / <synthetic>: tool calls the harness makes on Claude's behalf (REPL code mode) never get a tool_result
    if (j.isSidechain || j.isVirtual || j.message?.model === '<synthetic>' || (j.type !== 'assistant' && j.type !== 'user')) continue;
    const c = j.message?.content;
    if (j.type === 'user') {
      if (typeof c === 'string') {
        if (!j.isMeta && c.trim() && !c.startsWith('<')) items.push({ k: 'user', text: c.trim() });
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') answered.add(b.tool_use_id);
          else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim() && !b.text.startsWith('<') && !j.isMeta) items.push({ k: 'user', text: b.text.trim() });
        }
      }
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) items.push({ k: 'assistant', text: b.text.trim() });
      else if (b?.type === 'tool_use' && typeof b.name === 'string') {
        toolIdx.set(b.id, { idx: items.length, name: b.name, input: b.input });
        items.push({ k: 'tool', text: b.name + ' ' + summarizeToolInput(b.name, b.input) });
      }
    }
  }
  const pending: PeekItem[] = [];
  const dropped = new Set<number>();
  for (const [id, t] of toolIdx) {
    if (answered.has(id)) continue;
    dropped.add(t.idx);
    pending.push({ k: 'pending', text: describePending(t.name, t.input) });
  }
  return [...items.filter((_, i) => !dropped.has(i)), ...pending];
}

/** When the usual tail holds no assistant text (a long run of tool calls with big results), look this far back for one. */
const WIDE_TAIL_BYTES = 8 * 1024 * 1024;

/** Items from the end of a transcript file. A mid-turn tail can be all tool calls and their results: look further back for the last assistant text. */
export function readPeek(path: string | null): PeekItem[] {
  if (!path) return [];
  const items = peekItems(readTailLines(path));
  if (items.some((i) => i.k === 'assistant')) return items;
  const wide = peekItems(readTailLines(path, WIDE_TAIL_BYTES));
  const at = wide.map((i) => i.k).lastIndexOf('assistant');
  return at < 0 ? wide.slice(-50) : wide.slice(Math.max(0, at - 4));
}
