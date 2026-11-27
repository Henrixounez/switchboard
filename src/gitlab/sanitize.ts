/**
 * GitLab text (job logs, test names, comments) is untrusted and ends up in a terminal and in a session's prompt.
 * Removes escape sequences (CSI, OSC such as OSC 52 clipboard writes, DCS/APC/PM/SOS strings, lone ESC pairs), C0/C1 controls
 * except tab and newline, and invisible or reordering characters (bidi controls, zero-width characters, Unicode tag characters).
 */
const ESCAPES = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROL = /[\x00-\x08\x0B-\x1F\x7F-\x9F\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2069}\u{FEFF}\u{E0000}-\u{E007F}]/gu;

export function sanitize(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(ESCAPES, '').replace(CONTROL, '');
}
