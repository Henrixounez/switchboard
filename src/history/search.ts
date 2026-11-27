import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { claudeDir } from '../paths.ts';

export interface SearchHit {
  sessionId: string;
  file: string;
  cwd: string | null;
  project: string;
  /** /rename or -n name, else the generated title, else null. */
  name: string | null;
  role: 'user' | 'assistant';
  /** Epoch ms of the newest matching message. */
  at: number;
  snippet: string;
  /** Matching messages in this session. */
  count: number;
}

export function projectsDir(): string { return join(claudeDir(), 'projects'); }

export function transcriptFiles(dir: string = projectsDir()): Array<{ path: string; mtimeMs: number }> {
  const out: Array<{ path: string; mtimeMs: number }> = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(dir); } catch { return out; }
  for (const d of dirs) {
    let files: string[] = [];
    try { files = readdirSync(join(dir, d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const p = join(dir, d, f);
      try { out.push({ path: p, mtimeMs: statSync(p).mtimeMs }); } catch { /* vanished */ }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Case-insensitive matcher that works on a raw JSONL line: it also matches the needle the way JSON.stringify
 * would write it (quotes, backslashes, newlines), so the cheap line test can run before any JSON.parse.
 */
export function lineMatcher(needle: string): RegExp {
  const raw = escapeRe(needle);
  const enc = escapeRe(JSON.stringify(needle).slice(1, -1));
  return new RegExp(enc === raw ? raw : raw + '|' + enc, 'i');
}

/** Text a person typed or Claude wrote: string content or text parts, never tool results, thinking or tool calls. Pure. */
export function messageTexts(o: any): string[] {
  const c = o?.message?.content;
  const texts: string[] = [];
  if (typeof c === 'string') texts.push(c);
  else if (Array.isArray(c)) for (const p of c) if (p && p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
  return texts.filter((t) => !/^\s*<(local-command|command-name|command-message)/.test(t));
}

export function snippetAround(text: string, index: number, matchLen: number, width = 110): string {
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  const before = flat(text.slice(Math.max(0, index - Math.floor(width / 3)), index));
  const hit = flat(text.slice(index, index + matchLen));
  const after = flat(text.slice(index + matchLen, index + matchLen + width));
  const s = (index > width / 3 ? '…' : '') + before.trimStart() + hit + after;
  return s.length > width + matchLen ? s.slice(0, width + matchLen) + '…' : s;
}

interface FileScan {
  name: string | null;
  cwd: string | null;
  hits: number;
  last: { role: 'user' | 'assistant'; at: number; snippet: string } | null;
}

/** Stream one transcript. Only lines that contain the needle are parsed. */
export async function scanTranscript(path: string, re: RegExp): Promise<FileScan> {
  const scan: FileScan = { name: null, cwd: null, hits: 0, last: null };
  let aiTitle: string | null = null;
  const handle = (line: string) => {
    if (line.startsWith('{"type":"custom-title"') || line.startsWith('{"type":"ai-title"')) {
      try {
        const j = JSON.parse(line);
        if (j.type === 'custom-title' && typeof j.customTitle === 'string') scan.name = j.customTitle;
        else if (j.type === 'ai-title' && typeof j.aiTitle === 'string') aiTitle = j.aiTitle;
      } catch { /* partial line */ }
      return;
    }
    if (!re.test(line)) return;
    if (/^\{"type":"(?!user"|assistant")/.test(line)) return;
    let o: any;
    try { o = JSON.parse(line); } catch { return; }
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) return;
    for (const t of messageTexts(o)) {
      const m = re.exec(t);
      if (!m) continue;
      scan.hits++;
      const at = Date.parse(o.timestamp);
      if (!scan.last || at >= scan.last.at) scan.last = { role: o.type, at: Number.isFinite(at) ? at : 0, snippet: snippetAround(t, m.index, m[0].length) };
      if (typeof o.cwd === 'string') scan.cwd = o.cwd;
      break;
    }
  };
  let carry = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
    const parts = (carry + chunk).split('\n');
    carry = parts.pop() ?? '';
    for (const l of parts) handle(l);
  }
  if (carry) handle(carry);
  scan.name = scan.name ?? aiTitle;
  return scan;
}

export interface SearchOptions {
  dir?: string;
  /** Skip transcripts last written before this epoch ms. */
  sinceMs?: number;
  limit?: number;
}

/** Search every transcript, newest hit first. */
export async function searchTranscripts(query: string, opts: SearchOptions = {}): Promise<{ hits: SearchHit[]; files: number }> {
  const re = lineMatcher(query);
  const files = transcriptFiles(opts.dir).filter((f) => !opts.sinceMs || f.mtimeMs >= opts.sinceMs);
  const hits: SearchHit[] = [];
  for (const f of files) {
    let scan: FileScan;
    try { scan = await scanTranscript(f.path, re); } catch { continue; }
    if (!scan.last) continue;
    const sessionId = basename(f.path, '.jsonl');
    hits.push({
      sessionId,
      file: f.path,
      cwd: scan.cwd,
      project: scan.cwd ? basename(scan.cwd) : basename(join(f.path, '..')),
      name: scan.name,
      role: scan.last.role,
      at: scan.last.at,
      snippet: scan.last.snippet,
      count: scan.hits,
    });
  }
  hits.sort((a, b) => b.at - a.at);
  return { hits: opts.limit ? hits.slice(0, opts.limit) : hits, files: files.length };
}
