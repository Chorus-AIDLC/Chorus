// src/services/agent.service.ts
// Agent Service Layer (ARCHITECTURE.md §3.1 Service Layer)
// UUID-Based Architecture: All operations use UUIDs

import { prisma } from "@/lib/prisma";
import { generateApiKey } from "@/lib/api-key";
import { computeEffectivePermissions } from "@/lib/authz/permissions";
import type { Permission } from "@/lib/authz/types";
import { releaseAgentAssignments } from "@/services/agent-assignment-release.service";
import { publishAccountAccessChanged } from "@/lib/account-access-events";
import { revokeForExecutor } from "@/services/swarm-revocation.service";
import { ApiError } from "@/lib/api-handler";
import logger from "@/lib/logger";

const agentLogger = logger.child({ module: "agent.service" });

type AgentTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * The user who asks to delete an agent or revoke one of its API keys (REST / server action).
 * Authorized inside the mutating transaction, before anything (incl. swarm revocation) runs:
 * the agent's owner, or — the explicit admin path — an active local workspace admin of the
 * same company, which is logged. Anyone else gets 403 and nothing changes.
 */
export interface AgentManager {
  userUuid: string;
}

export class AgentManagementForbiddenError extends ApiError {
  constructor() {
    super("FORBIDDEN", "Only the agent's owner or a workspace admin can manage this agent", 403);
    this.name = "AgentManagementForbiddenError";
  }
}

async function authorizeAgentManagement(
  tx: AgentTx,
  companyUuid: string,
  agent: { uuid: string; ownerUuid: string | null },
  manager: AgentManager,
  action: "delete_agent" | "revoke_api_key",
): Promise<"owner" | "workspace_admin"> {
  if (agent.ownerUuid && agent.ownerUuid === manager.userUuid) return "owner";
  const admin = await tx.user.findFirst({
    where: {
      uuid: manager.userUuid, companyUuid, authType: "local", workspaceAdmin: true,
      status: "active", deletedAt: null, passwordHash: { not: null },
    },
    select: { uuid: true },
  });
  if (!admin) throw new AgentManagementForbiddenError();
  agentLogger.warn(
    { companyUuid, actorUuid: manager.userUuid, agentUuid: agent.uuid, ownerUuid: agent.ownerUuid, action, authorizedAs: "workspace_admin" },
    "Agent managed by a workspace admin who is not its owner",
  );
  return "workspace_admin";
}

export interface AgentListParams {
  companyUuid: string;
  skip: number;
  take: number;
}

export interface AgentCreateParams {
  companyUuid: string;
  name: string;
  roles: string[];
  ownerUuid: string;
  persona?: string | null;
  systemPrompt?: string | null;
  permissions?: string[];
}

export interface AgentUpdateParams {
  name?: string;
  roles?: string[];
  persona?: string | null;
  systemPrompt?: string | null;
  permissions?: string[];
}

export interface ApiKeyCreateParams {
  companyUuid: string;
  agentUuid: string;
  name?: string | null;
  expiresAt?: Date | null;
}

// List agents query
export async function listAgents({ companyUuid, skip, take }: AgentListParams) {
  const [agents, total] = await Promise.all([
    prisma.agent.findMany({
      where: { companyUuid },
      skip,
      take,
      orderBy: { createdAt: "desc" },
      select: {
        uuid: true,
        name: true,
        roles: true,
        permissions: true,
        persona: true,
        ownerUuid: true,
        lastActiveAt: true,
        createdAt: true,
        _count: { select: { apiKeys: true } },
      },
    }),
    prisma.agent.count({ where: { companyUuid } }),
  ]);

  return { agents, total };
}

// Get Agent details
export async function getAgent(companyUuid: string, uuid: string) {
  return prisma.agent.findFirst({
    where: { uuid, companyUuid },
    include: {
      apiKeys: {
        where: { revokedAt: null },
        select: {
          uuid: true,
          keyPrefix: true,
          name: true,
          lastUsed: true,
          expiresAt: true,
          createdAt: true,
        },
      },
    },
  });
}

// Get Agent by UUID (for validation)
export async function getAgentByUuid(companyUuid: string, uuid: string) {
  return prisma.agent.findFirst({
    where: { uuid, companyUuid },
    select: { uuid: true, name: true, roles: true, permissions: true },
  });
}

// Create Agent
export async function createAgent({
  companyUuid,
  name,
  roles,
  ownerUuid,
  persona,
  systemPrompt,
  permissions,
}: AgentCreateParams) {
  return prisma.agent.create({
    data: {
      companyUuid,
      name,
      roles,
      ownerUuid,
      persona,
      systemPrompt,
      ...(permissions !== undefined && { permissions }),
    },
    select: {
      uuid: true,
      name: true,
      roles: true,
      permissions: true,
      persona: true,
      systemPrompt: true,
      ownerUuid: true,
      createdAt: true,
    },
  });
}

// Update Agent (by UUID, optionally scoped by company)
export async function updateAgent(uuid: string, data: AgentUpdateParams, companyUuid?: string) {
  // If companyUuid provided, verify agent belongs to company first
  if (companyUuid) {
    const agent = await prisma.agent.findFirst({
      where: { uuid, companyUuid },
      select: { uuid: true },
    });
    if (!agent) {
      throw new Error("Agent not found");
    }
  }

  const { companyUuid: tenant, ...agent } = await prisma.agent.update({
    where: { uuid },
    data,
    select: {
      companyUuid: true,
      uuid: true,
      name: true,
      roles: true,
      permissions: true,
      persona: true,
      systemPrompt: true,
      ownerUuid: true,
      lastActiveAt: true,
      createdAt: true,
    },
  });
  if (tenant && (data.roles !== undefined || data.permissions !== undefined)) {
    publishAccountAccessChanged({ companyUuid: tenant, agentUuid: uuid });
  }
  return agent;
}

// Sync API key names when agent name changes
export async function syncApiKeyNames(agentUuid: string, name: string) {
  return prisma.apiKey.updateMany({
    where: { agentUuid, revokedAt: null },
    data: { name },
  });
}

// Delete Agent (company-scoped). In one transaction, releases the agent's
// unfinished assignments (tasks/ideas assigned to the agent or any of its
// AgentInstances) and then deletes the agent, cascading its API keys and
// instances. Returns null when the agent is not in this company. With `manager`, the
// requesting user must own the agent (or be a workspace admin, logged) — checked in the
// transaction before anything changes; otherwise AgentManagementForbiddenError (403).
export async function deleteAgent(companyUuid: string, agentUuid: string, actorUuid: string, manager?: AgentManager) {
  const result = await prisma.$transaction(async (tx) => {
    // Lock before Prisma reads the capability snapshot for its emulated cascade.
    await tx.$queryRaw`SELECT uuid FROM "Agent" WHERE uuid = ${agentUuid} AND "companyUuid" = ${companyUuid} FOR UPDATE`;
    const agent = await tx.agent.findFirst({
      where: { uuid: agentUuid, companyUuid },
      select: { uuid: true, ownerUuid: true },
    });
    if (!agent) return null;
    if (manager) await authorizeAgentManagement(tx, companyUuid, agent, manager, "delete_agent");

    const release = await releaseAgentAssignments(companyUuid, agent.uuid, actorUuid, tx);
    // Stop the agent's running swarm workers (it may be the executor of another agent's run).
    const revocation = await revokeForExecutor(tx, { companyUuid, agentUuid: agent.uuid, source: "agent_deleted" });
    const deleted = await tx.agent.delete({ where: { uuid: agent.uuid } });
    // Sample writers holding FOR SHARE finish before the agent is deleted.
    await tx.agentPlanLimitSample.deleteMany({ where: { companyUuid, agentUuid: agent.uuid } });
    return { deleted, release, revocation };
  });

  if (!result) return null;
  publishAccountAccessChanged({ companyUuid, agentUuid });
  result.release.publish();
  await result.revocation.afterCommit();
  return result.deleted;
}

// List API Keys
export async function listApiKeys(companyUuid: string, skip: number, take: number, ownerUuid?: string) {
  const where = {
    companyUuid,
    revokedAt: null,
    ...(ownerUuid && { agent: { ownerUuid } }),
  };

  const [apiKeys, total] = await Promise.all([
    prisma.apiKey.findMany({
      where,
      skip,
      take,
      orderBy: { createdAt: "desc" },
      include: {
        agent: { select: { uuid: true, name: true, roles: true, permissions: true, persona: true } },
      },
    }),
    prisma.apiKey.count({ where }),
  ]);

  return { apiKeys, total };
}

// Create API Key (UUID-based)
export async function createApiKey({
  companyUuid,
  agentUuid,
  name,
  expiresAt,
}: ApiKeyCreateParams) {
  const { key, hash, prefix } = generateApiKey();

  const apiKey = await prisma.apiKey.create({
    data: {
      companyUuid,
      agentUuid,
      keyHash: hash,
      keyPrefix: prefix,
      name,
      expiresAt,
    },
    select: {
      uuid: true,
      keyPrefix: true,
      name: true,
      expiresAt: true,
      createdAt: true,
    },
  });

  // Return plaintext key (only visible at creation time)
  return { ...apiKey, key };
}

// Get API Key details
export async function getApiKey(companyUuid: string, uuid: string, ownerUuid?: string) {
  return prisma.apiKey.findFirst({
    where: {
      uuid,
      companyUuid,
      ...(ownerUuid && { agent: { ownerUuid } }),
    },
    select: { uuid: true, agentUuid: true, revokedAt: true },
  });
}

// Revoke API Key (by UUID). Revoking any key of an agent also stops the swarm workers
// that agent executes (add-swarm-cross-agent-delegation §6), in the same transaction.
// With `manager`, the key must be in `manager.companyUuid` (else null) and the requesting
// user must own its agent (or be a workspace admin, logged) — else 403, nothing changes.
export async function revokeApiKey(uuid: string): Promise<Awaited<ReturnType<typeof prisma.apiKey.update>>>;
export async function revokeApiKey(
  uuid: string, manager: AgentManager & { companyUuid: string },
): Promise<Awaited<ReturnType<typeof prisma.apiKey.update>> | null>;
export async function revokeApiKey(uuid: string, manager?: AgentManager & { companyUuid: string }) {
  const outcome = await prisma.$transaction(async (tx) => {
    if (manager) {
      const target = await tx.apiKey.findFirst({
        where: { uuid, companyUuid: manager.companyUuid },
        select: { agent: { select: { uuid: true, ownerUuid: true } } },
      });
      if (!target) return null;
      await authorizeAgentManagement(tx, manager.companyUuid, target.agent, manager, "revoke_api_key");
    }
    const key = await tx.apiKey.update({
      where: { uuid },
      data: { revokedAt: new Date() },
    });
    const revocation = await revokeForExecutor(tx, {
      companyUuid: key.companyUuid, agentUuid: key.agentUuid, source: "api_key_revoked",
    });
    return { key, revocation };
  });
  if (!outcome) return null;
  const { key, revocation } = outcome;
  publishAccountAccessChanged({ companyUuid: key.companyUuid, keyUuid: key.uuid });
  await revocation.afterCommit();
  return key;
}

// Get Agents owned by user (for claim modal)
export async function getAgentsByOwner(companyUuid: string, ownerUuid: string) {
  return prisma.agent.findMany({
    where: { companyUuid, ownerUuid },
    select: {
      uuid: true,
      name: true,
      roles: true,
    },
    orderBy: { name: "asc" },
  });
}

// Get Agents by role (for assignment)
// Supports two role formats: "developer" and "developer_agent"
// ownerUuid: when provided, only returns Agents created by this user
export async function getAgentsByRole(companyUuid: string, role: string, ownerUuid?: string) {
  return prisma.agent.findMany({
    where: {
      companyUuid,
      ...(ownerUuid && { ownerUuid }),
      OR: [
        { roles: { has: role } },
        { roles: { has: `${role}_agent` } },
      ],
    },
    select: {
      uuid: true,
      name: true,
      roles: true,
      ownerUuid: true,
    },
    orderBy: { name: "asc" },
  });
}

// Get assignable agents (for assignment modals).
// Filters by *effective* permission (preset + custom), not by legacy
// `roles[]` preset name — so e.g. a custom agent that was granted
// `task:write` directly still shows up in the task picker.
// `ownerUuid` scopes to agents the caller created.
export async function getAssignableAgents(
  companyUuid: string,
  permission: Permission,
  ownerUuid?: string,
) {
  const agents = await prisma.agent.findMany({
    where: {
      companyUuid,
      ...(ownerUuid && { ownerUuid }),
    },
    select: {
      uuid: true,
      name: true,
      roles: true,
      permissions: true,
      ownerUuid: true,
    },
    orderBy: { name: "asc" },
  });

  return agents
    .filter((a) =>
      computeEffectivePermissions(a.roles, a.permissions).has(permission),
    )
    .map(({ uuid, name, roles, ownerUuid }) => ({
      uuid,
      name,
      roles,
      ownerUuid,
    }));
}

// Get active users in company (for new assignment, not historical attribution).
export async function getCompanyUsers(companyUuid: string) {
  return prisma.user.findMany({
    where: { companyUuid, status: "active", deletedAt: null },
    select: {
      uuid: true,
      name: true,
      email: true,
      avatarSeed: true,
    },
    orderBy: { name: "asc" },
  });
}
