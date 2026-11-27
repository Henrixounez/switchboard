/**
 * List prices in USD per million tokens, used to ESTIMATE what a session cost from its transcript.
 * This is an estimate, never a bill: Claude Code computes its own figure the same way ("cost.total_cost_usd" is client-side,
 * "may differ from your actual bill"), subscriptions are not billed per token, and contracted rates are not modelled.
 *
 * Provenance (Claude Code changelog and docs, checked 2026-11-26). "documented" = a price printed there, "assumed" = derived:
 *  - sonnet-5-5   $2/$10, cache read $0.10 (documented, lowered from $0.20)
 *  - opus-5-5     $4/$20, cache read $0.20 (documented)
 *  - fable-5-2    $8/$40, cache read $0.20 (documented); fable-5-1 $10/$50, cache read $0.25 (documented)
 *  - haiku-5-5    $0.10/$0.50, and $0.50/$2.50 when the prompt (input + cache reads + cache writes) exceeds 100K (documented);
 *                 its cache-read rate is not printed: assumed 0.1 x input
 *  - sonnet-5     $2/$10 (documented as the standard price); cache read assumed $0.20 (the rate sonnet-5-5 had before it was lowered)
 *  - opus-5       standard price not printed, only fast mode $10/$50: assumed $5/$25 (fast = 2x), cache read assumed 0.1 x input
 *  - cache writes: assumed 1.25 x input for the 5-minute lifetime and 2 x input for the 1-hour lifetime (Anthropic's standard multipliers)
 *  - fast speed (usage.speed === 'fast'): assumed 2 x every rate (documented for Opus 5.5 / Fable 5.2 / Opus 5 input and output)
 *  - an unknown model id is priced at $5/$25 (the tier Claude Code's own meter uses) and reported as unknown
 * Update this table when a model ships; src/cost/index.ts reprices from stored token counts, so no transcript is re-read.
 */
export const PRICES_AS_OF = '2026-11-26';
export const ESTIMATE_NOTE = 'estimate at list prices (src/cost/prices.ts), not a bill';

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface Rates { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }

export interface Price extends Rates {
  /** Higher rates for the whole request once its prompt passes the threshold (Haiku 5.5 only). */
  long?: { threshold: number } & Rates;
}

function rates(input: number, output: number, cacheRead: number): Rates {
  return { input, output, cacheRead, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2 };
}

export const PRICES: Record<string, Price> = {
  'claude-opus-5-5': rates(4, 20, 0.2),
  'claude-opus-5': rates(5, 25, 0.5),
  'claude-sonnet-5-5': rates(2, 10, 0.1),
  'claude-sonnet-5': rates(2, 10, 0.2),
  'claude-fable-5-2': rates(8, 40, 0.2),
  'claude-fable-5-1': rates(10, 50, 0.25),
  'claude-haiku-5-5': { ...rates(0.1, 0.5, 0.01), long: { threshold: 100_000, ...rates(0.5, 2.5, 0.05) } },
};

export const UNKNOWN_PRICE: Price = rates(5, 25, 0.5);

export const FAST_MULTIPLIER = 2;

/** Exact id, else the id without a trailing date stamp (claude-sonnet-5-5-20261001). */
export function priceFor(model: string): { price: Price; known: boolean } {
  const exact = PRICES[model];
  if (exact) return { price: exact, known: true };
  const stripped = PRICES[model.replace(/-\d{8}$/, '')];
  if (stripped) return { price: stripped, known: true };
  return { price: UNKNOWN_PRICE, known: false };
}

export const emptyTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });

export function addTokens(into: Tokens, t: Tokens): void {
  into.input += t.input;
  into.output += t.output;
  into.cacheRead += t.cacheRead;
  into.cacheWrite5m += t.cacheWrite5m;
  into.cacheWrite1h += t.cacheWrite1h;
}

/**
 * Aggregation key for a request: the model plus the pricing variants that depend on the single request
 * ("#fast", "#long" for the Haiku long-prompt tier), so token sums can be priced later without losing them.
 */
export function requestKey(model: string, t: Tokens, fast = false): string {
  const { price } = priceFor(model);
  const prompt = t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h;
  return model + (fast ? '#fast' : '') + (price.long && prompt > price.long.threshold ? '#long' : '');
}

export function modelOfKey(key: string): string { return key.split('#')[0]; }

/** Estimated USD for token sums stored under a requestKey. */
export function costOfKey(key: string, t: Tokens): number {
  const [model, ...flags] = key.split('#');
  const { price } = priceFor(model);
  const r: Rates = flags.includes('long') && price.long ? price.long : price;
  const usd = (t.input * r.input + t.output * r.output + t.cacheRead * r.cacheRead + t.cacheWrite5m * r.cacheWrite5m + t.cacheWrite1h * r.cacheWrite1h) / 1e6;
  return flags.includes('fast') ? usd * FAST_MULTIPLIER : usd;
}

/** Estimated USD for ONE request. */
export function costOfRequest(model: string, t: Tokens, fast = false): number {
  return costOfKey(requestKey(model, t, fast), t);
}
