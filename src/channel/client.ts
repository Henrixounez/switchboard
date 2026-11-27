import { createConnection } from 'node:net';
import type { ChannelCommand, ChannelReply } from './state.ts';

/**
 * s on a red MR: the failure brief goes straight into the owning session when it has a live channel. Only the brief: the other
 * copy actions (commands, comments) stay copies. Not sent: the caller copies and jumps as before, with `error` when the channel failed.
 */
export async function briefViaChannel(kind: string, text: string | null, ch: { sock: string } | null, call: typeof channelCall = channelCall): Promise<{ sent: boolean; error: string | null }> {
  if (kind !== 'brief' || text === null || !ch) return { sent: false, error: null };
  const r = await call(ch.sock, { op: 'say', text });
  return r.ok ? { sent: true, error: null } : { sent: false, error: r.error ?? 'failed' };
}

/** Send one command to a channel server's socket and wait for its one-line answer. Never throws. */
export function channelCall(sock: string, cmd: ChannelCommand, timeoutMs = 2000): Promise<ChannelReply> {
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (r: ChannelReply) => { if (!settled) { settled = true; clearTimeout(t); c.destroy(); resolve(r); } };
    const c = createConnection(sock);
    const t = setTimeout(() => done({ ok: false, error: 'the channel did not answer' }), timeoutMs);
    c.setEncoding('utf8');
    c.on('connect', () => c.write(JSON.stringify(cmd) + '\n'));
    c.on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const r = JSON.parse(buf.slice(0, nl));
        done(r && typeof r.ok === 'boolean' ? r : { ok: false, error: 'bad answer' });
      } catch {
        done({ ok: false, error: 'bad answer' });
      }
    });
    c.on('error', (e) => done({ ok: false, error: 'channel unreachable (' + ((e as NodeJS.ErrnoException).code ?? e.message) + ')' }));
    c.on('end', () => done({ ok: false, error: 'the channel closed without answering' }));
  });
}
