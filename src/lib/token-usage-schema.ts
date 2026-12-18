// Wire validation for the per-turn TokenUsage a daemon or CLI uploads (daemon-token-usage).

import { z } from "zod";
import type { TokenUsage } from "@/services/daemon-session.service";

// Postgres Int, the type of the session token totals.
const tokenCount = z.number().int().nonnegative().max(2_147_483_647);

// `.strict()` rejects unknown keys so a malformed or oversized blob can't ride through.
export const tokenUsageBodySchema = z
  .object({
    inputTokens: tokenCount.nullish(),
    outputTokens: tokenCount.nullish(),
    cacheCreationTokens: tokenCount.nullish(),
    cacheReadTokens: tokenCount.nullish(),
    model: z.string().max(200).nullish(),
    source: z.string().min(1).max(60),
  })
  .strict();

/** Parsed body usage -> the stored TokenUsage shape (absent fields become explicit nulls). */
export function normalizeTokenUsage(usage: z.infer<typeof tokenUsageBodySchema>): TokenUsage {
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheCreationTokens: usage.cacheCreationTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    model: usage.model ?? null,
    source: usage.source,
  };
}
