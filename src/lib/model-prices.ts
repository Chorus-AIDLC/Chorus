// src/lib/model-prices.ts
// API-equivalent USD prices per million tokens, for the agent dashboard's cost estimate (C5).

export type PriceProvider = "anthropic" | "openai";

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  /** The default lifetime: 5 minutes at Anthropic, 30 minutes at OpenAI. */
  cacheWritePerMTok: number;
}

export interface UsageTokens {
  /** Without cached and written tokens. The daemon takes them out of Codex's input. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
}

export const PRICE_SOURCES: Record<PriceProvider, { asOf: string; sourceUrl: string }> = {
  anthropic: { asOf: "2026-12-31", sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing" },
  openai: { asOf: "2026-12-31", sourceUrl: "https://developers.openai.com/api/docs/pricing" },
};

const price = (input: number, output: number, cacheRead: number, cacheWrite: number): ModelPrice => ({
  inputPerMTok: input,
  outputPerMTok: output,
  cacheReadPerMTok: cacheRead,
  cacheWritePerMTok: cacheWrite,
});

// Standard short-context rates. Turn totals cannot distinguish per-request context tiers.
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": price(8, 40, 0.2, 10),
  "claude-opus-5-6": price(4, 20, 0.2, 5),
  "claude-sonnet-5-6": price(2, 10, 0.1, 2.5),
  "claude-opus-5-5": price(4, 20, 0.2, 5),
  "claude-sonnet-5-5": price(2, 10, 0.1, 2.5),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01, 0.125),
  "<synthetic>": price(0, 0, 0, 0),
  "gpt-6.3-astra": price(8, 40, 0.4, 10),
  "gpt-6.1-terra": price(1, 5, 0.05, 1.25),
  "gpt-6-luna": price(0.1, 0.5, 0.01, 0.125),
  "gpt-6.2-sol": price(2, 10, 0.1, 2.5),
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
  const rates = priceFor(model);
  if (!rates) return null;
  const usd =
    (usage.inputTokens ?? 0) * rates.inputPerMTok +
    (usage.outputTokens ?? 0) * rates.outputPerMTok +
    (usage.cacheReadTokens ?? 0) * rates.cacheReadPerMTok +
    (usage.cacheCreationTokens ?? 0) * rates.cacheWritePerMTok;
  return usd / 1_000_000;
}
