import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { costOfRequest, priceFor, requestKey } from '../src/cost/prices.ts';
import { advance, ingestLine, emptyState, localDay, tokensOfUsage } from '../src/cost/transcript.ts';
import { CostIndex, findTranscript, leaderboard, sessionCost, subagentFiles } from '../src/cost/index.ts';
import { contextPercent, contextTokens, readStatusline, type Statusline } from '../src/cost/statusline.ts';
import { DEFAULT_WORK, addWorkMs, compactQuota, harvestQuota, lastQuota, project, quotaFile, readQuotaHistory, recordQuota, snapFromStatusline, workMsBetween, type QuotaSnap } from '../src/cost/quota.ts';
import { coldMinutes, contextLevel } from '../src/cost/warnings.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { cleanup, tempDir } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const fixtureLines = () => readFileSync(FIX + 'transcript.real.jsonl', 'utf8').split('\n').filter(Boolean);
const statusline = (): Statusline => JSON.parse(readFileSync(FIX + 'statusline.real.json', 'utf8'));
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, a + ' != ' + b);

function withEnv(vars: Record<string, string>, fn: () => void): void {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; process.env[k] = vars[k]; }
  try { fn(); } finally { for (const k of Object.keys(vars)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } }
}

test('prices: hand-computed cost of a real Sonnet 5.5 response (cache read 0.10, 1h write 2x input)', () => {
  // real usage of msg_011ChRZTePeFbwHq8v3uTAgR: input 2, output 461, cache read 53247, 1h write 1235
  const t = tokensOfUsage({ input_tokens: 2, output_tokens: 461, cache_read_input_tokens: 53247, cache_creation_input_tokens: 1235, cache_creation: { ephemeral_1h_input_tokens: 1235, ephemeral_5m_input_tokens: 0 } });
  assert.deepEqual(t, { input: 2, output: 461, cacheRead: 53247, cacheWrite5m: 0, cacheWrite1h: 1235 });
  near(costOfRequest('claude-sonnet-5-5', t), (2 * 2 + 461 * 10 + 53247 * 0.1 + 1235 * 4) / 1e6);
});

test('prices: 5-minute writes cost 1.25x, a total without the nested split counts as 5-minute, fast mode doubles', () => {
  const t = tokensOfUsage({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 });
  assert.equal(t.cacheWrite5m, 1_000_000);
  near(costOfRequest('claude-opus-5-5', t), 5);
  near(costOfRequest('claude-opus-5-5', t, true), 10);
  // a nested split that undercounts the total: the remainder is 5-minute
  assert.equal(tokensOfUsage({ cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 30, ephemeral_5m_input_tokens: 20 } }).cacheWrite5m, 70);
});

test('prices: Haiku 5.5 switches the WHOLE request to the long-prompt tier above 100K (input + cache reads + writes)', () => {
  const small = { input: 50_000, output: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  const big = { input: 50_001, output: 1_000_000, cacheRead: 50_000, cacheWrite5m: 0, cacheWrite1h: 0 };
  near(costOfRequest('claude-haiku-5-5', small), 50_000 * 0.1 / 1e6 + 0.5);
  near(costOfRequest('claude-haiku-5-5', big), (50_001 * 0.5 + 1_000_000 * 2.5 + 50_000 * 0.05) / 1e6);
  assert.ok(requestKey('claude-haiku-5-5', big).endsWith('#long'));
  assert.equal(requestKey('claude-sonnet-5-5', big), 'claude-sonnet-5-5');
});

test('prices: unknown models use the fallback tier and say so; a date stamp is ignored', () => {
  assert.equal(priceFor('claude-mystery-9').known, false);
  assert.equal(priceFor('claude-sonnet-5-5-20261001').known, true);
  near(costOfRequest('claude-mystery-9', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }), 5);
});

test('transcript: the real fixture counts each message.id once, skips <synthetic>, reads titles, cwd, context and cache lifetime', () => {
  const st = emptyState();
  const seen = new Set<string>();
  for (const l of fixtureLines()) ingestLine(st, l, seen);
  assert.equal(st.messages, 2);
  assert.equal(st.customTitle, '👷 Feat - Reprise occasion');
  assert.equal(st.aiTitle, 'Reprise-occasion worktree');
  assert.equal(st.cwd, '/Users/claude/lokki/lokki-caisse');
  assert.equal(st.lastAssistantAt, Date.parse('2026-11-26T13:52:35.508Z'));
  assert.equal(st.lastContext?.tokens, 2 + 186567 + 521 + 1252);
  assert.equal(st.lastTtl, '1h');
  const day = localDay(Date.parse('2026-11-26T12:44:17.356Z'));
  const tok = Object.values(st.days[day] ?? {})[0] ?? st.days[localDay(Date.parse('2026-11-26T13:52:35.508Z'))]?.['claude-sonnet-5-5'];
  assert.ok(tok);
  const total = Object.values(st.days).flatMap((d) => Object.values(d)).reduce((a, t) => ({ input: a.input + t.input, output: a.output + t.output, cacheRead: a.cacheRead + t.cacheRead, cacheWrite5m: a.cacheWrite5m + t.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + t.cacheWrite1h }), { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.deepEqual(total, { input: 4, output: 461 + 1252, cacheRead: 53247 + 186567, cacheWrite5m: 0, cacheWrite1h: 1235 + 521 });
});

test('transcript: advance reads only appended bytes and waits for a half-written last line', () => {
  const dir = tempDir();
  try {
    const f = join(dir, 's.jsonl');
    const lines = fixtureLines();
    writeFileSync(f, lines.slice(0, 4).join('\n') + '\n');
    const a = advance(f, null)!;
    const afterFirst = a.messages;
    assert.equal(afterFirst, 1);
    // append the rest, the last line cut in half
    const rest = lines.slice(4).join('\n') + '\n';
    const cut = rest.length - 200;
    appendFileSync(f, rest.slice(0, cut));
    const b = advance(f, a)!;
    assert.equal(b.offset < readFileSync(f).length, true, 'the partial line is not consumed');
    appendFileSync(f, rest.slice(cut));
    const c = advance(f, b)!;
    assert.equal(c.messages, 2);
    assert.equal(c.offset, readFileSync(f).length);
    // a file that shrank is read again from the start
    writeFileSync(f, lines.slice(0, 4).join('\n') + '\n');
    assert.equal(advance(f, c)!.messages, 1);
    assert.equal(advance(join(dir, 'missing.jsonl'), null), null);
  } finally { cleanup(dir); }
});

test('index: sub-agent transcripts add to the session; findTranscript uses the hint, the guess, then a search', () => {
  const dir = tempDir();
  const claude = join(dir, 'claude');
  try {
    withEnv({ SWITCHBOARD_CLAUDE_DIR: claude, SWITCHBOARD_STATE_DIR: join(dir, 'state') }, () => {
      const slug = join(claude, 'projects', '-w-proj');
      mkdirSync(join(slug, 'sid1', 'subagents'), { recursive: true });
      copyFileSync(FIX + 'transcript.real.jsonl', join(slug, 'sid1.jsonl'));
      // a sub-agent file carrying one more message (different id)
      const other = fixtureLines().find((l) => l.includes('msg_011ChRef9r5QJU3LPr3tvmk1'))!.replace('msg_011ChRef9r5QJU3LPr3tvmk1', 'msg_sub');
      writeFileSync(join(slug, 'sid1', 'subagents', 'agent-a1.jsonl'), other + '\n');
      assert.equal(subagentFiles(join(slug, 'sid1.jsonl')).length, 1);
      const idx = new CostIndex();
      const c = sessionCost(idx, 'sid1', join(slug, 'sid1.jsonl'), Date.parse('2026-11-26T15:00:00Z'));
      const one = (2 * 2 + 461 * 10 + 53247 * 0.1 + 1235 * 4) / 1e6;
      const two = (2 * 2 + 1252 * 10 + 186567 * 0.1 + 521 * 4) / 1e6;
      near(c.totalUsd, one + two + two);
      assert.equal(c.messages, 3);
      assert.equal(c.title, '👷 Feat - Reprise occasion');
      assert.equal(c.lastContextTokens, 188342);
      assert.equal(findTranscript('sid1', { transcriptPath: '/nope', cwd: '/nope' }), join(slug, 'sid1.jsonl'));
      assert.equal(findTranscript('sid1', { cwd: '/w/proj' }), join(slug, 'sid1.jsonl'));
      assert.equal(findTranscript('zzz'), null);
    });
  } finally { cleanup(dir); }
});

test('leaderboard: a resumed session that copies its parent history is not paid for twice, and the cache survives a reload', () => {
  const dir = tempDir();
  const claude = join(dir, 'claude');
  try {
    withEnv({ SWITCHBOARD_CLAUDE_DIR: claude, SWITCHBOARD_STATE_DIR: join(dir, 'state') }, () => {
      const slug = join(claude, 'projects', '-w-proj');
      mkdirSync(slug, { recursive: true });
      copyFileSync(FIX + 'transcript.real.jsonl', join(slug, 'parent.jsonl'));
      // the copy is written later, so the parent is the original
      const fork = join(slug, 'fork.jsonl');
      for (const end = Date.now() + 25; Date.now() < end;) { /* a later birth time than the parent's */ }
      writeFileSync(fork, readFileSync(FIX + 'transcript.real.jsonl'));
      const now = Date.parse('2026-11-26T15:00:00Z');
      const idx = CostIndex.load();
      const lb = leaderboard(idx, { now });
      idx.save();
      const msgs = lb.rows.reduce((a, r) => a + r.messages, 0);
      assert.equal(msgs, 2, 'two messages in total, not four');
      assert.deepEqual(lb.rows.map((r) => [r.id, r.messages]), [['parent', 2]], 'the original owns its messages, the copy owns none');
      const one = (2 * 2 + 461 * 10 + 53247 * 0.1 + 1235 * 4) / 1e6;
      const two = (2 * 2 + 1252 * 10 + 186567 * 0.1 + 521 * 4) / 1e6;
      near(lb.totalUsd, one + two);
      // reload from disk: nothing is re-read, totals identical, and appended data is still deduplicated
      const idx2 = CostIndex.load();
      const lb2 = leaderboard(idx2, { now });
      near(lb2.totalUsd, lb.totalUsd);
      appendFileSync(fork, fixtureLines().find((l) => l.includes('msg_011ChRef9r5QJU3LPr3tvmk1')) + '\n');
      near(leaderboard(idx2, { now }).totalUsd, lb.totalUsd);
    });
  } finally { cleanup(dir); }
});

test('statusline: context tokens from current_usage, after /compact (null) as 0, fallbacks, percent', () => {
  const sl = statusline();
  assert.equal(contextTokens(sl), 2 + 521 + 186567 + 1252);
  assert.equal(contextPercent(sl), 19);
  const compacted: Statusline = { ...sl, context_window: { ...sl.context_window, current_usage: null, total_input_tokens: 0, total_output_tokens: 0, used_percentage: null } };
  assert.equal(contextTokens(compacted), 0);
  const noUsage: Statusline = { context_window: { used_percentage: 30, context_window_size: 1_000_000 } };
  assert.equal(contextTokens(noUsage), 300_000);
  assert.equal(contextTokens({ exceeds_200k_tokens: true }), 200_000);
  assert.equal(contextTokens({}), null);
  assert.equal(contextPercent({ context_window: { context_window_size: 200_000, current_usage: { input_tokens: 100_000 } } }), 50);
});

test('statusline: readStatusline finds the tee file by session id', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      mkdirSync(join(dir, 'statusline'));
      copyFileSync(FIX + 'statusline.real.json', join(dir, 'statusline', '011e58a5-f627-4289-9f5d-909446869213.json'));
      assert.equal(readStatusline('011e58a5-f627-4289-9f5d-909446869213')?.data.pr?.number, 8812);
      assert.equal(readStatusline('nope'), null);
    });
  } finally { cleanup(dir); }
});

test('warnings: context level at the configured thresholds', () => {
  assert.equal(contextLevel(249_999, DASH_DEFAULTS), 'ok');
  assert.equal(contextLevel(250_000, DASH_DEFAULTS), 'warn');
  assert.equal(contextLevel(600_000, DASH_DEFAULTS), 'red');
  assert.equal(contextLevel(null, DASH_DEFAULTS), 'ok');
  assert.equal(contextLevel(100, { contextWarnTokens: 50, contextRedTokens: 90 }), 'red');
});

test('warnings: cold cache follows the real cache lifetime, then the 5-minute rule', () => {
  const now = 10_000_000_000;
  const base = { state: 'done' as const, now, lastAssistantAt: now - 9 * 60_000, settings: DASH_DEFAULTS };
  assert.equal(coldMinutes({ ...base }), 9, 'no lifetime known: the 5 minute rule');
  assert.equal(coldMinutes({ ...base, lastAssistantAt: now - 4 * 60_000 }), null);
  assert.equal(coldMinutes({ ...base, transcriptTtl: '1h' }), null, 'a 1-hour cache is still warm after 9 minutes');
  assert.equal(coldMinutes({ ...base, transcriptTtl: '1h', lastAssistantAt: now - 61 * 60_000 }), 61);
  assert.equal(coldMinutes({ ...base, promptCache: { expires_at: (now + 60_000) / 1000, ttl: '5m' } }), null, 'the statusline expiry wins');
  assert.equal(coldMinutes({ ...base, promptCache: { expires_at: (now - 1000) / 1000 } }), 9);
  assert.equal(coldMinutes({ ...base, state: 'working' }), null);
  assert.equal(coldMinutes({ ...base, lastAssistantAt: null }), null);
  assert.equal(coldMinutes({ ...base, transcriptTtl: '1h', settings: { ...DASH_DEFAULTS, coldCacheUseTtl: false } }), 9, 'literal rule when the lifetime is ignored');
});

test('quota: snapshots from the statusline, repeats are not appended, history reads back', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      const s = snapFromStatusline(statusline(), 1000)!;
      assert.deepEqual(s.five, { pct: 23.5, resetsAt: 1795711200 });
      assert.deepEqual(s.seven, { pct: 41.2, resetsAt: 1796112000 });
      assert.equal(snapFromStatusline({}, 1), null);
      assert.equal(recordQuota(s), true);
      assert.equal(recordQuota({ ...s, t: 2000 }), false, 'same readings');
      assert.equal(recordQuota({ ...s, t: 3000, five: { pct: 24, resetsAt: 1795711200 } }), true);
      assert.equal(readQuotaHistory().length, 2);
      assert.equal(lastQuota()?.five?.pct, 24);
      assert.equal(readQuotaHistory(2500).length, 1);
      recordQuota({ t: 500, five: { pct: 1, resetsAt: 1795711200 } });
      assert.deepEqual(readQuotaHistory().map((h) => h.t), [500, 1000, 3000], 'history is ordered by reading time, not by when it was appended');
    });
  } finally { cleanup(dir); }
});

test('quota: harvest takes the newest reading of each changed statusline file, once', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      mkdirSync(join(dir, 'statusline'));
      copyFileSync(FIX + 'statusline.real.json', join(dir, 'statusline', 'a.json'));
      assert.equal(harvestQuota(0, readStatusline), 1);
      assert.equal(harvestQuota(0, readStatusline), 0, 'unchanged reading');
      assert.equal(harvestQuota(Date.now() + 10_000, readStatusline), 0, 'file older than the cut-off');
    });
  } finally { cleanup(dir); }
});

test('quota: readings that alternate between sessions are not appended twice (the last line alone cannot tell)', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      const a: QuotaSnap = { t: 1000, five: { pct: 11, resetsAt: 1795711200 } };
      const b: QuotaSnap = { t: 2000, five: { pct: 12, resetsAt: 1795711200 } };
      assert.equal(recordQuota(a), true);
      assert.equal(recordQuota(b), true);
      assert.equal(recordQuota(a), false, 'a was read before, b is only the last line');
      assert.equal(recordQuota(b), false);
      assert.equal(readQuotaHistory().length, 2);
    });
  } finally { cleanup(dir); }
});

test('quota: a fresh process does not harvest the statusline files the file already holds a newer reading than', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      mkdirSync(join(dir, 'statusline'));
      copyFileSync(FIX + 'statusline.real.json', join(dir, 'statusline', 'a.json'));
      const other = statusline();
      other.rate_limits!.five_hour!.used_percentage = 77;
      writeFileSync(join(dir, 'statusline', 'b.json'), JSON.stringify(other));
      const old = Date.now() - 3600_000;
      utimesSync(join(dir, 'statusline', 'b.json'), old / 1000, old / 1000);
      recordQuota({ t: Date.now() - 1800_000, five: { pct: 99, resetsAt: 1795711200 } });
      assert.equal(harvestQuota(0, readStatusline), 1, 'only the file newer than the newest reading on record');
      assert.equal(harvestQuota(0, readStatusline), 0);
    });
  } finally { cleanup(dir); }
});

test('quota: an oversized file is rewritten as its distinct readings of the last 35 days, and reads back the same', () => {
  const dir = tempDir();
  try {
    withEnv({ SWITCHBOARD_STATE_DIR: dir }, () => {
      const now = Date.now();
      const snaps: QuotaSnap[] = [
        { t: now - 40 * 86400_000, five: { pct: 1, resetsAt: 1 } },
        { t: now - 2000, five: { pct: 5, resetsAt: 2 } },
        { t: now - 1000, five: { pct: 6, resetsAt: 2 } },
      ];
      const lines = [snaps[1], snaps[2], snaps[1], snaps[2], snaps[0], snaps[1]].map((s) => JSON.stringify(s));
      writeFileSync(quotaFile(), lines.join('\n') + '\n');
      assert.equal(compactQuota(now, 10_000_000), false, 'under the threshold: untouched');
      assert.equal(compactQuota(now, 10), true);
      assert.deepEqual(readFileSync(quotaFile(), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as QuotaSnap).t), [now - 2000, now - 1000]);
      assert.deepEqual(readQuotaHistory().map((h) => h.t), [now - 2000, now - 1000]);
      recordQuota({ t: now, five: { pct: 7, resetsAt: 2 } });
      assert.equal(readQuotaHistory().length, 3, 'appends after the rewrite are picked up');
    });
  } finally { cleanup(dir); }
});

test('quota: the 7-day projection spends only working hours (Mon-Fri 9-19), not nights and weekends', () => {
  const at = (d: number, h: number, m = 0): number => new Date(2026, 10, d, h, m).getTime(); // Nov 2026: the 30th is a Monday
  const opens = at(30, 3);
  const snap = (pct: number, resetsAt: number): QuotaSnap => ({ t: at(30, 18), seven: { pct, resetsAt: resetsAt / 1000 } });
  // the window opened Monday 03:00, 7% at 18:11 = 9h11 of work (9:00-18:11) so far
  const now = at(30, 18, 11);
  const resets = opens + 7 * 86400_000;
  const p = project([snap(7, resets)], 'seven', now)!;
  near(p.ratePerHour!, 7 / (9 + 11 / 60), 1e-6);
  assert.equal(p.hitAt, null, 'at that pace 100% is further than the 7 days: the weekend and nights do not burn quota');
  // the same pace read as wall-clock hours would have said Wednesday: 93% left at 15 h of window = 1.4 per hour
  // 30% at the same moment: 3.27/h, 70% left = 21.4 working hours = Tue 10h, Wed 10h, Thu 9:00 + 1.4h
  const q = project([snap(30, resets)], 'seven', now)!;
  const want = addWorkMs(now, (70 / (30 / (9 + 11 / 60))) * 3600_000, resets, DEFAULT_WORK)!;
  near(q.hitAt!, want, 1);
  const hit = new Date(q.hitAt!);
  assert.equal(hit.getDay(), 4, 'Thursday');
  assert.ok(hit.getHours() >= 9 && hit.getHours() < 19, 'inside working hours');
  // helpers: a weekend is skipped, a day off counts for nothing, the window end bounds the answer
  assert.equal(workMsBetween(at(28, 0), at(30, 0)), 0, 'Sat + Sun');
  assert.equal(workMsBetween(at(27, 17), at(30, 10)), 3600_000 * 3, 'Fri 17-19 and Mon 9-10');
  near(addWorkMs(at(27, 18), 2 * 3600_000, at(31, 0))!, at(30, 10), 1);
  assert.equal(addWorkMs(at(30, 12), 100 * 3600_000, at(31, 0)), null);
  // too early in the window to say anything (under two working hours), and 100% is now
  assert.equal(project([snap(7, resets)], 'seven', at(30, 10))!.ratePerHour, null);
  assert.equal(project([snap(100, resets)], 'seven', now)!.hitAt, now);
  // the end of the week: 7% so far is a slow pace, so the week ends well under 100% and the 100% mark falls after the reset
  const slow = p;
  const workLeft = workMsBetween(now, resets) / 3600_000;
  near(slow.endPct!, 7 + slow.ratePerHour! * workLeft, 1e-6);
  assert.ok(slow.endPct! > 30 && slow.endPct! < 45, 'about 38%: ' + slow.endPct);
  assert.ok(slow.fullAt! > resets, '100% would come after the window resets: ' + new Date(slow.fullAt!).toString());
  near(slow.fullAt!, addWorkMs(now, (93 / slow.ratePerHour!) * 3600_000, now + 30 * 86400_000)!, 1);
  // a hot pace: 100% before the reset, nothing left at the end, hitAt and fullAt are the same instant
  assert.equal(q.endPct, 100);
  assert.equal(q.fullAt, q.hitAt);
  // no pace yet: no end, no 100% mark
  const early = project([snap(7, resets)], 'seven', at(30, 10))!;
  assert.equal(early.endPct, null);
  assert.equal(early.fullAt, null);
  assert.equal(project([snap(100, resets)], 'seven', now)!.endPct, 100);
});

test('quota: linear projection hits 100% before the reset, or says nothing', () => {
  const now = 1_700_000_000_000;
  const resetsAt = (now + 3 * 3600_000) / 1000;
  const snap = (minAgo: number, pct: number, r = resetsAt): QuotaSnap => ({ t: now - minAgo * 60_000, five: { pct, resetsAt: r } });
  // 20 points per hour, 30% now: 100% in 3.5h > 3h left
  let p = project([snap(60, 10), snap(30, 20), snap(0, 30)], 'five', now)!;
  near(p.ratePerHour!, 20, 1e-6);
  assert.equal(p.hitAt, null, 'reset comes first');
  near(p.endPct!, 30 + 20 * 3, 1e-6);
  near(p.fullAt!, now + 3.5 * 3600_000, 1);
  // 40 points per hour, 60% now: 100% in 1h < 3h
  p = project([snap(60, 20), snap(30, 40), snap(0, 60)], 'five', now)!;
  near(p.ratePerHour!, 40, 1e-6);
  near(p.hitAt!, now + 3600_000, 1);
  assert.equal(p.endPct, 100);
  near(p.fullAt!, now + 3600_000, 1);
  // flat, one reading, too short a span, a reading from the previous window
  assert.equal(project([snap(60, 30), snap(0, 30)], 'five', now)!.ratePerHour, null);
  assert.equal(project([snap(0, 30)], 'five', now)!.hitAt, null);
  assert.equal(project([snap(2, 30), snap(0, 60)], 'five', now)!.ratePerHour, null);
  p = project([snap(50, 90, resetsAt - 18000), snap(0, 5)], 'five', now)!;
  assert.equal(p.ratePerHour, null, 'the old window is not mixed in');
  const wk = (hAgo: number, pct: number): QuotaSnap => ({ t: now - hAgo * 3600_000, seven: { pct, resetsAt: resetsAt + 86400 } });
  assert.equal(project([wk(10, 10), wk(5, 15), wk(0, 20)], 'five', now), null, 'no five-hour readings');
  // the window already reset
  assert.equal(project([snap(10, 50, (now - 1000) / 1000)], 'five', now), null);
  assert.equal(project([], 'seven', now), null);
});

test('a late reading from an idle session neither hides the open window nor lowers it', () => {
  const now = Date.parse('2026-12-28T17:00:00Z');
  const open = now / 1000 + 2 * 3600;
  const read = (min: number, pct: number, resetsAt: number) => ({ t: now - min * 60_000, five: { pct, resetsAt } });
  const live = [read(30, 40, open), read(10, 47, open)];
  assert.equal(project([...live, read(1, 90, now / 1000 - 600)], 'five', now)?.pct, 47, 'an expired window says nothing');
  assert.equal(project([...live, read(1, 46, open)], 'five', now)?.pct, 47, 'use never drops inside a window');
  assert.equal(project([read(1, 90, now / 1000 - 600)], 'five', now), null);
});
