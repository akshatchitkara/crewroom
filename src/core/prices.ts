// API list prices in USD per million tokens, used to estimate spend per agent and
// per period. Session totals come from Claude Code's own cost-state when present.
// Checked 15 Dec 2026 against the Claude API model table; cache writes are
// 1.25x input (5-minute) and 2x input (1-hour). Verified against cost-state totals
// for Fable 5.2 and Opus 5.5. Cache-read prices for models the table did not list
// are assumed at 0.1x input.
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 1 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
};

export function priceFor(model: string | undefined): Price | undefined {
  if (!model) return undefined;
  // Tolerate date or region suffixes and prefixes such as "us.anthropic.".
  const bare = model.replace(/^.*?(claude-)/, '$1').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  return PRICES[bare];
}

export interface Tokens {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}

/** Estimated USD for one usage record, or undefined when the model's price is unknown. */
export function estimateUsd(model: string | undefined, t: Tokens): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const w1h = Math.min(t.cacheWrite1h ?? 0, t.cacheWrite);
  const w5m = t.cacheWrite - w1h;
  return (t.in * p.input + t.out * p.output + t.cacheRead * p.cacheRead + w5m * p.input * 1.25 + w1h * p.input * 2) / 1e6;
}

/** Context window in tokens: 1M for the current Claude models, 200k for Haiku 4.5; undefined when unknown. */
export function contextWindow(model: string | undefined): number | undefined {
  if (!priceFor(model)) return undefined;
  return /haiku-4-5/.test(model!) ? 200_000 : 1_000_000;
}
