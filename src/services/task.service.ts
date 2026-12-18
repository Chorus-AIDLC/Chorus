// src/services/task.service.ts
// Task Service Layer (ARCHITECTURE.md §3.1 Service Layer)
// UUID-Based Architecture: All operations use UUIDs

import { prisma, TransactionClient } from "@/lib/prisma";
import { lockResearchProject, EXECUTED_TASK_STATUSES, provesTaskExecution, type ResearchDb } from "@/services/research-eligibility.service";
import { formatAssigneeComplete, formatCreatedBy, batchResolveActorIdentities, batchFormatCreatedBy, batchGetAssigneeInstanceInfo, batchResolveAssignmentActors, type AssigneeInstanceInfo } from "@/lib/uuid-resolver";
import { eventBus } from "@/lib/event-bus";
import { AlreadyClaimedError, NotClaimedError, isPrismaNotFound } from "@/lib/errors";
import { ApiError } from "@/lib/api-handler";
import { canActorAccessProject } from "@/services/project-access.service";
import { batchCommentCounts } from "@/services/comment.service";
import * as mentionService from "@/services/mention.service";
import * as activityService from "@/services/activity.service";
import logger from "@/lib/logger";
import {
  ACCEPTANCE_CRITERIA_REQUIRED_MESSAGE,
  hasNonEmptyAcceptanceCriteria,
  normalizeAcceptanceCriteria,
  type AcceptanceCriteriaItemInput,
} from "@/lib/acceptance-criteria";

// ===== Type Definitions =====

export interface TaskListParams {
  companyUuid: string;
  projectUuid: string;
  skip: number;
  take: number;
  status?: string;
  priority?: string;
  proposalUuids?: string[];
  ideaUuid?: string;  // Filter to Quick Tasks directly linked to this Idea
}

export interface TaskCreateParams {
  companyUuid: string;
  projectUuid: string;
  title: string;
  description?: string | null;
  priority?: string;
  storyPoints?: number | null;
  acceptanceCriteria?: string | null;  // acceptance criteria
  proposalUuid?: string | null;
  ideaUuid?: string | null;  // Direct Idea link (Quick Tasks only; see assertValidTaskIdeaLink)
  createdByUuid: string;
}

export interface TaskClaimParams {
  taskUuid: string;
  companyUuid: string;
  assigneeType: string;
  assigneeUuid: string;
  assignedByType?: "user" | "agent" | null;
  assignedByUuid?: string | null;
  // Optional durable AgentInstance override pin (add-agent-instance-addressing).
  // When provided, the TASK ROW carries its own pin via the polymorphic assignee:
  // it is persisted as assigneeType="agent_instance", assigneeUuid=<instance uuid>
  // (overriding the `assigneeType`/`assigneeUuid` passed in). The instance must
  // belong to `companyUuid`, else the call is rejected. When omitted/null the
  // task has no override (assigneeType="agent") and its wake-time instance is
  // inherited from the root idea by the wake path (T6) — not resolved here.
  instanceUuid?: string | null;
  cwdSource?: string | null;
  cwdHost?: string | null;
  runtimeCwd?: string | null;
}

export interface TaskUpdateParams {
  title?: string;
  description?: string | null;
  status?: string;
  priority?: string;
  storyPoints?: number | null;
  acceptanceCriteria?: string | null;  // acceptance criteria
  ideaUuid?: string | null;  // Set / change / clear the direct Idea link (Quick Tasks only)
}

// Dependency summary info
export interface TaskDependencyInfo {
  uuid: string;
  title: string;
  status: string;
}

// API response format
export interface AcceptanceCriterionResponse {
  uuid: string;
  description: string;
  required: boolean;
  devStatus: string;  // pending | passed | failed
  devEvidence: string | null;
  devMarkedByType: string | null;
  devMarkedBy: string | null;
  devMarkedAt: string | null;
  status: string;  // pending | passed | failed
  evidence: string | null;
  markedByType: string | null;
  markedBy: string | null;
  markedAt: string | null;
  sortOrder: number;
}

export interface AcceptanceSummary {
  total: number;
  required: number;
  passed: number;
  failed: number;
  pending: number;
  requiredPassed: number;
  requiredFailed: number;
  requiredPending: number;
}

export interface TaskResponse {
  uuid: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  storyPoints: number | null;
  acceptanceCriteria: string | null;  // acceptance criteria (Markdown, legacy)
  acceptanceCriteriaItems: AcceptanceCriterionResponse[];
  acceptanceStatus: string;  // not_started | in_progress | passed | failed
  acceptanceSummary: AcceptanceSummary;
  assignee: {
    type: string;
    uuid: string;
    name: string;
    avatarSeed?: string | null;
    assignedAt: string | null;
    assignedBy: { type: string; uuid: string; name: string; avatarSeed?: string | null } | null;
    // Present only when type === "agent_instance": the pinned (host, cwd) place +
    // owning agent uuid, so the UI can render the instance and gate ownership.
    instance?: AssigneeInstanceInfo;
  } | null;
  proposalUuid: string | null;
  ideaUuid: string | null;  // Direct Idea link (Quick Tasks); null for proposal tasks / unlinked
  project?: { uuid: string; name: string };
  createdBy: { type: string; uuid: string; name: string; avatarSeed?: string | null } | null;
  dependsOn: TaskDependencyInfo[];
  dependedBy: TaskDependencyInfo[];
  commentCount: number;
  createdAt: string;
  updatedAt: string;
}

// Task status transition rules (ARCHITECTURE.md §7.2)
export const TASK_STATUS_TRANSITIONS: Record<string, string[]> = {
  open: ["assigned", "closed"],
  assigned: ["open", "in_progress", "closed"],
  in_progress: ["to_verify", "closed"],
  to_verify: ["done", "in_progress", "closed"],
  done: ["closed"],
  closed: [],
};

// Validate whether a status transition is valid
export function isValidTaskStatusTransition(from: string, to: string): boolean {
  const allowed = TASK_STATUS_TRANSITIONS[from] || [];
  return allowed.includes(to);
}

// ===== Acceptance Criteria Helpers =====

const emptySummary: AcceptanceSummary = {
  total: 0, required: 0, passed: 0, failed: 0, pending: 0,
  requiredPassed: 0, requiredFailed: 0, requiredPending: 0,
};

export function computeAcceptanceStatus(
  items: Array<{ required: boolean; status: string }>,
): { status: string; summary: AcceptanceSummary } {
  if (items.length === 0) {
    return { status: "not_started", summary: { ...emptySummary } };
  }

  const summary: AcceptanceSummary = { ...emptySummary, total: items.length };
  for (const item of items) {
    if (item.required) summary.required++;
    if (item.status === "passed") {
      summary.passed++;
      if (item.required) summary.requiredPassed++;
    } else if (item.status === "failed") {
      summary.failed++;
      if (item.required) summary.requiredFailed++;
    } else {
      summary.pending++;
      if (item.required) summary.requiredPending++;
    }
  }

  if (summary.requiredFailed > 0) return { status: "failed", summary };
  if (summary.requiredPassed === summary.required && summary.required > 0) return { status: "passed", summary };
  if (summary.passed > 0 || summary.failed > 0) return { status: "in_progress", summary };
  return { status: "not_started", summary };
}

function formatCriterionResponse(
  c: { uuid: string; description: string; required: boolean; devStatus: string; devEvidence: string | null; devMarkedByType: string | null; devMarkedBy: string | null; devMarkedAt: Date | null; status: string; evidence: string | null; markedByType: string | null; markedBy: string | null; markedAt: Date | null; sortOrder: number },
): AcceptanceCriterionResponse {
  return {
    uuid: c.uuid,
    description: c.description,
    required: c.required,
    devStatus: c.devStatus,
    devEvidence: c.devEvidence,
    devMarkedByType: c.devMarkedByType,
    devMarkedBy: c.devMarkedBy,
    devMarkedAt: c.devMarkedAt?.toISOString() ?? null,
    status: c.status,
    evidence: c.evidence,
    markedByType: c.markedByType,
    markedBy: c.markedBy,
    markedAt: c.markedAt?.toISOString() ?? null,
    sortOrder: c.sortOrder,
  };
}

// ===== Assignment access (add-private-project-access, D4 "Assignment") =====

export const ASSIGNEE_ACCESS_DENIED_MESSAGE = "Assignee does not have access to this project";

// Thrown when an idea/task would be assigned to an actor without `editor`
// access to its project. An ApiError (403 FORBIDDEN) so withErrorHandler
// surfaces it on REST; MCP tools surface the message as an isError result.
//
// `details` (optional) is surfaced as `error.details` by withErrorHandler — the
// cascade move uses it to report `{ blockedAssignees }` (fix-idea-move-dangling-assignee D2).
export class AssigneeAccessError extends ApiError {
  constructor(message = ASSIGNEE_ACCESS_DENIED_MESSAGE, details?: unknown) {
    super("FORBIDDEN", message, 403, details);
    this.name = "AssigneeAccessError";
  }
}

// The access actor behind a stored assignee, plus its display name.
export interface LiveAssignee {
  type: "user" | "agent";
  uuid: string;
  name: string | null;
}

export type AssigneeLookupClient = Pick<typeof prisma, "user" | "agent" | "agentInstance">;

// Resolve a stored (polymorphic) assignee to the actor whose project access
// decides it — `agent_instance` maps to its agent. Returns null when the
// assignee is DANGLING: no User / Agent / AgentInstance row in the company, the
// instance's agent row is gone, or the type is unknown. Used by the cascade
// move, which treats a dangling assignee as unassigned for the access check
// only (fix-idea-move-dangling-assignee D1). Claim/assign keep rejecting a
// non-existent assignee via assertAssigneeProjectAccess.
export async function resolveLiveAssignee(
  companyUuid: string,
  assignee: { type: string; uuid: string },
  client: AssigneeLookupClient = prisma,
): Promise<LiveAssignee | null> {
  if (assignee.type === "user") {
    const user = await client.user.findFirst({
      where: { uuid: assignee.uuid, companyUuid },
      select: { name: true },
    });
    return user ? { type: "user", uuid: assignee.uuid, name: user.name ?? null } : null;
  }
  let agentUuid: string;
  if (assignee.type === "agent") {
    agentUuid = assignee.uuid;
  } else if (assignee.type === "agent_instance") {
    const instance = await client.agentInstance.findFirst({
      where: { uuid: assignee.uuid, companyUuid },
      select: { agentUuid: true },
    });
    if (!instance) return null;
    agentUuid = instance.agentUuid;
  } else {
    return null;
  }
  const agent = await client.agent.findFirst({
    where: { uuid: agentUuid, companyUuid },
    select: { name: true },
  });
  return agent ? { type: "agent", uuid: agentUuid, name: agent.name } : null;
}

// Reject an assignment unless the ASSIGNEE (not the caller) has `editor`
// access to the project. Users by membership, agents via their owner (ownerless
// agents only on public projects), agent_instance via its agent. Public
// projects floor every company actor at editor, so behaviour there is unchanged.
export async function assertAssigneeProjectAccess(
  companyUuid: string,
  assignee: { type: string; uuid: string },
  projectUuid: string,
): Promise<void> {
  // A public project's editor floor is not proof that this is a live user.
  // Keep historical resolution separate from eligibility for a new assignment.
  if (assignee.type === "user") {
    const user = await prisma.user.findFirst({
      where: { uuid: assignee.uuid, companyUuid, status: "active", deletedAt: null },
      select: { uuid: true },
    });
    if (!user) throw new AssigneeAccessError();
  }
  let actor = assignee;
  if (assignee.type === "agent_instance") {
    const instance = await prisma.agentInstance.findFirst({
      where: { uuid: assignee.uuid, companyUuid },
      select: { agentUuid: true },
    });
    if (!instance) throw new AssigneeAccessError();
    actor = { type: "agent", uuid: instance.agentUuid };
  }
  const allowed = await canActorAccessProject(companyUuid, actor, projectUuid, "editor");
  if (!allowed) throw new AssigneeAccessError();
}

// ===== Internal Helper Functions =====

// Resolve the polymorphic assignee for a claim/assign, honoring an optional
// durable AgentInstance override pin (add-agent-instance-addressing). When
// `instanceUuid` is given we VALIDATE it belongs to `companyUuid` (rejecting a
// pin to a foreign-company instance) and persist the assignment as the TASK
// ROW's own assigneeType="agent_instance"/assigneeUuid=<instance uuid>;
// otherwise the caller's own `assigneeType`/`assigneeUuid` are returned
// unchanged (an un-pinned task whose wake-time instance is inherited from the
// root idea by the wake path in T6, never resolved here).
async function resolveTaskAssigneeFields(
  companyUuid: string,
  assigneeType: string,
  assigneeUuid: string,
  instanceUuid?: string | null,
): Promise<{ assigneeType: string; assigneeUuid: string; accessActor: { type: string; uuid: string } }> {
  if (!instanceUuid) {
    return { assigneeType, assigneeUuid, accessActor: { type: assigneeType, uuid: assigneeUuid } };
  }
  const instance = await prisma.agentInstance.findFirst({
    where: { uuid: instanceUuid, companyUuid },
    select: { uuid: true, agentUuid: true },
  });
  if (!instance) {
    // Company-scoped: a non-existent OR foreign-company instance is rejected.
    throw new Error("Agent instance not found");
  }
  // Project access for a pinned instance is decided by the agent it belongs to.
  return {
    assigneeType: "agent_instance",
    assigneeUuid: instance.uuid,
    accessActor: { type: "agent", uuid: instance.agentUuid },
  };
}

function normalizeAssignmentProvenance(
  assignedByType?: "user" | "agent" | null,
  assignedByUuid?: string | null,
): {
  assignedByType?: "user" | "agent";
  assignedByUuid?: string;
} {
  if (!assignedByType && !assignedByUuid) {
    return {};
  }
  if (!assignedByType || !assignedByUuid) {
    throw new Error("Assignment provenance type and UUID must be provided together");
  }
  return { assignedByType, assignedByUuid };
}

// Format a single Task into API response format
async function formatTaskResponse(
  task: {
    companyUuid: string;
    uuid: string;
    title: string;
    description: string | null;
    status: string;
    priority: string;
    storyPoints: number | null;
    acceptanceCriteria: string | null;
    assigneeType: string | null;
    assigneeUuid: string | null;
    assignedAt: Date | null;
    assignedByType: string | null;
    assignedByUuid: string | null;
    proposalUuid: string | null;
    ideaUuid?: string | null;
    createdByUuid: string;
    createdAt: Date;
    updatedAt: Date;
    project?: { uuid: string; name: string };
    dependsOn?: Array<{ dependsOn: { uuid: string; title: string; status: string } }>;
    dependedBy?: Array<{ task: { uuid: string; title: string; status: string } }>;
    acceptanceCriteriaItems?: Array<{ uuid: string; description: string; required: boolean; devStatus: string; devEvidence: string | null; devMarkedByType: string | null; devMarkedBy: string | null; devMarkedAt: Date | null; status: string; evidence: string | null; markedByType: string | null; markedBy: string | null; markedAt: Date | null; sortOrder: number }>;
  },
  commentCount: number = 0,
): Promise<TaskResponse> {
  const [assignee, createdBy] = await Promise.all([
    formatAssigneeComplete(
      task.assigneeType,
      task.assigneeUuid,
      task.assignedAt,
      task.assignedByUuid,
      task.assignedByType,
      task.companyUuid,
    ),
    formatCreatedBy(task.createdByUuid, undefined, task.companyUuid),
  ]);

  const dependsOn: TaskDependencyInfo[] = (task.dependsOn || []).map((d) => ({
    uuid: d.dependsOn.uuid,
    title: d.dependsOn.title,
    status: d.dependsOn.status,
  }));

  const dependedBy: TaskDependencyInfo[] = (task.dependedBy || []).map((d) => ({
    uuid: d.task.uuid,
    title: d.task.title,
    status: d.task.status,
  }));

  const criteriaItems = (task.acceptanceCriteriaItems || []).map(formatCriterionResponse);
  const { status: acceptanceStatus, summary: acceptanceSummary } = computeAcceptanceStatus(
    task.acceptanceCriteriaItems || [],
  );

  return {
    uuid: task.uuid,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    storyPoints: task.storyPoints,
    acceptanceCriteria: task.acceptanceCriteria,
    acceptanceCriteriaItems: criteriaItems,
    acceptanceStatus,
    acceptanceSummary,
    assignee,
    proposalUuid: task.proposalUuid,
    ideaUuid: task.ideaUuid ?? null,
    ...(task.project && { project: task.project }),
    createdBy,
    dependsOn,
    dependedBy,
    commentCount,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

// Batch format multiple tasks with bounded queries instead of per-task lookups.
type RawTaskForBatch = {
  companyUuid: string;
  uuid: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  storyPoints: number | null;
  acceptanceCriteria: string | null;
  assigneeType: string | null;
  assigneeUuid: string | null;
  assignedAt: Date | null;
  assignedByType: string | null;
  assignedByUuid: string | null;
  proposalUuid: string | null;
  ideaUuid?: string | null;
  createdByUuid: string;
  createdAt: Date;
  updatedAt: Date;
  project?: { uuid: string; name: string };
  dependsOn?: Array<{ dependsOn: { uuid: string; title: string; status: string } }>;
  dependedBy?: Array<{ task: { uuid: string; title: string; status: string } }>;
  acceptanceCriteriaItems?: Array<{ uuid: string; description: string; required: boolean; devStatus: string; devEvidence: string | null; devMarkedByType: string | null; devMarkedBy: string | null; devMarkedAt: Date | null; status: string; evidence: string | null; markedByType: string | null; markedBy: string | null; markedAt: Date | null; sortOrder: number }>;
};

async function formatTaskResponsesBatch(
  tasks: RawTaskForBatch[],
  commentCounts: Record<string, number>,
): Promise<TaskResponse[]> {
  if (tasks.length === 0) return [];

  // Collect all unique actors for batch resolution
  const actors: Array<{ type: string; uuid: string }> = [];
  const createdByUuids: string[] = [];
  const instanceUuids: string[] = [];

  for (const task of tasks) {
    if (task.assigneeType && task.assigneeUuid) {
      actors.push({ type: task.assigneeType, uuid: task.assigneeUuid });
      // An instance-pinned assignee also needs its (host, cwd) + owning agent for
      // the card render; collect its uuid for the batched instance lookup.
      if (task.assigneeType === "agent_instance") {
        instanceUuids.push(task.assigneeUuid);
      }
    }
    createdByUuids.push(task.createdByUuid);
  }

  // Batch queries instead of N * (3-5) individual queries
  const [actorNames, createdByMap, instanceInfoMap, assignedByActors] = await Promise.all([
    batchResolveActorIdentities(tasks[0].companyUuid, actors),
    batchFormatCreatedBy(createdByUuids, tasks[0].companyUuid),
    batchGetAssigneeInstanceInfo(instanceUuids),
    batchResolveAssignmentActors(
      tasks[0].companyUuid,
      tasks.map((task) => ({
        assignedByType: task.assignedByType,
        assignedByUuid: task.assignedByUuid,
      })),
    ),
  ]);

  // Build responses synchronously from lookup maps
  return tasks.map((task, taskIndex) => {
    let assignee: TaskResponse["assignee"] = null;
    if (task.assigneeType && task.assigneeUuid) {
      const identity = actorNames.get(`${task.assigneeType}:${task.assigneeUuid}`);
      if (identity) {
        const assignedBy = assignedByActors[taskIndex];
        const instanceInfo =
          task.assigneeType === "agent_instance"
            ? instanceInfoMap.get(task.assigneeUuid)
            : undefined;
        assignee = {
          ...identity,
          assignedAt: task.assignedAt?.toISOString() ?? null,
          assignedBy,
          ...(instanceInfo ? { instance: instanceInfo } : {}),
        };
      }
    }

    const createdBy = createdByMap.get(task.createdByUuid) ?? null;

    const dependsOn: TaskDependencyInfo[] = (task.dependsOn || []).map((d) => ({
      uuid: d.dependsOn.uuid,
      title: d.dependsOn.title,
      status: d.dependsOn.status,
    }));

    const dependedBy: TaskDependencyInfo[] = (task.dependedBy || []).map((d) => ({
      uuid: d.task.uuid,
      title: d.task.title,
      status: d.task.status,
    }));

    const criteriaItems = (task.acceptanceCriteriaItems || []).map(formatCriterionResponse);
    const { status: acceptanceStatus, summary: acceptanceSummary } = computeAcceptanceStatus(
      task.acceptanceCriteriaItems || [],
    );

    return {
      uuid: task.uuid,
      title: task.title,
      description: task.description,
      status: task.status,
      priority: task.priority,
      storyPoints: task.storyPoints,
      acceptanceCriteria: task.acceptanceCriteria,
      acceptanceCriteriaItems: criteriaItems,
      acceptanceStatus,
      acceptanceSummary,
      assignee,
      proposalUuid: task.proposalUuid,
      ideaUuid: task.ideaUuid ?? null,
      ...(task.project && { project: task.project }),
      createdBy,
      dependsOn,
      dependedBy,
      commentCount: commentCounts[task.uuid] ?? 0,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
    };
  });
}

// ===== Dependency relation include template =====

const dependencyInclude = {
  dependsOn: {
    select: {
      dependsOn: { select: { uuid: true, title: true, status: true } },
    },
  },
  dependedBy: {
    select: {
      task: { select: { uuid: true, title: true, status: true } },
    },
  },
  acceptanceCriteriaItems: {
    orderBy: { sortOrder: "asc" as const },
  },
} as const;

// ===== Service Methods =====

// List tasks query
export async function listTasks({
  companyUuid,
  projectUuid,
  skip,
  take,
  status,
  priority,
  proposalUuids,
  ideaUuid,
}: TaskListParams): Promise<{ tasks: TaskResponse[]; total: number }> {
  const where = {
    projectUuid,
    companyUuid,
    ...(status && { status }),
    ...(priority && { priority }),
    ...(proposalUuids && proposalUuids.length > 0 && { proposalUuid: { in: proposalUuids } }),
    ...(ideaUuid && { ideaUuid }),
  };

  const [rawTasks, total] = await Promise.all([
    prisma.task.findMany({
      where,
      skip,
      take,
      orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
      select: {
        uuid: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        storyPoints: true,
        acceptanceCriteria: true,
        companyUuid: true,
        assigneeType: true,
        assigneeUuid: true,
        assignedAt: true,
        assignedByType: true,
        assignedByUuid: true,
        proposalUuid: true,
        ideaUuid: true,
        createdByUuid: true,
        createdAt: true,
        updatedAt: true,
        ...dependencyInclude,
      },
    }),
    prisma.task.count({ where }),
  ]);

  // Batch-fetch comment counts for all tasks in one query
  const commentCounts = await batchCommentCounts(
    companyUuid,
    "task",
    rawTasks.map((t) => t.uuid),
  );

  // Batch format: 2 queries total instead of N * (3-4)
  const tasks = await formatTaskResponsesBatch(rawTasks, commentCounts);
  return { tasks, total };
}

// Get Task details
export async function getTask(
  companyUuid: string,
  uuid: string
): Promise<TaskResponse | null> {
  const task = await prisma.task.findFirst({
    where: { uuid, companyUuid },
    include: {
      project: { select: { uuid: true, name: true } },
      ...dependencyInclude,
    },
  });

  if (!task) return null;

  const commentCount = await prisma.comment.count({
    where: { companyUuid, targetType: "task", targetUuid: uuid },
  });

  return formatTaskResponse(task, commentCount);
}

// Get raw Task data by UUID (internal use, for permission checks etc.)
export async function getTaskByUuid(companyUuid: string, uuid: string) {
  return prisma.task.findFirst({
    where: { uuid, companyUuid },
  });
}

// ===== Direct Idea link (Quick Tasks) =====

export const TASK_IDEA_LINK_PROPOSAL_CONFLICT_MESSAGE = "A task linked to a proposal cannot also link to an idea directly";
export const TASK_IDEA_LINK_CROSS_PROJECT_MESSAGE = "Idea must be in the same project as the task";
export const TASK_IDEA_LINK_CONTAINER_MESSAGE = "Theme ideas cannot have tasks; link a child idea";

/**
 * Validate a Task → Idea direct link (link-quick-task-to-idea D2). The single
 * write-path guard, called from createTask / updateTask:
 *  1. ideaUuid null/undefined → valid (no link / clears the link)
 *  2. task carries a proposalUuid → reject (proposal tasks reach their Idea via the proposal)
 *  3. idea must exist in companyUuid → else 404
 *  4. idea.projectUuid must equal the task's projectUuid → else 400
 *  5. theme (container) ideas are rejected → 400
 *  6. any native idea status is allowed; linking never mutates the Idea row
 */
export async function assertValidTaskIdeaLink(
  companyUuid: string,
  link: { projectUuid: string; proposalUuid?: string | null; ideaUuid?: string | null },
  db: Pick<typeof prisma, "idea"> = prisma,
): Promise<void> {
  if (link.ideaUuid == null) return;
  if (link.proposalUuid) {
    throw new ApiError("BAD_REQUEST", TASK_IDEA_LINK_PROPOSAL_CONFLICT_MESSAGE, 400);
  }
  const idea = await db.idea.findFirst({
    where: { uuid: link.ideaUuid, companyUuid },
    select: { projectUuid: true, isContainer: true },
  });
  if (!idea) throw new ApiError("NOT_FOUND", "Idea not found", 404);
  if (idea.projectUuid !== link.projectUuid) {
    throw new ApiError("BAD_REQUEST", TASK_IDEA_LINK_CROSS_PROJECT_MESSAGE, 400);
  }
  if (idea.isContainer) {
    throw new ApiError("BAD_REQUEST", TASK_IDEA_LINK_CONTAINER_MESSAGE, 400);
  }
}

// Create Task
export async function createTask(params: TaskCreateParams): Promise<TaskResponse> {
  await assertValidTaskIdeaLink(params.companyUuid, {
    projectUuid: params.projectUuid,
    proposalUuid: params.proposalUuid,
    ideaUuid: params.ideaUuid,
  });
  const task = await prisma.task.create({
    data: {
      companyUuid: params.companyUuid,
      projectUuid: params.projectUuid,
      title: params.title,
      description: params.description,
      status: "open",
      priority: params.priority || "medium",
      storyPoints: params.storyPoints,
      acceptanceCriteria: params.acceptanceCriteria,
      proposalUuid: params.proposalUuid,
      ideaUuid: params.ideaUuid ?? null,
      createdByUuid: params.createdByUuid,
    },
    select: {
      uuid: true,
      title: true,
      description: true,
      status: true,
      priority: true,
      storyPoints: true,
      acceptanceCriteria: true,
      companyUuid: true,
      assigneeType: true,
      assigneeUuid: true,
      assignedAt: true,
      assignedByType: true,
      assignedByUuid: true,
      proposalUuid: true,
      ideaUuid: true,
      createdByUuid: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  eventBus.emitChange({ companyUuid: params.companyUuid, projectUuid: params.projectUuid, entityType: "task", entityUuid: task.uuid, action: "created" });

  return formatTaskResponse(task);
}

/**
 * Preserve the execution boundary independently of the task (and proposal) row.
 * Call only inside the execution/deletion transaction, holding the project lock.
 * Resolve every valid input Idea (proposal tasks) or the directly linked Idea
 * (Quick Tasks with `ideaUuid`); eligibility already rolls these facts up subtrees.
 */
async function preserveIdeaExecution(
  tx: ResearchDb,
  task: { uuid: string; companyUuid: string; projectUuid: string; proposalUuid: string | null; ideaUuid?: string | null },
  actorContext?: { actorType: string; actorUuid: string },
) {
  let candidateUuids: string[] = [];
  if (task.proposalUuid) {
    const proposal = await tx.proposal.findFirst({
      where: { uuid: task.proposalUuid, companyUuid: task.companyUuid, projectUuid: task.projectUuid, inputType: "idea" },
      select: { inputUuids: true },
    });
    if (Array.isArray(proposal?.inputUuids)) {
      candidateUuids = proposal.inputUuids.filter((id): id is string => typeof id === "string");
    }
  } else if (task.ideaUuid) {
    candidateUuids = [task.ideaUuid];
  }
  if (!candidateUuids.length) return;
  const ideas = await tx.idea.findMany({
    where: { companyUuid: task.companyUuid, projectUuid: task.projectUuid, uuid: { in: candidateUuids } },
    select: { uuid: true },
  });
  if (!ideas.length) return;
  const value = task.proposalUuid
    ? { taskUuid: task.uuid, proposalUuid: task.proposalUuid }
    : { taskUuid: task.uuid, ideaUuid: task.ideaUuid };
  await tx.activity.createMany({ data: ideas.map((idea) => ({
    companyUuid: task.companyUuid, projectUuid: task.projectUuid,
    targetType: "idea", targetUuid: idea.uuid, action: "execution_started",
    actorType: actorContext?.actorType ?? "system", actorUuid: actorContext?.actorUuid ?? "",
    value,
  })) });
}

// Update Task
export async function updateTask(
  uuid: string,
  data: TaskUpdateParams,
  actorContext?: { actorType: string; actorUuid: string }
): Promise<TaskResponse> {
  // If description is being updated and we have actor context, capture old description for mention diffing
  let oldDescription: string | null = null;
  if (data.description !== undefined && actorContext) {
    const existing = await prisma.task.findUnique({ where: { uuid }, select: { description: true } });
    oldDescription = existing?.description ?? null;
  }

  // If moving FROM to_verify to any status EXCEPT done, reset acceptance criteria
  // Wrapped in transaction to prevent TOCTOU race condition
  const task = await prisma.$transaction(async (tx) => {
    // Direct Idea link (D2): validate against the current row's project/proposal.
    if (data.ideaUuid !== undefined) {
      const linkAnchor = await tx.task.findUnique({
        where: { uuid },
        select: { companyUuid: true, projectUuid: true, proposalUuid: true },
      });
      if (linkAnchor) {
        await assertValidTaskIdeaLink(linkAnchor.companyUuid, {
          projectUuid: linkAnchor.projectUuid,
          proposalUuid: linkAnchor.proposalUuid,
          ideaUuid: data.ideaUuid,
        }, tx);
      }
    }
    if (data.status) {
      const anchor = await tx.task.findUnique({ where: { uuid }, select: { companyUuid: true, projectUuid: true } });
      if (anchor) {
        await lockResearchProject(tx, anchor.companyUuid, anchor.projectUuid);
        const current = await tx.task.findUnique({ where: { uuid } });
        // Route activity writes happen later: persist history atomically with execution.
        if (current && (EXECUTED_TASK_STATUSES.includes(data.status) || EXECUTED_TASK_STATUSES.includes(current.status))) {
          await tx.activity.create({ data: {
            companyUuid: anchor.companyUuid, projectUuid: anchor.projectUuid,
            targetType: "task", targetUuid: uuid, action: "execution_started",
            actorType: actorContext?.actorType ?? "system", actorUuid: actorContext?.actorUuid ?? "",
            value: { from: current.status, to: data.status },
          } });
          // Attribute to the post-update Idea link when this same call changes it.
          await preserveIdeaExecution(
            tx,
            data.ideaUuid !== undefined ? { ...current, ideaUuid: data.ideaUuid } : current,
            actorContext,
          );
        }
      }
    }
    if (data.status && data.status !== "done") {
      const current = await tx.task.findUnique({ where: { uuid }, select: { status: true } });
      if (current?.status === "to_verify") {
        await tx.acceptanceCriterion.updateMany({
          where: { taskUuid: uuid },
          data: {
            status: "pending",
            evidence: null,
            markedByType: null,
            markedBy: null,
            markedAt: null,
            devStatus: "pending",
            devEvidence: null,
            devMarkedByType: null,
            devMarkedBy: null,
            devMarkedAt: null,
          },
        });
      }
    }

    return tx.task.update({
      where: { uuid },
      data,
      include: {
        project: { select: { uuid: true, name: true } },
      },
    });
  });

  eventBus.emitChange({ companyUuid: task.companyUuid, projectUuid: task.project.uuid, entityType: "task", entityUuid: task.uuid, action: "updated" });

  // Process new @mentions in description (append-only: only new mentions)
  if (data.description !== undefined && actorContext && data.description) {
    processNewMentions(
      task.companyUuid,
      task.project.uuid,
      "task",
      task.uuid,
      task.title,
      oldDescription,
      data.description,
      actorContext.actorType,
      actorContext.actorUuid,
    ).catch((err) => logger.error({ err }, "Failed to process task mentions"));
  }

  return formatTaskResponse(task);
}

// Claim Task (atomic: only succeeds if status is "open" or "assigned")
// The atomic update is keyed on the task uuid + status guard; `companyUuid` is
// used to company-scope the optional instance-override validation.
export async function claimTask({
  taskUuid,
  companyUuid,
  assigneeType,
  assigneeUuid,
  assignedByUuid,
  assignedByType,
  instanceUuid,
  cwdSource,
  cwdHost,
  runtimeCwd,
}: TaskClaimParams): Promise<TaskResponse> {
  try {
    // Apply an optional durable instance override pin (validates company
    // ownership; may promote the row to assigneeType="agent_instance"). With no
    // override the assignee fields are written as-is — re-assigning without an
    // override therefore reverts a prior instance pin back to a plain agent.
    const resolved = await resolveTaskAssigneeFields(companyUuid, assigneeType, assigneeUuid, instanceUuid);
    const provenance = normalizeAssignmentProvenance(assignedByType, assignedByUuid);

    // The assignee must have editor access to the task's project (private
    // project isolation). A task outside this company reads as not claimable.
    const anchor = await prisma.task.findFirst({
      where: { uuid: taskUuid, companyUuid },
      select: { projectUuid: true },
    });
    if (!anchor) throw new AlreadyClaimedError("Task");
    await assertAssigneeProjectAccess(
      companyUuid,
      resolved.accessActor,
      anchor.projectUuid,
    );

    const task = await prisma.task.update({
      where: { uuid: taskUuid, status: { in: ["open", "assigned"] } },
      data: {
        status: "assigned",
        assigneeType: resolved.assigneeType,
        assigneeUuid: resolved.assigneeUuid,
        cwdSource: runtimeCwd && cwdSource?.trim() ? cwdSource : null,
        cwdHost: runtimeCwd ? cwdHost : null,
        runtimeCwd: runtimeCwd ?? null,
        assignedAt: new Date(),
        ...provenance,
      },
      include: {
        project: { select: { uuid: true, name: true } },
      },
    });

    eventBus.emitChange({ companyUuid: task.companyUuid, projectUuid: task.project.uuid, entityType: "task", entityUuid: task.uuid, action: "updated" });

    return formatTaskResponse(task);
  } catch (e: unknown) {
    if (isPrismaNotFound(e)) {
      throw new AlreadyClaimedError("Task");
    }
    throw e;
  }
}

// Release Task (atomic: only succeeds if status is "assigned")
export async function releaseTask(uuid: string): Promise<TaskResponse> {
  try {
    const task = await prisma.task.update({
      where: { uuid, status: "assigned" },
      data: {
        status: "open",
        assigneeType: null,
        assigneeUuid: null,
        cwdSource: null,
        cwdHost: null,
        runtimeCwd: null,
        assignedAt: null,
        assignedByType: null,
        assignedByUuid: null,
      },
      include: {
        project: { select: { uuid: true, name: true } },
      },
    });

    eventBus.emitChange({ companyUuid: task.companyUuid, projectUuid: task.project.uuid, entityType: "task", entityUuid: task.uuid, action: "updated" });

    return formatTaskResponse(task);
  } catch (e: unknown) {
    if (isPrismaNotFound(e)) {
      throw new NotClaimedError("Task");
    }
    throw e;
  }
}

// Delete Task
export async function deleteTask(uuid: string) {
  const task = await prisma.$transaction(async (tx) => {
    const anchor = await tx.task.findUnique({ where: { uuid }, select: { companyUuid: true, projectUuid: true } });
    if (anchor) {
      await lockResearchProject(tx, anchor.companyUuid, anchor.projectUuid);
      // Re-read after the lock: an execution/reopen may have committed while waiting.
      const current = await tx.task.findUnique({ where: { uuid } });
      if (current?.proposalUuid || current?.ideaUuid) {
        const history = await tx.activity.findMany({
          where: { companyUuid: current.companyUuid, projectUuid: current.projectUuid, targetType: "task", targetUuid: uuid },
          select: { action: true, value: true },
        });
        if (EXECUTED_TASK_STATUSES.includes(current.status) || history.some((a) => provesTaskExecution(a.action, a.value))) {
          await preserveIdeaExecution(tx, current);
        }
      }
    }
    return tx.task.delete({ where: { uuid } });
  });
  eventBus.emitChange({ companyUuid: task.companyUuid, projectUuid: task.projectUuid, entityType: "task", entityUuid: task.uuid, action: "deleted" });
  return task;
}

// Batch create Tasks (used for Proposal approval)
// Accepts a task list with draftUuids, returns { tasks, draftToTaskUuidMap }
export async function createTasksFromProposal(
  companyUuid: string,
  projectUuid: string,
  proposalUuid: string,
  createdByUuid: string,
  tasks: Array<{ uuid?: string; title: string; description?: string; priority?: string; storyPoints?: number; acceptanceCriteria?: string }>,
  tx?: TransactionClient
): Promise<{ tasks: TaskResponse[]; draftToTaskUuidMap: Map<string, string> }> {
  const db = tx ?? prisma;
  const draftToTaskUuidMap = new Map<string, string>();

  const createPromises = tasks.map((task) =>
    db.task.create({
      data: {
        companyUuid,
        projectUuid,
        title: task.title,
        description: task.description || null,
        status: "open",
        priority: task.priority || "medium",
        storyPoints: task.storyPoints || null,
        acceptanceCriteria: task.acceptanceCriteria || null,
        proposalUuid,
        createdByUuid,
      },
      select: {
        uuid: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        storyPoints: true,
        acceptanceCriteria: true,
        companyUuid: true,
        assigneeType: true,
        assigneeUuid: true,
        assignedAt: true,
        assignedByType: true,
        assignedByUuid: true,
        proposalUuid: true,
        ideaUuid: true,
        createdByUuid: true,
        createdAt: true,
        updatedAt: true,
      },
    })
  );

  const rawTasks = await Promise.all(createPromises);

  // Build draftUuid → taskUuid mapping
  for (let i = 0; i < tasks.length; i++) {
    if (tasks[i].uuid) {
      draftToTaskUuidMap.set(tasks[i].uuid!, rawTasks[i].uuid);
    }
  }

  const formattedTasks = await formatTaskResponsesBatch(rawTasks, {});
  return { tasks: formattedTasks, draftToTaskUuidMap };
}

// ===== Acceptance Criteria CRUD =====

// Bulk create acceptance criteria for a task (used by proposal approval flow)
export async function createAcceptanceCriteria(
  taskUuid: string,
  items: Array<{ description: string; required?: boolean; sortOrder?: number }>,
): Promise<AcceptanceCriterionResponse[]> {
  if (items.length === 0) return [];

  const createPromises = items.map((item, index) =>
    prisma.acceptanceCriterion.create({
      data: {
        taskUuid,
        description: item.description,
        required: item.required ?? true,
        sortOrder: item.sortOrder ?? index,
      },
    })
  );

  const created = await Promise.all(createPromises);
  return created.map(formatCriterionResponse);
}

// Replace a task's acceptance criteria with a new non-empty set, atomically.
// Used by chorus_update_task's AC-edit branch. The delete + recreate run in a
// single transaction so a partial failure can never leave the task with zero
// criteria — which would violate the "every task always has >=1 AC" invariant.
// Replacing discards any prior dev/admin verification marks (the definition of
// done changed, so prior checks no longer apply).
export async function replaceAcceptanceCriteria(
  companyUuid: string,
  taskUuid: string,
  items: AcceptanceCriteriaItemInput[],
): Promise<AcceptanceCriterionResponse[]> {
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  if (!hasNonEmptyAcceptanceCriteria(items)) {
    throw new Error(ACCEPTANCE_CRITERIA_REQUIRED_MESSAGE);
  }
  const normalized = normalizeAcceptanceCriteria(items);

  const created = await prisma.$transaction(async (tx) => {
    await tx.acceptanceCriterion.deleteMany({ where: { taskUuid } });
    if (normalized.length > 0) {
      await tx.acceptanceCriterion.createMany({
        data: normalized.map((item, index) => ({
          taskUuid,
          description: item.description,
          required: item.required,
          sortOrder: index,
        })),
      });
    }
    return tx.acceptanceCriterion.findMany({ where: { taskUuid }, orderBy: { sortOrder: "asc" } });
  });

  eventBus.emitChange({ companyUuid, projectUuid: task.projectUuid, entityType: "task", entityUuid: taskUuid, action: "updated" });
  return created.map(formatCriterionResponse);
}

// Admin/user marks verification status on acceptance criteria
export async function markAcceptanceCriteria(
  companyUuid: string,
  taskUuid: string,
  criteria: Array<{ uuid: string; status: "passed" | "failed"; evidence?: string }>,
  auth: { type: string; actorUuid: string },
): Promise<{ items: AcceptanceCriterionResponse[]; status: string; summary: AcceptanceSummary }> {
  // Validate task belongs to company
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  // Pre-validate all criterion UUIDs belong to this task
  const validUuids = new Set(
    (await prisma.acceptanceCriterion.findMany({ where: { taskUuid }, select: { uuid: true } })).map((r) => r.uuid),
  );
  for (const c of criteria) {
    if (!validUuids.has(c.uuid)) throw new Error(`Criterion ${c.uuid} does not belong to task ${taskUuid}`);
  }

  // Update each criterion
  for (const c of criteria) {
    await prisma.acceptanceCriterion.update({
      where: { uuid: c.uuid },
      data: {
        status: c.status,
        evidence: c.evidence ?? null,
        markedByType: auth.type,
        markedBy: auth.actorUuid,
        markedAt: new Date(),
      },
    });
  }

  // Notify UI of criteria change
  eventBus.emitChange({ companyUuid, projectUuid: task.projectUuid, entityType: "task", entityUuid: taskUuid, action: "updated" });

  // Return updated state
  return getAcceptanceStatus(companyUuid, taskUuid);
}

// Dev agent reports self-check on acceptance criteria
export async function reportCriteriaSelfCheck(
  companyUuid: string,
  taskUuid: string,
  criteria: Array<{ uuid: string; devStatus: "passed" | "failed"; devEvidence?: string }>,
  auth: { type: string; actorUuid: string },
): Promise<{ items: AcceptanceCriterionResponse[]; status: string; summary: AcceptanceSummary }> {
  // Validate task belongs to company
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  // Pre-validate all criterion UUIDs belong to this task
  const validUuids = new Set(
    (await prisma.acceptanceCriterion.findMany({ where: { taskUuid }, select: { uuid: true } })).map((r) => r.uuid),
  );
  for (const c of criteria) {
    if (!validUuids.has(c.uuid)) throw new Error(`Criterion ${c.uuid} does not belong to task ${taskUuid}`);
  }

  // Update each criterion
  for (const c of criteria) {
    await prisma.acceptanceCriterion.update({
      where: { uuid: c.uuid },
      data: {
        devStatus: c.devStatus,
        devEvidence: c.devEvidence ?? null,
        devMarkedByType: auth.type,
        devMarkedBy: auth.actorUuid,
        devMarkedAt: new Date(),
      },
    });
  }

  // Notify UI of criteria change
  eventBus.emitChange({ companyUuid, projectUuid: task.projectUuid, entityType: "task", entityUuid: taskUuid, action: "updated" });

  // Return updated state
  return getAcceptanceStatus(companyUuid, taskUuid);
}

// Reset a single acceptance criterion back to pending (admin/user undo)
export async function resetAcceptanceCriterion(
  companyUuid: string,
  taskUuid: string,
  criterionUuid: string,
): Promise<void> {
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  // Validate criterion belongs to this task
  const criterion = await prisma.acceptanceCriterion.findFirst({ where: { uuid: criterionUuid, taskUuid } });
  if (!criterion) throw new Error("Criterion not found for this task");

  await prisma.acceptanceCriterion.update({
    where: { uuid: criterionUuid },
    data: {
      status: "pending",
      evidence: null,
      markedByType: null,
      markedBy: null,
      markedAt: null,
    },
  });

  eventBus.emitChange({ companyUuid, projectUuid: task.projectUuid, entityType: "task", entityUuid: taskUuid, action: "updated" });
}

// Get acceptance status for a task
export async function getAcceptanceStatus(
  companyUuid: string,
  taskUuid: string,
): Promise<{ items: AcceptanceCriterionResponse[]; status: string; summary: AcceptanceSummary }> {
  // Validate task belongs to company
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  const rows = await prisma.acceptanceCriterion.findMany({
    where: { taskUuid },
    orderBy: { sortOrder: "asc" },
  });

  const items = rows.map(formatCriterionResponse);
  const { status, summary } = computeAcceptanceStatus(rows);

  return { items, status, summary };
}

// Check acceptance criteria gate for verify→done transition
/** Lightweight AC rows (required + verification status) for scope summaries. */
export async function listAcceptanceCriteriaStatus(
  taskUuid: string,
): Promise<Array<{ required: boolean; status: string }>> {
  return prisma.acceptanceCriterion.findMany({
    where: { taskUuid },
    select: { required: true, status: true },
  });
}

export async function checkAcceptanceCriteriaGate(
  taskUuid: string,
): Promise<{ allowed: boolean; reason?: string; summary?: AcceptanceSummary; unresolvedCriteria?: AcceptanceCriterionResponse[] }> {
  const rows = await prisma.acceptanceCriterion.findMany({
    where: { taskUuid },
    orderBy: { sortOrder: "asc" },
  });

  // No criteria rows = backward compat, allow transition
  if (rows.length === 0) {
    return { allowed: true };
  }

  const requiredRows = rows.filter((r) => r.required);
  const allRequiredPassed = requiredRows.every((r) => r.status === "passed");

  if (allRequiredPassed) {
    return { allowed: true };
  }

  const { summary } = computeAcceptanceStatus(rows);

  // Return unresolved criteria — required items that are not passed (these block the gate)
  const unresolved = rows
    .filter((r) => r.required && r.status !== "passed")
    .map(formatCriterionResponse);

  return {
    allowed: false,
    reason: `Not all required acceptance criteria are passed. Required: ${summary.required}, Passed: ${summary.requiredPassed}, Failed: ${summary.requiredFailed}, Pending: ${summary.requiredPending}`,
    summary,
    unresolvedCriteria: unresolved,
  };
}

// ===== Mention Processing (append-only) =====

// Process new @mentions by diffing old vs new content
async function processNewMentions(
  companyUuid: string,
  projectUuid: string,
  sourceType: "task" | "idea",
  sourceUuid: string,
  entityTitle: string,
  oldContent: string | null,
  newContent: string,
  actorType: string,
  actorUuid: string,
): Promise<void> {
  const oldMentions = oldContent ? mentionService.parseMentions(oldContent) : [];
  const newMentions = mentionService.parseMentions(newContent);

  // Find only truly new mentions (not in old set)
  const oldKeys = new Set(oldMentions.map((m) => `${m.type}:${m.uuid}`));
  const brandNewMentions = newMentions.filter((m) => !oldKeys.has(`${m.type}:${m.uuid}`));

  if (brandNewMentions.length === 0) return;

  await mentionService.createMentions({
    companyUuid,
    sourceType,
    sourceUuid,
    content: newContent,
    excludeMentions: oldMentions,
    actorType,
    actorUuid,
    projectUuid,
    entityTitle,
  });

  // Log activity for each new mention
  for (const mention of brandNewMentions) {
    if (mention.type === actorType && mention.uuid === actorUuid) continue;
    await activityService.createActivity({
      companyUuid,
      projectUuid,
      targetType: sourceType,
      targetUuid: sourceUuid,
      actorType,
      actorUuid,
      action: "mentioned",
      value: {
        mentionedType: mention.type,
        mentionedUuid: mention.uuid,
        mentionedName: mention.displayName,
        sourceType,
        sourceUuid,
      },
    });
  }
}

// ===== Dependency Management =====

// DFS cycle detection: check if targetUuid is reachable from startUuid via existing edges
async function wouldCreateCycle(
  startUuid: string,
  targetUuid: string
): Promise<boolean> {
  // Get all dependency edges within the project
  const allDeps = await prisma.taskDependency.findMany({
    select: { taskUuid: true, dependsOnUuid: true },
  });

  // Build adjacency list: taskUuid depends on dependsOnUuid
  // If adding edge: taskUuid=targetUuid -> dependsOnUuid=startUuid
  // Need to check if startUuid can reach targetUuid via existing edges
  const adjacency = new Map<string, string[]>();
  for (const dep of allDeps) {
    if (!adjacency.has(dep.taskUuid)) {
      adjacency.set(dep.taskUuid, []);
    }
    adjacency.get(dep.taskUuid)!.push(dep.dependsOnUuid);
  }

  // DFS from startUuid following existing edges (taskUuid -> dependsOnUuid)
  const visited = new Set<string>();
  const stack = [startUuid];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === targetUuid) return true;
    if (visited.has(current)) continue;
    visited.add(current);

    const neighbors = adjacency.get(current) || [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        stack.push(neighbor);
      }
    }
  }

  return false;
}

// Add task dependency
export async function addTaskDependency(
  companyUuid: string,
  taskUuid: string,
  dependsOnUuid: string
): Promise<{ taskUuid: string; dependsOnUuid: string; createdAt: Date }> {
  // Cannot depend on itself
  if (taskUuid === dependsOnUuid) {
    throw new Error("A task cannot depend on itself");
  }

  // Verify both tasks exist and belong to the same project
  const [task, dependsOnTask] = await Promise.all([
    prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } }),
    prisma.task.findFirst({ where: { uuid: dependsOnUuid, companyUuid } }),
  ]);

  if (!task) throw new Error("Task not found");
  if (!dependsOnTask) throw new Error("Dependency task not found");

  if (task.projectUuid !== dependsOnTask.projectUuid) {
    throw new Error("Tasks must belong to the same project");
  }

  // Cycle detection: if adding the edge taskUuid -> dependsOnUuid,
  // check if dependsOnUuid can reach taskUuid via existing edges (forming a cycle)
  const cycleDetected = await wouldCreateCycle(dependsOnUuid, taskUuid);
  if (cycleDetected) {
    throw new Error("Adding this dependency would create a cycle");
  }

  const dep = await prisma.taskDependency.create({
    data: { taskUuid, dependsOnUuid },
  });

  // Notify live consumers (project Resource Graph + any other list/canvas
  // tracking the task DAG) that the dependency set changed. We use the
  // existing `task:updated` channel — same shape every other task mutation
  // already emits — rather than introducing a new event type. Emitting for
  // BOTH endpoints lets a per-entity subscriber (`useRealtimeEntityEvent`)
  // wake on either side of the edge; entity-type subscribers see a single
  // type and de-dup naturally.
  eventBus.emitChange({
    companyUuid: task.companyUuid,
    projectUuid: task.projectUuid,
    entityType: "task",
    entityUuid: taskUuid,
    action: "updated",
  });
  eventBus.emitChange({
    companyUuid: dependsOnTask.companyUuid,
    projectUuid: dependsOnTask.projectUuid,
    entityType: "task",
    entityUuid: dependsOnUuid,
    action: "updated",
  });

  return { taskUuid: dep.taskUuid, dependsOnUuid: dep.dependsOnUuid, createdAt: dep.createdAt };
}

// Remove task dependency
export async function removeTaskDependency(
  companyUuid: string,
  taskUuid: string,
  dependsOnUuid: string
): Promise<void> {
  // Verify task belongs to this company
  const task = await prisma.task.findFirst({ where: { uuid: taskUuid, companyUuid } });
  if (!task) throw new Error("Task not found");

  // Look up the other endpoint so we can emit for both (and to fence
  // cross-project / cross-company removal — symmetry with addTaskDependency).
  const dependsOnTask = await prisma.task.findFirst({
    where: { uuid: dependsOnUuid, companyUuid },
  });

  await prisma.taskDependency.deleteMany({
    where: { taskUuid, dependsOnUuid },
  });

  // Mirror addTaskDependency: emit `task:updated` for both endpoints so the
  // Resource Graph (and other live consumers of the task DAG) re-fetch and
  // the removed edge disappears in real time. We emit for the dependsOn
  // endpoint only when it was resolvable in the caller's company — a
  // dangling dependsOnUuid (already deleted task, cross-company) skips the
  // second emit but still emits for the surviving task.
  eventBus.emitChange({
    companyUuid: task.companyUuid,
    projectUuid: task.projectUuid,
    entityType: "task",
    entityUuid: taskUuid,
    action: "updated",
  });
  if (dependsOnTask) {
    eventBus.emitChange({
      companyUuid: dependsOnTask.companyUuid,
      projectUuid: dependsOnTask.projectUuid,
      entityType: "task",
      entityUuid: dependsOnUuid,
      action: "updated",
    });
  }
}

// Get task dependencies
export async function getTaskDependencies(
  companyUuid: string,
  taskUuid: string
): Promise<{ dependsOn: TaskDependencyInfo[]; dependedBy: TaskDependencyInfo[] }> {
  const task = await prisma.task.findFirst({
    where: { uuid: taskUuid, companyUuid },
    include: dependencyInclude,
  });

  if (!task) throw new Error("Task not found");

  return {
    dependsOn: task.dependsOn.map((d) => ({
      uuid: d.dependsOn.uuid,
      title: d.dependsOn.title,
      status: d.dependsOn.status,
    })),
    dependedBy: task.dependedBy.map((d) => ({
      uuid: d.task.uuid,
      title: d.task.title,
      status: d.task.status,
    })),
  };
}

// Get unblocked tasks (all dependencies are resolved)
export async function getUnblockedTasks({
  companyUuid,
  projectUuid,
  proposalUuids,
  skip,
  take,
}: {
  companyUuid: string;
  projectUuid: string;
  proposalUuids?: string[];
  skip?: number;
  take?: number;
}): Promise<{ tasks: TaskResponse[]; total: number }> {
  const where = {
    projectUuid,
    companyUuid,
    status: { in: ["open", "assigned"] },
    ...(proposalUuids && proposalUuids.length > 0 && { proposalUuid: { in: proposalUuids } }),
    // Exclude tasks that have any dependency NOT in done/closed
    NOT: {
      dependsOn: {
        some: {
          dependsOn: {
            status: { notIn: ["done", "closed"] },
          },
        },
      },
    },
  };

  const [rawTasks, total] = await Promise.all([
    prisma.task.findMany({
      where,
      skip,
      take,
      orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
      select: {
        uuid: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        storyPoints: true,
        acceptanceCriteria: true,
        companyUuid: true,
        assigneeType: true,
        assigneeUuid: true,
        assignedAt: true,
        assignedByType: true,
        assignedByUuid: true,
        proposalUuid: true,
        ideaUuid: true,
        createdByUuid: true,
        createdAt: true,
        updatedAt: true,
        ...dependencyInclude,
      },
    }),
    prisma.task.count({ where }),
  ]);

  const commentCounts = await batchCommentCounts(
    companyUuid,
    "task",
    rawTasks.map((t) => t.uuid),
  );

  // Batch format: 2 queries total instead of N * (3-4)
  const tasks = await formatTaskResponsesBatch(rawTasks, commentCounts);
  return { tasks, total };
}

// Blocker info for unresolved dependencies
export interface BlockerInfo {
  uuid: string;
  title: string;
  status: string;
  assignee: { type: string; uuid: string; name: string; avatarSeed?: string | null } | null;
  sessionCheckin: { sessionUuid: string; sessionName: string } | null;
}

// Check if all dependencies of a task are resolved (done or closed)
export async function checkDependenciesResolved(
  taskUuid: string
): Promise<{ resolved: boolean; blockers: BlockerInfo[] }> {
  const deps = await prisma.taskDependency.findMany({
    where: { taskUuid },
    select: {
      dependsOn: {
        select: {
          companyUuid: true,
          uuid: true,
          title: true,
          status: true,
          assigneeType: true,
          assigneeUuid: true,
        },
      },
    },
  });

  if (deps.length === 0) {
    return { resolved: true, blockers: [] };
  }

  const unresolvedDeps = deps.filter(
    (d) => d.dependsOn.status !== "done" && d.dependsOn.status !== "closed"
  );

  if (unresolvedDeps.length === 0) {
    return { resolved: true, blockers: [] };
  }

  // Get assignee names and session checkins for unresolved deps
  const unresolvedUuids = unresolvedDeps.map((d) => d.dependsOn.uuid);

  const [checkins, actorNames] = await Promise.all([
    prisma.sessionTaskCheckin.findMany({
      where: {
        taskUuid: { in: unresolvedUuids },
        checkoutAt: null,
      },
      select: {
        taskUuid: true,
        sessionUuid: true,
        session: { select: { name: true } },
      },
    }),
    batchResolveActorIdentities(unresolvedDeps[0].dependsOn.companyUuid,
      unresolvedDeps
        .filter((d) => d.dependsOn.assigneeType && d.dependsOn.assigneeUuid)
        .map((d) => ({ type: d.dependsOn.assigneeType!, uuid: d.dependsOn.assigneeUuid! }))
    ),
  ]);

  // Build checkin lookup by taskUuid
  const checkinMap = new Map<string, { sessionUuid: string; sessionName: string }>();
  for (const c of checkins) {
    checkinMap.set(c.taskUuid, { sessionUuid: c.sessionUuid, sessionName: c.session.name });
  }

  const blockers: BlockerInfo[] = unresolvedDeps.map((d) => {
    const task = d.dependsOn;
    let assignee: BlockerInfo["assignee"] = null;
    if (task.assigneeType && task.assigneeUuid) {
      const identity = actorNames.get(`${task.assigneeType}:${task.assigneeUuid}`);
      if (identity) {
        assignee = identity;
      }
    }

    return {
      uuid: task.uuid,
      title: task.title,
      status: task.status,
      assignee,
      sessionCheckin: checkinMap.get(task.uuid) ?? null,
    };
  });

  return { resolved: false, blockers };
}

// Get all task dependencies within a project (for DAG visualization)
export async function getProjectTaskDependencies(
  companyUuid: string,
  projectUuid: string
): Promise<{
  nodes: Array<{ uuid: string; title: string; status: string; priority: string; proposalUuid: string | null }>;
  edges: Array<{ from: string; to: string }>;
}> {
  const [tasks, dependencies] = await Promise.all([
    prisma.task.findMany({
      where: { companyUuid, projectUuid },
      select: { uuid: true, title: true, status: true, priority: true, proposalUuid: true },
    }),
    prisma.taskDependency.findMany({
      where: {
        task: { companyUuid, projectUuid },
      },
      select: { taskUuid: true, dependsOnUuid: true },
    }),
  ]);

  return {
    nodes: tasks.map((t) => ({
      uuid: t.uuid,
      title: t.title,
      status: t.status,
      priority: t.priority,
      proposalUuid: t.proposalUuid ?? null,
    })),
    edges: dependencies.map((d) => ({
      from: d.taskUuid,
      to: d.dependsOnUuid,
    })),
  };
}
