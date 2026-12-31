import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  agent: { findMany: vi.fn() },
  daemonConnection: { findMany: vi.fn(), groupBy: vi.fn() },
  daemonExecution: { groupBy: vi.fn() },
  swarmAttempt: { groupBy: vi.fn() },
  agentSession: { findMany: vi.fn(), groupBy: vi.fn() },
  agentSessionInterval: { findMany: vi.fn() },
  daemonSessionTurn: { findMany: vi.fn() },
  proposal: { findMany: vi.fn() },
  idea: { findMany: vi.fn() },
  agentSessionLimit: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
const mockAccessibleProjectUuids = vi.hoisted(() => vi.fn());
vi.mock("@/services/project-access.service", () => ({ accessibleProjectUuids: mockAccessibleProjectUuids }));
const mockTokenUsage = vi.hoisted(() => vi.fn());
vi.mock("@/services/agent-token-usage.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/agent-token-usage.service")>()),
  getAgentTokenUsage: mockTokenUsage,
}));
const mockLatestSamples = vi.hoisted(() => vi.fn());
const mockClientTypes = vi.hoisted(() => vi.fn());
vi.mock("@/services/plan-limit.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/plan-limit.service")>()),
  latestPlanLimitSamples: mockLatestSamples,
  recentClientTypes: mockClientTypes,
}));

const mockGetAuthContext = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getAuthContext: mockGetAuthContext,
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/agents/dashboard/route";
import { getAgentDashboard, getSessionIntervalHistoryStart } from "@/services/agent-dashboard.service";
import { enrichAgentLiveness, searchMentionables, type Mentionable } from "@/services/mention.service";
import type { UserAuthContext } from "@/types/auth";
import { emptyAgentTokens } from "@/services/agent-token-usage.service";

const companyUuid = "company-1";
const auth = { type: "user", companyUuid, actorUuid: "user-1" } as UserAuthContext;
const H = 60 * 60 * 1000;
const M = 60 * 1000;
const now = new Date("2026-12-03T12:00:00.000Z");
const at = (msBeforeNow: number) => new Date(now.getTime() - msBeforeNow);

type Agent = { uuid: string; name: string; owner: { uuid: string; name: string | null } | null };

function totalPrismaCalls(): number {
  let n = mockPrisma.$queryRaw.mock.calls.length;
  for (const [key, model] of Object.entries(mockPrisma)) {
    if (key.startsWith("$")) continue;
    for (const fn of Object.values(model as Record<string, ReturnType<typeof vi.fn>>)) {
      n += fn.mock.calls.length;
    }
  }
  return n;
}

function seedTwoAgents() {
  const agents: Agent[] = [
    { uuid: "agent-a", name: "Alpha", owner: { uuid: "user-1", name: "admin" } },
    { uuid: "agent-b", name: "Bob", owner: null },
  ];
  mockPrisma.agent.findMany.mockResolvedValue(agents);
  mockPrisma.daemonConnection.findMany.mockResolvedValue([
    { agentUuid: "agent-a", status: "online", lastSeenAt: at(10_000) },
    { agentUuid: "agent-b", status: "online", lastSeenAt: at(10 * M) },
  ]);
  mockPrisma.daemonExecution.groupBy.mockResolvedValue([{ agentUuid: "agent-a", _count: { _all: 2 } }]);
  mockPrisma.swarmAttempt.groupBy.mockResolvedValue([]);
  mockPrisma.agentSession.findMany.mockResolvedValue([
    {
      uuid: "session-a1",
      agentUuid: "agent-a",
      lastActiveAt: at(5 * M),
      taskCheckins: [
        { task: { uuid: "task-1", title: "Build it", projectUuid: "project-1", proposalUuid: "proposal-1" } },
        { task: { uuid: "task-2", title: "Quick fix", projectUuid: "project-1", proposalUuid: null } },
      ],
    },
    { uuid: "session-a2", agentUuid: "agent-a", lastActiveAt: at(2 * H), taskCheckins: [] },
  ]);
  mockPrisma.proposal.findMany.mockResolvedValue([
    { uuid: "proposal-1", inputType: "idea", inputUuids: ["idea-1"] },
  ]);
  mockPrisma.idea.findMany.mockResolvedValue([{ uuid: "idea-1", title: "The idea", projectUuid: "project-1" }]);
  mockAccessibleProjectUuids.mockResolvedValue(["project-1"]);
  mockPrisma.daemonConnection.groupBy.mockResolvedValue([
    { agentUuid: "agent-a", _max: { lastSeenAt: at(10_000) } },
    { agentUuid: "agent-b", _max: { lastSeenAt: at(10 * M) } },
  ]);
  mockPrisma.agentSession.groupBy.mockResolvedValue([
    { agentUuid: "agent-a", _max: { lastActiveAt: at(5 * M) } },
    { agentUuid: "agent-b", _max: { lastActiveAt: at(3 * M) } },
  ]);
  mockPrisma.agentSessionInterval.findMany.mockResolvedValue([
    { agentUuid: "agent-a", startedAt: at(3 * H), endedAt: at(1 * H), session: { lastActiveAt: at(5 * M) } },
    { agentUuid: "agent-a", startedAt: at(30 * M), endedAt: null, session: { lastActiveAt: at(5 * M) } },
    { agentUuid: "agent-b", startedAt: at(12 * H), endedAt: null, session: { lastActiveAt: at(10 * H) } },
  ]);
  mockPrisma.daemonSessionTurn.findMany.mockResolvedValue([
    { startedAt: at(20 * M), endedAt: null, status: "running", session: { agentUuid: "agent-a" } },
    { startedAt: at(26 * H), endedAt: at(23 * H), status: "ended", session: { agentUuid: "agent-a" } },
    { startedAt: null, endedAt: null, status: "pending", session: { agentUuid: "agent-b" } },
  ]);
  mockPrisma.$queryRaw.mockResolvedValue([{ finished_at: at(48 * H) }]);
}

function seedAgents(count: number) {
  const agents: Agent[] = Array.from({ length: count }, (_, i) => ({
    uuid: `agent-${i}`,
    name: `Agent ${i}`,
    owner: { uuid: "user-1", name: "admin" },
  }));
  mockPrisma.agent.findMany.mockResolvedValue(agents);
  mockPrisma.daemonConnection.findMany.mockResolvedValue(
    agents.map((a) => ({ agentUuid: a.uuid, status: "online", lastSeenAt: at(1000) }))
  );
  mockPrisma.swarmAttempt.groupBy.mockResolvedValue([]);
  mockPrisma.daemonExecution.groupBy.mockResolvedValue(
    agents.map((a) => ({ agentUuid: a.uuid, _count: { _all: 1 } }))
  );
  mockPrisma.agentSession.findMany.mockResolvedValue(
    agents.map((a, i) => ({
      uuid: `session-${i}`,
      agentUuid: a.uuid,
      lastActiveAt: at(M),
      taskCheckins: [
        { task: { uuid: `task-${i}`, title: "T", projectUuid: "project-1", proposalUuid: `proposal-${i}` } },
      ],
    }))
  );
  mockPrisma.proposal.findMany.mockResolvedValue(
    agents.map((_, i) => ({ uuid: `proposal-${i}`, inputType: "idea", inputUuids: [`idea-${i}`] }))
  );
  mockPrisma.idea.findMany.mockResolvedValue(
    agents.map((_, i) => ({ uuid: `idea-${i}`, title: "I", projectUuid: "project-1" }))
  );
  mockAccessibleProjectUuids.mockResolvedValue(["project-1"]);
  mockPrisma.daemonConnection.groupBy.mockResolvedValue(
    agents.map((a) => ({ agentUuid: a.uuid, _max: { lastSeenAt: at(1000) } }))
  );
  mockPrisma.agentSession.groupBy.mockResolvedValue(
    agents.map((a) => ({ agentUuid: a.uuid, _max: { lastActiveAt: at(M) } }))
  );
  mockPrisma.agentSessionInterval.findMany.mockResolvedValue(
    agents.map((a) => ({ agentUuid: a.uuid, startedAt: at(H), endedAt: null, session: { lastActiveAt: at(M) } }))
  );
  mockPrisma.daemonSessionTurn.findMany.mockResolvedValue(
    agents.map((a) => ({ startedAt: at(H), endedAt: at(M), status: "ended", session: { agentUuid: a.uuid } }))
  );
  mockPrisma.$queryRaw.mockResolvedValue([{ finished_at: at(30 * 24 * H) }]);
}

// enrichAgentLiveness reads the wall clock, so pin it to the fixtures' `now`.
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  seedV2Defaults();
});

function seedV2Defaults() {
  mockTokenUsage.mockResolvedValue(new Map());
  mockLatestSamples.mockResolvedValue([]);
  mockClientTypes.mockResolvedValue(new Map());
  mockPrisma.agentSessionLimit.findMany.mockResolvedValue([]);
}
afterEach(() => {
  vi.useRealTimers();
});

const noReadingLimits = {
  effectiveState: "ok",
  windows: ["five_hour", "seven_day"].map((window) => ({
    window, usedPercent: null, resetsAt: null, slow: 70, stop: 90, state: "ok", source: "default",
    observedAt: null, stale: true, staleReason: "no_reading",
  })),
};

describe("getAgentDashboard", () => {
  it("asks only for the caller's own agents, also with an agent filter", async () => {
    seedTwoAgents();
    mockPrisma.agent.findMany.mockResolvedValueOnce([{ uuid: "agent-a", name: "Alpha", owner: null }]);

    const { agents } = await getAgentDashboard(auth, now, "agent-a");

    expect(agents.map(agent => agent.uuid)).toEqual(["agent-a"]);
    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyUuid: auth.companyUuid, ownerUuid: auth.actorUuid, uuid: "agent-a" },
    }));
    expect(mockPrisma.agentSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyUuid: auth.companyUuid, agentUuid: { in: ["agent-a"] } }),
    }));
  });

  it("returns only custom names and types", async () => {
    seedTwoAgents();
    const skill = { type: "skill", name: "triage", source: "support" };
    const capabilitySnapshot = {
      reportedAt: now, claudeCodeVersion: "2.1.332",
      items: [skill, skill, { type: "tool", name: "Bash", source: "builtin" }],
    };
    mockPrisma.agent.findMany.mockResolvedValueOnce([
      { uuid: "agent-a", name: "Alpha", capabilitySnapshot },
      { uuid: "agent-b", name: "Bob", capabilitySnapshot: null },
    ]);
    const { agents } = await getAgentDashboard(auth, now);
    expect(agents[0].capabilities).toEqual([{ type: "skill", name: "triage" }]);
    expect(agents[1].capabilities).toBeNull();
  });

  it("isolates an invalid stored snapshot without hiding other agents", async () => {
    seedTwoAgents();
    const metadata = { reportedAt: now, claudeCodeVersion: "2.1.332" };
    const skill = { type: "skill", name: "triage", source: "support" };
    mockPrisma.agent.findMany.mockResolvedValueOnce([
      { uuid: "agent-a", name: "Alpha", capabilitySnapshot: { ...metadata, items: [skill, null] } },
      { uuid: "agent-b", name: "Bob", capabilitySnapshot: { ...metadata, items: [skill] } },
    ]);
    const { agents } = await getAgentDashboard(auth, now);
    expect(agents.map(agent => agent.capabilities)).toEqual(["unavailable", [{ type: "skill", name: "triage" }]]);
  });

  it("returns the exact contract for multiple agents", async () => {
    seedTwoAgents();

    const result = await getAgentDashboard(auth, now);

    expect(result).toEqual({
      generatedAt: now.toISOString(),
      agents: [
        {
          uuid: "agent-a",
          name: "Alpha",
          capabilities: null,
          owner: { uuid: "user-1", name: "admin" },
          online: true,
          activeSessions: [
            {
              sessionUuid: "session-a1",
              instance: null,
              lastActiveAt: at(5 * M).toISOString(),
              stale: false,
              checkins: [
                { taskUuid: "task-1", taskTitle: "Build it", ideaUuid: "idea-1", ideaTitle: "The idea", projectUuid: "project-1" },
                { taskUuid: "task-2", taskTitle: "Quick fix", ideaUuid: null, ideaTitle: null, projectUuid: "project-1" },
              ],
            },
            {
              sessionUuid: "session-a2",
              instance: null,
              lastActiveAt: at(2 * H).toISOString(),
              stale: true,
              checkins: [],
            },
          ],
          lastHeartbeatAt: at(10_000).toISOString(),
          // 24h: [3h,1h) + [30m,now) + [26h,23h)∩24h = 2h + 30m + 1h = 3.5h
          // 7d:  2h + 30m + 3h = 5.5h
          busyPct: { "24h": 14.6, "7d": 3.3 },
          historyComplete: { "24h": true, "7d": false },
          tokens: emptyAgentTokens(),
          planLimits: [],
          limits: noReadingLimits,
        },
        {
          uuid: "agent-b",
          name: "Bob",
          capabilities: null,
          owner: null,
          online: false,
          activeSessions: [],
          lastHeartbeatAt: at(3 * M).toISOString(),
          // open interval [12h, 10h+1h stale cutoff) = 3h
          busyPct: { "24h": 12.5, "7d": 1.8 },
          historyComplete: { "24h": true, "7d": false },
          tokens: emptyAgentTokens(),
          planLimits: [],
          limits: noReadingLimits,
        },
      ],
    });
  });

  it("resolves a Quick Task's idea through its direct Task.ideaUuid link", async () => {
    seedTwoAgents();
    mockPrisma.agentSession.findMany.mockResolvedValue([
      {
        uuid: "session-a1",
        agentUuid: "agent-a",
        lastActiveAt: at(5 * M),
        taskCheckins: [
          { task: { uuid: "task-q", title: "Quick", projectUuid: "project-1", proposalUuid: null, ideaUuid: "idea-q" } },
        ],
      },
    ]);
    mockPrisma.idea.findMany.mockResolvedValue([{ uuid: "idea-q", title: "Quick idea", projectUuid: "project-1" }]);

    const result = await getAgentDashboard(auth, now);

    expect(result.agents[0].activeSessions[0].checkins).toEqual([
      { taskUuid: "task-q", taskTitle: "Quick", ideaUuid: "idea-q", ideaTitle: "Quick idea", projectUuid: "project-1" },
    ]);
    expect(mockPrisma.proposal.findMany).not.toHaveBeenCalled();
  });

  it("stops counting a running CLI turn as busy once its lease has expired", async () => {
    seedTwoAgents();
    mockPrisma.agentSessionInterval.findMany.mockResolvedValue([]);
    mockPrisma.daemonSessionTurn.findMany.mockResolvedValue([
      {
        startedAt: at(12 * H),
        endedAt: null,
        status: "running",
        trigger: "cli_session",
        session: { agentUuid: "agent-b", cliLeaseExpiresAt: at(9 * H) },
      },
    ]);

    const result = await getAgentDashboard(auth, now);

    // [12h, 9h lease expiry) = 3h of 24h
    expect(result.agents[1].busyPct["24h"]).toBe(12.5);
    expect(mockPrisma.daemonSessionTurn.findMany.mock.calls[0][0].select).toMatchObject({
      trigger: true,
      session: { select: { cliLeaseExpiresAt: true } },
    });
  });

  it("scopes every query to the company", async () => {
    seedTwoAgents();
    await getAgentDashboard(auth, now);

    for (const fn of [
      mockPrisma.agent.findMany,
      mockPrisma.agentSession.findMany,
      mockPrisma.agentSession.groupBy,
      mockPrisma.daemonConnection.groupBy,
      mockPrisma.agentSessionInterval.findMany,
      mockPrisma.proposal.findMany,
      mockPrisma.idea.findMany,
    ]) {
      expect(fn.mock.calls[0][0].where.companyUuid).toBe(companyUuid);
    }
    expect(mockPrisma.daemonSessionTurn.findMany.mock.calls[0][0].where.session.companyUuid).toBe(companyUuid);
  });

  it("issues the same number of queries for 1 agent and for 50 agents", async () => {
    seedAgents(1);
    await getAgentDashboard(auth, now);
    const one = totalPrismaCalls();

    vi.resetAllMocks();
    seedV2Defaults();
    seedAgents(50);
    const result = await getAgentDashboard(auth, now);
    const fifty = totalPrismaCalls();

    expect(result.agents).toHaveLength(50);
    expect(one).toBe(fifty);
    expect(one).toBe(13);
  });

  it("returns an empty list without further queries when the company has no agents", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);
    expect(await getAgentDashboard(auth, now)).toEqual({ generatedAt: now.toISOString(), agents: [] });
    expect(totalPrismaCalls()).toBe(1);
  });

  it("reports null heartbeat and zero busy time for an agent with no activity", async () => {
    seedAgents(1);
    mockPrisma.daemonConnection.findMany.mockResolvedValue([]);
    mockPrisma.daemonExecution.groupBy.mockResolvedValue([]);
    mockPrisma.swarmAttempt.groupBy.mockResolvedValue([]);
    mockPrisma.agentSession.findMany.mockResolvedValue([]);
    mockPrisma.daemonConnection.groupBy.mockResolvedValue([]);
    mockPrisma.agentSession.groupBy.mockResolvedValue([]);
    mockPrisma.agentSessionInterval.findMany.mockResolvedValue([]);
    mockPrisma.daemonSessionTurn.findMany.mockResolvedValue([]);
    mockPrisma.$queryRaw.mockResolvedValue([]);

    const [agent] = (await getAgentDashboard(auth, now)).agents;
    expect(agent).toMatchObject({
      online: false,
      activeSessions: [],
      lastHeartbeatAt: null,
      busyPct: { "24h": 0, "7d": 0 },
      historyComplete: { "24h": false, "7d": false },
    });
    expect(mockPrisma.proposal.findMany).not.toHaveBeenCalled();
  });
});

describe("project visibility", () => {
  it("redacts task and idea titles from projects the caller cannot see", async () => {
    seedTwoAgents();
    mockPrisma.agentSession.findMany.mockResolvedValue([
      {
        uuid: "session-a1",
        agentUuid: "agent-a",
        lastActiveAt: at(5 * M),
        taskCheckins: [
          { task: { uuid: "task-1", title: "Visible task", projectUuid: "project-1", proposalUuid: "proposal-1" } },
          { task: { uuid: "task-2", title: "Private task", projectUuid: "project-private", proposalUuid: null } },
        ],
      },
    ]);
    mockPrisma.idea.findMany.mockResolvedValue([{ uuid: "idea-1", title: "Private idea", projectUuid: "project-private" }]);

    const [agent] = (await getAgentDashboard(auth, now)).agents;
    expect(mockAccessibleProjectUuids).toHaveBeenCalledWith(auth);
    expect(agent.activeSessions[0].checkins).toEqual([
      { taskUuid: "task-1", taskTitle: "Visible task", ideaUuid: null, ideaTitle: null, projectUuid: "project-1" },
      { taskUuid: "task-2", taskTitle: null, ideaUuid: null, ideaTitle: null, projectUuid: "project-private" },
    ]);
  });

  it("includes the idea's project for a visible cross-project check-in", async () => {
    seedTwoAgents();
    mockPrisma.idea.findMany.mockResolvedValue([{ uuid: "idea-1", title: "The idea", projectUuid: "idea-project" }]);
    mockAccessibleProjectUuids.mockResolvedValue(["project-1", "idea-project"]);

    const [agent] = (await getAgentDashboard(auth, now)).agents;
    expect(agent.activeSessions[0].checkins[0]).toMatchObject({
      ideaUuid: "idea-1",
      ideaProjectUuid: "idea-project",
      projectUuid: "project-1",
    });
  });

  it("skips the access lookup when no session has a check-in", async () => {
    seedAgents(1);
    mockPrisma.agentSession.findMany.mockResolvedValue([
      { uuid: "session-0", agentUuid: "agent-0", lastActiveAt: at(M), taskCheckins: [] },
    ]);
    await getAgentDashboard(auth, now);
    expect(mockAccessibleProjectUuids).not.toHaveBeenCalled();
  });
});

describe("history bounds", () => {
  it("fetches open intervals only when their stale cutoff can reach the 7d window", async () => {
    seedAgents(1);
    await getAgentDashboard(auth, now);
    const { where } = mockPrisma.agentSessionInterval.findMany.mock.calls[0][0];
    expect(where.OR).toEqual([
      { endedAt: null, session: { lastActiveAt: { gt: new Date(now.getTime() - 7 * 24 * H - H) } } },
      { endedAt: { gt: new Date(now.getTime() - 7 * 24 * H) } },
    ]);
  });
});

describe("presence parity with the @mention picker", () => {
  it("dashboard online equals enrichAgentLiveness and searchMentionables for the same fixtures", async () => {
    seedTwoAgents();
    const dashboard = await getAgentDashboard(auth, now);

    const direct: Mentionable[] = [
      { type: "agent", uuid: "agent-a", name: "Alpha" },
      { type: "agent", uuid: "agent-b", name: "Bob" },
    ];
    await enrichAgentLiveness(companyUuid, direct);

    mockPrisma.agent.findMany.mockResolvedValue([
      { uuid: "agent-a", name: "Alpha", roles: [] },
      { uuid: "agent-b", name: "Bob", roles: [] },
    ]);
    const picker = await searchMentionables({
      companyUuid,
      query: "",
      actorType: "user",
      actorUuid: "user-1",
    });

    const onlineOf = (list: Array<{ uuid: string; online?: boolean }>) =>
      Object.fromEntries(list.map((m) => [m.uuid, m.online]));
    expect(onlineOf(dashboard.agents)).toEqual({ "agent-a": true, "agent-b": false });
    expect(onlineOf(dashboard.agents)).toEqual(onlineOf(direct));
    expect(onlineOf(dashboard.agents)).toEqual(onlineOf(picker));
  });
});

describe("getAgentDashboard v2: tokens and plan limits", () => {
  const tokens = {
    h24: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0, estUsd: 0.00014 },
    d7: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0, estUsd: 0.00014 },
    byModel: [],
    coverage: ["daemon" as const],
  };

  it("attaches each agent's tokens and plan limits", async () => {
    seedTwoAgents();
    mockTokenUsage.mockResolvedValue(new Map([["agent-a", tokens]]));
    mockClientTypes.mockResolvedValue(new Map([["agent-a", new Set(["claude_code"])], ["agent-b", new Set(["claude_code"])]]));
    mockLatestSamples.mockResolvedValue([
      {
        agentUuid: "agent-a", credentialKey: "Alpha:daemon", credentialKind: "daemon", source: "claude_code",
        window: "five_hour", usedPercent: 18, resetsAt: new Date("2026-12-03T15:00:00Z"), status: "allowed", observedAt: at(10 * M),
      },
    ]);

    const result = await getAgentDashboard(auth, now);

    expect(mockTokenUsage).toHaveBeenCalledWith(companyUuid, ["agent-a", "agent-b"], now);
    expect(mockLatestSamples).toHaveBeenCalledWith(companyUuid, ["agent-a", "agent-b"], now);
    expect(result.agents[0].tokens).toEqual(tokens);
    expect(result.agents[1].tokens).toEqual(emptyAgentTokens());
    expect(result.agents[0].planLimits.map((p) => [p.window, p.status])).toEqual([
      ["five_hour", "allowed"],
      ["seven_day", "no_data"],
    ]);
    expect(result.agents[1].planLimits.map((p) => p.status)).toEqual(["no_data", "no_data"]);
  });

  describe("limits", () => {
    const sample = (agentUuid: string, over: Record<string, unknown>) => ({
      agentUuid, credentialKey: "k", credentialKind: "daemon", source: "claude_code", window: "five_hour",
      usedPercent: 10, resetsAt: new Date("2026-12-03T15:00:00Z"), status: "allowed", observedAt: at(10 * M), ...over,
    });

    it("resolves per-agent override, else global default, else 70/90, and reports state per window", async () => {
      seedTwoAgents();
      mockPrisma.agentSessionLimit.findMany.mockResolvedValue([
        { agentUuid: null, unit: "percent", fiveHourSlowPercent: 50, fiveHourStopPercent: 80, weeklySlowPercent: 60, weeklyStopPercent: 95 },
        { agentUuid: "agent-a", unit: "percent", fiveHourSlowPercent: 20, fiveHourStopPercent: 30, weeklySlowPercent: 40, weeklyStopPercent: 50 },
      ]);
      mockLatestSamples.mockResolvedValue([
        sample("agent-a", { window: "five_hour", usedPercent: 20 }),
        sample("agent-a", { window: "seven_day", usedPercent: 39 }),
        sample("agent-b", { window: "five_hour", usedPercent: 79 }),
      ]);

      const { agents } = await getAgentDashboard(auth, now);

      expect(mockPrisma.agentSessionLimit.findMany).toHaveBeenCalledWith({
        where: { companyUuid, OR: [{ agentUuid: { in: ["agent-a", "agent-b"] } }, { agentUuid: null }] },
      });
      const observedAt = at(10 * M).toISOString();
      const resetsAt = "2026-12-03T15:00:00.000Z";
      expect(agents[0].limits).toEqual({
        effectiveState: "slow",
        windows: [
          { window: "five_hour", usedPercent: 20, resetsAt, slow: 20, stop: 30, state: "slow", source: "agent", observedAt, stale: false, staleReason: null },
          { window: "seven_day", usedPercent: 39, resetsAt, slow: 40, stop: 50, state: "ok", source: "agent", observedAt, stale: false, staleReason: null },
        ],
      });
      expect(agents[1].limits.windows.map((w) => [w.window, w.slow, w.stop, w.source, w.state])).toEqual([
        ["five_hour", 50, 80, "global", "slow"],
        ["seven_day", 60, 95, "global", "ok"],
      ]);
      expect(agents[1].limits.windows[1]).toMatchObject({ usedPercent: null, stale: true, staleReason: "no_reading", observedAt: null });
    });

    it("gives an agent with no reading and no stored limit state ok, stale, 70/90 default", async () => {
      seedTwoAgents();
      mockPrisma.agentSessionLimit.findMany.mockResolvedValue([]);

      const { agents } = await getAgentDashboard(auth, now);

      for (const a of agents) {
        expect(a.limits.effectiveState).toBe("ok");
        expect(a.limits.windows).toEqual(["five_hour", "seven_day"].map((window) => ({
          window, usedPercent: null, resetsAt: null, slow: 70, stop: 90, state: "ok", source: "default",
          observedAt: null, stale: true, staleReason: "no_reading",
        })));
      }
    });

    it("treats a stale reading as ok even above the stop threshold", async () => {
      seedTwoAgents();
      mockPrisma.agentSessionLimit.findMany.mockResolvedValue([]);
      mockLatestSamples.mockResolvedValue([sample("agent-a", { usedPercent: 99, observedAt: at(7 * H) })]);

      const { agents } = await getAgentDashboard(auth, now);

      expect(agents[0].limits.windows[0]).toMatchObject({ usedPercent: 99, state: "ok", stale: true, staleReason: "older_than_6h" });
      expect(agents[0].limits.effectiveState).toBe("ok");
    });
  });
});

describe("GET /api/agents/dashboard with the real service", () => {
  const ADMIN = "2edc1c42-0ec8-4952-9cca-ff5db4010a41";
  const sample = {
    agentUuid: "agent-a", credentialKey: "Alpha:daemon", credentialKind: "daemon", source: "claude_code",
    window: "five_hour", usedPercent: 75, resetsAt: new Date("2026-12-03T15:00:00Z"), status: "allowed", observedAt: at(10 * M),
  };

  async function getList() {
    const response = await GET(
      new NextRequest("http://localhost:3000/api/agents/dashboard"),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  beforeEach(() => {
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", ADMIN);
    mockGetAuthContext.mockResolvedValue({ ...auth, actorUuid: ADMIN });
    seedTwoAgents();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns exactly the fields the list shows", async () => {
    const list = await getList();

    expect(Object.keys(list).sort()).toEqual(["agents", "generatedAt"]);
    expect(list.agents).toHaveLength(2);
    for (const agent of list.agents) {
      expect(Object.keys(agent).sort()).toEqual([
        "busyPct", "capabilities", "historyComplete", "lastHeartbeatAt", "limits", "name", "online", "owner", "uuid",
      ]);
    }
  });

  it("gives the shown fields the same values as the full dashboard", async () => {
    mockLatestSamples.mockResolvedValue([sample]);
    mockClientTypes.mockResolvedValue(new Map([["agent-a", new Set(["claude_code"])], ["agent-b", new Set(["codex"])]]));

    const list = await getList();
    const full = await getAgentDashboard(auth, now);

    expect(list.agents[0].limits.windows[0]).toMatchObject({ usedPercent: 75, state: "slow" });
    expect(list).toEqual({
      generatedAt: full.generatedAt,
      agents: full.agents.map(({ activeSessions: _s, tokens: _t, planLimits: _p, ...shown }) => shown),
    });
  });

  it("skips the token usage, login type, active session, check-in and idea queries", async () => {
    await getList();

    expect(mockTokenUsage).not.toHaveBeenCalled();
    expect(mockClientTypes).not.toHaveBeenCalled();
    expect(mockPrisma.agentSession.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.proposal.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.idea.findMany).not.toHaveBeenCalled();
    expect(mockAccessibleProjectUuids).not.toHaveBeenCalled();
    expect(totalPrismaCalls()).toBe(10);
  });

  it("returns an empty list after one query when the company has no agents", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    expect(await getList()).toEqual({ generatedAt: now.toISOString(), agents: [] });
    expect(totalPrismaCalls()).toBe(1);
  });
});

describe("getSessionIntervalHistoryStart", () => {
  it("returns the migration finish time", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ finished_at: at(H) }]);
    expect(await getSessionIntervalHistoryStart()).toEqual(at(H));
  });

  it("returns null when the migration row is missing", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    expect(await getSessionIntervalHistoryStart()).toBeNull();
  });

  it("returns null when the schema was pushed without a migrations table", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error('relation "_prisma_migrations" does not exist'));
    expect(await getSessionIntervalHistoryStart()).toBeNull();
  });

  it("rethrows unrelated database errors", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection refused"));
    await expect(getSessionIntervalHistoryStart()).rejects.toThrow("connection refused");
  });
});
