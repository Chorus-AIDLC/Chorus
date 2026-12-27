import { describe, it, expect, vi, beforeEach } from "vitest";

// ===== Prisma mock =====
// Swarm executor revocation (add-swarm-cross-agent-delegation §6): recorded, never touches the db.
const swarmRevocation = vi.hoisted(() => ({ revokeForExecutor: vi.fn(), afterCommit: vi.fn() }));
vi.mock("@/services/swarm-revocation.service", () => ({
  revokeForExecutor: async (...args: unknown[]) => {
    swarmRevocation.revokeForExecutor(...args);
    return { workerUuids: [], afterCommit: async () => { swarmRevocation.afterCommit(); } };
  },
}));

const mockPrisma = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  agentPlanLimitSample: { deleteMany: vi.fn() },
  agent: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  apiKey: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
  },
  user: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

// ===== Assignment release mock =====
const mockPublish = vi.hoisted(() => vi.fn());
const mockReleaseAgentAssignments = vi.hoisted(() => vi.fn());
vi.mock("@/services/agent-assignment-release.service", () => ({
  releaseAgentAssignments: (...args: unknown[]) => mockReleaseAgentAssignments(...args),
}));

// ===== API Key mock =====
const mockGenerateApiKey = vi.fn();
vi.mock("@/lib/api-key", () => ({
  generateApiKey: () => mockGenerateApiKey(),
}));

import {
  listAgents,
  getAgent,
  getAgentByUuid,
  createAgent,
  updateAgent,
  deleteAgent,
  syncApiKeyNames,
  listApiKeys,
  createApiKey,
  getApiKey,
  revokeApiKey,
  getAgentsByOwner,
  getAgentsByRole,
  getAssignableAgents,
  getCompanyUsers,
} from "@/services/agent.service";

// ===== Helpers =====
const now = new Date("2026-03-13T00:00:00Z");
const companyUuid = "company-0000-0000-0000-000000000001";
const agentUuid = "agent-0000-0000-0000-000000000001";
const ownerUuid = "user-0000-0000-0000-000000000001";
const apiKeyUuid = "apikey-0000-0000-0000-000000000001";

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    uuid: agentUuid,
    name: "Test Agent",
    roles: ["developer_agent"],
    persona: null,
    systemPrompt: null,
    companyUuid,
    ownerUuid,
    lastActiveAt: null,
    createdAt: now,
    ...overrides,
  };
}

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    uuid: apiKeyUuid,
    agentUuid,
    companyUuid,
    keyHash: "hash123",
    keyPrefix: "cho_abc",
    name: "Test Key",
    lastUsed: null,
    expiresAt: null,
    revokedAt: null,
    createdAt: now,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGenerateApiKey.mockReturnValue({
    key: "cho_test_key_12345",
    hash: "hashed_value",
    prefix: "cho_test",
  });
});

// ===== listAgents =====
describe("listAgents", () => {
  it("should return paginated agents with counts", async () => {
    const agent = makeAgent({ _count: { apiKeys: 2 } });
    mockPrisma.agent.findMany.mockResolvedValue([agent]);
    mockPrisma.agent.count.mockResolvedValue(1);

    const result = await listAgents({ companyUuid, skip: 0, take: 20 });

    expect(result.agents).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.agents[0].uuid).toBe(agentUuid);
    expect(result.agents[0]._count.apiKeys).toBe(2);
  });

  it("should order by createdAt desc", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);
    mockPrisma.agent.count.mockResolvedValue(0);

    await listAgents({ companyUuid, skip: 0, take: 20 });

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: "desc" },
      })
    );
  });

  it("should pass skip and take to prisma", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);
    mockPrisma.agent.count.mockResolvedValue(0);

    await listAgents({ companyUuid, skip: 10, take: 5 });

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 10, take: 5 })
    );
  });
});

// ===== getAgent =====
describe("getAgent", () => {
  it("should return agent with active API keys", async () => {
    const agent = makeAgent({
      apiKeys: [
        makeApiKey({ uuid: "key-1", revokedAt: null }),
        makeApiKey({ uuid: "key-2", revokedAt: null }),
      ],
    });
    mockPrisma.agent.findFirst.mockResolvedValue(agent);

    const result = await getAgent(companyUuid, agentUuid);

    expect(result).not.toBeNull();
    expect(result!.uuid).toBe(agentUuid);
    expect(result!.apiKeys).toHaveLength(2);
  });

  it("should return null when agent not found", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null);

    const result = await getAgent(companyUuid, "nonexistent");
    expect(result).toBeNull();
  });

  it("should filter out revoked API keys", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(makeAgent());

    await getAgent(companyUuid, agentUuid);

    expect(mockPrisma.agent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          apiKeys: expect.objectContaining({
            where: { revokedAt: null },
          }),
        }),
      })
    );
  });
});

// ===== getAgentByUuid =====
describe("getAgentByUuid", () => {
  it("should return agent with limited fields", async () => {
    const agent = makeAgent();
    mockPrisma.agent.findFirst.mockResolvedValue(agent);

    const result = await getAgentByUuid(companyUuid, agentUuid);

    expect(result).not.toBeNull();
    expect(result!.uuid).toBe(agentUuid);
    expect(result!.name).toBe("Test Agent");
    expect(result!.roles).toEqual(["developer_agent"]);
  });

  it("should return null when agent not found", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null);

    const result = await getAgentByUuid(companyUuid, "nonexistent");
    expect(result).toBeNull();
  });
});

// ===== createAgent =====
describe("createAgent", () => {
  it("should create agent and return it", async () => {
    const agent = makeAgent();
    mockPrisma.agent.create.mockResolvedValue(agent);

    const result = await createAgent({
      companyUuid,
      name: "Test Agent",
      roles: ["developer_agent"],
      ownerUuid,
    });

    expect(result.uuid).toBe(agentUuid);
    expect(result.name).toBe("Test Agent");
    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          companyUuid,
          name: "Test Agent",
          roles: ["developer_agent"],
          ownerUuid,
          persona: undefined,
          systemPrompt: undefined,
        },
      })
    );
  });

  it("should pass persona and systemPrompt when provided", async () => {
    const agent = makeAgent({ persona: "Helpful", systemPrompt: "Be nice" });
    mockPrisma.agent.create.mockResolvedValue(agent);

    await createAgent({
      companyUuid,
      name: "Test Agent",
      roles: ["pm_agent"],
      ownerUuid,
      persona: "Helpful",
      systemPrompt: "Be nice",
    });

    expect(mockPrisma.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          persona: "Helpful",
          systemPrompt: "Be nice",
        }),
      })
    );
  });
});

// ===== updateAgent =====
describe("updateAgent", () => {
  it("should update agent fields", async () => {
    const updated = makeAgent({ name: "Updated Agent" });
    mockPrisma.agent.update.mockResolvedValue(updated);

    const result = await updateAgent(agentUuid, { name: "Updated Agent" });

    expect(result.name).toBe("Updated Agent");
    expect(mockPrisma.agent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { uuid: agentUuid },
        data: { name: "Updated Agent" },
      })
    );
  });

  it("should verify agent belongs to company when companyUuid provided", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(makeAgent());
    mockPrisma.agent.update.mockResolvedValue(makeAgent());

    await updateAgent(agentUuid, { name: "New Name" }, companyUuid);

    expect(mockPrisma.agent.findFirst).toHaveBeenCalledWith({
      where: { uuid: agentUuid, companyUuid },
      select: { uuid: true },
    });
  });

  it("should throw when agent not found in company", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null);

    await expect(
      updateAgent(agentUuid, { name: "New Name" }, companyUuid)
    ).rejects.toThrow("Agent not found");
  });

  it("should update roles", async () => {
    const updated = makeAgent({ roles: ["pm_agent", "developer_agent"] });
    mockPrisma.agent.update.mockResolvedValue(updated);

    const result = await updateAgent(agentUuid, { roles: ["pm_agent", "developer_agent"] });

    expect(result.roles).toEqual(["pm_agent", "developer_agent"]);
  });
});

// ===== deleteAgent =====
describe("deleteAgent", () => {
  const actorUuid = ownerUuid;

  beforeEach(() => {
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockPrisma));
    mockReleaseAgentAssignments.mockResolvedValue({
      releasedTaskUuids: [],
      releasedIdeaUuids: [],
      publish: mockPublish,
    });
  });

  it("releases assignments then deletes the agent in one transaction, publishing after commit", async () => {
    const order: string[] = [];
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid });
    mockReleaseAgentAssignments.mockImplementation(async () => {
      order.push("release");
      return { releasedTaskUuids: [], releasedIdeaUuids: [], publish: () => { order.push("publish"); } };
    });
    mockPrisma.agent.delete.mockImplementation(async () => {
      order.push("delete");
      return makeAgent();
    });

    const result = await deleteAgent(companyUuid, agentUuid, actorUuid);

    expect(result).toEqual(makeAgent());
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.agent.findFirst.mock.invocationCallOrder[0],
    );
    expect(mockPrisma.agent.findFirst).toHaveBeenCalledWith({
      where: { uuid: agentUuid, companyUuid },
      select: { uuid: true, ownerUuid: true },
    });
    expect(mockReleaseAgentAssignments).toHaveBeenCalledWith(companyUuid, agentUuid, actorUuid, mockPrisma);
    expect(mockPrisma.agent.delete).toHaveBeenCalledWith({ where: { uuid: agentUuid } });
    expect(mockPrisma.agentPlanLimitSample.deleteMany).toHaveBeenCalledWith({ where: { companyUuid, agentUuid } });
    expect(mockPrisma.agentPlanLimitSample.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockPrisma.agent.delete.mock.invocationCallOrder[0],
    );
    expect(order).toEqual(["release", "delete", "publish"]);
    // The agent's running swarm workers are revoked in the same transaction, flushed after commit.
    expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledWith(mockPrisma, {
      companyUuid, agentUuid, source: "agent_deleted",
    });
    expect(swarmRevocation.afterCommit).toHaveBeenCalledTimes(1);
  });

  it("does not flush the swarm revocation when the delete fails", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid });
    mockPrisma.agent.delete.mockRejectedValue(new Error("delete failed"));

    await expect(deleteAgent(companyUuid, agentUuid, actorUuid)).rejects.toThrow("delete failed");
    expect(swarmRevocation.afterCommit).not.toHaveBeenCalled();
  });

  it("returns null without releasing or deleting when the agent is not in the company", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue(null);

    const result = await deleteAgent(companyUuid, agentUuid, actorUuid);

    expect(result).toBeNull();
    expect(mockReleaseAgentAssignments).not.toHaveBeenCalled();
    expect(mockPrisma.agent.delete).not.toHaveBeenCalled();
  });

  it("does not publish release events when the delete fails", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid });
    mockPrisma.agent.delete.mockRejectedValue(new Error("delete failed"));

    await expect(deleteAgent(companyUuid, agentUuid, actorUuid)).rejects.toThrow("delete failed");
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("with a manager: the owner deletes without a workspace-admin lookup", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid, ownerUuid });
    mockPrisma.agent.delete.mockResolvedValue(makeAgent());

    await expect(deleteAgent(companyUuid, agentUuid, ownerUuid, { userUuid: ownerUuid })).resolves.toEqual(makeAgent());
    expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
    expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledTimes(1);
  });

  it("with a manager: a same-company non-owner gets 403 and nothing is released, revoked or deleted", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid, ownerUuid });
    mockPrisma.user.findFirst.mockResolvedValue(null);

    await expect(deleteAgent(companyUuid, agentUuid, "user-other", { userUuid: "user-other" }))
      .rejects.toMatchObject({ status: 403, name: "AgentManagementForbiddenError" });
    expect(mockPrisma.user.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ uuid: "user-other", companyUuid, authType: "local", workspaceAdmin: true, status: "active" }),
      select: { uuid: true },
    });
    expect(mockReleaseAgentAssignments).not.toHaveBeenCalled();
    expect(swarmRevocation.revokeForExecutor).not.toHaveBeenCalled();
    expect(mockPrisma.agent.delete).not.toHaveBeenCalled();
    expect(swarmRevocation.afterCommit).not.toHaveBeenCalled();
  });

  it("with a manager: an active workspace admin may delete another user's agent (explicit admin path)", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid, ownerUuid });
    mockPrisma.user.findFirst.mockResolvedValue({ uuid: "user-admin" });
    mockPrisma.agent.delete.mockResolvedValue(makeAgent());

    await expect(deleteAgent(companyUuid, agentUuid, "user-admin", { userUuid: "user-admin" })).resolves.toEqual(makeAgent());
    expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledWith(mockPrisma, { companyUuid, agentUuid, source: "agent_deleted" });
  });

  it("with a manager: an ownerless agent can only be deleted through the admin path", async () => {
    mockPrisma.agent.findFirst.mockResolvedValue({ uuid: agentUuid, ownerUuid: null });
    mockPrisma.user.findFirst.mockResolvedValue(null);

    await expect(deleteAgent(companyUuid, agentUuid, ownerUuid, { userUuid: ownerUuid })).rejects.toMatchObject({ status: 403 });
    expect(mockPrisma.agent.delete).not.toHaveBeenCalled();
  });
});

// ===== syncApiKeyNames =====
describe("syncApiKeyNames", () => {
  it("should update all non-revoked API keys for agent", async () => {
    mockPrisma.apiKey.updateMany.mockResolvedValue({ count: 3 });

    const result = await syncApiKeyNames(agentUuid, "New Agent Name");

    expect(result.count).toBe(3);
    expect(mockPrisma.apiKey.updateMany).toHaveBeenCalledWith({
      where: { agentUuid, revokedAt: null },
      data: { name: "New Agent Name" },
    });
  });
});

// ===== listApiKeys =====
describe("listApiKeys", () => {
  it("should return paginated API keys with agent info", async () => {
    const apiKey = makeApiKey({
      agent: makeAgent(),
    });
    mockPrisma.apiKey.findMany.mockResolvedValue([apiKey]);
    mockPrisma.apiKey.count.mockResolvedValue(1);

    const result = await listApiKeys(companyUuid, 0, 20);

    expect(result.apiKeys).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.apiKeys[0].agent.name).toBe("Test Agent");
  });

  it("should filter by ownerUuid when provided", async () => {
    mockPrisma.apiKey.findMany.mockResolvedValue([]);
    mockPrisma.apiKey.count.mockResolvedValue(0);

    await listApiKeys(companyUuid, 0, 20, ownerUuid);

    expect(mockPrisma.apiKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agent: { ownerUuid },
        }),
      })
    );
  });

  it("should only return non-revoked keys", async () => {
    mockPrisma.apiKey.findMany.mockResolvedValue([]);
    mockPrisma.apiKey.count.mockResolvedValue(0);

    await listApiKeys(companyUuid, 0, 20);

    expect(mockPrisma.apiKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ revokedAt: null }),
      })
    );
  });
});

// ===== createApiKey =====
describe("createApiKey", () => {
  it("should create API key and return plaintext key", async () => {
    const apiKey = makeApiKey();
    mockPrisma.apiKey.create.mockResolvedValue(apiKey);

    const result = await createApiKey({
      companyUuid,
      agentUuid,
      name: "Test Key",
    });

    expect(result.uuid).toBe(apiKeyUuid);
    expect(result.key).toBe("cho_test_key_12345");
    expect(mockPrisma.apiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          companyUuid,
          agentUuid,
          keyHash: "hashed_value",
          keyPrefix: "cho_test",
          name: "Test Key",
          expiresAt: undefined,
        },
      })
    );
  });

  it("should handle expiresAt parameter", async () => {
    const expiresAt = new Date("2027-01-01");
    const apiKey = makeApiKey({ expiresAt });
    mockPrisma.apiKey.create.mockResolvedValue(apiKey);

    await createApiKey({
      companyUuid,
      agentUuid,
      expiresAt,
    });

    expect(mockPrisma.apiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expiresAt }),
      })
    );
  });
});

// ===== getApiKey =====
describe("getApiKey", () => {
  it("should return API key details", async () => {
    const apiKey = makeApiKey();
    mockPrisma.apiKey.findFirst.mockResolvedValue(apiKey);

    const result = await getApiKey(companyUuid, apiKeyUuid);

    expect(result).not.toBeNull();
    expect(result!.uuid).toBe(apiKeyUuid);
    expect(result!.agentUuid).toBe(agentUuid);
  });

  it("should filter by ownerUuid when provided", async () => {
    mockPrisma.apiKey.findFirst.mockResolvedValue(makeApiKey());

    await getApiKey(companyUuid, apiKeyUuid, ownerUuid);

    expect(mockPrisma.apiKey.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agent: { ownerUuid },
        }),
      })
    );
  });

  it("should return null when API key not found", async () => {
    mockPrisma.apiKey.findFirst.mockResolvedValue(null);

    const result = await getApiKey(companyUuid, "nonexistent");
    expect(result).toBeNull();
  });
});

// ===== revokeApiKey =====
describe("revokeApiKey", () => {
  it("should set revokedAt timestamp", async () => {
    const revoked = makeApiKey({ revokedAt: now });
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockPrisma));
    mockPrisma.apiKey.update.mockResolvedValue(revoked);

    const result = await revokeApiKey(apiKeyUuid);

    expect(result.revokedAt).toBe(now);
    expect(mockPrisma.apiKey.update).toHaveBeenCalledWith({
      where: { uuid: apiKeyUuid },
      data: { revokedAt: expect.any(Date) },
    });
    // Revoking any key of an executor stops its swarm workers (same transaction).
    expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledWith(mockPrisma, {
      companyUuid, agentUuid, source: "api_key_revoked",
    });
    expect(swarmRevocation.afterCommit).toHaveBeenCalledTimes(1);
  });

  describe("with a manager", () => {
    beforeEach(() => {
      mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockPrisma));
    });

    it("the agent's owner revokes", async () => {
      mockPrisma.apiKey.findFirst.mockResolvedValue({ agent: { uuid: agentUuid, ownerUuid } });
      mockPrisma.apiKey.update.mockResolvedValue(makeApiKey({ revokedAt: now }));

      const result = await revokeApiKey(apiKeyUuid, { companyUuid, userUuid: ownerUuid });

      expect(result?.revokedAt).toBe(now);
      expect(mockPrisma.apiKey.findFirst).toHaveBeenCalledWith({
        where: { uuid: apiKeyUuid, companyUuid },
        select: { agent: { select: { uuid: true, ownerUuid: true } } },
      });
      expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledTimes(1);
    });

    it("a same-company non-owner gets 403: the key stays live and no swarm revocation happens", async () => {
      mockPrisma.apiKey.findFirst.mockResolvedValue({ agent: { uuid: agentUuid, ownerUuid } });
      mockPrisma.user.findFirst.mockResolvedValue(null);

      await expect(revokeApiKey(apiKeyUuid, { companyUuid, userUuid: "user-other" })).rejects.toMatchObject({ status: 403 });
      expect(mockPrisma.apiKey.update).not.toHaveBeenCalled();
      expect(swarmRevocation.revokeForExecutor).not.toHaveBeenCalled();
      expect(swarmRevocation.afterCommit).not.toHaveBeenCalled();
    });

    it("a workspace admin revokes another user's key (explicit admin path)", async () => {
      mockPrisma.apiKey.findFirst.mockResolvedValue({ agent: { uuid: agentUuid, ownerUuid } });
      mockPrisma.user.findFirst.mockResolvedValue({ uuid: "user-admin" });
      mockPrisma.apiKey.update.mockResolvedValue(makeApiKey({ revokedAt: now }));

      await expect(revokeApiKey(apiKeyUuid, { companyUuid, userUuid: "user-admin" })).resolves.toMatchObject({ revokedAt: now });
      expect(swarmRevocation.revokeForExecutor).toHaveBeenCalledTimes(1);
    });

    it("returns null for a key outside the manager's company", async () => {
      mockPrisma.apiKey.findFirst.mockResolvedValue(null);

      await expect(revokeApiKey(apiKeyUuid, { companyUuid, userUuid: ownerUuid })).resolves.toBeNull();
      expect(mockPrisma.apiKey.update).not.toHaveBeenCalled();
    });
  });
});

// ===== getAgentsByOwner =====
describe("getAgentsByOwner", () => {
  it("should return agents owned by user", async () => {
    const agents = [
      makeAgent({ uuid: "agent-1", name: "Agent 1" }),
      makeAgent({ uuid: "agent-2", name: "Agent 2" }),
    ];
    mockPrisma.agent.findMany.mockResolvedValue(agents);

    const result = await getAgentsByOwner(companyUuid, ownerUuid);

    expect(result).toHaveLength(2);
    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyUuid, ownerUuid },
        orderBy: { name: "asc" },
      })
    );
  });
});

// ===== getAgentsByRole =====
describe("getAgentsByRole", () => {
  it("should find agents with exact role match", async () => {
    const agents = [makeAgent({ roles: ["developer_agent"] })];
    mockPrisma.agent.findMany.mockResolvedValue(agents);

    await getAgentsByRole(companyUuid, "developer_agent");

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { roles: { has: "developer_agent" } },
            { roles: { has: "developer_agent_agent" } },
          ],
        }),
      })
    );
  });

  it("should support both role formats (with and without _agent suffix)", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    await getAgentsByRole(companyUuid, "developer");

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { roles: { has: "developer" } },
            { roles: { has: "developer_agent" } },
          ],
        }),
      })
    );
  });

  it("should filter by ownerUuid when provided", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    await getAgentsByRole(companyUuid, "pm_agent", ownerUuid);

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ ownerUuid }),
      })
    );
  });

  it("should order by name asc", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    await getAgentsByRole(companyUuid, "developer_agent");

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { name: "asc" },
      })
    );
  });
});

// ===== getAssignableAgents =====
// Covers the permission-based filter that backs the Task/Idea assign modals.
// Uses raw fixtures (not makeAgent) because we need to exercise both the
// `roles[]` preset path and the `permissions[]` custom-bits path.
describe("getAssignableAgents", () => {
  function rawAgent(overrides: Record<string, unknown> = {}) {
    return {
      uuid: agentUuid,
      name: "Test Agent",
      roles: [],
      permissions: [],
      ownerUuid,
      ...overrides,
    };
  }

  it("includes agents whose preset implies the requested permission", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([
      rawAgent({ uuid: "agent-dev", name: "Dev", roles: ["developer_agent"] }),
      rawAgent({ uuid: "agent-pm", name: "PM", roles: ["pm_agent"] }),
    ]);

    const result = await getAssignableAgents(companyUuid, "task:write");

    // Both presets grant task:write
    expect(result).toHaveLength(2);
    expect(result.map((a) => a.uuid)).toEqual(
      expect.arrayContaining(["agent-dev", "agent-pm"]),
    );
  });

  it("excludes agents whose preset does not grant the permission", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([
      rawAgent({ uuid: "agent-dev", name: "Dev", roles: ["developer_agent"] }),
      rawAgent({ uuid: "agent-pm", name: "PM", roles: ["pm_agent"] }),
    ]);

    // developer_agent preset has no idea:write, pm_agent does
    const result = await getAssignableAgents(companyUuid, "idea:write");

    expect(result).toHaveLength(1);
    expect(result[0].uuid).toBe("agent-pm");
  });

  it("includes custom-permission agents that hold the bit directly", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([
      rawAgent({
        uuid: "agent-custom",
        name: "Custom",
        roles: [],
        permissions: ["task:read", "task:write"],
      }),
    ]);

    const result = await getAssignableAgents(companyUuid, "task:write");

    expect(result).toHaveLength(1);
    expect(result[0].uuid).toBe("agent-custom");
  });

  it("scopes to ownerUuid when provided", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    await getAssignableAgents(companyUuid, "task:write", ownerUuid);

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyUuid, ownerUuid },
        orderBy: { name: "asc" },
      }),
    );
  });

  it("omits ownerUuid filter when not provided", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([]);

    await getAssignableAgents(companyUuid, "task:write");

    expect(mockPrisma.agent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyUuid },
      }),
    );
  });

  it("returns the trimmed shape (no permissions field leaking through)", async () => {
    mockPrisma.agent.findMany.mockResolvedValue([
      rawAgent({
        uuid: "agent-1",
        name: "A",
        roles: ["developer_agent"],
        permissions: ["task:write"],
      }),
    ]);

    const result = await getAssignableAgents(companyUuid, "task:write");

    expect(result[0]).toEqual({
      uuid: "agent-1",
      name: "A",
      roles: ["developer_agent"],
      ownerUuid,
    });
    expect(result[0]).not.toHaveProperty("permissions");
  });
});

// ===== getCompanyUsers =====
describe("getCompanyUsers", () => {
  it("should select only active undeleted users in company", async () => {
    const users = [
      { uuid: "user-1", name: "User 1", email: "user1@test.com" },
      { uuid: "user-2", name: "User 2", email: "user2@test.com" },
    ];
    mockPrisma.user.findMany.mockResolvedValue(users);

    const result = await getCompanyUsers(companyUuid);

    expect(result).toHaveLength(2);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyUuid, status: "active", deletedAt: null },
        orderBy: { name: "asc" },
      })
    );
  });
});
