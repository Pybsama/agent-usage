// Static model-pricing table for Claude Code usage cost estimation.
//
// Prices are USD per 1,000,000 tokens of BASE input / output, taken from the
// current Anthropic per-model pricing. `costUSD` is null in the JSONL, so this
// table is the only source of cost — keep it here so prices are trivially
// editable in one place.
//
// Cache tokens are derived from the base input rate via multipliers (below),
// per PLAN.md B1: 5-minute cache writes cost 1.25x base input, 1-hour cache
// writes cost 2x base input, and cache reads cost 0.1x base input.

export interface ModelPrice {
  /** USD per 1M base input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
}

// Keyed by the model id prefix as it appears in real transcripts. Date-suffixed
// ids (e.g. `claude-haiku-4-5-20251001`) and context-variant ids (e.g.
// `claude-opus-5[1m]`) resolve via prefix matching below.
export const PRICING: Record<string, ModelPrice> = {
  // Opus tier — $5 / $25 per 1M
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  // Fable 5 — $10 / $50 per 1M (above Opus tier)
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  // Sonnet tier — $3 / $15 per 1M
  "claude-sonnet-5": { input: 3, output: 15 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-sonnet-4": { input: 3, output: 15 },
  // Haiku tier — $1 / $5 per 1M
  "claude-haiku-4-5": { input: 1, output: 5 },
};

// Cache-token cost multipliers relative to the base input rate.
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_5M_MULTIPLIER = 1.25;
export const CACHE_WRITE_1H_MULTIPLIER = 2.0;

/** Sentinel model id used to bucket tokens whose model has no known price. */
export const UNKNOWN_MODEL = "<unknown>";

/**
 * Resolve a raw model id to a price. Tries an exact match first, then longest
 * prefix / alias match (so `claude-haiku-4-5-20251001` resolves to the
 * `claude-haiku-4-5` entry). Returns null for an unknown model so callers can
 * route its tokens into the visible "unknown model" bucket rather than $0.
 */
export function priceForModel(model: string): ModelPrice | null {
  const exact = PRICING[model];
  if (exact) return exact;

  let best: { key: string; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(PRICING)) {
    if (model.startsWith(key)) {
      if (!best || key.length > best.key.length) best = { key, price };
    }
  }
  return best ? best.price : null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/**
 * Cost in USD for a set of token counts under a given model id. Unknown models
 * cost $0 here (their tokens must instead be surfaced via the unknown bucket in
 * aggregation) — never silently price them as a known model.
 */
export function costForTokens(model: string, tokens: TokenCounts): number {
  const price = priceForModel(model);
  if (!price) return 0;
  const inRate = price.input / 1_000_000;
  const outRate = price.output / 1_000_000;
  return (
    tokens.input * inRate +
    tokens.output * outRate +
    tokens.cacheRead * inRate * CACHE_READ_MULTIPLIER +
    tokens.cacheWrite5m * inRate * CACHE_WRITE_5M_MULTIPLIER +
    tokens.cacheWrite1h * inRate * CACHE_WRITE_1H_MULTIPLIER
  );
}
