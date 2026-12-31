// src/lib/model-prices.ts
// API-equivalent USD prices per million tokens, for the agent dashboard's cost estimate (C5).

export type PriceProvider = "anthropic" | "openai";

export interface ModelPrice {
  provider: PriceProvider;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  /** Anthropic 5-minute cache write. Unused for OpenAI, whose cached input is part of input. */
  cacheWritePerMTok: number;
}

export interface UsageTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
}

export const PRICE_SOURCES: Record<PriceProvider, { asOf: string; sourceUrl: string }> = {
  anthropic: { asOf: "2026-12-31", sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing" },
  openai: { asOf: "2026-12-31", sourceUrl: "https://developers.openai.com/api/docs/pricing" },
};

const claude = (input: number, output: number, cacheRead?: number, cacheWrite?: number): ModelPrice => ({
  provider: "anthropic",
  inputPerMTok: input,
  outputPerMTok: output,
  cacheReadPerMTok: cacheRead ?? input * 0.1,
  cacheWritePerMTok: cacheWrite ?? input * 1.25,
});

// Standard short-context rates. Turn totals cannot distinguish per-request context tiers.
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": claude(8, 40, 0.2, 10),
  "claude-opus-5-6": claude(4, 20, 0.2, 5),
  "claude-sonnet-5-6": claude(2, 10, 0.1, 2.5),
  "claude-opus-5-5": claude(4, 20, 0.2, 5),
  "claude-sonnet-5-5": claude(2, 10, 0.1, 2.5),
  "claude-haiku-5-5": claude(0.1, 0.5, 0.01, 0.125),
  "<synthetic>": claude(0, 0, 0, 0),
  "gpt-6.3-astra": { provider: "openai", inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.4, cacheWritePerMTok: 0 },
  "gpt-6.1-terra": { provider: "openai", inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0 },
  "gpt-6-luna": { provider: "openai", inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0 },
  "gpt-6.2-sol": { provider: "openai", inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 0 },
};

// Claude Code reports these short aliases for subagent turns. They follow the current models:
// https://code.claude.com/docs/en/model-config
export const MODEL_ALIASES: Record<string, string> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
};

export function normalizeModel(model: string | null | undefined): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  return MODEL_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function priceFor(model: string | null | undefined): ModelPrice | null {
  const normalized = normalizeModel(model);
  return normalized ? MODEL_PRICES[normalized] ?? null : null;
}

/** Estimated USD for one usage record; null when the model is unknown, never 0. */
export function estimateUsd(model: string | null | undefined, usage: UsageTokens): number | null {
  const price = priceFor(model);
  if (!price) return null;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheCreationTokens ?? 0;
  let usd: number;
  if (price.provider === "openai") {
    // OpenAI input_tokens already includes the cached tokens.
    usd =
      Math.max(0, input - cacheRead) * price.inputPerMTok +
      cacheRead * price.cacheReadPerMTok +
      output * price.outputPerMTok;
  } else {
    usd =
      input * price.inputPerMTok +
      output * price.outputPerMTok +
      cacheRead * price.cacheReadPerMTok +
      cacheWrite * price.cacheWritePerMTok;
  }
  return usd / 1_000_000;
}
