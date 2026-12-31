// src/services/swarm-owner.service.ts
// add-swarm-run-single-agent design §3.0 — resolve a SwarmRun's main agent, completion
// wake anchor, root Idea and capable execution connection FROM THE TARGET. None of these
// values is ever taken from client input.

import { prisma } from "@/lib/prisma";
import { formatSessionAnchor } from "@/lib/session-anchor";
import type { AuthContext } from "@/types/auth";
import { resolveDirectIdeaUuid } from "@/services/lineage.service";
import { resolveSwarmCapableConnection, type SwarmCapableConnection } from "@/services/notification-turn";
import { SwarmError, type SwarmMode, type SwarmTargetType } from "@/services/swarm-run.types";

/** The user/agent-facing explanation of `writable_requires_yolo`. */
export const WRITABLE_REQUIRES_YOLO_MESSAGE =
  "Writable swarm runs are unavailable: the main agent's daemon runs in chorus mode (readonly swarm workers only). " +
  "Use mode readonly, or restart the daemon in yolo mode to run writable workers.";

export interface SwarmOwner {
  targetType: SwarmTargetType;
  targetUuid: string;
  projectUuid: string;
  targetTitle: string;
  targetStatus: string;
  mainAgentUuid: string;
  mainSessionId: string;
  rootIdeaUuid: string;
  connection: SwarmCapableConnection | null;
}

export interface ResolveSwarmOwnerOptions {
  /** When set to an agent, it must BE the resolved main agent (`not_main_agent`). */
  actor?: Pick<AuthContext, "type" | "actorUuid">;
  /** Throw `no_capable_daemon` instead of returning `connection: null`. */
  requireConnection?: boolean;
  /**
   * The run mode the connection must serve. `writable` skips `swarmReadonlyOnly`
   * (chorus-mode) connections, and throws `writable_requires_yolo` when such a connection
   * is the only capable one online: a writable run is refused up front, never dispatched
   * to a daemon that would refuse it (and the daemon is never escalated).
   */
  mode?: SwarmMode;
}

/**
 * The logical agent behind a polymorphic assignee: `agent` → itself, `agent_instance` →
 * the instance's agent. Users and unassigned → null (`no_agent_owner`).
 */
async function assigneeAgentUuid(
  companyUuid: string,
  assigneeType: string | null,
  assigneeUuid: string | null,
): Promise<string | null> {
  if (!assigneeUuid) return null;
  if (assigneeType === "agent") return assigneeUuid;
  if (assigneeType === "agent_instance") {
    const instance = await prisma.agentInstance.findFirst({
      where: { companyUuid, uuid: assigneeUuid },
      select: { agentUuid: true },
    });
    return instance?.agentUuid ?? null;
  }
  return null;
}

function firstInputIdea(proposal: { inputType: string; inputUuids: unknown }): string | null {
  if (proposal.inputType !== "idea" || !Array.isArray(proposal.inputUuids)) return null;
  const first = proposal.inputUuids[0];
  return typeof first === "string" && first ? first : null;
}

async function loadIdeaOwner(companyUuid: string, ideaUuid: string) {
  return prisma.idea.findFirst({
    where: { companyUuid, uuid: ideaUuid },
    select: { uuid: true, projectUuid: true, title: true, status: true, assigneeType: true, assigneeUuid: true },
  });
}

/**
 * Resolve `{mainAgentUuid, mainSessionId, rootIdeaUuid, connection}` for a target:
 *
 * | Target   | Main agent                         | mainSessionId     | rootIdeaUuid          |
 * |----------|------------------------------------|-------------------|-----------------------|
 * | task     | the task's agent assignee          | `task:<taskUuid>` | the task's direct Idea|
 * | idea     | the idea's agent assignee          | `<ideaUuid>`      | the idea              |
 * | proposal | the first input Idea's agent assignee | `<inputIdeaUuid>` | that idea          |
 *
 * Throws `not_found`, `no_agent_owner`, `no_root_idea`, `not_main_agent`, (only with
 * `requireConnection`) `no_capable_daemon` and (only with `mode: "writable"`)
 * `writable_requires_yolo`.
 */
export async function resolveSwarmOwner(
  companyUuid: string,
  targetType: SwarmTargetType,
  targetUuid: string,
  options: ResolveSwarmOwnerOptions = {},
): Promise<SwarmOwner> {
  let projectUuid: string;
  let targetTitle: string;
  let targetStatus: string;
  let mainAgentUuid: string | null;
  let mainSessionId: string;
  let rootIdeaUuid: string | null;

  if (targetType === "task") {
    const task = await prisma.task.findFirst({
      where: { companyUuid, uuid: targetUuid },
      select: { uuid: true, projectUuid: true, title: true, status: true, assigneeType: true, assigneeUuid: true },
    });
    if (!task) throw new SwarmError("not_found", "Task not found");
    projectUuid = task.projectUuid;
    targetTitle = task.title;
    targetStatus = task.status;
    mainAgentUuid = await assigneeAgentUuid(companyUuid, task.assigneeType, task.assigneeUuid);
    mainSessionId = formatSessionAnchor("task", "task", task.uuid);
    rootIdeaUuid = mainAgentUuid ? await resolveDirectIdeaUuid(companyUuid, "task", task.uuid) : null;
  } else if (targetType === "idea") {
    const idea = await loadIdeaOwner(companyUuid, targetUuid);
    if (!idea) throw new SwarmError("not_found", "Idea not found");
    projectUuid = idea.projectUuid;
    targetTitle = idea.title;
    targetStatus = idea.status;
    mainAgentUuid = await assigneeAgentUuid(companyUuid, idea.assigneeType, idea.assigneeUuid);
    mainSessionId = idea.uuid;
    rootIdeaUuid = idea.uuid;
  } else {
    const proposal = await prisma.proposal.findFirst({
      where: { companyUuid, uuid: targetUuid },
      select: { uuid: true, projectUuid: true, title: true, status: true, inputType: true, inputUuids: true },
    });
    if (!proposal) throw new SwarmError("not_found", "Proposal not found");
    projectUuid = proposal.projectUuid;
    targetTitle = proposal.title;
    targetStatus = proposal.status;
    const inputIdeaUuid = firstInputIdea(proposal);
    const idea = inputIdeaUuid ? await loadIdeaOwner(companyUuid, inputIdeaUuid) : null;
    mainAgentUuid = idea ? await assigneeAgentUuid(companyUuid, idea.assigneeType, idea.assigneeUuid) : null;
    mainSessionId = idea?.uuid ?? "";
    rootIdeaUuid = idea?.uuid ?? null;
  }

  if (!mainAgentUuid) {
    throw new SwarmError("no_agent_owner", `The ${targetType} has no agent assignee`);
  }
  if (options.actor?.type === "agent" && options.actor.actorUuid !== mainAgentUuid) {
    throw new SwarmError("not_main_agent", `Only the ${targetType}'s assigned agent can plan a swarm on it`);
  }
  if (!rootIdeaUuid) {
    throw new SwarmError("no_root_idea", `The ${targetType} has no Idea lineage`);
  }

  const lookup = {
    companyUuid,
    agentUuid: mainAgentUuid,
    projectUuid,
    entityType: targetType,
    entityUuid: targetUuid,
    directIdeaUuid: rootIdeaUuid,
  };
  const connection = await resolveSwarmCapableConnection({ ...lookup, mode: options.mode ?? "readonly" });
  if (!connection && options.mode === "writable" && (await resolveSwarmCapableConnection(lookup))?.readonlyOnly) {
    throw new SwarmError("writable_requires_yolo", WRITABLE_REQUIRES_YOLO_MESSAGE);
  }
  if (!connection && options.requireConnection) {
    throw new SwarmError("no_capable_daemon", "The main agent has no online swarm-capable daemon");
  }

  return {
    targetType,
    targetUuid,
    projectUuid,
    targetTitle,
    targetStatus,
    mainAgentUuid,
    mainSessionId,
    rootIdeaUuid,
    connection,
  };
}

/** Task not closed/done; Proposal not closed; Idea exists (design §3.1 start-time re-check). */
export function isTargetActionable(targetType: SwarmTargetType, status: string | null): boolean {
  if (status === null) return false;
  if (targetType === "task") return status !== "closed" && status !== "done";
  if (targetType === "proposal") return status !== "closed";
  return true;
}

/** Re-read a target's status inside a transaction (null = deleted). */
export async function readTargetStatus(
  client: Pick<typeof prisma, "task" | "idea" | "proposal">,
  companyUuid: string,
  targetType: SwarmTargetType,
  targetUuid: string,
): Promise<string | null> {
  const where = { companyUuid, uuid: targetUuid };
  const select = { status: true } as const;
  const row = targetType === "task"
    ? await client.task.findFirst({ where, select })
    : targetType === "idea"
      ? await client.idea.findFirst({ where, select })
      : await client.proposal.findFirst({ where, select });
  return row?.status ?? null;
}
