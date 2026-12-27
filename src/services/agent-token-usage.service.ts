// src/services/agent-token-usage.service.ts
// Per-agent token spend over 24h/7d from DaemonSessionTurn.usage, with an API-equivalent cost estimate (C4/C5).

import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { estimateUsd, normalizeModel, priceFor } from "@/lib/model-prices";
import { BUSY_WINDOWS_MS } from "@/lib/agent-busy-time";

const H24_MS = BUSY_WINDOWS_MS["24h"];
const D7_MS = BUSY_WINDOWS_MS["7d"];

type TokenCoverage = "daemon" | "cli_session";

export interface TokenTotals {
  /** Uncached input for every backend; Codex-family input_tokens has its cached part removed. */
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
  /** Null when any usage in the window has an unpriced model; never 0 for unknown. */
  estUsd: number | null;
}

export interface ModelTokenTotals {
  model: string | null;
  h24: TokenTotals;
  d7: TokenTotals;
}

export interface AgentTokens {
  h24: TokenTotals;
  d7: TokenTotals;
  byModel: ModelTokenTotals[];
  /** Turn kinds that reported usage in the last 7 days. */
  coverage: TokenCoverage[];
}

const emptyTotals = (estUsd: number | null = 0): TokenTotals => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0, estUsd });

// Backends whose inputTokens (OpenAI input_tokens) already include cacheReadTokens.
const CACHED_INPUT_INCLUSIVE_SOURCES = new Set(["codex", "trae"]);

export function emptyAgentTokens(): AgentTokens {
  return { h24: emptyTotals(), d7: emptyTotals(), byModel: [], coverage: [] };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

interface ParsedUsage {
  /** As reported; the price math needs the raw form. */
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  model: string | null;
}

function parseUsage(raw: unknown): ParsedUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const model = normalizeModel(typeof u.model === "string" ? u.model : null);
  const inputTokens = tokenCount(u.inputTokens);
  const cacheReadTokens = tokenCount(u.cacheReadTokens);
  const inclusive =
    priceFor(model)?.provider === "openai" ||
    (typeof u.source === "string" && CACHED_INPUT_INCLUSIVE_SOURCES.has(u.source));
  return {
    inputTokens,
    uncachedInputTokens: inclusive ? Math.max(0, inputTokens - cacheReadTokens) : inputTokens,
    outputTokens: tokenCount(u.outputTokens),
    cacheReadTokens,
    cacheCreationTokens: tokenCount(u.cacheCreationTokens),
    model,
  };
}

function add(totals: TokenTotals, usage: ParsedUsage, usd: number | null): void {
  totals.in += usage.uncachedInputTokens;
  totals.out += usage.outputTokens;
  totals.cacheRead += usage.cacheReadTokens;
  totals.cacheWrite += usage.cacheCreationTokens;
  totals.estUsd = totals.estUsd === null || usd === null ? null : totals.estUsd + usd;
}

const roundUsd = (t: TokenTotals): TokenTotals => ({
  ...t,
  estUsd: t.estUsd === null ? null : Math.round(t.estUsd * 1e6) / 1e6,
});

export interface UsageTurnRow {
  endedAt: Date | null;
  trigger: string;
  usage: unknown;
  agentUuid: string;
}

/** Pure aggregation of turn usage rows into per-agent tokens. */
export function aggregateAgentTokens(rows: UsageTurnRow[], now: Date): Map<string, AgentTokens> {
  const h24Start = now.getTime() - H24_MS;
  const d7Start = now.getTime() - D7_MS;
  const byAgent = new Map<string, { tokens: AgentTokens; models: Map<string | null, ModelTokenTotals>; coverage: Set<TokenCoverage> }>();

  for (const row of rows) {
    if (!row.endedAt) continue;
    const endedAt = row.endedAt.getTime();
    if (endedAt <= d7Start || endedAt > now.getTime()) continue;
    const usage = parseUsage(row.usage);
    if (!usage) continue;
    const hasTokens = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens > 0;
    if (!hasTokens) continue;

    let agg = byAgent.get(row.agentUuid);
    if (!agg) {
      agg = { tokens: emptyAgentTokens(), models: new Map(), coverage: new Set() };
      byAgent.set(row.agentUuid, agg);
    }
    agg.coverage.add(row.trigger === "cli_session" ? "cli_session" : "daemon");
    let model = agg.models.get(usage.model);
    if (!model) {
      const unpriced = priceFor(usage.model) ? 0 : null;
      model = { model: usage.model, h24: emptyTotals(unpriced), d7: emptyTotals(unpriced) };
      agg.models.set(usage.model, model);
    }
    const usd = estimateUsd(usage.model, usage);
    add(agg.tokens.d7, usage, usd);
    add(model.d7, usage, usd);
    if (endedAt > h24Start) {
      add(agg.tokens.h24, usage, usd);
      add(model.h24, usage, usd);
    }
  }

  const result = new Map<string, AgentTokens>();
  for (const [agentUuid, agg] of byAgent) {
    result.set(agentUuid, {
      h24: roundUsd(agg.tokens.h24),
      d7: roundUsd(agg.tokens.d7),
      byModel: [...agg.models.values()]
        .map((m) => ({ model: m.model, h24: roundUsd(m.h24), d7: roundUsd(m.d7) }))
        .sort((a, b) => b.d7.in + b.d7.out - (a.d7.in + a.d7.out) || String(a.model).localeCompare(String(b.model))),
      coverage: (["daemon", "cli_session"] as const).filter((c) => agg.coverage.has(c)),
    });
  }
  return result;
}

/** Token spend per agent over the last 24 hours and 7 days. One query for any agent count. */
export async function getAgentTokenUsage(
  companyUuid: string,
  agentUuids: string[],
  now: Date
): Promise<Map<string, AgentTokens>> {
  if (agentUuids.length === 0) return new Map();
  const turns = await prisma.daemonSessionTurn.findMany({
    where: {
      session: { companyUuid, agentUuid: { in: agentUuids } },
      endedAt: { gt: new Date(now.getTime() - D7_MS), lte: now },
      usage: { not: Prisma.DbNull },
    },
    select: { endedAt: true, trigger: true, usage: true, session: { select: { agentUuid: true } } },
  });
  return aggregateAgentTokens(
    turns.map((t) => ({ endedAt: t.endedAt, trigger: t.trigger, usage: t.usage, agentUuid: t.session.agentUuid })),
    now
  );
}
