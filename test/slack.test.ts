import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SlackClient, errorText, type Fetch } from '../src/slack/api.ts';
import { clearStatus, endsAt, saveToken, setStatus, syncQuiet, verifyConnection, SLACK_OFF, STATUS_DURATIONS } from '../src/slack/actions.ts';
import { GENERATED_MAX, GLYPHS, STATUS_MAX, allLineTexts, dayKey, generateStartup, glyphFor, packIds, packSize, parseEmoji, rng, suggest } from '../src/slack/packs.ts';
import { readSlackState, rollFor, currentStatus } from '../src/slack/state.ts';
import { readToken, storeToken } from '../src/slack/token.ts';
import { runSlack, runStatus, untilToday, MANIFEST, type StatusIo } from '../src/slack/cli.ts';
import { resolveConfig, slackConfig } from '../src/config.ts';
import { initialUi, parseKeys, reduceDash, toCtx, type DashCtx } from '../src/dash/keys.ts';
import { layoutFrame, type LayoutInput } from '../src/dash/layout.ts';
import { reduceMouse } from '../src/dash/mouse.ts';
import { panelEntries } from '../src/dash/actions-panel.ts';
import { statusPane, type SlackView } from '../src/dash/status-pane.ts';
import { cleanup, tempDir } from './helpers.ts';

let dir = '';
beforeEach(() => { dir = tempDir(); process.env.SWITCHBOARD_STATE_DIR = dir; });
afterEach(() => { cleanup(dir); delete process.env.SWITCHBOARD_STATE_DIR; });

const MIN = 60_000;
/** A Wednesday in June (no friday pack, no christmas) and a Friday in December, local time. */
const WED = new Date(2026, 5, 10, 10, 0).getTime();
const FRI_DEC = new Date(2026, 11, 18, 10, 0).getTime();

/* ---------- packs ---------- */

test('suggest: the same day and roll give the same list, another roll or pack another one', () => {
  assert.deepEqual(suggest('mix', WED, 0), suggest('mix', WED, 0));
  assert.notDeepEqual(suggest('mix', WED, 0).map((i) => i.text), suggest('mix', WED, 1).map((i) => i.text));
  assert.notDeepEqual(suggest('mix', WED, 0).map((i) => i.text), suggest('mix', WED + 24 * 60 * MIN, 0).map((i) => i.text));
  assert.equal(suggest('nope', WED).length, 0);
});

test('every suggestion fits Slack: text within 100 characters, a plain shortcode, a glyph, over many seeds', () => {
  for (const day of [WED, FRI_DEC]) for (let roll = 0; roll < 60; roll++) for (const id of packIds(day)) {
    for (const it of suggest(id, day, roll)) {
      assert.ok(it.text.length > 0 && it.text.length <= STATUS_MAX, it.text);
      assert.match(it.code, /^[a-z0-9_+-]+$/);
      assert.ok(it.glyph.length > 0);
      assert.equal(GLYPHS[it.glyph], it.code, it.glyph + ' maps back to its shortcode');
    }
  }
});

test('the packs hold plenty: over 250 hand-written lines, one glyph per shortcode and one shortcode per glyph, no line twice in a pack', () => {
  const MON_DEC = new Date(2026, 11, 14, 10, 0).getTime();
  const norm = (g: string) => g.split(String.fromCharCode(0xfe0f)).join('');
  const byCode = new Map<string, Set<string>>();
  const byGlyph = new Map<string, Set<string>>();
  let total = 0;
  for (const id of packIds(MON_DEC)) {
    if (id === 'mix') continue;
    total += packSize(id);
    const seen = new Set<string>();
    for (let roll = 0; roll < 60; roll++) for (const it of suggest(id, MON_DEC, roll)) {
      if (it.pack !== 'startup') seen.add(it.text);
      byCode.set(it.code, (byCode.get(it.code) ?? new Set()).add(norm(it.glyph)));
      byGlyph.set(norm(it.glyph), (byGlyph.get(norm(it.glyph)) ?? new Set()).add(it.code));
    }
    if (id !== 'startup') assert.equal(seen.size, packSize(id), id + ': every line is reachable and none is listed twice');
  }
  assert.ok(total > 250, 'hand-written lines: ' + total);
  for (const [c, g] of byCode) assert.equal(g.size, 1, c + ' has two glyphs: ' + [...g]);
  for (const [g, c] of byGlyph) assert.equal(c.size, 1, g + ' has two shortcodes: ' + [...c]);
});

test('every pack line is short and deadpan: at most 48 characters (90 in the startup pack), no exclamation marks, no emoji in the text', () => {
  const MON_DEC = new Date(2026, 11, 14, 10).getTime();
  for (const id of packIds(MON_DEC)) {
    if (id === 'mix') continue;
    for (let roll = 0; roll < 30; roll++) for (const it of suggest(id, MON_DEC, roll)) {
      assert.ok(it.text.length <= (id === 'startup' ? 90 : 48), id + ' too long (' + it.text.length + '): ' + it.text);
      assert.ok(!/[!?]/.test(it.text), id + ' is too excited: ' + it.text);
      assert.ok(!/[()]/.test(it.text), id + ' hedges in brackets: ' + it.text);
      assert.ok(!/\p{Extended_Pictographic}/u.test(it.text), id + ' has an emoji in its text: ' + it.text);
    }
  }
});

test('the generator also dresses mundane life in corporate clothes (midday nutrition pivot style)', () => {
  const all = Array.from({ length: 600 }, (_, i) => generateStartup(rng('m' + i)).text);
  assert.ok(all.some((x) => /^(Executing|Scheduling|Running|Launching|Facilitating|Hosting|Piloting) a /.test(x)), 'some are the mundane kind');
  assert.ok(all.some((x) => / my (own )?/.test(x)) && all.some((x) => /^[A-Z][a-z-]+ \S+ \S+$/.test(x)));
});

test('the calendar: a pack for every weekday, the weekend, each season and the usual dates of the year', () => {
  const on = (y: number, m: number, d: number) => packIds(new Date(y, m - 1, d, 10).getTime());
  const day = (d: number) => on(2026, 6, d); // June 2026: the 8th is a Monday
  assert.ok(day(8).includes('monday') && day(9).includes('tuesday') && day(10).includes('wednesday') && day(11).includes('thursday') && day(12).includes('friday'));
  assert.ok(day(13).includes('weekend') && day(14).includes('weekend'));
  for (const [d, id] of [[8, 'monday'], [9, 'tuesday'], [10, 'wednesday'], [11, 'thursday'], [12, 'friday'], [13, 'weekend']] as const) {
    const others = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'weekend'].filter((x) => x !== id);
    assert.ok(!others.some((x) => day(d).includes(x)), id + ' alone');
  }
  assert.ok(on(2027, 1, 5).includes('newyear') && !on(2027, 1, 21).includes('newyear'));
  assert.ok(on(2027, 2, 10).includes('winter') && !on(2027, 3, 20).includes('winter'));
  assert.ok(on(2026, 4, 15).includes('spring') && on(2026, 3, 20).includes('spring') && !on(2026, 6, 21).includes('spring'));
  assert.ok(on(2026, 7, 14).includes('summer') && on(2026, 8, 31).includes('summer') && !on(2026, 9, 1).includes('summer'));
  assert.ok(on(2026, 9, 10).includes('rentree') && !on(2026, 9, 26).includes('rentree'));
  assert.ok(on(2026, 10, 5).includes('autumn') && on(2026, 11, 5).includes('autumn') && !on(2026, 11, 20).includes('autumn'));
  assert.ok(on(2026, 10, 25).includes('halloween') && !on(2026, 10, 10).includes('halloween'));
  assert.ok(on(2026, 11, 25).includes('blackfriday') && !on(2026, 11, 19).includes('blackfriday'));
  assert.ok(on(2026, 12, 25).includes('xmas') && on(2027, 1, 3).includes('xmas') && !on(2027, 1, 7).includes('xmas'));
  // the last ten days of a quarter: 22 to 31 March, 21 to 30 June
  assert.ok(on(2026, 3, 22).includes('quarterend') && !on(2026, 3, 21).includes('quarterend'));
  assert.ok(on(2026, 6, 21).includes('quarterend') && on(2026, 6, 30).includes('quarterend') && !on(2026, 6, 20).includes('quarterend'));
  assert.ok(!on(2026, 7, 5).includes('quarterend'));
  // every day of a year has the always-on packs, mix first, fresh last, and never a pack twice
  for (let n = 0; n < 366; n++) {
    const ids = packIds(new Date(2026, 0, 1 + n, 10).getTime());
    assert.equal(ids[0], 'mix');
    assert.equal(ids[ids.length - 1], 'fresh');
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ['startup', 'focus', 'meeting', 'food', 'away', 'ship']) assert.ok(ids.includes(id));
    assert.ok(ids.some((id) => ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'weekend'].includes(id)), 'a day-of-week pack every day');
  }
});

test('the mix leads with what fits the day: the day-of-week pack and the season first', () => {
  const sat = new Date(2026, 6, 11, 10).getTime(); // Saturday in July
  const first = suggest('mix', sat, 0).map((i) => i.pack);
  assert.ok(first.includes('weekend') && first.includes('summer'));
  assert.ok(first.indexOf('weekend') < first.indexOf('focus') || !first.includes('focus'));
});

test('packs: monday only on a Monday, friday only on a Friday, xmas only around Christmas, mix first', () => {
  assert.equal(packIds(WED)[0], 'mix');
  assert.ok(!packIds(new Date(2026, 5, 9, 10).getTime()).includes('monday') === true);
  assert.ok(packIds(new Date(2026, 5, 8, 10).getTime()).includes('monday'), 'June 8 2026 is a Monday');
  assert.ok(!packIds(WED).includes('friday') && !packIds(WED).includes('xmas'));
  assert.ok(packIds(FRI_DEC).includes('friday') && packIds(FRI_DEC).includes('xmas'));
  // the contextual ones lead the mix on their day
  const mix = suggest('mix', FRI_DEC, 0).map((i) => i.pack);
  assert.ok(mix.includes('friday') && mix.includes('xmas'));
  assert.ok(!suggest('mix', WED, 0).some((i) => i.pack === 'friday'));
});

test('generateStartup: short deadpan corporate-speak, deterministic per seed, never a parenthesis', () => {
  assert.deepEqual(generateStartup(rng('x')), generateStartup(rng('x')));
  const texts = new Set<string>();
  let longest = 0;
  for (let i = 0; i < 400; i++) {
    const t = generateStartup(rng('seed' + i)).text;
    texts.add(t);
    longest = Math.max(longest, t.length);
    assert.ok(!/[()]/.test(t), 'no parenthesis: ' + t);
    assert.match(t, /^[A-Z]/, 'starts like a sentence: ' + t);
  }
  assert.ok(texts.size > 330, 'plenty of variety: ' + texts.size);
  assert.ok(longest <= GENERATED_MAX, 'concise: ' + longest);
});

test('the startup pack: your original fourteen and the pasted LinkedIn-parody lines are all there, none longer than 90 characters', () => {
  const ORIGINAL = ['Disrupting my own bandwidth', 'Ideating next-gen paradigms', 'Optimizing cross-functional synergies', 'Double-clicking on deep work', 'Scaling mission-critical deliverables', 'Aligning on north-star metrics', 'Hacking growth vectors over lunch', 'Pivoting to high-leverage outcomes', 'Building the plane while flying it', 'Recharging human capital, AFK', 'Circling back to low-hanging fruit', '10x-ing my personal velocity', 'Boiling the ocean, BRB', 'Unlocking actionable insights'];
  const seen = new Set<string>();
  for (let roll = 0; roll < 80; roll++) for (const it of suggest('startup', WED, roll)) seen.add(it.text);
  for (const line of ORIGINAL) assert.ok(seen.has(line), 'missing: ' + line);
  assert.ok(packSize('startup') >= 160, 'hand-written: ' + packSize('startup'));
  const all = allLineTexts('en');
  for (const line of ['I don\'t solve problems, I iterate on opportunities', 'Fail fast, learn faster: every micro-task is a lesson in humility', 'The impossible is just a Jira ticket that hasn\'t been sized yet']) assert.ok(all.includes(line.toLowerCase()), 'missing: ' + line);
  for (const text of seen) assert.ok(text.length <= 90, 'too long (' + text.length + '): ' + text);
  assert.ok(![...seen].some((x) => /taught me|Thrilled|Humbled|Unpopular|cat\b/i.test(x)));
});

test('parseEmoji: :code:, code or the glyph; anything else is refused', () => {
  assert.equal(parseEmoji(':rocket:'), 'rocket');
  assert.equal(parseEmoji('Rocket'), 'rocket');
  assert.equal(parseEmoji('🚀'), 'rocket');
  assert.equal(parseEmoji('🗺'), 'world_map', 'with or without the variation selector');
  assert.equal(parseEmoji('🗺' + String.fromCharCode(0xfe0f)), 'world_map');
  assert.equal(parseEmoji('two words'), null);
  assert.equal(parseEmoji('😀'), null);
  assert.equal(glyphFor('rocket'), '🚀');
  assert.equal(glyphFor('custom_party'), ':custom_party:');
});

/* ---------- the API client ---------- */

interface Call { url: string; method: string; headers: Record<string, string>; body: string }
function fakeFetch(replies: Array<{ status?: number; body?: unknown; throws?: Error; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const r = replies.shift() ?? { body: { ok: true } };
    if (r.throws) throw r.throws;
    return { status: r.status ?? 200, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, json: async () => r.body };
  };
  return { f, calls };
}

test('client: a form-encoded POST with the token in the Authorization header only', async () => {
  const { f, calls } = fakeFetch([{ body: { ok: true } }]);
  const r = await new SlackClient('xoxp-secret-token', f).setStatus('Hello & goodbye', 'rocket', 1_800_000_000);
  assert.equal(r.ok, true);
  assert.equal(calls[0].url, 'https://slack.com/api/users.profile.set');
  assert.equal(calls[0].headers.Authorization, 'Bearer xoxp-secret-token');
  assert.match(calls[0].headers['Content-Type'], /^application\/x-www-form-urlencoded/);
  assert.ok(!calls[0].body.includes('xoxp'), 'the token is not in the body');
  const profile = JSON.parse(new URLSearchParams(calls[0].body).get('profile')!);
  assert.deepEqual(profile, { status_text: 'Hello & goodbye', status_emoji: ':rocket:', status_expiration: 1_800_000_000 });
});

test('client: clearing sends empty text, no emoji and no expiry', async () => {
  const { f, calls } = fakeFetch([{ body: { ok: true } }]);
  await new SlackClient('xoxp-t', f).setStatus('', '', 0);
  assert.deepEqual(JSON.parse(new URLSearchParams(calls[0].body).get('profile')!), { status_text: '', status_emoji: '', status_expiration: 0 });
});

test('client: errors become sentences, the token never shows, a 429 carries Retry-After, network and timeout are told apart', async () => {
  const bad = await new SlackClient('xoxp-secret-token', fakeFetch([{ body: { ok: false, error: 'invalid_auth' } }]).f).whoAmI();
  assert.equal(bad.ok, false);
  assert.match(errorText(bad as { ok: false; error: string }), /sb slack setup/);
  assert.ok(!errorText(bad as { ok: false; error: string }).includes('xoxp'));
  const scope = await new SlackClient('xoxp-t', fakeFetch([{ body: { ok: false, error: 'missing_scope', needed: 'dnd:write' } }]).f).snooze(30);
  assert.match(errorText(scope as { ok: false; error: string }), /dnd:write/);
  const limited = await new SlackClient('xoxp-t', fakeFetch([{ status: 429, headers: { 'retry-after': '7' }, body: {} }]).f).getProfile();
  assert.deepEqual(limited, { ok: false, error: 'ratelimited', retryAfter: 7 });
  const net = await new SlackClient('xoxp-t', fakeFetch([{ throws: new Error('ENOTFOUND') }]).f).whoAmI();
  assert.equal((net as { error: string }).error, 'network');
  const slow = await new SlackClient('xoxp-t', fakeFetch([{ throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) }]).f).whoAmI();
  assert.equal((slow as { error: string }).error, 'timeout');
});

test('client: profile and snooze answers are read, snooze_not_active counts as success', async () => {
  const p = await new SlackClient('xoxp-t', fakeFetch([{ body: { ok: true, profile: { status_text: 'In a call', status_emoji: ':phone:', status_expiration: 5 } } }]).f).getProfile();
  assert.deepEqual(p, { ok: true, data: { text: 'In a call', emoji: ':phone:', expiration: 5 } });
  const { f, calls } = fakeFetch([{ body: { ok: true } }, { body: { ok: false, error: 'snooze_not_active' } }]);
  const c = new SlackClient('xoxp-t', f);
  assert.equal((await c.snooze(120)).ok, true);
  assert.equal(new URLSearchParams(calls[0].body).get('num_minutes'), '120');
  assert.equal((await c.endSnooze()).ok, true);
});

/* ---------- the token ---------- */

test('token: the environment wins, then the Keychain; it must be a user token; the real Keychain is never read under test', () => {
  assert.deepEqual(readToken({ env: { SWITCHBOARD_SLACK_TOKEN: 'xoxp-env' }, keychain: () => 'xoxp-kc' }), { token: 'xoxp-env' });
  assert.deepEqual(readToken({ env: {}, keychain: () => ' xoxp-kc\n' }), { token: 'xoxp-kc' });
  assert.match((readToken({ env: {}, keychain: () => null }) as { error: string }).error, /sb slack setup/);
  assert.match((readToken({ env: {}, keychain: () => 'xoxb-bot' }) as { error: string }).error, /user token/);
  // no injection: node --test sets NODE_TEST_CONTEXT, so this must not reach for the machine's Keychain
  assert.ok('error' in readToken({ env: {} }));
});

/* ---------- actions ---------- */

const on = (extra: Record<string, unknown> = {}) => resolveConfig({ slack: { enabled: true, ...extra } });

test('config: slack is off by default, dnd on for 120 minutes, wrong types fall back', () => {
  assert.deepEqual(slackConfig(resolveConfig({})), { enabled: false, dnd: true, dndMinutes: 120, language: 'en' });
  assert.deepEqual(slackConfig({ slack: { enabled: 'yes', dnd: 'no', dndMinutes: -3, language: 'de' } as never }), { enabled: false, dnd: true, dndMinutes: 120, language: 'en' });
  assert.equal(slackConfig({ slack: { enabled: true, language: 'fr' } }).language, 'fr');
  assert.equal(slackConfig({ slack: { enabled: true, dndMinutes: 45 } }).dndMinutes, 45);
  assert.equal(slackConfig({ slack: { enabled: true, dndMinutes: 99999 } }).dndMinutes, 1440);
});

test('endsAt: auto uses the item, else 19:00; today never lands in the past; no expiry is null', () => {
  assert.equal(endsAt('auto', 45, WED), WED + 45 * MIN);
  assert.equal(endsAt('auto', undefined, WED), new Date(2026, 5, 10, 19, 0).getTime());
  assert.equal(endsAt('eod', 30, WED), new Date(2026, 5, 10, 19, 0).getTime());
  const late = new Date(2026, 5, 10, 22, 0).getTime();
  assert.equal(endsAt('eod', undefined, late), late + 60 * MIN, 'after 19:00 an hour');
  assert.equal(endsAt(90, 10, WED), WED + 90 * MIN);
  assert.equal(endsAt(null, 10, WED), null);
  assert.deepEqual(STATUS_DURATIONS.map((x) => x.label), ['auto', '30m', '1h', '2h', 'today', 'no expiry']);
});

test('setStatus: refused while slack.enabled is off, no call made', async () => {
  const { f, calls } = fakeFetch([]);
  const r = await setStatus(resolveConfig({}), { text: 'x', code: 'rocket' }, null, { client: new SlackClient('xoxp-t', f) });
  assert.deepEqual(r, { ok: false, message: SLACK_OFF });
  assert.equal(calls.length, 0);
});

test('setStatus and clearStatus: the call, the state file, the sentence', async () => {
  const { f, calls } = fakeFetch([{ body: { ok: true } }, { body: { ok: true } }]);
  const client = new SlackClient('xoxp-t', f);
  const until = WED + 60 * MIN;
  const r = await setStatus(on(), { text: 'Boiling the ocean, BRB', code: 'ocean' }, until, { client, now: () => WED });
  assert.equal(r.ok, true);
  assert.match(r.message, /🌊 Boiling the ocean, BRB \(until \d\d:\d\d\)/);
  assert.equal(JSON.parse(new URLSearchParams(calls[0].body).get('profile')!).status_expiration, Math.floor(until / 1000));
  assert.deepEqual(currentStatus(readSlackState(), WED), { text: 'Boiling the ocean, BRB', code: 'ocean', until });
  assert.equal(currentStatus(readSlackState(), until + 1), null, 'expired');
  const c = await clearStatus(on(), { client });
  assert.equal(c.message, 'status cleared');
  assert.equal(readSlackState().status, null);
});

test('setStatus: a Slack error is returned as a sentence and the state is left alone', async () => {
  const client = new SlackClient('xoxp-t', fakeFetch([{ body: { ok: false, error: 'profile_status_set_failed_not_valid_emoji' } }]).f);
  const r = await setStatus(on(), { text: 'x', code: 'nope' }, null, { client });
  assert.equal(r.ok, false);
  assert.match(r.message, /does not know that emoji/);
  assert.equal(readSlackState().status, undefined);
});

test('syncQuiet: on snoozes for slack.dndMinutes, off ends only a snooze this tool started, nothing when slack or dnd is off', async () => {
  const { f, calls } = fakeFetch([{ body: { ok: true } }, { body: { ok: true } }]);
  const client = new SlackClient('xoxp-t', f);
  assert.equal(await syncQuiet(resolveConfig({}), true, { client }), null);
  assert.equal(await syncQuiet(on({ dnd: false }), true, { client }), null);
  assert.equal(calls.length, 0);
  assert.equal(await syncQuiet(on(), false, { client }), null, 'nothing of ours to end');
  assert.equal(calls.length, 0);
  assert.match((await syncQuiet(on({ dndMinutes: 45 }), true, { client, now: () => WED }))!, /snoozed until/);
  assert.equal(new URLSearchParams(calls[0].body).get('num_minutes'), '45');
  assert.equal(readSlackState().dnd?.until, WED + 45 * MIN);
  assert.equal(await syncQuiet(on(), false, { client }), 'Slack notifications back on');
  assert.equal(calls[1].url, 'https://slack.com/api/dnd.endSnooze');
  assert.equal(readSlackState().dnd, null);
});

test('syncQuiet: a missing token or a Slack error is a message, never an exception', async () => {
  const noToken = await syncQuiet(on(), true, {});
  assert.match(noToken!, /^slack: no Slack token/);
  const client = new SlackClient('xoxp-t', fakeFetch([{ body: { ok: false, error: 'missing_scope', needed: 'dnd:write' } }]).f);
  assert.match((await syncQuiet(on(), true, { client }))!, /dnd:write/);
  assert.equal(readSlackState().dnd, undefined, 'a failed snooze is not recorded');
});

/* ---------- sb status ---------- */

function io(cfg = on(), replies: Parameters<typeof fakeFetch>[0] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const net = fakeFetch(replies);
  const i: StatusIo = { log: (s) => out.push(s), err: (s) => err.push(s), now: () => WED, cfg, deps: { client: new SlackClient('xoxp-t', net.f), now: () => WED } };
  return { i, out, err, calls: net.calls };
}

test('sb status: lists numbered suggestions offline, says when Slack is off, rejects an unknown pack', async () => {
  const a = io(resolveConfig({}));
  assert.equal(await runStatus([], a.i), 0);
  assert.equal(a.calls.length, 0);
  assert.match(a.out[0], /^status: none set from here/);
  assert.match(a.out.join('\n'), /^ 1 {2}\S+ .+/m);
  assert.match(a.out.join('\n'), /\[mix\] startup focus meeting food away ship/);
  assert.match(a.out.join('\n'), /Slack is off/);
  const b = io();
  assert.equal(await runStatus(['--pack', 'bogus'], b.i), 2);
  assert.match(b.err[0], /unknown pack "bogus": mix, startup/);
});

test('sb status <n>: sets the line the listing showed, with its own duration or the flags', async () => {
  const shown = suggest('mix', WED, 0);
  const a = io(on(), [{ body: { ok: true } }]);
  assert.equal(await runStatus(['2'], a.i), 0);
  let p = JSON.parse(new URLSearchParams(a.calls[0].body).get('profile')!);
  assert.equal(p.status_text, shown[1].text);
  assert.equal(p.status_emoji, ':' + shown[1].code + ':');
  const b = io(on(), [{ body: { ok: true } }]);
  await runStatus(['1', '--for', '90m'], b.i);
  p = JSON.parse(new URLSearchParams(b.calls[0].body).get('profile')!);
  assert.equal(p.status_expiration, Math.floor((WED + 90 * MIN) / 1000));
  const c = io(on(), [{ body: { ok: true } }]);
  await runStatus(['1', '--forever'], c.i);
  assert.equal(JSON.parse(new URLSearchParams(c.calls[0].body).get('profile')!).status_expiration, 0);
  const d2 = io();
  assert.equal(await runStatus(['99'], d2.i), 2);
  assert.match(d2.err[0], /no suggestion 99/);
});

test('sb status: --dry-run writes nothing, a bad duration or time is refused before any call, Slack off refuses', async () => {
  const a = io();
  assert.equal(await runStatus(['1', '--dry-run'], a.i), 0);
  assert.match(a.out[0], /^would set /);
  assert.equal(a.calls.length, 0);
  for (const bad of [['1', '--for', '90'], ['1', '--for'], ['1', '--until', '25:00'], ['1', '--until', '09:00']]) {
    const b = io();
    assert.equal(await runStatus(bad, b.i), 2, bad.join(' '));
    assert.equal(b.calls.length, 0);
  }
  const off = io(resolveConfig({}));
  assert.equal(await runStatus(['1'], off.i), 1);
  assert.equal(off.err[0], SLACK_OFF);
  assert.equal(off.calls.length, 0);
});

test('sb status set: your own words, an emoji, the 100 character cap, clear', async () => {
  const a = io(on(), [{ body: { ok: true } }]);
  assert.equal(await runStatus(['set', 'Reviewing', 'the', 'plan', '--emoji', ':eyes:', '--for', '1h'], a.i), 0);
  assert.deepEqual(JSON.parse(new URLSearchParams(a.calls[0].body).get('profile')!), { status_text: 'Reviewing the plan', status_emoji: ':eyes:', status_expiration: Math.floor((WED + 60 * MIN) / 1000) });
  const b = io(on(), [{ body: { ok: true } }]);
  await runStatus(['set', 'plain'], b.i);
  assert.equal(JSON.parse(new URLSearchParams(b.calls[0].body).get('profile')!).status_emoji, ':speech_balloon:');
  assert.equal(await runStatus(['set', 'x'.repeat(101)], io().i), 2);
  assert.equal(await runStatus(['set'], io().i), 2);
  assert.equal(await runStatus(['set', 'hi', '--emoji', 'two words'], io().i), 2);
  const c = io(on(), [{ body: { ok: true } }]);
  assert.equal(await runStatus(['clear'], c.i), 0);
  assert.deepEqual(JSON.parse(new URLSearchParams(c.calls[0].body).get('profile')!), { status_text: '', status_emoji: '', status_expiration: 0 });
});

test('sb status more: the roll is kept for the day, so a number keeps meaning the line on screen; a new day starts again', async () => {
  const a = io();
  await runStatus(['more'], a.i);
  assert.equal(rollFor(readSlackState(), dayKey(WED)), 1);
  assert.equal(rollFor(readSlackState(), dayKey(WED + 24 * 60 * MIN)), 0);
  const shown = suggest('mix', WED, 1);
  const b = io(on(), [{ body: { ok: true } }]);
  await runStatus(['1'], b.i);
  assert.equal(JSON.parse(new URLSearchParams(b.calls[0].body).get('profile')!).status_text, shown[0].text);
});

test('untilToday: a time still to come today, nothing else', () => {
  assert.equal(untilToday('17:30', WED), new Date(2026, 5, 10, 17, 30).getTime());
  assert.equal(untilToday('9:05', WED), null, 'already past');
  assert.equal(untilToday('24:00', WED), null);
  assert.equal(untilToday('soon', WED), null);
});

test('sb slack setup: without a token it prints the manifest and the Keychain command; with one it checks the connection', async () => {
  const out: string[] = [];
  const err: string[] = [];
  assert.equal(await runSlack(['setup'], { log: (s) => out.push(s), err: (s) => err.push(s), cfg: resolveConfig({}) }), 0);
  const text = out.join('\n');
  assert.match(text, /not connected yet/);
  assert.ok(text.includes('users.profile:write') && text.includes('dnd:write') && text.includes('users.profile:read'));
  assert.ok(text.includes('security add-generic-password -U -a switchboard -s switchboard-slack -w'));
  assert.ok(!/xoxp-[A-Za-z0-9]/.test(text), 'no token anywhere');
  assert.ok(MANIFEST.includes('token_rotation_enabled: false'));
  const ok = fakeFetch([{ body: { ok: true, user: 'henri', team: 'Lokki' } }, { body: { ok: true, profile: { status_text: '', status_emoji: '' } } }]);
  const o2: string[] = [];
  assert.equal(await runSlack(['setup'], { log: (s) => o2.push(s), err: () => {}, cfg: on(), client: new SlackClient('xoxp-t', ok.f) }), 0);
  assert.match(o2[0], /connected as henri in Lokki/);
  assert.match(o2.join('\n'), /slack.enabled in config.json: on/);
  const bad = fakeFetch([{ body: { ok: false, error: 'token_revoked' } }]);
  const e2: string[] = [];
  assert.equal(await runSlack(['setup'], { log: () => {}, err: (s) => e2.push(s), cfg: on(), client: new SlackClient('xoxp-t', bad.f) }), 1);
  assert.match(e2[0], /refused the token/);
  assert.equal(await runSlack(['nope'], { log: () => {}, err: () => {}, cfg: on() }), 2);
});

/* ---------- the dashboard ---------- */

const view = (o: Partial<SlackView> = {}): SlackView => ({ enabled: true, roll: 0, current: null, dnd: null, ...o });
const ctxOf = (v: SlackView = view()): DashCtx => ({ ...toCtx([]), slack: v });
const inp = (ctx: DashCtx, now = WED): LayoutInput => ({ items: [], quota: { five: null, seven: null }, warning: null, quiet: false, now, peek: [], hiddenArchived: 0, ctx });
const press = (ui: ReturnType<typeof initialUi>, ch: string, ctx: DashCtx, now = WED) => reduceDash(ui, { t: 'char', ch }, ctx, now);

test('page: e opens the highlighted line in the prompt, emoji included, to edit it before it goes to Slack; w is the blank prompt', () => {
  const ctx = ctxOf();
  const open = press(initialUi(), 'Y', ctx).ui;
  const it = suggest('mix', WED, 0)[0];
  const e = press(open, 'e', ctx);
  assert.equal(e.ui.prompt?.kind, 'status');
  assert.equal(e.ui.prompt?.buf, ':' + it.code + ': ' + it.text);
  assert.equal(press(open, 'w', ctx).ui.prompt?.buf, '');
  // the cursor: home, then past ":code: ", type a word in front, enter sends the edited words with the same emoji
  let ui = reduceDash(e.ui, { t: 'home' }, ctx, WED).ui;
  for (let i = 0; i < it.code.length + 3; i++) ui = reduceDash(ui, { t: 'right' }, ctx, WED).ui;
  for (const ch of 'Really ') ui = press(ui, ch, ctx).ui;
  const sent = reduceDash(ui, { t: 'enter' }, ctx, WED);
  assert.deepEqual(sent.action, { t: 'slack', op: 'say', code: it.code, text: 'Really ' + it.text, dur: 0 });
});

test('prompt: ← → move the cursor, Option+← → jump a word, typing and backspace work at the cursor, Ctrl-A / Ctrl-E go to the ends', () => {
  const ctx = ctxOf();
  let ui = press(press(initialUi(), 'Y', ctx).ui, 'w', ctx).ui;
  const key = (k: Parameters<typeof reduceDash>[1]) => { ui = reduceDash(ui, k, ctx, WED).ui; };
  for (const ch of 'one two three') ui = press(ui, ch, ctx).ui;
  key({ t: 'wordleft' }); key({ t: 'wordleft' });
  assert.equal(ui.prompt?.cur, 4);
  press(ui, 'X', ctx);
  ui = press(ui, 'X', ctx).ui;
  assert.equal(ui.prompt?.buf, 'one Xtwo three');
  key({ t: 'backspace' });
  assert.equal(ui.prompt?.buf, 'one two three');
  key({ t: 'wordright' });
  assert.equal(ui.prompt?.cur, 7);
  key({ t: 'wordback' });
  assert.equal(ui.prompt?.buf, 'one  three');
  key({ t: 'home' }); key({ t: 'left' });
  assert.equal(ui.prompt?.cur, 0);
  key({ t: 'backspace' });
  assert.equal(ui.prompt?.buf, 'one  three', 'nothing before the cursor');
  key({ t: 'end' }); key({ t: 'right' });
  assert.equal(ui.prompt?.cur, 'one  three'.length);
  ui = press(ui, '!', ctx).ui;
  assert.equal(ui.prompt?.buf, 'one  three!');
  assert.deepEqual(parseKeys('\x01\x05\x1bb\x1bf\x1b[1;3D\x1b[1;3C'), [{ t: 'home' }, { t: 'end' }, { t: 'wordleft' }, { t: 'wordright' }, { t: 'wordleft' }, { t: 'wordright' }]);
});

test('Y opens the page on every tab with the stored roll; esc closes; q quits', () => {
  for (const tab of ['agents', 'gitlab', 'board', 'day', 'insights'] as const) {
    assert.deepEqual(press({ ...initialUi(), tab }, 'Y', ctxOf(view({ roll: 3 }))).ui.status, { at: 0, pack: 0, dur: 0, roll: 3 }, tab);
  }
  const open = press(initialUi(), 'Y', ctxOf()).ui;
  assert.equal(reduceDash(open, { t: 'esc' }, ctxOf(), WED).ui.status, null);
  assert.equal(press(open, 'Y', ctxOf()).ui.status, null);
  assert.equal(press(open, 'q', ctxOf()).action?.t, 'quit');
});

test('page keys: enter sets the line under the cursor until its own end, a digit sets that line, t changes the duration, ←→ the pack', () => {
  const ctx = ctxOf();
  const open = press(initialUi(), 'Y', ctx).ui;
  const shown = suggest('mix', WED, 0);
  const set = reduceDash(open, { t: 'enter' }, ctx, WED);
  assert.deepEqual(set.action, { t: 'slack', op: 'set', code: shown[0].code, text: shown[0].text, until: endsAt('auto', shown[0].minutes, WED) });
  const third = press(open, '3', ctx);
  assert.deepEqual(third.action, { t: 'slack', op: 'set', code: shown[2].code, text: shown[2].text, until: endsAt('auto', shown[2].minutes, WED) });
  const hour = press(press(press(open, 't', ctx).ui, 't', ctx).ui, 't', ctx).ui;
  assert.equal(STATUS_DURATIONS[hour.status!.dur].label, '2h');
  assert.equal((reduceDash(hour, { t: 'enter' }, ctx, WED).action as { until: number }).until, WED + 120 * MIN);
  const never = press(open, '-', ctx).ui;
  assert.equal((reduceDash(never, { t: 'enter' }, ctx, WED).action as { until: number | null }).until, null);
  const food = reduceDash(open, { t: 'right' }, ctx, WED).ui;
  assert.equal(food.status!.pack, 1);
  assert.equal(food.status!.at, 0);
  const ids = packIds(WED);
  assert.equal(reduceDash(open, { t: 'left' }, ctx, WED).ui.status!.pack, ids.length - 1, 'the packs wrap');
  assert.deepEqual((press(food, '1', ctx).action as { code: string }).code, suggest(ids[1], WED, 0)[0].code);
  // the cursor stays inside the list
  let ui = open;
  for (let i = 0; i < 20; i++) ui = reduceDash(ui, { t: 'down' }, ctx, WED).ui;
  assert.equal(ui.status!.at, shown.length - 1);
  assert.equal(press(open, '9', ctx).action === null || shown.length >= 9, true);
});

test('page keys: r shows others and remembers the roll, c clears, Slack off flashes instead of calling', () => {
  const ctx = ctxOf();
  const open = press(initialUi(), 'Y', ctx).ui;
  const r = press(open, 'r', ctx);
  assert.equal(r.ui.status!.roll, 1);
  assert.deepEqual(r.action, { t: 'slack', op: 'roll', roll: 1 });
  assert.deepEqual(press(open, 'c', ctx).action, { t: 'slack', op: 'clear' });
  const off = ctxOf(view({ enabled: false }));
  const o = reduceDash(press(initialUi(), 'Y', off).ui, { t: 'enter' }, off, WED);
  assert.equal(o.action, null);
  assert.match(o.ui.flash!, /Slack is off: press E/);
});

test('page keys: w opens a blank prompt; ":code: words" picks the emoji, plain words get the balloon, too long or empty is refused, the duration travels', () => {
  const ctx = ctxOf();
  const open = press(press(initialUi(), 'Y', ctx).ui, 't', ctx).ui;
  const prompt = press(open, 'w', ctx).ui;
  assert.equal(prompt.prompt?.kind, 'status');
  const type = (ui: typeof prompt, s: string) => [...s].reduce((u, ch) => reduceDash(u, { t: 'char', ch }, ctx, WED).ui, ui);
  const sent = reduceDash(type(prompt, ':eyes: reading the plan'), { t: 'enter' }, ctx, WED);
  assert.deepEqual(sent.action, { t: 'slack', op: 'say', code: 'eyes', text: 'reading the plan', dur: 1 });
  assert.equal(sent.ui.prompt, null);
  assert.equal((reduceDash(type(prompt, 'plain words'), { t: 'enter' }, ctx, WED).action as { code: string }).code, 'speech_balloon');
  assert.match(reduceDash(type(prompt, 'x'.repeat(101)), { t: 'enter' }, ctx, WED).ui.flash!, /100 characters/);
  assert.match(reduceDash(prompt, { t: 'enter' }, ctx, WED).ui.flash!, /nothing set/);
  assert.equal(reduceDash(prompt, { t: 'esc' }, ctx, WED).ui.prompt, null);
});

test('the page is listed in the ? menu and the ACTIONS panel', () => {
  assert.ok(panelEntries(initialUi(), ctxOf()).some((e) => e.key === 'Y' && /slack status/.test(e.short)));
});

test('page: what is set now, the snooze, the packs, the suggestions, the durations; Slack off says how to turn it on; geometry says overlay "status"', () => {
  const ui = { ...initialUi(), status: { at: 1, pack: 0, dur: 2, roll: 0 } };
  const f = layoutFrame(inp(ctxOf(view({ current: { text: 'Riding the merge train', code: 'steam_locomotive', until: WED + 30 * MIN }, dnd: WED + 90 * MIN }))), ui, { cols: 120, rows: 28 }, false);
  assert.equal(f.geo.overlay, 'status');
  const body = f.lines.join('\n');
  assert.match(body, /slack status/);
  assert.match(body, /🚂 Riding the merge train\s+\(until \d\d:\d\d\)/);
  assert.match(body, /notifications snoozed until/);
  assert.match(body, /\[mix\]/);
  assert.ok(body.includes(suggest('mix', WED, 0)[1].text), 'the second suggestion is on screen');
  assert.match(body, /▸ .*2 /, 'the cursor is on line 2');
  assert.match(body, /\[1h\]/);
  assert.match(body, /enter set/);
  const off = layoutFrame(inp(ctxOf(view({ enabled: false }))), ui, { cols: 120, rows: 28 }, false).lines.join('\n');
  assert.match(off, /setup ✗ Slack on \(E\)/);
  assert.match(off, /nothing set from here/);
  const pane = statusPane({ at: 0, pack: 0, dur: 0, roll: 0 }, view(), 80, 20, (_c, s) => s, WED);
  assert.equal(pane.lines.length, 20);
  assert.equal(pane.entries.length, suggest('mix', WED, 0).length);
});

test('mouse: in the page a click selects a line, a second one sets it, the wheel moves', () => {
  const ui = { ...initialUi(), status: { at: 0, pack: 0, dur: 0, roll: 0 } };
  const open = layoutFrame(inp(ctxOf()), ui, { cols: 100, rows: 28 }, false);
  const row = (i: number) => open.geo.bodyY + open.geo.entries[i].y;
  const sel = reduceMouse(ui, { t: 'mouse', kind: 'press', x: open.geo.detailX! + 3, y: row(2) }, ctxOf(), open.geo, WED);
  assert.equal(sel.ui.status!.at, 2);
  assert.equal(sel.action, null);
  const go = reduceMouse(sel.ui, { t: 'mouse', kind: 'press', x: open.geo.detailX! + 3, y: row(2) }, ctxOf(), open.geo, WED);
  assert.equal((go.action as { op: string }).op, 'set');
  assert.equal(reduceMouse(ui, { t: 'mouse', kind: 'wheel-down', x: open.geo.detailX! + 3, y: row(0) }, ctxOf(), open.geo, WED).ui.status!.at, 1);
});

/* ---------- setup from the dashboard ---------- */

const TOKEN = 'xoxp-1234-secret-abcdef';

test('storeToken: the injected writer gets it, a failure is a sentence without the token, and the real Keychain is never written under test', () => {
  const got: string[] = [];
  assert.deepEqual(storeToken(TOKEN, (x) => { got.push(x); }), { ok: true });
  assert.deepEqual(got, [TOKEN]);
  const bad = storeToken(TOKEN, () => { throw new Error('security add-generic-password -w ' + TOKEN + ' failed'); });
  assert.deepEqual(bad, { ok: false, error: 'could not write to the Keychain' });
  assert.ok(!JSON.stringify(bad).includes('secret'));
  assert.equal(storeToken(TOKEN).ok, false, 'no writer given under node --test: nothing is written');
});

test('saveToken: only a working user token is kept; the answer never holds it', async () => {
  const stored: string[] = [];
  const store = (x: string) => { stored.push(x); return { ok: true as const }; };
  const good = fakeFetch([{ body: { ok: true, user: 'henri', team: 'Lokki' } }]);
  const r = await saveToken('  ' + TOKEN + ' \n', { makeClient: (x) => new SlackClient(x, good.f), store });
  assert.equal(r.ok, true);
  assert.match(r.message, /connected as henri in Lokki/);
  assert.deepEqual(stored, [TOKEN], 'trimmed');
  assert.equal(good.calls[0].headers.Authorization, 'Bearer ' + TOKEN);
  assert.ok(!r.message.includes('secret'));
  // not a user token: no call at all
  const net = fakeFetch([]);
  const bot = await saveToken('xoxb-bot-token', { makeClient: (x) => new SlackClient(x, net.f), store });
  assert.equal(bot.ok, false);
  assert.match(bot.message, /xoxp-/);
  assert.equal(net.calls.length, 0);
  // Slack refuses it: nothing replaces the stored token
  const refused = fakeFetch([{ body: { ok: false, error: 'invalid_auth' } }]);
  const nope = await saveToken(TOKEN, { makeClient: (x) => new SlackClient(x, refused.f), store });
  assert.equal(nope.ok, false);
  assert.deepEqual(stored, [TOKEN], 'still only the first one');
  assert.ok(!nope.message.includes('secret'));
  // the Keychain refuses it
  const ok2 = fakeFetch([{ body: { ok: true, user: 'u', team: 't' } }]);
  const kc = await saveToken(TOKEN, { makeClient: (x) => new SlackClient(x, ok2.f), store: () => ({ ok: false, error: 'could not write to the Keychain' }) });
  assert.deepEqual(kc, { ok: false, message: 'could not write to the Keychain' });
});

test('verifyConnection: who you are, and a missing scope is said', async () => {
  const ok = fakeFetch([{ body: { ok: true, user: 'henri', team: 'Lokki' } }, { body: { ok: true, profile: { status_text: '' } } }]);
  assert.deepEqual(await verifyConnection({ client: new SlackClient('xoxp-t', ok.f) }), { ok: true, message: 'Slack connected as henri in Lokki' });
  const noScope = fakeFetch([{ body: { ok: true, user: 'henri', team: 'Lokki' } }, { body: { ok: false, error: 'missing_scope', needed: 'users.profile:read' } }]);
  const r = await verifyConnection({ client: new SlackClient('xoxp-t', noScope.f) });
  assert.equal(r.ok, false);
  assert.match(r.message, /connected as henri in Lokki, but .*users\.profile:read/);
  assert.equal((await verifyConnection({})).ok, false, 'no token under test');
});

test('page: opening it asks the runner to look for the token', () => {
  assert.deepEqual(press(initialUi(), 'Y', ctxOf()).action, { t: 'slack', op: 'check' });
});

test('page: E turns Slack on after a y/N question, and off at once; the question names what it allows', () => {
  const off = ctxOf(view({ enabled: false }));
  const open = press(initialUi(), 'Y', off).ui;
  const ask = press(open, 'E', off);
  assert.equal(ask.action, null);
  assert.match(ask.ui.confirm!.text, /turn ON slack\.enabled\?.*Slack status/);
  assert.deepEqual(ask.ui.confirm!.action, { t: 'setting', id: 'slack.enabled', value: true });
  assert.deepEqual(press(ask.ui, 'y', off).action, { t: 'setting', id: 'slack.enabled', value: true }, 'y confirms');
  assert.equal(press(ask.ui, 'n', off).action, null, 'anything but y drops it');
  const on = ctxOf();
  assert.deepEqual(press(press(initialUi(), 'Y', on).ui, 'E', on).action, { t: 'setting', id: 'slack.enabled', value: false });
});

test('page: p opens a token prompt; a wrong paste is refused without echoing it, a good one goes out once and the prompt closes; v checks', () => {
  const ctx = ctxOf(view({ token: 'no' }));
  const open = press(initialUi(), 'Y', ctx).ui;
  const prompt = press(open, 'p', ctx).ui;
  assert.equal(prompt.prompt?.kind, 'slacktoken');
  const type = (ui: typeof prompt, s: string) => [...s].reduce((u, ch) => reduceDash(u, { t: 'char', ch }, ctx, WED).ui, ui);
  const bad = reduceDash(type(prompt, 'xoxb-not-mine-secret'), { t: 'enter' }, ctx, WED);
  assert.equal(bad.action, null);
  assert.match(bad.ui.flash!, /user token starts with xoxp-/);
  assert.ok(!JSON.stringify(bad.ui.flash).includes('secret'), 'the refusal does not repeat what was typed');
  assert.equal(bad.ui.prompt?.kind, 'slacktoken', 'still open to try again');
  const good = reduceDash(type(prompt, TOKEN), { t: 'enter' }, ctx, WED);
  assert.deepEqual(good.action, { t: 'slack', op: 'token', token: TOKEN });
  assert.equal(good.ui.prompt, null);
  assert.ok(!JSON.stringify(good.ui).includes('secret'), 'the token is not kept in the screen state');
  assert.match(reduceDash(prompt, { t: 'enter' }, ctx, WED).ui.flash!, /nothing stored/);
  assert.equal(reduceDash(type(prompt, TOKEN), { t: 'esc' }, ctx, WED).ui.prompt, null);
  assert.deepEqual(press(open, 'v', ctx).action, { t: 'slack', op: 'verify' });
});

test('page: setting a status says what is missing first: Slack off, then no token', () => {
  const noToken = ctxOf(view({ token: 'no' }));
  const a = reduceDash(press(initialUi(), 'Y', noToken).ui, { t: 'enter' }, noToken, WED);
  assert.equal(a.action, null);
  assert.match(a.ui.flash!, /press p to paste/);
  const unknown = ctxOf(view({ token: 'unknown' }));
  assert.equal((reduceDash(press(initialUi(), 'Y', unknown).ui, { t: 'enter' }, unknown, WED).action as { op: string }).op, 'set', 'token unknown yet: let the call decide');
});

test('page: the token prompt draws dots and a count, never the token; the setup line follows what is missing', () => {
  const ctx = ctxOf(view({ token: 'no' }));
  const ui = { ...initialUi(), status: { at: 0, pack: 0, dur: 0, roll: 0 }, prompt: { kind: 'slacktoken' as const, id: 'slacktoken', label: 'token', buf: TOKEN } };
  const f = layoutFrame(inp(ctx), ui, { cols: 120, rows: 28 }, false);
  const last = f.lines[f.lines.length - 1];
  assert.match(last, /token •{15,} \(23 characters\)/);
  assert.ok(!f.lines.join('\n').includes('secret') && !f.lines.join('\n').includes('xoxp-1234'));
  const pane = (v: SlackView) => layoutFrame(inp(ctxOf(v)), { ...initialUi(), status: { at: 0, pack: 0, dur: 0, roll: 0 } }, { cols: 130, rows: 28 }, false).lines.join('\n');
  assert.match(pane(view({ enabled: false, token: 'no' })), /setup ✗ Slack on \(E\) {3}✗ token \(p paste\)/);
  assert.match(pane(view({ enabled: true, token: 'no' })), /setup ✓ Slack on \(E\) {3}✗ token/);
  assert.doesNotMatch(pane(view({ enabled: true, token: 'yes' })), /setup/);
  assert.doesNotMatch(pane(view({ enabled: true })), /setup/, 'token not looked at yet: no nagging');
});
