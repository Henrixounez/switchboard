/**
 * The ship track (lot 3): where each MR a session owns stands on its way out — ci · train · master · staging (then
 * production) — from caches only: the fleet, merged.json, lot 3's default-branch pipelines and the release lane. An MR's
 * merge commit is on staging when the lane knows its "not on staging" list and the commit (or its MR) is not in it.
 */
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '../state/store.ts';
import { gitlabDir } from '../gitlab/cache.ts';
import type { RowLink } from '../gitlab/links.ts';
import type { MergedEntry } from '../gitlab/lot3-cache.ts';
import type { CiTone } from '../gitlab/session.ts';
import type { Mr, PipelineRef } from '../gitlab/types.ts';
import { isActive } from '../gitlab/session.ts';
import { chainEta, type LaneView } from './lane.ts';
import { fmtDuration } from '../gitlab/session.ts';

export interface Station { g: string; tone: CiTone | 'none' }
export interface Ship {
  key: string;
  iid: number;
  title: string;
  /** ci · train · master · staging. */
  track: [Station, Station, Station, Station];
  /** "merged 16:02 ▸ train ✓ ▸ master f0caaff3 ✓ ▸ staging ⏸ approve:staging waiting". */
  text: string;
  /** true: on production; false: not yet; null: unknown. */
  onProduction: boolean | null;
}

const S = (g: string, tone: Station['tone']): Station => ({ g, tone });
const NONE = S('○', 'none');
const UNKNOWN = S('·', 'none');
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const ciStation = (status: string | null | undefined): Station =>
  !status ? NONE : status === 'success' ? S('✓', 'ok') : status === 'failed' ? S('✗', 'bad') : status === 'manual' ? S('⏸', 'ok') : isActive(status as never) ? S('◐', 'wait') : NONE;

export interface ShipInput {
  link: RowLink;
  /** The open MR as the fleet has it. */
  mr: Mr | null;
  merged: MergedEntry | null;
  /** The project's release lane, when pinned. */
  lane: LaneView | null;
  /** lot 3's default-branch pipelines of the project (newest first). */
  masterPipes: PipelineRef[] | null;
  now: number;
}

/** Pure: one MR's track and its line. */
export function shipOf(i: ShipInput): Ship {
  const { link } = i;
  const base = { key: link.key, iid: link.iid, title: link.title ?? '' };
  if (i.mr) {
    const p = i.mr.pipeline;
    const ci = ciStation(p?.status);
    const train = i.mr.train ? S('◐', 'wait') : NONE;
    const text = 'ci ' + ci.g + (p ? ' ' + p.status : ' no pipeline') + ' ▸ train ' + (i.mr.train ? '◐ car #' + i.mr.train.position : '○');
    return { ...base, track: [ci, train, NONE, NONE], text, onProduction: false };
  }
  const m = i.merged;
  if (!m || link.urgency !== 'merged') return { ...base, track: [UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN], text: link.state, onProduction: null };
  const sha = m.commitSha ?? null;
  const bits = ['merged' + (m.mergedAt ? ' ' + hhmm(m.mergedAt) : ''), 'train ✓'];
  // master: the default-branch pipeline of the merge commit (a manual gate means it is green and waiting: ✓)
  const mp = sha ? i.masterPipes?.find((x) => x.sha === sha) ?? null : null;
  const L = i.lane?.lane ?? null;
  // a pipeline still running because its staging gate was played is green as far as master goes: the rest is the release chain
  const gatePlayed = !!L && !!mp && L.master.sha === mp.sha && !!L.master.gate && L.master.gate.status !== 'manual' && L.master.gate.status !== 'failed' && L.master.gate.status !== 'canceled';
  const master = mp ? (mp.status === 'manual' || (gatePlayed && mp.status !== 'failed') ? S('✓', 'ok') : ciStation(mp.status)) : UNKNOWN;
  bits.push('master ' + (sha ? sha.slice(0, 8) + ' ' : '') + master.g + (mp && master.g !== '✓' && mp.status !== 'success' ? ' ' + mp.status : ''));
  const mine = (c: { sha: string; mrIid?: number }) => (sha !== null && c.sha === sha) || c.mrIid === link.iid;
  let staging: Station = UNKNOWN;
  let onProduction: boolean | null = null;
  if (L && L.notOnStagingKnown) {
    const idx = L.notOnStaging.findIndex(mine);
    if (idx >= 0) {
      const flight = L.chainInFlight.filter((j) => j.pipeline === 'master');
      const gate = L.master.gate;
      if (flight.some((j) => j.status === 'failed')) { staging = S('✗', 'bad'); bits.push('staging ✗ ' + flight.find((j) => j.status === 'failed')!.job + ' failed'); }
      else if (flight.length) { const eta = chainEta(flight); staging = S('◐', 'wait'); bits.push('staging ◐ deploying' + (eta !== null ? ' ~' + fmtDuration(eta) : '')); }
      else if (gate && gate.status === 'manual') {
        staging = S('⏸', 'wait');
        bits.push('staging ⏸ ' + (idx === 0 ? gate.job + ' waiting' : 'rides with ' + L.notOnStaging[0].sha.slice(0, 8)));
      } else if (!gate) { staging = S('◐', 'wait'); bits.push('staging ◐ deploys by itself'); }
      else { staging = S('○', 'none'); bits.push('staging ○ not deployed yet'); }
      onProduction = false;
    } else {
      staging = S('✓', 'ok');
      bits.push('staging ✓' + (L.staging.tag ? ' ' + L.staging.tag : ''));
      // production: certain only when production is the staging commit, or the candidate spans everything staging has
      const cand = L.candidate;
      if (L.production.sha && L.production.sha === L.staging.sha) { onProduction = true; bits.push('production ✓' + (L.production.tag ? ' ' + L.production.tag : '')); }
      else if (cand && cand.known) {
        const inCand = cand.notOnProduction.some(mine);
        const flight = L.chainInFlight.filter((j) => j.pipeline === 'tag');
        if (inCand) {
          onProduction = false;
          const g = cand.gate;
          bits.push('production ' + (flight.length ? '◐ releasing' : g?.status === 'manual' ? '⏸ ' + g.job + ' waiting' : '○ not released') + (cand.tag ? ' (' + cand.tag + ')' : ''));
        } else if (cand.sha === L.staging.sha) { onProduction = true; bits.push('production ✓' + (L.production.tag ? ' ' + L.production.tag : '')); }
        else bits.push('production ?');
      } else bits.push('production ?');
    }
  } else if (L) bits.push('staging ? (not worked out yet)');
  return { ...base, track: [S('✓', 'ok'), S('✓', 'ok'), master, staging], text: bits.join(' ▸ '), onProduction };
}

/** When each merged MR was first seen on production (gitlab/shipped.json): it leaves the SHIP block a day later. */
export const SHIPPED_KEEP_MS = 86_400_000;
export function shippedFile(): string { return join(gitlabDir(), 'shipped.json'); }

/**
 * Notes the MRs now on production (first time only) and drops the ones on production for more than a day. Pure but for the
 * file: `write` false (tests, --once) never writes.
 */
export function keepShipping(ships: Ship[], now: number, o: { read?: () => Record<string, number>; write?: ((m: Record<string, number>) => void) | false } = {}): Ship[] {
  let seen: Record<string, number> = {};
  try { seen = o.read ? o.read() : readJson<Record<string, number>>(shippedFile()) ?? {}; } catch { seen = {}; }
  let changed = false;
  for (const s of ships) if (s.onProduction === true && !(s.key in seen)) { seen[s.key] = now; changed = true; }
  for (const [k, at] of Object.entries(seen)) if (now - at > 7 * SHIPPED_KEEP_MS) { delete seen[k]; changed = true; }
  if (changed && o.write !== false) {
    try { (o.write ?? ((m) => writeJsonAtomic(shippedFile(), m)))(seen); } catch { /* read-only state: the MR stays a little longer */ }
  }
  return ships.filter((s) => !(s.onProduction === true && now - (seen[s.key] ?? now) > SHIPPED_KEEP_MS));
}
