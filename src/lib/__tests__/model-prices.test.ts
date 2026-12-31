import { describe, it, expect } from "vitest";
import { MODEL_PRICES, PRICE_SOURCES, estimateUsd, normalizeModel, priceFor } from "@/lib/model-prices";

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheCreationTokens = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
});

describe("model price table", () => {
  it("covers the supported Claude and Codex model IDs", () => {
    for (const model of [
      "claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "<synthetic>", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
    ]) {
      expect(MODEL_PRICES[model], model).toBeDefined();
    }
  });

  it("records asOf and an official sourceUrl per provider", () => {
    expect(PRICE_SOURCES.anthropic).toEqual({ asOf: "2026-12-31", sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing" });
    expect(PRICE_SOURCES.openai).toEqual({ asOf: "2026-12-31", sourceUrl: "https://developers.openai.com/api/docs/pricing" });
  });

  it("maps the Claude Code aliases to their models", () => {
    expect(normalizeModel("fable")).toBe("claude-fable-5-2");
    expect(normalizeModel("opus")).toBe("claude-opus-5-6");
    expect(normalizeModel(" Sonnet ")).toBe("claude-sonnet-5-6");
    expect(normalizeModel("haiku")).toBe("claude-haiku-5-5");
    expect(normalizeModel("")).toBeNull();
    expect(normalizeModel(null)).toBeNull();
    expect(priceFor("sonnet")).toBe(MODEL_PRICES["claude-sonnet-5-6"]);
  });
});

describe("estimateUsd", () => {
  it("prices Claude input, output, cache read and cache write separately", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write per MTok.
    expect(estimateUsd("claude-opus-5-5", usage(1_000_000, 1_000_000, 1_000_000, 1_000_000))).toBeCloseTo(29.2, 10);
    expect(estimateUsd("claude-sonnet-5-5", usage(2_000_000, 0, 10_000_000, 0))).toBeCloseTo(5, 10);
    expect(estimateUsd("haiku", usage(0, 2_000_000))).toBeCloseTo(1, 10);
  });

  it.each([
    // [model, input, output, cache read, cache write] in USD per MTok.
    ["claude-fable-5-2", 8, 40, 0.2, 10],
    ["claude-opus-5-6", 4, 20, 0.2, 5],
    ["claude-sonnet-5-6", 2, 10, 0.1, 2.5],
  ])("prices %s at its list prices", (model, input, output, cacheRead, cacheWrite) => {
    expect(estimateUsd(model, usage(1_000_000, 0))).toBeCloseTo(input, 10);
    expect(estimateUsd(model, usage(0, 1_000_000))).toBeCloseTo(output, 10);
    expect(estimateUsd(model, usage(0, 0, 1_000_000))).toBeCloseTo(cacheRead, 10);
    expect(estimateUsd(model, usage(0, 0, 0, 1_000_000))).toBeCloseTo(cacheWrite, 10);
  });

  it("prices Codex cached tokens at the cached rate, out of input_tokens", () => {
    // gpt-6.2-sol: $2 in, $0.10 cached, $10 out. 1M input of which 600k cached.
    expect(estimateUsd("gpt-6.2-sol", usage(1_000_000, 100_000, 600_000))).toBeCloseTo(0.8 + 0.06 + 1, 10);
    // No cache-write rate: cache-write tokens are already inside input.
    expect(estimateUsd("gpt-6.2-sol", usage(1_000_000, 0, 0, 500_000))).toBeCloseTo(2, 10);
    expect(estimateUsd("gpt-6.2-sol", usage(100, 0, 500))).toBeCloseTo(0.00005, 12);
  });

  it("prices <synthetic> at 0", () => {
    expect(estimateUsd("<synthetic>", usage(1000, 1000, 1000, 1000))).toBe(0);
  });

  it("returns null, never 0, for an unknown or missing model", () => {
    expect(estimateUsd("claude-unknown-9", usage(1000, 1000))).toBeNull();
    expect(estimateUsd(null, usage(1000, 1000))).toBeNull();
  });

  it("treats null token counts as zero", () => {
    expect(
      estimateUsd("claude-opus-5-5", { inputTokens: null, outputTokens: 1_000_000, cacheReadTokens: null, cacheCreationTokens: null })
    ).toBeCloseTo(20, 10);
  });
});
