import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { claudeDir, stateDir, transcriptPathGuess } from '../paths.ts';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { addTokens, costOfKey, emptyTokens, modelOfKey, priceFor, type Tokens } from './prices.ts';
import { advance, localDay, type FileState } from './transcript.ts';

export function costCacheFile(): string { return join(stateDir(), 'cost-cache.json'); }

interface CacheFile { v: 1; files: Record<string, FileState> }

export function costIdsFile(): string { return join(stateDir(), 'cost-ids.txt'); }

/** The dashboard's own cache: per-file states only, no shared ids (see CostIndex.loadDash). */
export function costDashCacheFile(): string { return join(stateDir(), 'cost-dash-cache.json'); }

/** A Set that remembers what was added since it was loaded, so only the new ids are appended to disk. */
class IdSet extends Set<string> {
  added: string[] = [];
  override add(id: string): this {
    if (!this.has(id)) this.added.push(id);
    return super.add(id);
  }
}

/**
 * Token sums per transcript file, kept in memory. Prices are applied on read.
 * `CostIndex.load()` is the persistent flavour used by "sb cost" and "sb report": it keeps <stateDir>/cost-cache.json and
 * <stateDir>/cost-ids.txt and counts each message id once ACROSS files (about 17% of this machine's messages are copies of
 * a parent session's history). The dashboard uses `new CostIndex()`: in memory, per file, so a resumed session shows
 * what its own transcript holds. `CostIndex.loadDash()` is that same per-file semantic kept across launches in
 * <stateDir>/cost-dash-cache.json (the live dashboard only), so a launch reads appended bytes instead of whole transcripts.
 */
export class CostIndex {
  files = new Map<string, FileState>();
  dirty = false;
  ids: IdSet | null = null;
  /** The per-file persistent flavour (loadDash): save() writes cost-dash-cache.json. */
  dash = false;

  static load(): CostIndex {
    const idx = new CostIndex();
    idx.ids = new IdSet();
    const c = readJson<CacheFile>(costCacheFile());
    if (c && c.v === 1 && c.files) {
      for (const [k, v] of Object.entries(c.files)) idx.files.set(k, v);
      try {
        for (const l of readFileSync(costIdsFile(), 'utf8').split('\n')) if (l) idx.ids.add(l);
      } catch {
        /* cache without ids: only future duplicates are missed */
      }
    }
    idx.ids.added = [];
    return idx;
  }

  /** Per-file like `new CostIndex()` (ids stay null), but seeded from, and saved to, cost-dash-cache.json. */
  static loadDash(): CostIndex {
    const idx = new CostIndex();
    idx.dash = true;
    const c = readJson<CacheFile>(costDashCacheFile());
    if (c && c.v === 1 && c.files && typeof c.files === 'object') {
      for (const [k, v] of Object.entries(c.files)) if (v && typeof v === 'object' && typeof v.offset === 'number' && v.days) idx.files.set(k, v);
    }
    return idx;
  }

  save(): void {
    if (this.dash) {
      for (const p of [...this.files.keys()]) if (!existsSync(p)) { this.files.delete(p); this.dirty = true; }
      if (!this.dirty) return;
      writeJsonAtomic(costDashCacheFile(), { v: 1, files: Object.fromEntries(this.files) } satisfies CacheFile);
      this.dirty = false;
      return;
    }
    if (!this.dirty && !(this.ids && this.ids.added.length)) return;
    mkdirSync(stateDir(), { recursive: true });
    if (this.ids) {
      writeJsonAtomic(costCacheFile(), { v: 1, files: Object.fromEntries(this.files) } satisfies CacheFile);
      if (this.ids.added.length) appendFileSync(costIdsFile(), this.ids.added.join('\n') + '\n');
      this.ids.added = [];
    }
    this.dirty = false;
  }

  /** Bring one file up to date (reads only appended bytes). */
  refresh(path: string): FileState | null {
    const prev = this.files.get(path) ?? null;
    const prevOffset = prev?.offset ?? -1;
    const next = advance(path, prev, this.ids ?? undefined);
    if (!next) {
      if (prev) { this.files.delete(path); this.dirty = true; }
      return null;
    }
    if (next.offset !== prevOffset) this.dirty = true;
    this.files.set(path, next);
    return next;
  }
}

export interface SessionCost {
  id: string;
  title: string | null;
  cwd: string | null;
  totalUsd: number;
  todayUsd: number;
  /** local day -> USD */
  byDay: Record<string, number>;
  models: Record<string, Tokens>;
  unknownModels: string[];
  lastAssistantAt: number | null;
  lastContextTokens: number | null;
  lastTtl: '5m' | '1h' | null;
  messages: number;
}

/** The sub-agent transcripts of a session: <dir>/<sessionId>/subagents/*.jsonl (and any deeper .jsonl below <sessionId>/). */
export function subagentFiles(mainPath: string): string[] {
  const root = join(dirname(mainPath), basename(mainPath, '.jsonl'));
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 3 && e.name !== 'tool-results') walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

export function summarize(id: string, main: FileState | null, subs: FileState[], now = Date.now()): SessionCost {
  const byDay: Record<string, number> = {};
  const models: Record<string, Tokens> = {};
  const unknown = new Set<string>();
  let messages = 0;
  for (const st of [main, ...subs]) {
    if (!st) continue;
    messages += st.messages;
    for (const [day, keys] of Object.entries(st.days)) {
      for (const [key, tok] of Object.entries(keys)) {
        byDay[day] = (byDay[day] ?? 0) + costOfKey(key, tok);
        const model = modelOfKey(key);
        addTokens((models[model] ??= emptyTokens()), tok);
        if (!priceFor(model).known) unknown.add(model);
      }
    }
  }
  const totalUsd = Object.values(byDay).reduce((a, b) => a + b, 0);
  return {
    id,
    title: main?.customTitle ?? main?.aiTitle ?? null,
    cwd: main?.cwd ?? subs.find((s) => s.cwd)?.cwd ?? null,
    totalUsd,
    todayUsd: byDay[localDay(now)] ?? 0,
    byDay,
    models,
    unknownModels: [...unknown],
    lastAssistantAt: main?.lastAssistantAt ?? null,
    lastContextTokens: main?.lastContext?.tokens ?? null,
    lastTtl: main?.lastTtl ?? null,
    messages,
  };
}

/** Cost of one session from its main transcript path (refreshes the main file and its sub-agent files). */
export function sessionCost(idx: CostIndex, id: string, mainPath: string, now = Date.now()): SessionCost {
  const main = idx.refresh(mainPath);
  const subs: FileState[] = [];
  for (const p of subagentFiles(mainPath)) {
    const s = idx.refresh(p);
    if (s) subs.push(s);
  }
  return summarize(id, main, subs, now);
}

export function projectsDir(): string { return join(claudeDir(), 'projects'); }

/** Where a session's transcript lives: the hook's path if it exists, else the folder-name guess, else a search of every project folder. */
export function findTranscript(id: string, hint?: { transcriptPath?: string | null; cwd?: string | null }): string | null {
  if (hint?.transcriptPath && existsSync(hint.transcriptPath)) return hint.transcriptPath;
  if (hint?.cwd) {
    const g = transcriptPathGuess(hint.cwd, id);
    if (existsSync(g)) return g;
  }
  try {
    for (const slug of readdirSync(projectsDir())) {
      const p = join(projectsDir(), slug, id + '.jsonl');
      if (existsSync(p)) return p;
    }
  } catch {
    /* no projects folder */
  }
  return null;
}

export interface TranscriptGroup { id: string; main: string | null; subs: string[] }

/** Every session transcript under ~/.claude/projects, with its sub-agent files. */
export function listAllTranscripts(): TranscriptGroup[] {
  const groups = new Map<string, TranscriptGroup>();
  const get = (id: string) => {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { id, main: null, subs: [] }));
    return g;
  };
  let slugs: string[] = [];
  try {
    slugs = readdirSync(projectsDir());
  } catch {
    return [];
  }
  for (const slug of slugs) {
    const dir = join(projectsDir(), slug);
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.isFile() && e.name.endsWith('.jsonl')) get(basename(e.name, '.jsonl')).main = join(dir, e.name);
      else if (e.isDirectory()) {
        const subs = subagentFiles(join(dir, e.name + '.jsonl'));
        if (subs.length) get(e.name).subs.push(...subs);
      }
    }
  }
  return [...groups.values()];
}

export interface Leaderboard {
  rows: SessionCost[];
  todayUsd: number;
  totalUsd: number;
  unknownModels: string[];
  scanned: number;
}

/**
 * Every session's cost. With `onlyToday`, files not modified today are not read unless already cached
 * (they cannot hold today's usage), which keeps the first run fast; the all-time total is then partial.
 */
export function leaderboard(idx: CostIndex, opts: { now?: number; onlyToday?: boolean; onProgress?: (done: number, total: number) => void } = {}): Leaderboard {
  const now = opts.now ?? Date.now();
  const dayStart = new Date(new Date(now).setHours(0, 0, 0, 0)).getTime();
  const birth = (g: TranscriptGroup) => {
    try { return statSync(g.main ?? g.subs[0]).birthtimeMs; } catch { return 0; }
  };
  // oldest first: an original session claims its messages before the resumed copies of its history do
  const groups = listAllTranscripts().sort((a, b) => birth(a) - birth(b));
  const rows: SessionCost[] = [];
  let i = 0;
  for (const g of groups) {
    i++;
    if (opts.onProgress && i % 100 === 0) opts.onProgress(i, groups.length);
    const paths = [...(g.main ? [g.main] : []), ...g.subs];
    const states: FileState[] = [];
    let main: FileState | null = null;
    for (const p of paths) {
      if (opts.onlyToday && !idx.files.has(p)) {
        let m = 0;
        try { m = statSync(p).mtimeMs; } catch { /* gone */ }
        if (m < dayStart) continue;
      }
      const s = idx.refresh(p);
      if (!s) continue;
      if (p === g.main) main = s;
      else states.push(s);
    }
    if (!main && states.length === 0) continue;
    const r = summarize(g.id, main, states, now);
    if (r.messages > 0) rows.push(r);
  }
  const unknown = new Set<string>();
  for (const r of rows) for (const m of r.unknownModels) unknown.add(m);
  return {
    rows,
    todayUsd: rows.reduce((a, r) => a + r.todayUsd, 0),
    totalUsd: rows.reduce((a, r) => a + r.totalUsd, 0),
    unknownModels: [...unknown],
    scanned: groups.length,
  };
}
