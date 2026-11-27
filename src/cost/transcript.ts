import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { addTokens, emptyTokens, requestKey, type Tokens } from './prices.ts';

/**
 * Incremental reader of a Claude Code transcript (~/.claude/projects/<cwd-slug>/<sessionId>.jsonl).
 * Real shape (read from a live transcript): an assistant response is written as ONE LINE PER CONTENT BLOCK, every line carrying
 * the same message.id and the same message.usage, so usage is counted once per message.id. Lines with model "<synthetic>" carry
 * no real usage. Cache writes are split in usage.cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}.
 * Only the bytes appended since the last call are read; a half-written last line waits for the next call.
 */
export interface FileState {
  size: number;
  /** Bytes consumed: always at the start of a line. */
  offset: number;
  /** The last message ids seen, so a message split across two reads is not counted twice. */
  tailIds: string[];
  /** local day (YYYY-MM-DD) -> requestKey -> token sums */
  days: Record<string, Record<string, Tokens>>;
  cwd: string | null;
  customTitle: string | null;
  aiTitle: string | null;
  lastAssistantAt: number | null;
  /** Tokens in the context at the last assistant response (input + cache reads + cache writes + output). */
  lastContext: { tokens: number; at: number } | null;
  /** Cache lifetime of the last cache write seen. */
  lastTtl: '5m' | '1h' | null;
  messages: number;
}

export function emptyState(): FileState {
  return { size: 0, offset: 0, tailIds: [], days: {}, cwd: null, customTitle: null, aiTitle: null, lastAssistantAt: null, lastContext: null, lastTtl: null, messages: 0 };
}

export function localDay(ms: number): string {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Tokens of one response from a real message.usage object. */
export function tokensOfUsage(u: any): Tokens {
  const cc = u?.cache_creation;
  const total = num(u?.cache_creation_input_tokens);
  let w5 = total;
  let w1 = 0;
  if (cc && typeof cc === 'object') {
    w5 = num(cc.ephemeral_5m_input_tokens);
    w1 = num(cc.ephemeral_1h_input_tokens);
    if (w5 + w1 < total) w5 += total - (w5 + w1);
  }
  return { input: num(u?.input_tokens), output: num(u?.output_tokens), cacheRead: num(u?.cache_read_input_tokens), cacheWrite5m: w5, cacheWrite1h: w1 };
}

export function ingestLine(st: FileState, line: string, seen: Set<string>): void {
  if (st.cwd === null) {
    const m = CWD_RE.exec(line);
    if (m) {
      try {
        st.cwd = JSON.parse('"' + m[1] + '"');
      } catch {
        /* keep looking on the next line */
      }
    }
  }
  const isCustom = line.includes('"custom-title"');
  const isAi = !isCustom && line.includes('"ai-title"');
  if (isCustom || isAi) {
    try {
      const j = JSON.parse(line);
      if (isCustom && j.type === 'custom-title' && typeof j.customTitle === 'string') st.customTitle = j.customTitle;
      if (isAi && j.type === 'ai-title' && typeof j.aiTitle === 'string') st.aiTitle = j.aiTitle;
    } catch {
      /* partial or foreign line */
    }
    return;
  }
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return;
  }
  if (j?.type !== 'assistant') return;
  const m = j.message;
  const model = m?.model;
  if (!m?.usage || typeof model !== 'string' || model === '<synthetic>') return;
  const id: string = typeof m.id === 'string' ? m.id : String(j.uuid ?? '');
  if (id && seen.has(id)) return;
  if (id) seen.add(id);
  const at = Date.parse(j.timestamp);
  const t = tokensOfUsage(m.usage);
  const key = requestKey(model, t, m.usage.speed === 'fast');
  const day = localDay(Number.isFinite(at) ? at : Date.now());
  const bucket = (st.days[day] ??= {});
  addTokens((bucket[key] ??= emptyTokens()), t);
  st.messages++;
  if (Number.isFinite(at)) {
    if (st.lastAssistantAt === null || at >= st.lastAssistantAt) st.lastAssistantAt = at;
    if (st.lastContext === null || at >= st.lastContext.at) st.lastContext = { tokens: t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output, at };
  }
  if (t.cacheWrite1h > 0) st.lastTtl = '1h';
  else if (t.cacheWrite5m > 0) st.lastTtl = '5m';
}

const BLOCK = 8 * 1024 * 1024;

/**
 * Read what was appended to `path` since `prev` and fold it in. Returns null when the file cannot be opened.
 * A file that shrank is read again from the start. With `shared`, message ids are deduplicated across every file that uses
 * the same set (a resumed or forked session copies its parent's history into a new file: the copy must not be paid for twice).
 */
export function advance(path: string, prev: FileState | null, shared?: Set<string>): FileState | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const st = prev && prev.offset <= size ? prev : emptyState();
    if (st.offset === size) {
      st.size = size;
      return st;
    }
    const seen = shared ?? new Set(st.tailIds);
    const block = Buffer.allocUnsafe(BLOCK);
    let pos = st.offset;
    let carry: Buffer = Buffer.alloc(0);
    while (pos < size) {
      const n = readSync(fd, block, 0, Math.min(BLOCK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, block.subarray(0, n)]) : block.subarray(0, n);
      const nl = buf.lastIndexOf(10);
      if (nl < 0) {
        carry = Buffer.from(buf);
        continue;
      }
      for (const line of buf.subarray(0, nl).toString('utf8').split('\n')) if (line) ingestLine(st, line, seen);
      carry = Buffer.from(buf.subarray(nl + 1));
    }
    st.offset = pos - carry.length;
    st.size = size;
    st.tailIds = shared ? [] : [...seen].slice(-64);
    return st;
  } finally {
    closeSync(fd);
  }
}
