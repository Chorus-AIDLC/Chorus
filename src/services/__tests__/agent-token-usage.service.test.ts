import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({ daemonSessionTurn: { findMany: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

import { aggregateAgentTokens, emptyAgentTokens, getAgentTokenUsage } from "@/services/agent-token-usage.service";

const H = 60 * 60 * 1000;
const now = new Date("2026-12-09T17:00:00.000Z");
const at = (ms: number) => new Date(now.getTime() - ms);
const claudeUsage = (model: string | null, input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
  inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: cacheWrite, model, source: "claude_code",
});

beforeEach(() => vi.resetAllMocks());

describe("aggregateAgentTokens", () => {
  it("sums 24h and 7d windows by agent and model, with Claude and Codex prices", () => {
    const result = aggregateAgentTokens(
      [
        { agentUuid: "a", trigger: "task_assigned", endedAt: at(1 * H), usage: claudeUsage("claude-opus-5-5", 1_000_000, 100_000, 2_000_000, 0) },
        { agentUuid: "a", trigger: "cli_session", endedAt: at(3 * 24 * H), usage: claudeUsage("opus", 1_000_000, 0) },
        { agentUuid: "b", trigger: "mentioned", endedAt: at(2 * H), usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 600_000, cacheCreationTokens: null, model: "gpt-6.2-sol", source: "codex" } },
      ],
      now
    );

    const a = result.get("a")!;
    // 24h: 1M×$4 + 100k×$20 + 2M×$0.20 = 4 + 2 + 0.4
    expect(a.h24).toEqual({ in: 1_000_000, out: 100_000, cacheRead: 2_000_000, cacheWrite: 0, estUsd: 6.4 });
    expect(a.d7).toEqual({ in: 2_000_000, out: 100_000, cacheRead: 2_000_000, cacheWrite: 0, estUsd: 10.4 });
    expect(a.byModel).toEqual([{ model: "claude-opus-5-5", h24: a.h24, d7: a.d7 }]);
    expect(a.coverage).toEqual(["daemon", "cli_session"]);

    // Codex: 400k×$2 + 600k×$0.10 + 100k×$10 = 0.8 + 0.06 + 1
    expect(result.get("b")!.d7.estUsd).toBeCloseTo(1.86, 10);
    // Codex input_tokens includes the cached part; `in` is uncached for every backend.
    expect(result.get("b")!.d7).toMatchObject({ in: 400_000, cacheRead: 600_000 });
    expect(result.get("b")!.coverage).toEqual(["daemon"]);
  });

  it("reports estUsd null for a window that includes an unpriced model, and per model", () => {
    const result = aggregateAgentTokens(
      [
        { agentUuid: "a", trigger: "task_assigned", endedAt: at(1 * H), usage: claudeUsage("claude-sonnet-5-5", 1000, 1000) },
        { agentUuid: "a", trigger: "task_assigned", endedAt: at(30 * H), usage: { inputTokens: 500, outputTokens: 10, model: null, source: "codex" } },
      ],
      now
    );
    const a = result.get("a")!;
    expect(a.h24.estUsd).toBeCloseTo(0.012, 10);
    expect(a.d7.estUsd).toBeNull();
    const unknown = a.byModel.find((m) => m.model === null)!;
    expect(unknown.d7).toEqual({ in: 500, out: 10, cacheRead: 0, cacheWrite: 0, estUsd: null });
    expect(unknown.h24).toEqual({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0, estUsd: null });
  });

  it("removes cached input from a model-less Codex-family turn", () => {
    const result = aggregateAgentTokens(
      [{ agentUuid: "t", trigger: "x", endedAt: at(H), usage: { inputTokens: 100, cacheReadTokens: 30, outputTokens: 1, model: null, source: "trae" } }],
      now
    );
    expect(result.get("t")!.d7).toEqual({ in: 70, out: 1, cacheRead: 30, cacheWrite: 0, estUsd: null });
  });

  it("skips zero-token, malformed, open and out-of-window turns", () => {
    const result = aggregateAgentTokens(
      [
        { agentUuid: "a", trigger: "x", endedAt: at(H), usage: claudeUsage(null, 0, 0) },
        { agentUuid: "a", trigger: "x", endedAt: at(H), usage: "garbage" },
        { agentUuid: "a", trigger: "x", endedAt: at(H), usage: [1, 2] },
        { agentUuid: "a", trigger: "x", endedAt: null, usage: claudeUsage("opus", 5, 5) },
        { agentUuid: "a", trigger: "x", endedAt: at(8 * 24 * H), usage: claudeUsage("opus", 5, 5) },
        { agentUuid: "a", trigger: "x", endedAt: new Date(now.getTime() + H), usage: claudeUsage("opus", 5, 5) },
        { agentUuid: "a", trigger: "x", endedAt: at(H), usage: { inputTokens: -5, outputTokens: "7", model: "opus", source: "claude_code" } },
      ],
      now
    );
    expect(result.size).toBe(0);
  });

  it("emptyAgentTokens is a zero, priced total", () => {
    expect(emptyAgentTokens()).toEqual({
      h24: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, estUsd: 0 },
      d7: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, estUsd: 0 },
      byModel: [],
      coverage: [],
    });
  });
});

describe("getAgentTokenUsage", () => {
  it("issues one company-scoped query over the 7-day window", async () => {
    mockPrisma.daemonSessionTurn.findMany.mockResolvedValue([
      { endedAt: at(H), trigger: "task_assigned", usage: claudeUsage("claude-opus-5-5", 10, 10), session: { agentUuid: "a" } },
    ]);
    const result = await getAgentTokenUsage("company-1", ["a", "b"], now);

    expect(mockPrisma.daemonSessionTurn.findMany).toHaveBeenCalledTimes(1);
    const { where } = mockPrisma.daemonSessionTurn.findMany.mock.calls[0][0];
    expect(where.session).toEqual({ companyUuid: "company-1", agentUuid: { in: ["a", "b"] } });
    expect(where.endedAt).toEqual({ gt: at(7 * 24 * H), lte: now });
    expect(where.usage).toEqual({ not: "DbNull" });
    expect(result.get("a")!.d7.in).toBe(10);
  });

  it("skips the query when there are no agents", async () => {
    expect((await getAgentTokenUsage("company-1", [], now)).size).toBe(0);
    expect(mockPrisma.daemonSessionTurn.findMany).not.toHaveBeenCalled();
  });
});
