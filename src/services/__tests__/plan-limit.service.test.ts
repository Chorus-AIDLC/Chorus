import { describe, it, expect, vi, beforeEach } from "vitest";

const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  agentPlanLimitSample: { deleteMany: vi.fn(), createMany: vi.fn() },
}));
const mockPrisma = vi.hoisted(() => ({
  agentSessionLimit: { findMany: vi.fn() },
  agent: { findMany: vi.fn() },
  daemonConnection: { findMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

import {
  PLAN_LIMIT_RETENTION_MS,
  getAgentPlanLimitsForCaller,
  buildPlanLimits,
  latestPlanLimitSamples,
  planLimitSnapshotSchema,
  recentClientTypes,
  recordPlanLimitSnapshots,
  recordTurnPlanLimits,
  type PlanLimitSampleRow,
} from "@/services/plan-limit.service";
import { agentLimitState } from "@/lib/plan-limit-state";

const H = 60 * 60 * 1000;
const now = new Date("2026-12-09T17:00:00.000Z");
const at = (ms: number) => new Date(now.getTime() - ms);
const companyUuid = "company-1";

// A daemon snapshot containing both windows.
const claudeDaemon = {
  credentialKind: "daemon",
  source: "claude_code",
  observedAt: "2026-12-09T16:18:42.089Z",
  windows: [
    { window: "five_hour", usedPercent: 18, resetsAt: "2026-12-09T21:00:00Z", status: "allowed" },
    { window: "seven_day", usedPercent: 34, resetsAt: "2026-12-15T18:00:00Z", status: "allowed" },
  ],
};
// A seat snapshot with microsecond reset timestamps.
const claudeSeat = {
  credentialKind: "seat",
  source: "claude_code",
  observedAt: "2026-12-09T16:18:19Z",
  windows: [
    { window: "five_hour", usedPercent: 18.0, resetsAt: "2026-12-09T20:59:59.513072+00:00", status: null },
    { window: "seven_day", usedPercent: 35.0, resetsAt: "2026-12-15T17:59:59.513092+00:00", status: null },
  ],
};
// A Codex snapshot containing only the weekly window.
const codexWeekly = {
  credentialKind: "codex",
  source: "codex",
  observedAt: "2026-12-09T16:16:09Z",
  windows: [{ window: "seven_day", usedPercent: 57, resetsAt: "2026-12-14T20:17:39Z" }],
};

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.agentSessionLimit.findMany.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockTx) => unknown) => fn(mockTx));
  mockTx.agentPlanLimitSample.createMany.mockImplementation(({ data }: { data: unknown[] }) => ({ count: data.length }));
  mockTx.$queryRaw.mockResolvedValue([{ name: "claude-agent" }]);
});

describe("planLimitSnapshotSchema (C1)", () => {
  it("accepts all supported credential kinds, including a single Codex window", () => {
    for (const s of [claudeDaemon, claudeSeat, codexWeekly]) {
      expect(planLimitSnapshotSchema.safeParse(s).success).toBe(true);
    }
  });

  it.each([
    ["an identity field", { ...claudeDaemon, agentUuid: "x" }],
    ["credentialKey", { ...claudeDaemon, credentialKey: "test-agent:daemon" }],
    ["an unknown window key", { ...codexWeekly, windows: [{ ...codexWeekly.windows[0], extra: 1 }] }],
    ["usedPercent above 100", { ...codexWeekly, windows: [{ window: "seven_day", usedPercent: 101 }] }],
    ["a 0–1 fraction label", { ...codexWeekly, windows: [{ window: "seven_day", usedPercent: -0.1 }] }],
    ["an unknown window", { ...codexWeekly, windows: [{ window: "monthly", usedPercent: 1 }] }],
    ["no windows", { ...codexWeekly, windows: [] }],
    ["duplicate windows", { ...codexWeekly, windows: [codexWeekly.windows[0], codexWeekly.windows[0]] }],
    ["a mismatched source", { ...codexWeekly, source: "claude_code" }],
    ["a non-ISO observedAt", { ...codexWeekly, observedAt: "yesterday" }],
  ])("rejects %s", (_label, body) => {
    expect(planLimitSnapshotSchema.safeParse(body).success).toBe(false);
  });
});

describe("recordPlanLimitSnapshots", () => {
  it("writes one sample per window with the turn uuid and derived credentialKey, and prunes past 14 days", async () => {
    const result = await recordPlanLimitSnapshots({
      companyUuid, agentUuid: "agent-h", turnUuid: "turn-1", snapshots: [claudeDaemon], now,
    });

    expect(result).toEqual({ ok: true, written: 2 });
    const [sql, ...lockArgs] = mockTx.$queryRaw.mock.calls[0];
    expect(sql.join("?")).toContain("FOR SHARE");
    expect(lockArgs).toEqual(["agent-h", companyUuid]);
    expect(mockTx.agentPlanLimitSample.deleteMany).toHaveBeenCalledWith({
      where: { companyUuid, observedAt: { lt: new Date(now.getTime() - PLAN_LIMIT_RETENTION_MS) } },
    });
    const { data, skipDuplicates } = mockTx.agentPlanLimitSample.createMany.mock.calls[0][0];
    expect(skipDuplicates).toBe(true);
    expect(data).toEqual([
      {
        companyUuid, agentUuid: "agent-h", credentialKey: "claude-agent:daemon", credentialKind: "daemon", source: "claude_code",
        window: "five_hour", usedPercent: 18, resetsAt: new Date("2026-12-09T21:00:00Z"), status: "allowed",
        observedAt: new Date("2026-12-09T16:18:42.089Z"), turnUuid: "turn-1",
      },
      expect.objectContaining({ window: "seven_day", usedPercent: 34, turnUuid: "turn-1" }),
    ]);
  });

  it("stores a single-window Codex snapshot without inventing the 5-hour window", async () => {
    mockTx.$queryRaw.mockResolvedValue([{ name: "codex-agent" }]);
    await recordPlanLimitSnapshots({ companyUuid, agentUuid: "agent-m", snapshots: [codexWeekly], now });
    const { data } = mockTx.agentPlanLimitSample.createMany.mock.calls[0][0];
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ credentialKey: "codex-agent:codex", window: "seven_day", usedPercent: 57, status: null, turnUuid: null });
  });

  it("writes nothing when any snapshot is invalid", async () => {
    const result = await recordPlanLimitSnapshots({
      companyUuid, agentUuid: "agent-h", snapshots: [claudeDaemon, { ...codexWeekly, windows: [] }], now,
    });
    expect(result.ok).toBe(false);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("reports only the rows actually inserted, so a retried turn advance writes 0", async () => {
    mockTx.agentPlanLimitSample.createMany.mockReturnValue({ count: 0 });
    const result = await recordPlanLimitSnapshots({
      companyUuid, agentUuid: "agent-h", turnUuid: "turn-1", snapshots: [claudeDaemon], now,
    });
    expect(result).toEqual({ ok: true, written: 0 });
  });

  it("rejects a repeated credential kind", async () => {
    const result = await recordPlanLimitSnapshots({
      companyUuid, agentUuid: "agent-h", snapshots: [claudeDaemon, { ...claudeDaemon, windows: [claudeDaemon.windows[0]] }], now,
    });
    expect(result).toEqual({ ok: false, message: "credentialKind must be unique" });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects more than one snapshot per credential kind", async () => {
    const result = await recordPlanLimitSnapshots({
      companyUuid, agentUuid: "agent-h", snapshots: [claudeDaemon, claudeSeat, codexWeekly, claudeDaemon], now,
    });
    expect(result.ok).toBe(false);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an observedAt more than 10 minutes in the future", async () => {
    const future = { ...codexWeekly, observedAt: new Date(now.getTime() + 11 * 60 * 1000).toISOString() };
    const result = await recordPlanLimitSnapshots({ companyUuid, agentUuid: "agent-h", snapshots: [future], now });
    expect(result).toEqual({ ok: false, message: "observedAt is in the future" });
  });

  it("rejects an agent outside the company", async () => {
    mockTx.$queryRaw.mockResolvedValue([]);
    const result = await recordPlanLimitSnapshots({ companyUuid, agentUuid: "other", snapshots: [claudeDaemon], now });
    expect(result).toEqual({ ok: false, message: "Unknown agent" });
    expect(mockTx.agentPlanLimitSample.createMany).not.toHaveBeenCalled();
  });

  it("does nothing for an empty list", async () => {
    expect(await recordPlanLimitSnapshots({ companyUuid, agentUuid: "a", snapshots: [], now })).toEqual({ ok: true, written: 0 });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("recordTurnPlanLimits (C2)", () => {
  const turn = { companyUuid, agentUuid: "agent-h", turnUuid: "turn-1" };

  it("stores valid snapshots against the turn", async () => {
    await recordTurnPlanLimits({ ...turn, rateLimits: [claudeDaemon] });
    expect(mockTx.agentPlanLimitSample.createMany.mock.calls[0][0].data).toHaveLength(2);
    expect(mockTx.agentPlanLimitSample.createMany.mock.calls[0][0].data[0].turnUuid).toBe("turn-1");
  });

  it.each([
    ["a string", "bad"],
    ["an object", claudeDaemon],
    ["invalid snapshots", [{ nope: true }]],
  ])("ignores %s without writing or throwing", async (_label, rateLimits) => {
    await expect(recordTurnPlanLimits({ ...turn, rateLimits })).resolves.toBeUndefined();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("swallows a storage failure", async () => {
    mockPrisma.$transaction.mockRejectedValue(new Error("db down"));
    await expect(recordTurnPlanLimits({ ...turn, rateLimits: [claudeDaemon] })).resolves.toBeUndefined();
  });
});

describe("latestPlanLimitSamples / recentClientTypes", () => {
  it("reads the newest row per credential window from the last 24 hours in one query", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await latestPlanLimitSamples(companyUuid, ["a", "b"], now);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0];
    expect(strings.join("?")).toContain('DISTINCT ON ("agentUuid", "credentialKey", "window")');
    expect(strings.join("?")).toContain('"observedAt" >= ?');
    expect(values).toEqual([companyUuid, ["a", "b"], at(24 * H)]);
  });

  it("returns client types per agent from connections seen in 14 days", async () => {
    mockPrisma.daemonConnection.findMany.mockResolvedValue([
      { agentUuid: "a", clientType: "claude_code" },
      { agentUuid: "a", clientType: "codex" },
      { agentUuid: "b", clientType: "codex" },
    ]);
    const types = await recentClientTypes(companyUuid, ["a", "b"], now);
    expect(mockPrisma.daemonConnection.findMany.mock.calls[0][0].where).toEqual({
      companyUuid, agentUuid: { in: ["a", "b"] }, lastSeenAt: { gte: new Date(now.getTime() - PLAN_LIMIT_RETENTION_MS) },
    });
    expect([...types.get("a")!]).toEqual(["claude_code", "codex"]);
    expect([...types.get("b")!]).toEqual(["codex"]);
  });

  it("skips both queries with no agents", async () => {
    expect(await latestPlanLimitSamples(companyUuid, [], now)).toEqual([]);
    expect((await recentClientTypes(companyUuid, [], now)).size).toBe(0);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.daemonConnection.findMany).not.toHaveBeenCalled();
  });
});

const sample = (o: Partial<PlanLimitSampleRow>): PlanLimitSampleRow => ({
  agentUuid: "agent-b",
  credentialKey: "test-agent:daemon",
  credentialKind: "daemon",
  source: "claude_code",
  window: "five_hour",
  usedPercent: 18,
  resetsAt: new Date("2026-12-09T21:00:00Z"),
  status: "allowed",
  observedAt: at(H),
  ...o,
});

describe("buildPlanLimits (C4)", () => {
  it("adds no_data placeholders for each expected unreported window of a Claude agent", () => {
    const limits = buildPlanLimits({ agentName: "test-agent", samples: [sample({})], clientTypes: new Set(["claude_code"]), now });
    expect(limits).toEqual([
      {
        credentialKey: "test-agent:daemon", credentialKind: "daemon", source: "claude_code", window: "five_hour",
        usedPercent: 18, resetsAt: "2026-12-09T21:00:00.000Z", status: "allowed", observedAt: at(H).toISOString(), stale: false,
      },
      {
        credentialKey: "test-agent:daemon", credentialKind: "daemon", source: "claude_code", window: "seven_day",
        usedPercent: null, resetsAt: null, status: "no_data", observedAt: null, stale: false,
      },
    ]);
  });

  it("expects seat only when a seat sample exists", () => {
    const withoutSeat = buildPlanLimits({ agentName: "idle-agent", samples: [], clientTypes: new Set(["claude_code"]), now });
    expect(withoutSeat.map((l) => l.credentialKind)).toEqual(["daemon", "daemon"]);

    const withSeat = buildPlanLimits({
      agentName: "test-agent",
      samples: [sample({ credentialKey: "test-agent:seat", credentialKind: "seat", window: "seven_day" })],
      clientTypes: new Set(["claude_code"]),
      now,
    });
    expect(withSeat.map((l) => `${l.credentialKind}/${l.window}/${l.status}`)).toEqual([
      "daemon/five_hour/no_data",
      "daemon/seven_day/no_data",
      "seat/five_hour/no_data",
      "seat/seven_day/allowed",
    ]);
  });

  it("shows Codex's missing 5-hour window as no_data, not 0", () => {
    const limits = buildPlanLimits({
      agentName: "codex-agent",
      samples: [sample({ credentialKey: "codex-agent:codex", credentialKind: "codex", source: "codex", window: "seven_day", usedPercent: 57 })],
      clientTypes: new Set(["codex"]),
      now,
    });
    expect(limits.map((l) => [l.window, l.usedPercent, l.status])).toEqual([
      ["five_hour", null, "no_data"],
      ["seven_day", 57, "allowed"],
    ]);
  });

  it("keeps the newest sample per kind and window across a rename, under the current name", () => {
    const limits = buildPlanLimits({
      agentName: "robert",
      samples: [sample({ usedPercent: 10, observedAt: at(5 * H) }), sample({ credentialKey: "robert:daemon", usedPercent: 20, observedAt: at(H) })],
      clientTypes: new Set(["claude_code"]),
      now,
    });
    expect(limits.map((l) => [l.credentialKey, l.window, l.usedPercent])).toEqual([
      ["robert:daemon", "five_hour", 20],
      ["robert:daemon", "seven_day", null],
    ]);
  });

  it("marks samples older than 6 hours stale", () => {
    const limits = buildPlanLimits({
      agentName: "test-agent",
      samples: [sample({ observedAt: at(6 * H) }), sample({ window: "seven_day", observedAt: at(6 * H + 1) })],
      clientTypes: undefined,
      now,
    });
    expect(limits.map((l) => l.stale)).toEqual([false, true]);
  });

  it("keeps samples outside the expected set and expects nothing for other backends", () => {
    expect(buildPlanLimits({ agentName: "x", samples: [], clientTypes: new Set(["dsh", "browser"]), now })).toEqual([]);
    const limits = buildPlanLimits({ agentName: "test-agent", samples: [sample({})], clientTypes: undefined, now });
    expect(limits).toHaveLength(1);
  });
});

describe("getAgentPlanLimitsForCaller", () => {
  const params = { companyUuid, ownerUuid: "owner", now };

  it("never queries for an ownerless caller", async () => {
    const caller = { ...params, ownerUuid: undefined };
    expect(await getAgentPlanLimitsForCaller(caller)).toEqual({ generatedAt: now.toISOString(), agents: [] });
    expect(await getAgentPlanLimitsForCaller({ ...caller, agentUuid: "other" })).toEqual({ notFound: true });
    expect(mockPrisma.agent.findMany).not.toHaveBeenCalled();
  });

  it.each(["other-owner", "unknown"])("hides filtered misses for %s", async (agentUuid) => {
    mockPrisma.agent.findMany.mockResolvedValueOnce([]);
    expect(await getAgentPlanLimitsForCaller({ ...params, agentUuid })).toEqual({ notFound: true });
    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyUuid, ownerUuid: "owner", uuid: agentUuid },
    }));
  });

  it("returns only scoped readings, with opaque accounts and age taking precedence over reset", async () => {
    try {
      mockPrisma.agent.findMany.mockResolvedValueOnce([{ uuid: "agent-b", name: "TestAgent" }, { uuid: "c", name: "C" }]);
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        sample({ observedAt: at(6 * H) }),
        sample({ window: "seven_day", observedAt: at(6 * H + 1), resetsAt: now }),
        sample({ credentialKind: "seat", credentialKey: "TestAgent:seat", observedAt: at(H), resetsAt: now }),
      ]);
      const result = await getAgentPlanLimitsForCaller(params);
      expect(mockPrisma.agent.findMany).toHaveBeenCalledWith({
        where: { companyUuid, ownerUuid: "owner", uuid: undefined },
        select: { uuid: true, name: true }, orderBy: { name: "asc" },
      });
      expect(result).toMatchObject({ generatedAt: now.toISOString(), agents: [
        { uuid: "agent-b", name: "TestAgent", readings: [
          { stale: false, staleReason: null, usedPercent: 18 },
          { stale: true, staleReason: "older_than_6h" },
          { account: "acct-f7710d4e", stale: true, staleReason: "reset_since_reading" },
        ] },
        { uuid: "c", name: "C", readings: [], effectiveState: "ok", windows: [
          { window: "five_hour", usedPercent: null, stale: true, staleReason: "no_reading", state: "ok" },
          { window: "seven_day", usedPercent: null, stale: true, staleReason: "no_reading", state: "ok" },
        ] },
      ] });
      expect(JSON.stringify(result)).not.toMatch(/credentialKey|TestAgent:|token|cost/i);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const globalLimit = {
    agentUuid: null, fiveHourSlowPercent: 50, fiveHourStopPercent: 60,
    weeklySlowPercent: 75, weeklyStopPercent: 95,
  };

  it("resolves scoped overrides and company limits and selects the worst fresh state", async () => {
    mockPrisma.agent.findMany.mockResolvedValueOnce([{ uuid: "agent-b", name: "TestAgent" }, { uuid: "c", name: "C" }]);
    mockPrisma.agentSessionLimit.findMany.mockResolvedValueOnce([
      globalLimit, { ...globalLimit, agentUuid: "agent-b", fiveHourSlowPercent: 40, weeklyStopPercent: 80 },
    ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      sample({ usedPercent: 40 }), sample({ window: "seven_day", usedPercent: 80 }),
      sample({ agentUuid: "c", usedPercent: 50 }),
      sample({ agentUuid: "c", window: "seven_day", usedPercent: 99, observedAt: at(7 * H) }),
    ]);
    expect(await getAgentPlanLimitsForCaller(params)).toMatchObject({ agents: [
      { effectiveState: "stop", windows: [
        { usedPercent: 40, slow: 40, stop: 60, state: "slow", source: "agent" },
        { usedPercent: 80, slow: 75, stop: 80, state: "stop", source: "agent" },
      ] },
      { effectiveState: "slow", windows: [
        { slow: 50, stop: 60, state: "slow", source: "global" },
        { slow: 75, stop: 95, state: "ok", stale: true, source: "global" },
      ] },
    ] });
    expect(mockPrisma.agentSessionLimit.findMany).toHaveBeenCalledWith({
      where: { companyUuid, OR: [{ agentUuid: { in: ["agent-b", "c"] } }, { agentUuid: null }] },
    });
  });

  it.each([[0, 90], [70, 101], [70.5, 90], [80, 80], [90, 80]])(
    "rejects invalid stored thresholds %s/%s", async (fiveHourSlowPercent, fiveHourStopPercent) => {
      mockPrisma.agent.findMany.mockResolvedValueOnce([{ uuid: "agent-b", name: "TestAgent" }]);
      mockPrisma.$queryRaw.mockResolvedValueOnce([]);
      mockPrisma.agentSessionLimit.findMany.mockResolvedValueOnce([{ ...globalLimit, fiveHourSlowPercent, fiveHourStopPercent }]);
      await expect(getAgentPlanLimitsForCaller(params)).rejects.toThrow(/fiveHour|Slow must be below stop/);
    },
  );

  it("agrees with the dashboard limit state on reading, time and staleness per window", async () => {
    const samples = [sample({ observedAt: at(H) }), sample({ window: "seven_day", observedAt: at(7 * H) })];
    mockPrisma.agent.findMany.mockResolvedValueOnce([{ uuid: "agent-b", name: "TestAgent" }]);
    mockPrisma.$queryRaw.mockResolvedValueOnce(samples);
    const result = await getAgentPlanLimitsForCaller(params);
    if ("notFound" in result) throw new Error("expected readings");
    const { agents } = result;

    const entries = buildPlanLimits({ agentName: "TestAgent", samples, clientTypes: undefined, now });
    const limits = agentLimitState(entries, {
      fiveHourSlowPercent: 70, fiveHourStopPercent: 90, weeklySlowPercent: 70, weeklyStopPercent: 90, source: "builtin",
    }, now);

    const windows = limits.windows.map(({ resetsAt: _r, ...window }) => window);
    expect(agents[0]).toMatchObject({ effectiveState: limits.effectiveState, windows });
    for (const window of agents[0].windows) {
      expect(Object.keys(window).sort()).toEqual([
        "observedAt", "slow", "source", "stale", "staleReason", "state", "stop", "usedPercent", "window",
      ]);
    }
    expect(agents[0].windows[0]).toMatchObject({ slow: 70, stop: 90, source: "default", state: "ok" });
    expect(limits.windows.map(({ window, usedPercent, observedAt, staleReason }) => ({ window, usedPercent, observedAt, staleReason })))
      .toEqual(agents[0].readings.map(({ window, usedPercent, observedAt, staleReason }) => ({ window, usedPercent, observedAt, staleReason })));
  });
});
