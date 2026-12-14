/**
 * The Slack user token lives in the macOS Keychain (service "switchboard-slack", account "switchboard"), never in config.json or the
 * repo. SWITCHBOARD_SLACK_TOKEN wins when set (scripts, tests). Under node --test the real Keychain is never read.
 */
import { execFileSync } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'switchboard-slack';
export const KEYCHAIN_ACCOUNT = 'switchboard';
/** What to type to store it: the prompt takes the token, so it never lands in the shell history or on screen. */
export const KEYCHAIN_COMMAND = 'security add-generic-password -U -a ' + KEYCHAIN_ACCOUNT + ' -s ' + KEYCHAIN_SERVICE + ' -w';

export type TokenResult = { token: string } | { error: string };

export interface TokenDeps {
  env?: Record<string, string | undefined>;
  keychain?: () => string | null;
}

function realKeychain(): string | null {
  try {
    return execFileSync('security', ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

export type StoreResult = { ok: true } | { ok: false; error: string };

function realStore(token: string): void {
  // the token travels as an argument of `security`: visible to `ps` on this machine for a moment. The error text of a failed call carries the command line, so it is never passed on.
  execFileSync('security', ['add-generic-password', '-U', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w', token], { timeout: 5000, stdio: 'ignore' });
}

/** Writes the token to the Keychain (an existing entry is replaced). Never throws; no message ever holds the token. Under node --test the real Keychain is never written. */
export function storeToken(token: string, store: ((t: string) => void) | undefined = process.env.NODE_TEST_CONTEXT ? undefined : realStore): StoreResult {
  if (!store) return { ok: false, error: 'the Keychain is not written under test' };
  try {
    store(token);
    return { ok: true };
  } catch {
    return { ok: false, error: 'could not write to the Keychain' };
  }
}

/** Pure given its deps: the token, or why there is none. */
export function readToken(deps: TokenDeps = {}): TokenResult {
  const env = deps.env ?? process.env;
  const raw = env.SWITCHBOARD_SLACK_TOKEN?.trim() || (deps.keychain ?? (process.env.NODE_TEST_CONTEXT ? () => null : realKeychain))()?.trim();
  if (!raw) return { error: 'no Slack token: run sb slack setup' };
  if (!raw.startsWith('xoxp-')) return { error: 'the stored Slack token is not a user token (it must start with xoxp-): run sb slack setup' };
  return { token: raw };
}
