import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '../src/state/model.ts';
import { buildRow, type DashRow } from '../src/dash/view.ts';
import { DASH_DEFAULTS } from '../src/dash/settings.ts';
import { initialUi, itemKeys, reduceDash, type DashCtx, type Key, type UiState } from '../src/dash/keys.ts';
import { detailPane, layoutFrame } from '../src/dash/layout.ts';
import { buildFrame } from '../src/dash/cockpit.ts';
import { canReply, channelLive, channelRequest, REQUEST_SLACK_MS } from '../src/dash/channel.ts';
import type { ChannelInfo, ChannelPending } from '../src/channel/state.ts';

const NOW = 1_795_700_000_000;
const plain = (_c: string, s: string) => s;

function sess(n: number, state: Session['state'], extra: Partial<Session> = {}): Session {
  return {
    id: 'id-' + n, number: n, pid: 100 + n, tty: 'ttys00' + n, cwd: '/w/' + n, project: 'p' + n, name: 'S' + n, title: 'S' + n, state, reason: state === 'needs-you' ? { kind: 'permission', detail: 'Bash: ls -la', tool: 'Bash' } : null, since: NOW - 60_000, ageMs: 60_000,
    ageing: 'fresh', stuck: false, unseen: false, workers: 0, backgroundTasks: 0, lastMessage: null, lastActivityAt: NOW, transcriptPath: null, startedAt: NOW - 3600_000, tab: null,
    sources: { hook: true, proc: true, agent: false }, healed: null, ...extra,
  };
}
/** Same shape the server writes; the request fields are the documented permission_request params. */
const pending = (id = 'abcde', at = NOW - 50_000): ChannelPending => ({ request_id: id, tool_name: 'Bash', description: 'List the files', input_preview: '{"command":"ls -la"}', at });
const chan = (p: ChannelPending | null, proven = true): ChannelInfo => ({ v: 1, serverPid: 9, claudePid: 101, sessionId: 'id-1', sock: '/tmp/x.sock', startedAt: NOW - 3600_000, connected: true, provenAt: proven ? NOW - 3000_000 : null, pending: p });
const row = (s: Session, channel: ChannelInfo | null): DashRow => buildRow(s, { sl: null, cost: null, info: null, pinned: false, archived: false, settings: DASH_DEFAULTS, now: NOW, channel });
const ctxOf = (rows: DashRow[]): DashCtx => ({ order: rows, nav: rows.map((r) => r.s.id), visible: rows, gl: [], queue: [] });
const ch = (c: string): Key => ({ t: 'char', ch: c });
const ui = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), selectedId: 'id-1', ...o });

test('channel keys: a / d answer the displayed request, bound to its id, only from the focused Wants block', () => {
  const r = row(sess(1, 'needs-you'), chan(pending('abcde')));
  const ctx = ctxOf([r]);
  const a = reduceDash(ui({ focus: 'detail' }), ch('a'), ctx, NOW);
  assert.deepEqual(a.action, { t: 'channel-verdict', id: 'id-1', requestId: 'abcde', behavior: 'allow', tool: 'Bash' });
  const d = reduceDash(ui({ focus: 'detail' }), ch('d'), ctx, NOW);
  assert.deepEqual(d.action, { t: 'channel-verdict', id: 'id-1', requestId: 'abcde', behavior: 'deny', tool: 'Bash' });
  // the list (not the focused detail): a / d keep their old meaning (moved to the menu), nothing is answered
  const inList = reduceDash(ui({ focus: 'list' }), ch('a'), ctx, NOW);
  assert.equal(inList.action, null);
  assert.match(inList.ui.flash ?? '', /archive/);
  assert.equal(reduceDash(ui({ focus: 'list' }), ch('d'), ctx, NOW).action, null);
  // enter keeps meaning go there
  assert.deepEqual(reduceDash(ui({ focus: 'detail' }), { t: 'enter' }, ctx, NOW).action, { t: 'focus', id: 'id-1' });
  // the GitLab tab never answers
  assert.equal(reduceDash(ui({ focus: 'detail', tab: 'gitlab' }), ch('a'), ctx, NOW).action, null);
});

test('channel keys: nothing without a live channel, outside needs-you, or with a request from an earlier prompt', () => {
  const none = ctxOf([row(sess(1, 'needs-you'), null)]);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('a'), none, NOW).action, null);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('r'), none, NOW).ui.prompt, null);
  const working = ctxOf([row(sess(1, 'working'), chan(pending()))]);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('a'), working, NOW).action, null);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('r'), working, NOW).ui.prompt, null);
  // a request older than the needs-you state (beyond the slack) belongs to an earlier prompt
  const old = row(sess(1, 'needs-you'), chan(pending('abcde', NOW - 60_000 - REQUEST_SLACK_MS - 1)));
  assert.equal(channelRequest(old), null);
  const res = reduceDash(ui({ focus: 'detail' }), ch('a'), ctxOf([old]), NOW);
  assert.equal(res.action, null);
  assert.match(res.ui.flash ?? '', /no permission request/);
  // a channel with no request: r still replies, a does not answer
  const noReq = ctxOf([row(sess(1, 'needs-you'), chan(null))]);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('a'), noReq, NOW).action, null);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('r'), noReq, NOW).ui.prompt?.kind, 'reply');
});

test('channel keys: r opens a one-line reply; enter sends it as channel-say, empty sends nothing, esc closes', () => {
  const ctx = ctxOf([row(sess(1, 'needs-you'), chan(pending()))]);
  let u = reduceDash(ui({ focus: 'detail' }), ch('r'), ctx, NOW).ui;
  assert.equal(u.prompt?.kind, 'reply');
  assert.equal(u.prompt?.id, 'id-1');
  // keys type into the prompt: a and d are text there, not verdicts
  for (const c of 'ad ok') { const r = reduceDash(u, ch(c), ctx, NOW); assert.equal(r.action, null); u = r.ui; }
  assert.deepEqual(reduceDash(u, { t: 'enter' }, ctx, NOW).action, { t: 'channel-say', id: 'id-1', text: 'ad ok' });
  const empty = reduceDash({ ...u, prompt: { ...u.prompt!, buf: '  ' } }, { t: 'enter' }, ctx, NOW);
  assert.equal(empty.action, null);
  assert.equal(empty.ui.prompt, null);
  assert.equal(reduceDash(u, { t: 'esc' }, ctx, NOW).ui.prompt, null);
});

test('channel keys: the footer offers a / d / r only on the focused Wants block with a request', () => {
  const ctx = ctxOf([row(sess(1, 'needs-you'), chan(pending()))]);
  assert.deepEqual(itemKeys(ui({ focus: 'detail' }), ctx).map((k) => k.key), ['a', 'd', 'r']);
  assert.deepEqual(itemKeys(ui({ focus: 'list' }), ctx).map((k) => k.key), []);
  assert.deepEqual(itemKeys(ui({ focus: 'detail' }), ctxOf([row(sess(1, 'needs-you'), chan(null))])).map((k) => k.key), ['r']);
  assert.deepEqual(itemKeys(ui({ focus: 'detail' }), ctxOf([row(sess(1, 'needs-you'), null)])).map((k) => k.key), []);
});

test('channel view: the Wants block shows the request and the confirm line only when focused; the list marks a channel', () => {
  const r = row(sess(1, 'needs-you'), chan(pending()));
  const focused = detailPane(r, [], 70, 20, plain, { focused: true }).join('\n');
  assert.match(focused, /⌁ Bash: List the files/);
  assert.match(focused, /ls -la/);
  assert.match(focused, /a allow · d deny · r reply/);
  assert.match(focused, /⌁ channel/);
  const unfocused = detailPane(r, [], 70, 20, plain, {}).join('\n');
  assert.match(unfocused, /→ then a allow · d deny · r reply/);
  const bare = detailPane(row(sess(1, 'needs-you'), null), [], 70, 20, plain, { focused: true }).join('\n');
  assert.doesNotMatch(bare, /allow|channel/);
  const { av, ctx } = buildFrame([r], undefined, { ...ui(), tab: 'agents' }, NOW, null);
  const frame = layoutFrame({ items: av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx }, ui(), { cols: 120, rows: 20 }, false).lines.join('\n');
  assert.match(frame, /⌁ S1/);
});
test('unproven channel (the server runs, Claude Code never delivered: an org policy can block channels): no mark, no a / d / r, the state line says so', () => {
  const r = row(sess(1, 'needs-you'), chan(null, false));
  const ctx = ctxOf([r]);
  assert.equal(channelLive(r), false);
  assert.equal(canReply(r), false);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('r'), ctx, NOW).ui.prompt, null, 'r offers nothing');
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('a'), ctx, NOW).action, null);
  assert.deepEqual(itemKeys(ui({ focus: 'detail' }), ctx).map((k) => k.key), []);
  const pane = detailPane(r, [], 90, 20, plain, { focused: true }).join('\n');
  assert.match(pane, /channel loaded, not confirmed \(org policy may block it\)/);
  assert.doesNotMatch(pane, /⌁|r reply/);
  const { av, ctx: c2 } = buildFrame([r], undefined, { ...ui(), tab: 'agents' }, NOW, null);
  const frame = layoutFrame({ items: av.items, quota: { five: null, seven: null }, warning: null, quiet: false, now: NOW, peek: [], hiddenArchived: 0, ctx: c2 }, ui(), { cols: 120, rows: 20 }, false).lines.join('\n');
  assert.doesNotMatch(frame, /⌁/, 'no mark in the list');
  // the same session once Claude Code delivered a request: marked, answerable
  const live = row(sess(1, 'needs-you'), chan(null, true));
  assert.equal(channelLive(live), true);
  assert.equal(reduceDash(ui({ focus: 'detail' }), ch('r'), ctxOf([live]), NOW).ui.prompt?.kind, 'reply');
  assert.match(detailPane(live, [], 90, 20, plain, { focused: true }).join('\n'), /⌁ channel/);
});
