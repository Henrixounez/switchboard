#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Entry point. Kept tiny: each command loads only what it needs, so a hook stays fast.
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'hook') {
  const { handleHook, readStdin } = await import('../src/hooks/handle.ts');
  const event = rest[0] ?? '';
  try {
    const out = handleHook(event, await readStdin(), { title: rest.includes('--title'), own: rest.includes('--own') });
    if (out) process.stdout.write(out);
  } catch {
    /* a hook never fails */
  }
  process.exit(0);
} else if (cmd === 'channel' && rest.length === 0) {
  // the MCP server Claude Code spawns: stdout carries JSON-RPC only, so none of the CLI is loaded
  const { runChannel } = await import('../src/channel/server.ts');
  process.exitCode = await runChannel();
} else {
  const { main } = await import('../src/cli.ts');
  process.exitCode = await main(cmd, rest);
}
