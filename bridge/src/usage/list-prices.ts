/**
 * Public list prices in USD per million tokens, used to estimate spend for
 * calls made in API-key / gateway mode, where there is no per-user billing.
 *
 * These are the providers' standard short-context list prices, not any
 * contract rate, so every figure built from them is an estimate (the Watch
 * marks it EST). Sources, checked 2026-12-03:
 * - Claude Opus 5.5 / Fable 5.2 / Sonnet 5.5: Anthropic pricing page as quoted by
 *   https://qcode.cc/en/claude-fable-5-2-pricing and https://www.sentra.app/articles/claude-api-pricing
 * - GPT-6.1 Sol / GPT-6.2 Sol: https://aiganak.com/llm-api-pricing/gpt-6.2-sol and
 *   https://themodelgap.com/models/gpt-6-2-sol
 * Older models carry the prices the DSH cost-meter plugin recorded for them.
 */

export interface TokenListPrice {
  readonly input: number;
  readonly cacheRead: number;
  /** Five-minute (Anthropic) / 30-minute (OpenAI) cache write. */
  readonly cacheWrite: number;
  /** One-hour (Anthropic) / 12-hour (OpenAI) cache write. */
  readonly cacheWriteLong: number;
  readonly output: number;
}

const price = (input: number, cacheRead: number, cacheWrite: number, cacheWriteLong: number,
  output: number): TokenListPrice => ({ input, cacheRead, cacheWrite, cacheWriteLong, output });

const LIST_PRICES: Readonly<Record<string, TokenListPrice>> = {
  "claude-opus-5-5": price(4, 0.2, 5, 8, 20),
  "claude-fable-5-2": price(8, 0.2, 10, 16, 40),
  "claude-sonnet-5-5": price(2, 0.1, 2.5, 4, 10),
  "claude-opus-5": price(5, 0.5, 6.25, 10, 25),
  "claude-opus-4-8": price(5, 0.5, 6.25, 10, 25),
  "claude-opus-4-7": price(5, 0.5, 6.25, 10, 25),
  "claude-fable-5": price(10, 1, 12.5, 20, 50),
  "claude-sonnet-4-6": price(3, 0.3, 3.75, 6, 15),
  "gpt-6.1-sol": price(2, 0.1, 2.5, 5, 10),
  "gpt-6.2-sol": price(2, 0.1, 2.5, 5, 10),
};

/** Strips a provider prefix ("gateway-anthropic:"), dates and case. */
export function canonicalModel(model: string): string {
  const bare = (model.includes(":") ? model.slice(model.lastIndexOf(":") + 1) : model)
    .trim().toLowerCase().replace(/-\d{8}$/u, "");
  // Anthropic ids use dashes between version digits (claude-opus-5-5), OpenAI
  // ids use dots (gpt-6.1-sol); accept either spelling for both.
  return bare.startsWith("claude") ? bare.replaceAll(".", "-") : bare;
}

export function listPrice(model: string): TokenListPrice | null {
  return LIST_PRICES[canonicalModel(model)] ?? null;
}

export interface TokenCounts {
  /** Input tokens that were neither read from nor written to a cache. */
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWriteLong?: number;
  readonly output: number;
}

/** USD for one bucket of tokens, or null when the model has no known price. */
export function estimateUsd(model: string, tokens: TokenCounts): number | null {
  const rate = listPrice(model);
  if (!rate) return null;
  const perToken = (count: number, usdPerMillion: number) => Math.max(0, count) * usdPerMillion / 1_000_000;
  return perToken(tokens.input, rate.input) + perToken(tokens.cacheRead, rate.cacheRead) +
    perToken(tokens.cacheWrite, rate.cacheWrite) + perToken(tokens.cacheWriteLong ?? 0, rate.cacheWriteLong) +
    perToken(tokens.output, rate.output);
}
