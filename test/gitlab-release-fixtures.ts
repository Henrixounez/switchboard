import { readFileSync } from 'node:fs';
import type { GlabDeps } from '../src/gitlab/glab.ts';
import type { CliResult, RunCli } from '../src/project/forge.ts';

const FIX = new URL('./fixtures/gitlab/', import.meta.url).pathname;
export const raw = (f: string): string => readFileSync(FIX + f, 'utf8');
export const json = (f: string): any => JSON.parse(raw(f));

export const CAISSE = 'lokki-app/lokki-caisse';
export const APP = 'lokki-app/LokkiApp';
/** Real values read from gitlab.com on 2026-11-27. */
export const CAISSE_MASTER = 'f0caaff3171e637577b666a151ac446a833da8ab';
export const CAISSE_STAGING = 'd06534a8ee8907ecb6aa210acffb8337349b35e7'; // gitops says "d06534a8"; v1.107.0 is the same commit
export const APP_MASTER_AND_STAGING = 'd714de485671ecbd43fefcb37e74fa09baf106dc';
export const APP_PROD = '6bd97878800e05cc4b0cc16bd41a77028ceacdcb'; // v1.236.0

export const http = (status: number, body: string, headers: Record<string, string> = {}): string =>
  'HTTP/2.0 ' + status + ' X\r\n' + Object.entries(headers).map(([k, v]) => k + ': ' + v + '\r\n').join('') + '\r\n' + body;

export type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
export type Route = [pattern: RegExp, reply: Reply | ((path: string) => Reply)];

/** A glab that answers from a route table (first matching path wins) and records every call's argv. */
export function router(routes: Route[]): { deps: GlabDeps; calls: string[][]; paths: () => string[] } {
  const calls: string[][] = [];
  const run: RunCli = async (_bin, args): Promise<CliResult> => {
    calls.push(args);
    const path = args[args.length - 1];
    const hit = routes.find(([re]) => re.test(path));
    if (!hit) return { code: 1, stdout: http(404, '{"message":"404 Not Found"}'), stderr: 'no route for ' + path };
    const rep = typeof hit[1] === 'function' ? hit[1](path) : hit[1];
    const status = rep.status ?? 200;
    const text = typeof rep.body === 'string' ? rep.body : JSON.stringify(rep.body);
    return { code: status >= 400 ? 1 : 0, stdout: http(status, text, rep.headers), stderr: '' };
  };
  return { deps: { run, bin: '/x/glab' }, calls, paths: () => calls.map((a) => decodeURIComponent(a[a.length - 1])) };
}

const G = 'projects/lokki-app%2Finfrastructure%2Fgitops/repository/files/';
/** The real answers for lokki-caisse. */
export function caisseRoutes(over: Route[] = []): Route[] {
  return [
    ...over,
    [new RegExp(G + 'caisse-api%2Fvalues-staging\\.yaml/raw\\?ref=master$'), { body: raw('release-gitops-caisse-staging.real.txt') }],
    [new RegExp(G + 'caisse-api%2Fvalues-production\\.yaml/raw\\?ref=master$'), { body: raw('release-gitops-caisse-production.real.txt') }],
    [/projects\/lokki-app%2Flokki-caisse\/repository\/tags\?per_page=10$/, { body: json('release-tags-caisse.real.json') }],
    [/projects\/lokki-app%2Flokki-caisse\/repository\/commits\?ref_name=master&per_page=30&first_parent=true$/, { body: json('release-commits-caisse.real.json') }],
    [/lokki-caisse\/repository\/commits\/f0caaff3171e637577b666a151ac446a833da8ab\/merge_requests$/, { body: json('release-commit-mrs-caisse.real.json') }],
    [/lokki-caisse\/repository\/commits\/[0-9a-f]{40}\/merge_requests$/, { body: [] }],
  ];
}
/** The real answers for LokkiApp. */
export function appRoutes(over: Route[] = []): Route[] {
  return [
    ...over,
    [/LokkiApp\/deployments\?environment=staging&status=success&order_by=created_at&sort=desc&per_page=1$/, { body: json('release-deployments-lokkiapp-staging.real.json') }],
    [/LokkiApp\/deployments\?environment=prod&status=success&order_by=created_at&sort=desc&per_page=1$/, { body: json('release-deployments-lokkiapp-prod.real.json') }],
    [/LokkiApp\/repository\/commits\?ref_name=master&per_page=30&first_parent=true$/, { body: json('release-commits-lokkiapp.real.json') }],
    [/LokkiApp\/repository\/commits\?ref_name=master&per_page=100&first_parent=true$/, { body: json('release-commits-lokkiapp-deep.real.json') }],
    [/LokkiApp\/repository\/compare\?/, { body: json('release-compare-lokkiapp.real.json') }],
  ];
}
