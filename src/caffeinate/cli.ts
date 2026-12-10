/** sb caffeinate [on|off|toggle|status] [--display] [--for 2h]: keep the Mac awake without a terminal tab holding `caffeinate` open. */
import { caffFlags, describeCaffeinate, parseDuration, readCaffeinate, startCaffeinate, stopCaffeinate } from './state.ts';

export const CAFFEINATE_HELP = '  sb caffeinate [on|off|toggle|status] [--display|-d] [--for 2h]   keep the Mac awake (macOS caffeinate -ims, with --display -dims: the screen stays on too) in a background process that outlives this terminal; --for 90m / 2h / 1h30m ends it by itself, default until stopped; K in sb dash is the same';

export function runCaffeinate(args: string[], log: (s: string) => void = console.log, err: (s: string) => void = console.error): number {
  const sub = args.find((a) => !a.startsWith('-')) ?? 'status';
  if (!['on', 'off', 'toggle', 'status'].includes(sub)) { err('usage: sb caffeinate [on|off|toggle|status] [--display|-d] [--for 2h]'); return 2; }
  const display = args.includes('--display') || args.includes('-d');
  const i = args.indexOf('--for');
  let seconds: number | null = null;
  if (i >= 0) {
    const v = args[i + 1] === undefined ? undefined : parseDuration(args[i + 1]);
    if (v === undefined) { err('--for takes a duration with a unit: 90m, 2h, 1h30m (or forever)'); return 2; }
    seconds = v;
  }
  const running = readCaffeinate();
  if (sub === 'status') { log('keep-awake: ' + describeCaffeinate(running, Date.now())); return 0; }
  if (sub === 'off' || (sub === 'toggle' && running)) {
    const r = stopCaffeinate();
    (r.ok ? log : err)(r.message);
    return r.ok ? 0 : 1;
  }
  const r = startCaffeinate({ display, seconds });
  (r.ok ? log : err)(r.message);
  if (r.ok && !display) log('(' + caffFlags(false) + ': the Mac stays awake, the screen may still turn off; --display adds ' + caffFlags(true) + ')');
  return r.ok ? 0 : 1;
}
