import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInstall } from '../src/install/commands.ts';
import { formatSetup, gatherSetup, runSetupChecklist, type SetupDeps, type SetupProbes } from '../src/install/setup.ts';
import { cleanup, tempDir } from './helpers.ts';

const GOOD: SetupProbes = {
  terminalNotifier: () => '/opt/homebrew/bin/terminal-notifier',
  diagnose: () => ({ authorized: true, authorization: 'authorized', alertStyle: 'alerts' }),
  accessibility: async () => ({ ok: true, denied: false, detail: 'granted' }),
  swiftbarInstalled: () => true,
  menubarLink: async () => ({ pref: '/p', linked: true, detail: '/p/switchboard.5s.sh' }),
  statuslineTee: () => ({ tee: '/s/statusline.sh', candidate: '/s/statusline.sh' }),
};
const BAD: SetupProbes = {
  terminalNotifier: () => null,
  diagnose: () => null,
  accessibility: async () => ({ ok: false, denied: true, detail: 'not granted' }),
  swiftbarInstalled: () => false,
  menubarLink: async () => ({ pref: null, linked: false, detail: 'SwiftBar has no plugin folder set' }),
  statuslineTee: () => ({ tee: null, candidate: null }),
};
const byId = (items: Awaited<ReturnType<typeof gatherSetup>>) => Object.fromEntries(items.map((i) => [i.id, i]));

test('setup checklist: everything done is all ticks and no action', async () => {
  const items = await gatherSetup(GOOD);
  assert.deepEqual(items.map((i) => i.id), ['terminal-notifier', 'notifications', 'alert-style', 'accessibility', 'swiftbar', 'menubar', 'statusline']);
  assert.ok(items.every((i) => i.ok && !i.action));
  assert.equal(formatSetup(items).filter((l) => l.includes('✗')).length, 0);
});

test('setup checklist: each missing step names its exact action', async () => {
  const x = byId(await gatherSetup(BAD));
  assert.equal(x['terminal-notifier'].action, 'brew install terminal-notifier');
  assert.match(x.notifications.detail, /needs terminal-notifier first/);
  assert.match(x.accessibility.action!, /Accessibility/);
  assert.equal(x.swiftbar.action, 'brew install --cask swiftbar');
  assert.match(x.menubar.action!, /install SwiftBar first, then: sb menubar install/);
  assert.equal(x.statusline.action, 'sb install --statusline ~/.claude/statusline-command.sh');
  assert.ok(Object.values(x).every((i) => !i.ok));
  const lines = formatSetup(Object.values(x));
  assert.equal(lines[0], 'Setup checklist');
  assert.ok(lines.some((l) => l === '      do: brew install --cask swiftbar'));
});

test('setup checklist: blocked notifications, banner style and a statusline without the tee', async () => {
  const x = byId(await gatherSetup({
    ...GOOD,
    diagnose: () => ({ authorized: false, authorization: 'denied', alertStyle: 'banners' }),
    menubarLink: async () => ({ pref: '/p', linked: false, detail: 'not linked in /p' }),
    statuslineTee: () => ({ tee: null, candidate: '/home/u/.claude/sl.sh' }),
  }));
  assert.equal(x.notifications.ok, false);
  assert.match(x.notifications.action!, /Allow Notifications/);
  assert.equal(x['alert-style'].ok, false);
  assert.match(x['alert-style'].action!, /Alert Style > Persistent$/);
  assert.equal(x.menubar.action!.startsWith('sb menubar install'), true);
  assert.equal(x.statusline.action, 'sb install --statusline /home/u/.claude/sl.sh');
  assert.equal(x.swiftbar.ok, true);
});

function offerDeps(over: Partial<SetupDeps> = {}) {
  const calls: string[] = [];
  const deps: SetupDeps = {
    probes: { ...GOOD, menubarLink: async () => ({ pref: null, linked: false, detail: 'SwiftBar has no plugin folder set' }) },
    confirm: async (q) => { calls.push('confirm'); return true; },
    installPlugin: async () => { calls.push('install'); return { code: 0, lines: ['linked it'] }; },
    isTTY: false,
    ...over,
  };
  return { deps, calls };
}
const sink = () => { const out: string[] = []; return { out, io: { log: (s: string) => out.push(s) } }; };

test('the menubar offer: no terminal skips it, --yes accepts, a terminal asks y/N', async () => {
  let t = offerDeps();
  let s = sink();
  await runSetupChecklist([], s.io, t.deps);
  assert.deepEqual(t.calls, [], 'a non-TTY without --yes installs nothing');
  assert.match(s.out.join('\n'), /not a terminal: skipped the menu bar offer/);

  t = offerDeps();
  s = sink();
  await runSetupChecklist(['--yes'], s.io, t.deps);
  assert.deepEqual(t.calls, ['install'], '--yes accepts without asking');
  assert.match(s.out.join('\n'), /linked it/);

  t = offerDeps({ isTTY: true });
  await runSetupChecklist([], sink().io, t.deps);
  assert.deepEqual(t.calls, ['confirm', 'install']);

  t = offerDeps({ isTTY: true, confirm: async () => false });
  await runSetupChecklist([], sink().io, t.deps);
  assert.deepEqual(t.calls, [], 'N installs nothing');
});

test('the menubar offer is never made without SwiftBar, with offer=false, or when the plugin is already linked', async () => {
  let t = offerDeps({ probes: { ...BAD } });
  await runSetupChecklist(['--yes'], sink().io, t.deps);
  assert.deepEqual(t.calls, []);
  t = offerDeps();
  await runSetupChecklist(['--yes'], sink().io, t.deps, false);
  assert.deepEqual(t.calls, []);
  t = offerDeps({ probes: GOOD });
  await runSetupChecklist(['--yes'], sink().io, t.deps);
  assert.deepEqual(t.calls, []);
  t = offerDeps({ probes: { ...GOOD, menubarLink: async () => ({ pref: '/p', linked: false, detail: '/p/switchboard.5s.sh exists and is not ours' }) } });
  await runSetupChecklist(['--yes'], sink().io, t.deps);
  assert.deepEqual(t.calls, [], 'a foreign file in the plugin folder is not a reason to run the installer');
});

test('sb install ends with the checklist; a rehearsal on another settings file shows it without the offer; a dry run skips it', async () => {
  const dir = tempDir();
  const prev = { s: process.env.SWITCHBOARD_STATE_DIR };
  process.env.SWITCHBOARD_STATE_DIR = join(dir, 'state');
  try {
    mkdirSync(join(dir, 'state'));
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    const calls: Array<[string[], boolean]> = [];
    const setup = async (a: string[], io: { log(s: string): void }, offer: boolean) => { calls.push([a, offer]); io.log('Setup checklist'); };
    const log: string[] = [];
    const io = { log: (s: string) => log.push(s), err: (s: string) => log.push('ERR ' + s) };
    assert.equal(await runInstall(['--settings', settings, '--no-launcher'], io, { setup }), 0);
    assert.deepEqual(calls.map((c) => c[1]), [false], 'a rehearsal never offers to touch SwiftBar');
    assert.equal(log.at(-1), 'Setup checklist');
    assert.equal(await runInstall(['--settings', settings, '--dry-run'], io, { setup }), 0);
    assert.equal(calls.length, 1, 'a dry run prints no checklist');
    // under node --test with nothing injected the real probes are never run
    assert.equal(await runInstall(['--settings', settings, '--no-launcher'], io), 0);
  } finally {
    if (prev.s === undefined) delete process.env.SWITCHBOARD_STATE_DIR; else process.env.SWITCHBOARD_STATE_DIR = prev.s;
    cleanup(dir);
  }
});
