/**
 * USD per million tokens, Claude API list prices (standard tier, 5-minute cache writes).
 * Used for the cost shown in the console, the traces and the eval reports, so a model swap
 * is compared on what it would really cost, not just on whether it passes.
 */
export interface Price { input: number; output: number; cacheRead: number; cacheWrite: number }

const OPUS: Price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-opus-5-5": OPUS,
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // Prompts here are far below 100K tokens, so the lower Haiku tier applies. Cache prices use the
  // usual 0.1x read / 1.25x write ratios of the input price.
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

/** Unknown models fall back to Opus prices and say so, rather than reporting $0. */
export function priceFor(model: string): { price: Price; known: boolean } {
  const id = model.replace(/\[.*\]$/, "").trim();
  const price = PRICES[id];
  return price ? { price, known: true } : { price: OPUS, known: false };
}

export function costUsd(model: string, u: Usage): number {
  const { price: p } = priceFor(model);
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6;
}
