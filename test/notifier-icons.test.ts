import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.ts';
import { RSYNC_EXCLUDES } from '../src/install/app.ts';
import { brandedNotifierCheck, notificationsCheck, notifyTest } from '../src/install/doctor.ts';
import type { Diagnose } from '../src/notify/health.ts';
import { AlerterBackend, alerterArgs, chooseBackend, TerminalNotifierBackend, type AlertAct, type NotifyBackend, type PostArgs } from '../src/notify/backend.ts';
import { findBrandedNotifier, isBrandedBin, NOTIFIER_BUNDLE_ID, notifierBinOf } from '../src/notify/branded.ts';
import { deliver } from '../src/notify/deliver.ts';
import { ICON_NAMES, iconForKind, iconPath, iconsDir, imageFor } from '../src/notify/icons.ts';
import { notifyFix } from '../src/notify/health.ts';
import { PERMISSION_STEP, destRefusal, findSourceApp, planNotifier, runNotifier } from '../src/notify/notifier-app.ts';
import { assetsDir } from '../src/paths.ts';

// ---- the picture per kind ----

test('every badge exists as a real PNG, 256 px (the app icon 1024 px)', () => {
  for (const n of ICON_NAMES) {
    const p = iconPath(n);
    assert.ok(p, n + '.png is missing from assets/icons');
    const b = readFileSync(p);
    assert.equal(b.subarray(1, 4).toString(), 'PNG');
    assert.equal(b.readUInt32BE(16), 256, n + ' width');
    assert.equal(b.readUInt32BE(20), 256, n + ' height');
  }
  const app = readFileSync(join(iconsDir(), 'app.png'));
  assert.equal(app.readUInt32BE(16), 1024);
});

test('iconForKind: each kind of banner has its badge, kinds without one have none', () => {
  assert.equal(iconForKind('needs-you'), 'needs-you');
  assert.equal(iconForKind('escalation'), 'needs-you');
  assert.equal(iconForKind('done'), 'done');
  assert.equal(iconForKind('failed'), 'failed');
  assert.equal(iconForKind('ci-failed'), 'pipeline-failed');
  assert.equal(iconForKind('release-failed'), 'pipeline-failed');
  assert.equal(iconForKind('merged'), 'merged');
  assert.equal(iconForKind('release'), 'deployed-staging');
  assert.equal(iconForKind('review'), 'review');
  assert.equal(iconForKind('todo'), null);
  assert.equal(iconForKind('stale'), null);
  for (const n of ICON_NAMES) if (n !== 'released-production') assert.ok(existsSync(join(iconsDir(), n + '.png')));
});

test('imageFor: notifications.icons false means no picture; a missing file means no picture, not an error', () => {
  const on = DEFAULT_CONFIG;
  const off = resolveConfig({ notifications: { icons: false } });
  assert.equal(DEFAULT_CONFIG.notifications.icons, true);
  assert.equal(imageFor('done', on), join(iconsDir(), 'done.png'));
  assert.equal(imageFor('done', off), undefined);
  assert.equal(imageFor('release', on, 'released-production'), join(iconsDir(), 'released-production.png'));
  assert.equal(imageFor('todo', on), undefined);
  assert.equal(imageFor('done', on, undefined, join(tmpdir(), 'sb-no-such-icons')), undefined);
});

test('the installed copy carries the pictures and the script: self-update excludes neither assets nor scripts', () => {
  for (const e of RSYNC_EXCLUDES) assert.ok(!/assets|scripts|icons/.test(e), e);
  assert.ok(existsSync(join(assetsDir(), 'icons', 'app.png')));
});

// ---- the image reaches every backend ----

test('terminal-notifier and alerter get -contentImage; no image, no flag', async () => {
  const calls: string[][] = [];
  const b = new TerminalNotifierBackend('/bin/tn', (_b, args) => { calls.push(args); return 0; }, { name: 'osascript', async post() { return {}; }, async remove() {} });
  await b.post({ group: 'g', title: 'T', message: 'M', persistent: false, focus: 's', image: '/x/done.png' });
  await b.post({ group: 'g', title: 'T', message: 'M', persistent: false, focus: 's' });
  assert.equal(calls[0][calls[0].indexOf('-contentImage') + 1], '/x/done.png');
  assert.ok(!calls[1].includes('-contentImage'));
  const a: AlertAct = { bin: '/bin/alerter', group: 'g', title: 'T', message: 'M', persistent: false, focus: 's', image: '/x/done.png' };
  assert.equal(alerterArgs(a)[alerterArgs(a).indexOf('-contentImage') + 1], '/x/done.png');
  assert.ok(!alerterArgs({ ...a, image: undefined }).includes('-contentImage'));
  const launched: AlertAct[] = [];
  await new AlerterBackend('/bin/alerter', (p) => launched.push(p)).post({ group: 's1', title: 'T', message: 'M', persistent: false, image: '/x/done.png' });
  assert.equal(launched[0].image, '/x/done.png');
});

function recorder(): { be: NotifyBackend; posts: PostArgs[] } {
  const posts: PostArgs[] = [];
  return { posts, be: { name: 'terminal-notifier', async post(a) { posts.push(a); return {}; }, async remove() {} } };
}

test('deliver gives each banner the badge of its kind, a release the one of its environment, and honours notifications.icons', async () => {
  const { be, posts } = recorder();
  const deps = { backend: be, cfg: DEFAULT_CONFIG, sound: () => {}, say: () => {} };
  await deliver({ group: 'a', title: 'T', message: 'm', persistent: false, kind: 'needs-you', sound: null }, deps);
  await deliver({ group: 'gl:b', title: 'T', message: 'm', persistent: false, kind: 'release', sound: null, icon: 'released-production' }, deps);
  await deliver({ group: 'gl:c', title: 'T', message: 'm', persistent: false, kind: 'todo', sound: null }, deps);
  assert.equal(posts[0].image, join(iconsDir(), 'needs-you.png'));
  assert.equal(posts[1].image, join(iconsDir(), 'released-production.png'));
  assert.equal(posts[2].image, undefined);
  const off = recorder();
  await deliver({ group: 'a', title: 'T', message: 'm', persistent: false, kind: 'done', sound: null }, { ...deps, backend: off.be, cfg: resolveConfig({ notifications: { icons: false } }) });
  assert.equal(off.posts[0].image, undefined);
  assert.ok(!('icon' in off.posts[0]), 'the icon hint is not part of what a backend receives');
});

// ---- the branded sender ----

function fakeTn(root: string): string {
  const app = join(root, 'keg', 'terminal-notifier.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', 'terminal-notifier'), '#!/bin/sh\n');
  mkdirSync(join(root, 'keg', 'bin'), { recursive: true });
  writeFileSync(join(root, 'keg', 'bin', 'terminal-notifier'), '#!/bin/bash\nexec "' + app + '/Contents/MacOS/terminal-notifier" "$@"\n');
  return app;
}

test('findSourceApp follows the brew wrapper script to the .app next to it', () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-nt-'));
  const app = fakeTn(root);
  assert.equal(findSourceApp(join(root, 'keg', 'bin', 'terminal-notifier'), { exists: (p) => p.startsWith(root) && existsSync(p) }), app);
  assert.equal(findSourceApp(null, { exists: () => false }), null);
});

test('planNotifier: own identity, name and icon, then an ad hoc re-sign last (a changed bundle breaks the signature)', () => {
  const steps = planNotifier({ src: '/s/terminal-notifier.app', dest: '/d/Switchboard Notifier.app', appIcon: '/a/app.png', work: '/w' });
  const cmds = steps.map((s) => s.argv.join(' '));
  assert.ok(cmds.some((c) => c.includes('CFBundleIdentifier -string ' + NOTIFIER_BUNDLE_ID)));
  assert.ok(cmds.some((c) => c.includes('CFBundleName -string Switchboard')));
  assert.ok(cmds.some((c) => c.startsWith('cp -R /s/terminal-notifier.app')));
  assert.ok(cmds.some((c) => c.startsWith('iconutil -c icns /w/Switchboard.iconset')));
  assert.equal(steps.filter((s) => s.argv[0] === 'sips').length, 10);
  assert.deepEqual(steps[steps.length - 1].argv.slice(0, 5), ['codesign', '--force', '--deep', '-s', '-']);
  assert.ok(cmds.indexOf(cmds.find((c) => c.startsWith('iconutil'))!) < steps.length - 1, 'the icon is in place before signing');
});

test('destRefusal: only an absent path or a previous Switchboard notifier may be replaced', () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-dest-'));
  assert.equal(destRefusal(join(root, 'Switchboard Notifier.app')), null);
  assert.match(destRefusal(join(root, 'folder')) ?? '', /not a \.app path/);
  assert.match(destRefusal('/Applications') ?? '', /not a \.app path/);
  const foreign = join(root, 'Other.app');
  mkdirSync(join(foreign, 'Contents'), { recursive: true });
  writeFileSync(join(foreign, 'Contents', 'Info.plist'), '<string>com.example.other</string>');
  assert.match(destRefusal(foreign) ?? '', /not a Switchboard notifier/);
  const ours = join(root, 'Ours.app');
  mkdirSync(join(ours, 'Contents'), { recursive: true });
  writeFileSync(join(ours, 'Contents', 'Info.plist'), '<string>' + NOTIFIER_BUNDLE_ID + '</string>');
  assert.equal(destRefusal(ours), null);
});

test('sb notifier install --dry-run prints the steps and runs nothing; a real run executes them in order and verifies the signature', () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-ni-'));
  const app = fakeTn(root);
  const dest = join(root, 'out', 'Switchboard Notifier.app');
  const out: string[] = [];
  const ran: string[][] = [];
  const deps = { tnBin: join(root, 'keg', 'bin', 'terminal-notifier'), log: (s: string) => out.push(s), err: (s: string) => out.push('ERR ' + s), exec: (a: string[]) => { ran.push(a); } };
  assert.equal(runNotifier(['install', '--dry-run', '--dest', dest], deps), 0);
  assert.equal(ran.length, 0);
  assert.ok(out.join('\n').includes('codesign --force --deep -s -'));
  assert.ok(out.join('\n').includes('dry run: nothing written'));
  assert.ok(!existsSync(dest));
  out.length = 0;
  assert.equal(runNotifier(['install', '--dest', dest], { ...deps, work: join(root, 'work') }), 0);
  assert.equal(ran[0][0], 'rm');
  assert.equal(ran[1][1], '-R');
  assert.equal(ran[1][2], app);
  assert.deepEqual(ran[ran.length - 2].slice(0, 4), ['codesign', '--verify', '--deep', '--strict']);
  assert.deepEqual(ran[ran.length - 1], [notifierBinOf(dest), '-version']);
  assert.match(out.join('\n'), /sb doctor --notify-test/);
  assert.match(out.join('\n'), /System Settings > Notifications > Switchboard/);
  // a failing step is reported, exit 1
  out.length = 0;
  assert.equal(runNotifier(['install', '--dest', dest], { ...deps, exec: (a) => { if (a[0] === 'codesign') throw new Error('boom'); } }), 1);
  assert.match(out.join('\n'), /ERR failed: boom/);
  // a refused destination is never touched
  assert.equal(runNotifier(['install', '--dest', join(root, 'plain-folder')], deps), 1);
  assert.equal(runNotifier(['nope'], deps), 2);
});

test('the real exec is refused under node --test (nothing is ever built or signed by a test)', () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-ni2-'));
  fakeTn(root);
  const errs: string[] = [];
  const code = runNotifier(['install', '--dest', join(root, 'Switchboard Notifier.app')], { tnBin: join(root, 'keg', 'bin', 'terminal-notifier'), log: () => {}, err: (s) => errs.push(s) });
  assert.equal(code, 1);
  assert.match(errs.join(), /refused under node --test/);
});

test('the backend prefers the branded copy when it exists and icons are on, and falls back to plain terminal-notifier while it is blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sb-br-'));
  const app = join(root, 'Switchboard Notifier.app');
  const prev = process.env.SWITCHBOARD_NOTIFIER_APP;
  process.env.SWITCHBOARD_NOTIFIER_APP = app;
  try {
    assert.equal(findBrandedNotifier(), null);
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(app, 'Contents', 'MacOS', 'terminal-notifier'), '');
    assert.equal(findBrandedNotifier(), notifierBinOf(app));
    assert.ok(isBrandedBin(notifierBinOf(app)));
    assert.ok(!isBrandedBin('/opt/homebrew/bin/terminal-notifier'));
    const b = chooseBackend('terminal-notifier', true) as unknown as { bin: string };
    assert.equal(b.bin, notifierBinOf(app));
    const plain = chooseBackend('terminal-notifier', false) as unknown as { bin: string };
    assert.notEqual(plain.bin, notifierBinOf(app), 'notifications.icons false: the plain sender');
    // blocked branded copy (exit 3): the fallback posts, health says blocked first
    const fb: PostArgs[] = [];
    const blocked = new TerminalNotifierBackend(notifierBinOf(app), () => 3, { name: 'terminal-notifier', async post(a) { fb.push(a); return {}; }, async remove() {} });
    await blocked.post({ group: 'g', title: 'T', message: 'M', persistent: false, focus: 's' });
    assert.equal(fb.length, 1);
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_NOTIFIER_APP;
    else process.env.SWITCHBOARD_NOTIFIER_APP = prev;
  }
});

test('doctor: the branded notifier line and its own permission line', () => {
  assert.equal(brandedNotifierCheck('/x/Switchboard Notifier.app/Contents/MacOS/terminal-notifier', true, true).level, 'ok');
  const missing = brandedNotifierCheck(null, true, true);
  assert.equal(missing.level, 'warn');
  assert.match(missing.detail, /sb notifier install/);
  assert.equal(brandedNotifierCheck(null, false, true).level, 'ok');
  const denied = notificationsCheck({ authorized: false, authorization: 'denied', alertStyle: null }, false, { app: 'Switchboard', bundleId: NOTIFIER_BUNDLE_ID });
  assert.equal(denied.level, 'fail');
  assert.equal(denied.name, 'notifications (Switchboard)');
  assert.match(denied.detail, /Notifications > Switchboard/);
  assert.match(denied.detail, new RegExp(NOTIFIER_BUNDLE_ID.replace(/\./g, '\\.')));
  const plain = notificationsCheck({ authorized: false, authorization: 'denied', alertStyle: null }, false);
  assert.equal(plain.name, 'notifications');
  assert.match(plain.detail, /terminal-notifier/);
});

test('fallback wording tells what the backend does: branded -> plain terminal-notifier -> osascript; plain -> osascript', async () => {
  // the chain as chooseBackend builds it: branded (exit 3) -> plain terminal-notifier -> osascript (only when plain is blocked too)
  const hops: string[] = [];
  const osa: NotifyBackend = { name: 'osascript', async post() { hops.push('osascript'); return {}; }, async remove() {} };
  const plainTn = new TerminalNotifierBackend('/opt/homebrew/bin/terminal-notifier', () => { hops.push('plain'); return 0; }, osa);
  await new TerminalNotifierBackend('/x/Switchboard Notifier.app/Contents/MacOS/terminal-notifier', () => { hops.push('branded'); return 3; }, plainTn).post({ group: 'g', title: 'T', message: 'M', persistent: false });
  assert.deepEqual(hops, ['branded', 'plain'], 'a blocked branded copy hands over to plain terminal-notifier, which posts');
  hops.length = 0;
  const blockedPlain = new TerminalNotifierBackend('/opt/homebrew/bin/terminal-notifier', () => { hops.push('plain'); return 3; }, osa);
  await new TerminalNotifierBackend('/x/Switchboard Notifier.app/Contents/MacOS/terminal-notifier', () => { hops.push('branded'); return 3; }, blockedPlain).post({ group: 'g', title: 'T', message: 'M', persistent: false });
  assert.deepEqual(hops, ['branded', 'plain', 'osascript'], 'osascript only when plain is blocked too');
  // the doctor, the notification test and the notifier install say the same
  const sender = { app: 'Switchboard', bundleId: NOTIFIER_BUNDLE_ID };
  const brandedMsg = notificationsCheck({ authorized: false, authorization: 'denied', alertStyle: null }, false, sender).detail;
  assert.match(brandedMsg, /fall back to plain terminal-notifier \(and osascript when that is blocked too\)/);
  assert.doesNotMatch(brandedMsg, /fall back to osascript/);
  assert.match(notifyFix(), /fall back to osascript until then/, 'plain terminal-notifier hands over to osascript directly');
  assert.match(notifyFix('Switchboard', NOTIFIER_BUNDLE_ID, true), /plain terminal-notifier \(and osascript/);
  assert.match(PERMISSION_STEP, /fall back to plain terminal-notifier \(and osascript when that is blocked too\)/);
});


// ---- sb doctor --notify-test on the branded copy ----

test('notify-test starts the branded app through LaunchServices (open -n -a), then reads the answer from -diagnose, waiting for the prompt', () => {
  const prev = process.env.SWITCHBOARD_STATE_DIR;
  process.env.SWITCHBOARD_STATE_DIR = mkdtempSync(join(tmpdir(), 'sb-nt-'));
  try {
    const app = '/x/Switchboard Notifier.app';
    const bin = notifierBinOf(app);
    const seq = (...ds: Diagnose[]) => { let i = 0; return () => ds[Math.min(i++, ds.length - 1)]; };
    const undecidedD: Diagnose = { authorized: false, authorization: 'not requested yet', alertStyle: null };
    const allowed: Diagnose = { authorized: true, authorization: 'authorized', alertStyle: 'banners' };
    const denied: Diagnose = { authorized: false, authorization: 'denied', alertStyle: 'banners' };
    const launches: string[][] = [];
    const slept: number[] = [];
    const base = { bin, launch: (a: string, args: string[]) => { launches.push([a, ...args]); }, sleep: (ms: number) => { slept.push(ms); } };

    // the prompt is answered a few seconds after the launch
    const ok = notifyTest({ ...base, diagnose: seq(undecidedD, undecidedD, undecidedD, allowed) });
    assert.equal(ok.level, 'ok');
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].slice(0, 1), [app], 'the .app bundle, not the inner binary');
    assert.equal(slept.length, 3, 'polled until answered');

    // denied: reported with the fix, after a short settle only (no 30 s wait)
    slept.length = 0;
    const no = notifyTest({ ...base, diagnose: seq(denied) });
    assert.equal(no.level, 'fail');
    assert.match(no.detail, /Allow Notifications/);
    assert.doesNotMatch(no.detail, /tccutil/, 'tccutil cannot reset notification permissions on recent macOS');
    assert.ok(slept.length <= 3);

    // nobody answered the prompt: says so instead of calling it blocked
    const nobody = notifyTest({ ...base, waitMs: 2000, diagnose: seq(undecidedD) });
    assert.equal(nobody.level, 'fail');
    assert.match(nobody.detail, /click Allow/);

    // open itself failing is reported
    const bad = notifyTest({ ...base, launch: () => { throw new Error('no open'); }, diagnose: seq(allowed) });
    assert.match(bad.detail, /could not start/);
  } finally {
    if (prev === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev;
  }
});
