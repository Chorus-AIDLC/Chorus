// src/services/pending-actions.service.ts
// Pending Actions read model (openspec change add-pending-actions-view, D1–D5b).
//
// Derives "what is waiting on me" from the source resources on every call —
// there is no wait-item table, so an item exists exactly while its source row
// is still in its waiting state (D1):
//   proposal_pending    Proposal.status = pending
//   task_to_verify      Task.status = to_verify
//   elaboration_pending latest ElaborationRound of an Idea is pending_answers
//   exec_interrupted    DaemonExecution.status = interrupted, target not terminal
//   exec_failed_turn    latest DaemonSessionTurn of a session carries wakeError,
//                       session idea not terminal
//                       (terminal: task done/closed; proposal past draft/pending;
//                       idea closed or derivedStatus done; documents never)
//   agent_offline       agent has connection history, none effectively online,
//                       and unfinished assigned work (agent OR agent_instance)
//   swarm_plan_pending  SwarmRun.status = pending_confirmation (an agent-proposed
//                       plan card; add-swarm-run-single-agent §4). Handlers: the
//                       root Idea's requesters plus the main agent's owner.
//
// Handlers (D2): human-wait items go to the source Idea's requesters (creator
// when the uuid is a User — Idea has no createdByType — and the assigner when
// assignedByType = user); a Task with neither proposal nor idea falls back to
// its creator / assigner users. Execution items go to the agent owner. Every
// item is further limited to projects the viewer can access.
//
// Query budget: a fixed number of batched queries regardless of item count
// (plus one memoised access lookup per distinct project for action gating).

import { parseSessionAnchor } from "@/lib/session-anchor";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import type { AuthContext } from "@/types/auth";
import {
  accessibleProjectUuids,
  getProjectAccess,
  levelAtLeast,
} from "@/services/project-access.service";
import { isEffectivelyOnline } from "@/services/daemon-connection.service";
import { loadIdeaTaskContexts } from "@/services/idea-task-context.service";
import { computeIdeaDerivedStatus } from "@/services/idea.service";

/** A `swarm:<workerUuid>:<attempt>` worker attempt session (shared anchor parser). */
function isSwarmAttemptSession(sessionId: string | null | undefined): boolean {
  return !!sessionId && parseSessionAnchor(sessionId).kind === "swarm";
}

// ===== Module Contract (D3) =====

export type PendingItemType =
  | "proposal_pending"
  | "task_to_verify"
  | "elaboration_pending"
  | "exec_interrupted"
  | "exec_failed_turn"
  | "agent_offline"
  | "swarm_plan_pending";

export type PendingCategory = "human_wait" | "execution";

export type PendingActionKind =
  | "approve_proposal"
  | "reject_proposal"
  | "verify_task"
  | "reopen_task"
  | "answer_elaboration"
  | "open_session"
  | "confirm_swarm_plan"
  | "cancel_swarm_plan"
  | "open";

export interface PendingImpact {
  tasks?: number;
  documents?: number;
  unblockedTasks?: number;
  stalledItems?: number;
  ideaCanProceed?: boolean;
  workers?: number;
}

export interface PendingItem {
  key: string;
  type: PendingItemType;
  category: PendingCategory;
  projectUuid: string;
  projectName: string;
  entity: { type: "proposal" | "task" | "idea" | "agent"; uuid: string; title: string; href: string };
  reason: string;
  reasonParams?: Record<string, string | number>;
  waitingSince: string;
  version: string;
  actor?: { type: "user" | "agent"; uuid: string; name: string };
  evidence: Array<{ label: string; href: string }>;
  impact: PendingImpact;
  actions: PendingActionKind[];
  /** swarm_plan_pending only: the run to confirm / cancel. */
  swarmRun?: { uuid: string; planVersion: number; mode: string; goal: string };
}

export interface PendingCounts {
  total: number;
  byType: Record<PendingItemType, number>;
  byProject: Record<string, number>;
}

export const PENDING_ITEM_TYPES: readonly PendingItemType[] = [
  "proposal_pending",
  "task_to_verify",
  "elaboration_pending",
  "exec_interrupted",
  "exec_failed_turn",
  "agent_offline",
  "swarm_plan_pending",
];

export const PENDING_TYPE_GROUPS: Record<"approvals" | "elaboration" | "execution", PendingItemType[]> = {
  approvals: ["proposal_pending", "task_to_verify", "swarm_plan_pending"],
  elaboration: ["elaboration_pending"],
  execution: ["exec_interrupted", "exec_failed_turn", "agent_offline"],
};

const CATEGORY: Record<PendingItemType, PendingCategory> = {
  proposal_pending: "human_wait",
  task_to_verify: "human_wait",
  elaboration_pending: "human_wait",
  exec_interrupted: "execution",
  exec_failed_turn: "execution",
  agent_offline: "execution",
  swarm_plan_pending: "human_wait",
};

export function isPendingItemType(value: string): value is PendingItemType {
  return (PENDING_ITEM_TYPES as readonly string[]).includes(value);
}

/**
 * Parse a `type=` query value: comma-separated item types and/or group aliases
 * (approvals / elaboration / execution). Returns undefined for "no filter" and
 * null when any token is unknown.
 */
export function parsePendingTypes(raw: string | null | undefined): PendingItemType[] | undefined | null {
  if (!raw || raw.trim() === "" || raw === "all") return undefined;
  const out = new Set<PendingItemType>();
  for (const token of raw.split(",").map((t) => t.trim()).filter(Boolean)) {
    if (token in PENDING_TYPE_GROUPS) {
      for (const t of PENDING_TYPE_GROUPS[token as keyof typeof PENDING_TYPE_GROUPS]) out.add(t);
    } else if (isPendingItemType(token)) {
      out.add(token);
    } else {
      return null;
    }
  }
  return [...out];
}

export interface BuildPendingOptions {
  projectUuids?: string[];
  types?: PendingItemType[];
  /** Injected clock for deterministic liveness checks. */
  now?: number;
}

// ===== Helpers =====

const UNFINISHED_TASK_STATUSES = ["assigned", "in_progress"];
const RESOLVED_TASK_STATUSES = new Set(["done", "closed"]);
/** A Proposal still being worked on; anything else (approved/rejected/closed/revised) is terminal. */
const OPEN_PROPOSAL_STATUSES = new Set(["draft", "pending"]);

const projectHref = (projectUuid: string) => `/projects/${projectUuid}`;
const proposalHref = (projectUuid: string, uuid: string) => `${projectHref(projectUuid)}/proposals/${uuid}`;
const taskHref = (projectUuid: string, uuid: string) => `${projectHref(projectUuid)}/tasks/${uuid}`;
const ideaHref = (projectUuid: string, uuid: string) => `${projectHref(projectUuid)}/dashboard/${uuid}`;
const AGENT_HREF = "/settings";

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function jsonLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function impactWeight(impact: PendingImpact): number {
  return (impact.tasks ?? 0)
    + (impact.documents ?? 0)
    + (impact.unblockedTasks ?? 0)
    + (impact.stalledItems ?? 0)
    + (impact.ideaCanProceed ? 1 : 0)
    + (impact.workers ?? 0);
}

/** Oldest first; ties broken by total impact desc, then key for determinism. */
export function sortPendingItems(items: PendingItem[]): PendingItem[] {
  return [...items].sort((a, b) => {
    const t = Date.parse(a.waitingSince) - Date.parse(b.waitingSince);
    if (t !== 0) return t;
    const i = impactWeight(b.impact) - impactWeight(a.impact);
    if (i !== 0) return i;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

export function countPendingItems(items: PendingItem[]): PendingCounts {
  const byType = Object.fromEntries(PENDING_ITEM_TYPES.map((t) => [t, 0])) as Record<PendingItemType, number>;
  const byProject: Record<string, number> = {};
  for (const item of items) {
    byType[item.type] += 1;
    byProject[item.projectUuid] = (byProject[item.projectUuid] ?? 0) + 1;
  }
  return { total: items.length, byType, byProject };
}

interface IdeaRow {
  uuid: string;
  projectUuid: string;
  title: string;
  createdByUuid: string;
  assignedByType: string | null;
  assignedByUuid: string | null;
  status: string;
  elaborationStatus: string | null;
}

// ===== Handler resolution (D2) — shared with the proposal_submitted notification =====

interface HandlerLookups {
  ideaByUuid: Map<string, Pick<IdeaRow, "createdByUuid" | "assignedByType" | "assignedByUuid">>;
  docCreatorByUuid: Map<string, string>;
  isUserUuid: (uuid: string | null | undefined) => boolean;
}

/** An Idea's requesters: its creator when that uuid is a User, plus a user assigner. */
function ideaRequesterUuids(ideaUuid: string, lookups: HandlerLookups): string[] {
  const idea = lookups.ideaByUuid.get(ideaUuid);
  if (!idea) return [];
  const out: string[] = [];
  if (lookups.isUserUuid(idea.createdByUuid)) out.push(idea.createdByUuid);
  if (idea.assignedByType === "user" && idea.assignedByUuid) out.push(idea.assignedByUuid);
  return out;
}

/** A Proposal's handlers: its input Ideas' requesters, or its input Documents' user creators. */
function proposalRequesterUuids(p: { inputType: string; inputUuids: unknown }, lookups: HandlerLookups): Set<string> {
  const out = new Set<string>();
  for (const input of stringArray(p.inputUuids)) {
    if (p.inputType === "idea") for (const u of ideaRequesterUuids(input, lookups)) out.add(u);
    else if (p.inputType === "document") {
      const creator = lookups.docCreatorByUuid.get(input);
      if (creator && lookups.isUserUuid(creator)) out.add(creator);
    }
  }
  return out;
}

/**
 * The USER handlers of one Proposal — exactly the audience that sees its
 * `proposal_pending` item (never agents, never a broader project audience).
 * Used by the notification listener for `proposal_submitted`. Three small
 * batched queries at most, all scoped by companyUuid.
 */
export async function resolveProposalHandlerUserUuids(companyUuid: string, proposalUuid: string): Promise<string[]> {
  const proposal = await prisma.proposal.findFirst({
    where: { companyUuid, uuid: proposalUuid },
    select: { inputType: true, inputUuids: true },
  });
  if (!proposal) return [];
  const inputs = stringArray(proposal.inputUuids);
  if (inputs.length === 0 || (proposal.inputType !== "idea" && proposal.inputType !== "document")) return [];
  const [ideas, documents] = await Promise.all([
    proposal.inputType === "idea"
      ? prisma.idea.findMany({
          where: { companyUuid, uuid: { in: inputs } },
          select: { uuid: true, createdByUuid: true, assignedByType: true, assignedByUuid: true },
        })
      : Promise.resolve([]),
    proposal.inputType === "document"
      ? prisma.document.findMany({
          where: { companyUuid, uuid: { in: inputs } },
          select: { uuid: true, createdByUuid: true },
        })
      : Promise.resolve([]),
  ]);
  const candidates = new Set<string>();
  for (const i of ideas) {
    candidates.add(i.createdByUuid);
    if (i.assignedByType === "user" && i.assignedByUuid) candidates.add(i.assignedByUuid);
  }
  for (const d of documents) candidates.add(d.createdByUuid);
  if (candidates.size === 0) return [];
  const users = await prisma.user.findMany({
    where: { companyUuid, uuid: { in: [...candidates] } },
    select: { uuid: true },
  });
  const userSet = new Set(users.map((u) => u.uuid));
  const handlers = proposalRequesterUuids(proposal, {
    ideaByUuid: new Map(ideas.map((i) => [i.uuid, i])),
    docCreatorByUuid: new Map(documents.map((d) => [d.uuid, d.createdByUuid])),
    isUserUuid: (uuid) => !!uuid && userSet.has(uuid),
  });
  // Assigner uuids come from assignedByType="user"; still require a real user row.
  return [...handlers].filter((u) => userSet.has(u));
}

// ===== Main entry =====

export async function buildPendingItems(
  auth: AuthContext,
  options: BuildPendingOptions = {},
): Promise<PendingItem[]> {
  // The pending list is a per-human inbox: handlers are always users.
  if (auth.type !== "user") return [];
  const companyUuid = auth.companyUuid;
  const viewer = auth.actorUuid;
  const now = options.now ?? Date.now();
  const want = new Set<PendingItemType>(options.types ?? PENDING_ITEM_TYPES);
  if (want.size === 0) return [];

  let projects = await accessibleProjectUuids(auth);
  if (options.projectUuids) {
    const filter = new Set(options.projectUuids);
    projects = projects.filter((p) => filter.has(p));
  }
  if (projects.length === 0) return [];
  const projectSet = new Set(projects);
  const inProjects = { in: projects };
  const wantExec = want.has("exec_interrupted") || want.has("exec_failed_turn") || want.has("agent_offline");
  const wantSwarm = want.has("swarm_plan_pending");

  // ---- Phase 1: waiting source rows ----
  const [proposals, tasks, pendingRounds, ownedAgents, swarmRuns] = await Promise.all([
    want.has("proposal_pending")
      ? prisma.proposal.findMany({
          where: { companyUuid, projectUuid: inProjects, status: "pending" },
          select: {
            uuid: true, projectUuid: true, title: true, inputType: true, inputUuids: true,
            documentDrafts: true, taskDrafts: true, createdByUuid: true, createdByType: true, updatedAt: true,
          },
        })
      : Promise.resolve([]),
    want.has("task_to_verify")
      ? prisma.task.findMany({
          where: { companyUuid, projectUuid: inProjects, status: "to_verify" },
          select: {
            uuid: true, projectUuid: true, title: true, proposalUuid: true, ideaUuid: true,
            createdByUuid: true, assignedByType: true, assignedByUuid: true,
            assigneeType: true, assigneeUuid: true, updatedAt: true,
          },
        })
      : Promise.resolve([]),
    want.has("elaboration_pending")
      ? prisma.elaborationRound.findMany({
          where: { companyUuid, status: "pending_answers" },
          select: { ideaUuid: true },
        })
      : Promise.resolve([]),
    wantExec || wantSwarm
      ? prisma.agent.findMany({
          where: { companyUuid, ownerUuid: viewer },
          select: { uuid: true, name: true },
        })
      : Promise.resolve([]),
    wantSwarm
      ? prisma.swarmRun.findMany({
          where: { companyUuid, projectUuid: inProjects, status: "pending_confirmation" },
          select: {
            uuid: true, projectUuid: true, targetType: true, targetUuid: true, rootIdeaUuid: true,
            mainAgentUuid: true, mode: true, goal: true, planVersion: true, createdAt: true, updatedAt: true,
            workers: { select: { uuid: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  const ownedAgentUuids = ownedAgents.map((a) => a.uuid);
  const hasAgents = ownedAgentUuids.length > 0;
  const taskProposalUuids = [...new Set(tasks.map((t) => t.proposalUuid).filter((u): u is string => !!u))];
  const pendingRoundIdeaUuids = [...new Set(pendingRounds.map((r) => r.ideaUuid))];
  const documentInputUuids = [...new Set(proposals.filter((p) => p.inputType === "document").flatMap((p) => stringArray(p.inputUuids)))];

  // ---- Phase 2: handler inputs + execution sources ----
  const [taskProposals, allRounds, executions, failedSessions, connections, instances] = await Promise.all([
    taskProposalUuids.length > 0
      ? prisma.proposal.findMany({
          where: { companyUuid, uuid: { in: taskProposalUuids } },
          select: { uuid: true, inputType: true, inputUuids: true },
        })
      : Promise.resolve([]),
    pendingRoundIdeaUuids.length > 0
      ? prisma.elaborationRound.findMany({
          where: { companyUuid, ideaUuid: { in: pendingRoundIdeaUuids } },
          select: {
            uuid: true, ideaUuid: true, roundNumber: true, status: true,
            createdByType: true, createdByUuid: true, createdAt: true, updatedAt: true,
          },
        })
      : Promise.resolve([]),
    hasAgents && want.has("exec_interrupted")
      ? prisma.daemonExecution.findMany({
          where: { companyUuid, agentUuid: { in: ownedAgentUuids }, status: "interrupted" },
          select: {
            uuid: true, agentUuid: true, entityType: true, entityUuid: true, directIdeaUuid: true,
            interruptedReason: true, updatedAt: true, sessionId: true,
          },
        })
      : Promise.resolve([]),
    hasAgents && want.has("exec_failed_turn")
      ? prisma.daemonSession.findMany({
          where: {
            companyUuid,
            agentUuid: { in: ownedAgentUuids },
            turns: { some: { wakeError: { not: Prisma.DbNull } } },
          },
          select: {
            uuid: true, agentUuid: true, directIdeaUuid: true, title: true, sessionId: true,
            turns: {
              orderBy: { seq: "desc" },
              take: 1,
              select: { uuid: true, seq: true, wakeError: true, endedAt: true, createdAt: true },
            },
          },
        })
      : Promise.resolve([]),
    hasAgents && want.has("agent_offline")
      ? prisma.daemonConnection.findMany({
          where: { companyUuid, agentUuid: { in: ownedAgentUuids } },
          select: { agentUuid: true, status: true, lastSeenAt: true },
        })
      : Promise.resolve([]),
    hasAgents && want.has("agent_offline")
      ? prisma.agentInstance.findMany({
          where: { companyUuid, agentUuid: { in: ownedAgentUuids } },
          select: { uuid: true, agentUuid: true },
        })
      : Promise.resolve([]),
  ]);

  // Offline agents: ≥1 connection on record and none effectively online.
  const connectionsByAgent = new Map<string, { online: boolean; lastSeen: number }>();
  for (const c of connections) {
    const cur = connectionsByAgent.get(c.agentUuid) ?? { online: false, lastSeen: 0 };
    cur.online = cur.online || isEffectivelyOnline(c.status, c.lastSeenAt, now);
    cur.lastSeen = Math.max(cur.lastSeen, c.lastSeenAt.getTime());
    connectionsByAgent.set(c.agentUuid, cur);
  }
  const offlineAgentUuids = [...connectionsByAgent.entries()].filter(([, v]) => !v.online).map(([k]) => k);
  const offlineSet = new Set(offlineAgentUuids);
  const instanceToAgent = new Map(instances.filter((i) => offlineSet.has(i.agentUuid)).map((i) => [i.uuid, i.agentUuid]));
  const stalledAssigneeMatch = [
    ...(offlineAgentUuids.length > 0 ? [{ assigneeType: "agent", assigneeUuid: { in: offlineAgentUuids } }] : []),
    ...(instanceToAgent.size > 0 ? [{ assigneeType: "agent_instance", assigneeUuid: { in: [...instanceToAgent.keys()] } }] : []),
  ];

  // Latest round per idea; only the pending latest round makes an item.
  const roundsByIdea = new Map<string, typeof allRounds>();
  for (const r of allRounds) {
    const list = roundsByIdea.get(r.ideaUuid) ?? [];
    list.push(r);
    roundsByIdea.set(r.ideaUuid, list);
  }
  const latestPendingRounds = [...roundsByIdea.values()]
    .map((list) => ({
      latest: list.reduce((a, b) => (b.roundNumber > a.roundNumber ? b : a)),
      unanswered: list.filter((r) => r.status === "pending_answers").length,
    }))
    .filter(({ latest }) => latest.status === "pending_answers");

  // Turn sessions: keep only those whose LATEST turn carries a wakeError.
  // Swarm attempt sessions are excluded: their health lives in the swarm run modal
  // and the sweeper retries them automatically, so no human is waiting on them.
  const failedTurns = failedSessions
    .filter((s) => !isSwarmAttemptSession(s.sessionId))
    .map((s) => ({ session: s, turn: s.turns[0] }))
    .filter((x) => x.turn && x.turn.wakeError !== null && x.turn.wakeError !== undefined);

  // Entities referenced by executions.
  const execTaskUuids = new Set<string>();
  const execProposalUuids = new Set<string>();
  const execDocumentUuids = new Set<string>();
  const ideaUuids = new Set<string>();
  for (const e of executions) {
    if (e.entityType === "task") execTaskUuids.add(e.entityUuid);
    else if (e.entityType === "proposal") execProposalUuids.add(e.entityUuid);
    else if (e.entityType === "document") execDocumentUuids.add(e.entityUuid);
    else if (e.entityType === "idea") ideaUuids.add(e.entityUuid);
    if (e.directIdeaUuid) ideaUuids.add(e.directIdeaUuid);
  }
  for (const { session } of failedTurns) if (session.directIdeaUuid) ideaUuids.add(session.directIdeaUuid);
  for (const p of proposals) if (p.inputType === "idea") for (const u of stringArray(p.inputUuids)) ideaUuids.add(u);
  for (const p of taskProposals) if (p.inputType === "idea") for (const u of stringArray(p.inputUuids)) ideaUuids.add(u);
  const taskProposalDocUuids = taskProposals.filter((p) => p.inputType === "document").flatMap((p) => stringArray(p.inputUuids));
  for (const t of tasks) if (!t.proposalUuid && t.ideaUuid) ideaUuids.add(t.ideaUuid);
  for (const { latest } of latestPendingRounds) ideaUuids.add(latest.ideaUuid);
  for (const r of swarmRuns) ideaUuids.add(r.rootIdeaUuid);
  const docUuids = [...new Set([...documentInputUuids, ...taskProposalDocUuids, ...execDocumentUuids])];
  const dependencyRoots = [...new Set([...tasks.map((t) => t.uuid), ...execTaskUuids])];
  const proposalTaskUuids = tasks.map((t) => t.uuid);
  const instanceAssignees = [...new Set(tasks.filter((t) => t.assigneeType === "agent_instance" && t.assigneeUuid).map((t) => t.assigneeUuid!))];

  // ---- Phase 3: referenced entities, impact, waitingSince ----
  const [ideas, documents, execTasks, execProposals, dependents, activities, criteria, stalledTasks, stalledIdeas, assigneeInstances] = await Promise.all([
    ideaUuids.size > 0
      ? prisma.idea.findMany({
          where: { companyUuid, uuid: { in: [...ideaUuids] } },
          select: {
            uuid: true, projectUuid: true, title: true, createdByUuid: true, assignedByType: true, assignedByUuid: true,
            status: true, elaborationStatus: true,
          },
        })
      : Promise.resolve([] as IdeaRow[]),
    docUuids.length > 0
      ? prisma.document.findMany({
          where: { companyUuid, uuid: { in: docUuids } },
          select: { uuid: true, projectUuid: true, title: true, createdByUuid: true },
        })
      : Promise.resolve([]),
    execTaskUuids.size > 0
      ? prisma.task.findMany({
          where: { companyUuid, uuid: { in: [...execTaskUuids] } },
          select: { uuid: true, projectUuid: true, title: true, status: true },
        })
      : Promise.resolve([]),
    execProposalUuids.size > 0
      ? prisma.proposal.findMany({
          where: { companyUuid, uuid: { in: [...execProposalUuids] } },
          select: { uuid: true, projectUuid: true, title: true, status: true },
        })
      : Promise.resolve([]),
    dependencyRoots.length > 0
      ? prisma.taskDependency.findMany({
          where: { dependsOnUuid: { in: dependencyRoots }, task: { companyUuid } },
          select: { taskUuid: true, dependsOnUuid: true, task: { select: { status: true } } },
        })
      : Promise.resolve([]),
    proposals.length > 0 || tasks.length > 0
      ? prisma.activity.findMany({
          where: {
            companyUuid,
            OR: [
              ...(proposals.length > 0
                ? [{ targetType: "proposal", targetUuid: { in: proposals.map((p) => p.uuid) }, action: "submitted" }]
                : []),
              ...(tasks.length > 0
                ? [{ targetType: "task", targetUuid: { in: proposalTaskUuids }, action: { in: ["submitted", "status_changed"] } }]
                : []),
            ],
          },
          orderBy: { createdAt: "desc" },
          select: { targetType: true, targetUuid: true, action: true, value: true, createdAt: true },
        })
      : Promise.resolve([]),
    tasks.length > 0
      ? prisma.acceptanceCriterion.findMany({
          where: { taskUuid: { in: proposalTaskUuids } },
          select: { taskUuid: true, required: true, status: true, devStatus: true },
        })
      : Promise.resolve([]),
    stalledAssigneeMatch.length > 0
      ? prisma.task.findMany({
          where: { companyUuid, projectUuid: inProjects, status: { in: UNFINISHED_TASK_STATUSES }, OR: stalledAssigneeMatch },
          select: { uuid: true, projectUuid: true, assigneeType: true, assigneeUuid: true },
        })
      : Promise.resolve([]),
    stalledAssigneeMatch.length > 0
      ? prisma.idea.findMany({
          where: { companyUuid, projectUuid: inProjects, status: { not: "closed" }, OR: stalledAssigneeMatch },
          select: { uuid: true, projectUuid: true, status: true, elaborationStatus: true, assigneeType: true, assigneeUuid: true },
        })
      : Promise.resolve([]),
    instanceAssignees.length > 0
      ? prisma.agentInstance.findMany({
          where: { companyUuid, uuid: { in: instanceAssignees } },
          select: { uuid: true, agentUuid: true },
        })
      : Promise.resolve([]),
  ]);

  const ideaByUuid = new Map(ideas.map((i) => [i.uuid, i]));
  const instanceAgentOf = new Map(assigneeInstances.map((i) => [i.uuid, i.agentUuid]));

  // Dependents not yet finished, per root.
  const dependentsByRoot = new Map<string, string[]>();
  for (const d of dependents) {
    if (RESOLVED_TASK_STATUSES.has(d.task.status)) continue;
    const list = dependentsByRoot.get(d.dependsOnUuid) ?? [];
    list.push(d.taskUuid);
    dependentsByRoot.set(d.dependsOnUuid, list);
  }
  const toVerifyDependents = [...new Set(tasks.flatMap((t) => dependentsByRoot.get(t.uuid) ?? []))];

  // Who might be a user: idea creators, document creators, quick-task creators, actors.
  const maybeUserUuids = new Set<string>();
  for (const i of ideas) maybeUserUuids.add(i.createdByUuid);
  for (const d of documents) maybeUserUuids.add(d.createdByUuid);
  for (const t of tasks) if (!t.proposalUuid && !t.ideaUuid) maybeUserUuids.add(t.createdByUuid);
  const actorAgentUuids = new Set<string>();
  const noteActor = (type: string | null | undefined, uuid: string | null | undefined) => {
    if (!type || !uuid) return;
    if (type === "user") maybeUserUuids.add(uuid);
    else if (type === "agent") actorAgentUuids.add(uuid);
    else if (type === "agent_instance") {
      const agent = instanceAgentOf.get(uuid);
      if (agent) actorAgentUuids.add(agent);
    }
  };
  for (const p of proposals) noteActor(p.createdByType, p.createdByUuid);
  for (const t of tasks) noteActor(t.assigneeType, t.assigneeUuid);
  for (const { latest } of latestPendingRounds) noteActor(latest.createdByType, latest.createdByUuid);
  for (const r of swarmRuns) actorAgentUuids.add(r.mainAgentUuid);
  for (const a of ownedAgents) actorAgentUuids.delete(a.uuid); // names already known

  // Stalled ideas need derived status ≠ done; so do the ideas execution items
  // ran on (an exec item on a delivered Idea is no longer actionable). One
  // batched context load covers both.
  const execTargetIdeaUuids = new Set<string>();
  for (const e of executions) if (e.entityType === "idea") execTargetIdeaUuids.add(e.entityUuid);
  for (const { session } of failedTurns) if (session.directIdeaUuid) execTargetIdeaUuids.add(session.directIdeaUuid);
  const contextInputByUuid = new Map<string, { uuid: string; projectUuid: string }>();
  for (const i of stalledIdeas) contextInputByUuid.set(i.uuid, { uuid: i.uuid, projectUuid: i.projectUuid });
  for (const i of ideas) {
    if (execTargetIdeaUuids.has(i.uuid) && i.status !== "closed") contextInputByUuid.set(i.uuid, { uuid: i.uuid, projectUuid: i.projectUuid });
  }
  const stalledIdeaContextsInput = [...contextInputByUuid.values()];

  // ---- Phase 4: identity + dependency closure + idea contexts ----
  const [users, actorAgents, dependentDeps, ideaContexts] = await Promise.all([
    maybeUserUuids.size > 0
      ? prisma.user.findMany({
          where: { companyUuid, uuid: { in: [...maybeUserUuids] } },
          select: { uuid: true, name: true, email: true },
        })
      : Promise.resolve([]),
    actorAgentUuids.size > 0
      ? prisma.agent.findMany({
          where: { companyUuid, uuid: { in: [...actorAgentUuids] } },
          select: { uuid: true, name: true },
        })
      : Promise.resolve([]),
    toVerifyDependents.length > 0
      ? prisma.taskDependency.findMany({
          where: { taskUuid: { in: toVerifyDependents } },
          select: { taskUuid: true, dependsOnUuid: true, dependsOn: { select: { status: true } } },
        })
      : Promise.resolve([]),
    stalledIdeaContextsInput.length > 0
      ? loadIdeaTaskContexts(prisma, companyUuid, stalledIdeaContextsInput)
      : Promise.resolve(new Map()),
  ]);

  const userName = new Map(users.map((u) => [u.uuid, u.name || u.email || ""]));
  const agentName = new Map<string, string>([
    ...ownedAgents.map((a) => [a.uuid, a.name] as [string, string]),
    ...actorAgents.map((a) => [a.uuid, a.name] as [string, string]),
  ]);
  const isUserUuid = (uuid: string | null | undefined) => !!uuid && userName.has(uuid);

  const actorOf = (type: string | null | undefined, uuid: string | null | undefined): PendingItem["actor"] => {
    if (!type || !uuid) return undefined;
    if (type === "user") return isUserUuid(uuid) ? { type: "user", uuid, name: userName.get(uuid)! } : undefined;
    const agentUuid = type === "agent_instance" ? instanceAgentOf.get(uuid) : type === "agent" ? uuid : undefined;
    if (!agentUuid) return undefined;
    return { type: "agent", uuid: agentUuid, name: agentName.get(agentUuid) ?? "" };
  };

  // D2 requesters.
  const handlerLookups: HandlerLookups = {
    ideaByUuid,
    docCreatorByUuid: new Map(documents.map((d) => [d.uuid, d.createdByUuid])),
    isUserUuid,
  };
  const ideaRequesters = (ideaUuid: string) => ideaRequesterUuids(ideaUuid, handlerLookups);
  const proposalRequesters = (p: { inputType: string; inputUuids: unknown }) => proposalRequesterUuids(p, handlerLookups);

  // waitingSince for proposals/tasks (activities are createdAt desc → first hit wins).
  const submittedAt = new Map<string, Date>();
  for (const a of activities) {
    const k = `${a.targetType}:${a.targetUuid}`;
    if (submittedAt.has(k)) continue;
    if (a.targetType === "task" && a.action === "status_changed") {
      const status = (a.value as { status?: unknown } | null)?.status;
      if (status !== "to_verify") continue;
    }
    submittedAt.set(k, a.createdAt);
  }

  // Task unblock impact: dependents whose every OTHER dependency is resolved.
  const depsOfDependent = new Map<string, Array<{ dependsOnUuid: string; status: string }>>();
  for (const d of dependentDeps) {
    const list = depsOfDependent.get(d.taskUuid) ?? [];
    list.push({ dependsOnUuid: d.dependsOnUuid, status: d.dependsOn.status });
    depsOfDependent.set(d.taskUuid, list);
  }
  const unblockedCount = (taskUuid: string) =>
    (dependentsByRoot.get(taskUuid) ?? []).filter((dep) =>
      (depsOfDependent.get(dep) ?? []).every((d) => d.dependsOnUuid === taskUuid || RESOLVED_TASK_STATUSES.has(d.status)),
    ).length;

  // AC summary per task.
  const acByTask = new Map<string, { total: number; passed: number; devPassed: number; requiredUnmet: number }>();
  for (const c of criteria) {
    const s = acByTask.get(c.taskUuid) ?? { total: 0, passed: 0, devPassed: 0, requiredUnmet: 0 };
    s.total += 1;
    if (c.status === "passed") s.passed += 1;
    if (c.devStatus === "passed") s.devPassed += 1;
    if (c.required && c.status !== "passed") s.requiredUnmet += 1;
    acByTask.set(c.taskUuid, s);
  }

  // ---- Build items ----
  type Draft = Omit<PendingItem, "projectName" | "actions" | "category"> & { mutating: PendingActionKind[]; passive: PendingActionKind[] };
  const drafts: Draft[] = [];

  for (const p of proposals) {
    if (!proposalRequesters(p).has(viewer)) continue;
    const href = proposalHref(p.projectUuid, p.uuid);
    drafts.push({
      key: `proposal_pending:${p.uuid}`,
      type: "proposal_pending",
      projectUuid: p.projectUuid,
      entity: { type: "proposal", uuid: p.uuid, title: p.title, href },
      reason: "pending.reason.proposalPending",
      waitingSince: (submittedAt.get(`proposal:${p.uuid}`) ?? p.updatedAt).toISOString(),
      version: p.updatedAt.toISOString(),
      actor: actorOf(p.createdByType, p.createdByUuid),
      evidence: [
        { label: "pending.evidence.drafts", href },
        ...(p.inputType === "idea"
          ? stringArray(p.inputUuids)
              .map((u) => ideaByUuid.get(u))
              .filter((i): i is IdeaRow => !!i && projectSet.has(i.projectUuid))
              .map((i) => ({ label: "pending.evidence.sourceIdea", href: ideaHref(i.projectUuid, i.uuid) }))
          : []),
      ],
      impact: { tasks: jsonLength(p.taskDrafts), documents: jsonLength(p.documentDrafts) },
      mutating: ["approve_proposal", "reject_proposal"],
      passive: ["open"],
    });
  }

  const taskProposalByUuid = new Map(taskProposals.map((p) => [p.uuid, p]));
  for (const t of tasks) {
    let handlers: Set<string>;
    if (t.proposalUuid) {
      const source = taskProposalByUuid.get(t.proposalUuid);
      handlers = source ? proposalRequesters(source) : new Set();
    } else if (t.ideaUuid) {
      handlers = new Set(ideaRequesters(t.ideaUuid));
    } else {
      handlers = new Set<string>();
      if (isUserUuid(t.createdByUuid)) handlers.add(t.createdByUuid);
      if (t.assignedByType === "user" && t.assignedByUuid) handlers.add(t.assignedByUuid);
    }
    if (!handlers.has(viewer)) continue;
    const href = taskHref(t.projectUuid, t.uuid);
    const ac = acByTask.get(t.uuid) ?? { total: 0, passed: 0, devPassed: 0, requiredUnmet: 0 };
    drafts.push({
      key: `task_to_verify:${t.uuid}`,
      type: "task_to_verify",
      projectUuid: t.projectUuid,
      entity: { type: "task", uuid: t.uuid, title: t.title, href },
      reason: "pending.reason.taskToVerify",
      reasonParams: { acTotal: ac.total, acPassed: ac.passed, acDevPassed: ac.devPassed, acRequiredUnmet: ac.requiredUnmet },
      waitingSince: (submittedAt.get(`task:${t.uuid}`) ?? t.updatedAt).toISOString(),
      version: t.updatedAt.toISOString(),
      actor: actorOf(t.assigneeType, t.assigneeUuid),
      evidence: [
        { label: "pending.evidence.acceptanceCriteria", href },
        ...(t.proposalUuid ? [{ label: "pending.evidence.proposal", href: proposalHref(t.projectUuid, t.proposalUuid) }] : []),
      ],
      impact: { unblockedTasks: unblockedCount(t.uuid) },
      mutating: ["verify_task", "reopen_task"],
      passive: ["open"],
    });
  }

  for (const { latest, unanswered } of latestPendingRounds) {
    const idea = ideaByUuid.get(latest.ideaUuid);
    if (!idea || !projectSet.has(idea.projectUuid)) continue;
    if (!ideaRequesters(idea.uuid).includes(viewer)) continue;
    const href = ideaHref(idea.projectUuid, idea.uuid);
    drafts.push({
      key: `elaboration_pending:${idea.uuid}`,
      type: "elaboration_pending",
      projectUuid: idea.projectUuid,
      entity: { type: "idea", uuid: idea.uuid, title: idea.title, href },
      reason: "pending.reason.elaborationPending",
      reasonParams: { roundNumber: latest.roundNumber },
      waitingSince: latest.createdAt.toISOString(),
      version: latest.updatedAt.toISOString(),
      actor: actorOf(latest.createdByType, latest.createdByUuid),
      evidence: [{ label: "pending.evidence.elaboration", href }],
      impact: { ideaCanProceed: unanswered === 1 },
      mutating: ["answer_elaboration"],
      passive: ["open"],
    });
  }

  // Agent-proposed swarm plans (pending_confirmation). The item links to the root
  // Idea, whose drawer lists the run; confirm / cancel run through pending actions.
  const ownedAgentSet = new Set(ownedAgentUuids);
  for (const r of swarmRuns) {
    const idea = ideaByUuid.get(r.rootIdeaUuid);
    if (!idea || !projectSet.has(idea.projectUuid)) continue;
    if (!ownedAgentSet.has(r.mainAgentUuid) && !ideaRequesters(idea.uuid).includes(viewer)) continue;
    const href = ideaHref(idea.projectUuid, idea.uuid);
    const name = agentName.get(r.mainAgentUuid) ?? "";
    drafts.push({
      key: `swarm_plan_pending:${r.uuid}`,
      type: "swarm_plan_pending",
      projectUuid: r.projectUuid,
      entity: { type: "idea", uuid: idea.uuid, title: idea.title, href },
      reason: "pending.reason.swarmPlanPending",
      reasonParams: { agentName: name, mode: r.mode, workers: r.workers.length, goal: r.goal },
      waitingSince: r.createdAt.toISOString(),
      version: String(r.planVersion),
      actor: { type: "agent", uuid: r.mainAgentUuid, name },
      evidence: [{ label: "pending.evidence.swarmPlan", href }],
      impact: { workers: r.workers.length },
      mutating: ["confirm_swarm_plan", "cancel_swarm_plan"],
      passive: ["open"],
      swarmRun: { uuid: r.uuid, planVersion: r.planVersion, mode: r.mode, goal: r.goal },
    });
  }

  // Execution entity resolution (task / idea / proposal; document → its direct idea).
  const execEntity = new Map<string, { type: "task" | "idea" | "proposal"; uuid: string; projectUuid: string; title: string; href: string }>();
  for (const t of execTasks) execEntity.set(`task:${t.uuid}`, { type: "task", uuid: t.uuid, projectUuid: t.projectUuid, title: t.title, href: taskHref(t.projectUuid, t.uuid) });
  for (const p of execProposals) execEntity.set(`proposal:${p.uuid}`, { type: "proposal", uuid: p.uuid, projectUuid: p.projectUuid, title: p.title, href: proposalHref(p.projectUuid, p.uuid) });
  for (const i of ideas) execEntity.set(`idea:${i.uuid}`, { type: "idea", uuid: i.uuid, projectUuid: i.projectUuid, title: i.title, href: ideaHref(i.projectUuid, i.uuid) });

  // Reconcile with the target's business lifecycle: an interrupted execution or
  // failed turn stops being actionable once its target is finished. Task →
  // done/closed; Proposal → past draft/pending; Idea → closed or derivedStatus
  // done (status=elaborated alone is NOT terminal — delivery is still ahead).
  // Documents have no lifecycle, so their items stay until resumed.
  const execTaskStatus = new Map(execTasks.map((t) => [t.uuid, t.status]));
  const execProposalStatus = new Map(execProposals.map((p) => [p.uuid, p.status]));
  const ideaIsTerminal = (uuid: string): boolean => {
    const i = ideaByUuid.get(uuid);
    if (!i) return false;
    if (i.status === "closed") return true;
    return computeIdeaDerivedStatus(i, ideaContexts.get(uuid)).derivedStatus === "done";
  };
  const execTargetIsTerminal = (entityType: string, entityUuid: string): boolean => {
    if (entityType === "task") {
      const status = execTaskStatus.get(entityUuid);
      return !!status && RESOLVED_TASK_STATUSES.has(status);
    }
    if (entityType === "proposal") {
      const status = execProposalStatus.get(entityUuid);
      return !!status && !OPEN_PROPOSAL_STATUSES.has(status);
    }
    if (entityType === "idea") return ideaIsTerminal(entityUuid);
    return false;
  };

  for (const e of executions) {
    if (isSwarmAttemptSession(e.sessionId)) continue; // see failedTurns: swarm attempts self-heal
    if (execTargetIsTerminal(e.entityType, e.entityUuid)) continue;
    const entity = execEntity.get(`${e.entityType}:${e.entityUuid}`)
      ?? (e.directIdeaUuid ? execEntity.get(`idea:${e.directIdeaUuid}`) : undefined);
    if (!entity || !projectSet.has(entity.projectUuid)) continue;
    const sessionIdea = e.directIdeaUuid ? ideaByUuid.get(e.directIdeaUuid) : undefined;
    const sessionHref = sessionIdea ? ideaHref(sessionIdea.projectUuid, sessionIdea.uuid) : undefined;
    drafts.push({
      key: `exec_interrupted:${e.uuid}`,
      type: "exec_interrupted",
      projectUuid: entity.projectUuid,
      entity: { type: entity.type, uuid: entity.uuid, title: entity.title, href: entity.href },
      reason: "pending.reason.execInterrupted",
      reasonParams: { interruptedReason: e.interruptedReason ?? "unknown", agentName: agentName.get(e.agentUuid) ?? "" },
      waitingSince: e.updatedAt.toISOString(),
      version: e.updatedAt.toISOString(),
      actor: { type: "agent", uuid: e.agentUuid, name: agentName.get(e.agentUuid) ?? "" },
      evidence: [
        { label: "pending.evidence.execution", href: entity.href },
        ...(sessionHref ? [{ label: "pending.evidence.session", href: sessionHref }] : []),
      ],
      impact: { stalledItems: 1 + (entity.type === "task" ? (dependentsByRoot.get(entity.uuid)?.length ?? 0) : 0) },
      mutating: [],
      passive: sessionHref ? ["open_session", "open"] : ["open"],
    });
  }

  for (const { session, turn } of failedTurns) {
    // Ad-hoc sessions have no idea → no project to scope access by; skipped.
    const idea = session.directIdeaUuid ? ideaByUuid.get(session.directIdeaUuid) : undefined;
    if (!idea || !projectSet.has(idea.projectUuid)) continue;
    if (ideaIsTerminal(idea.uuid)) continue;
    const href = ideaHref(idea.projectUuid, idea.uuid);
    const at = turn.endedAt ?? turn.createdAt;
    const wakeError = turn.wakeError as { code?: unknown } | null;
    drafts.push({
      key: `exec_failed_turn:${turn.uuid}`,
      type: "exec_failed_turn",
      projectUuid: idea.projectUuid,
      entity: { type: "idea", uuid: idea.uuid, title: session.title || idea.title, href },
      reason: "pending.reason.execFailedTurn",
      reasonParams: {
        agentName: agentName.get(session.agentUuid) ?? "",
        ...(typeof wakeError?.code === "string" ? { errorCode: wakeError.code } : {}),
      },
      waitingSince: at.toISOString(),
      version: at.toISOString(),
      actor: { type: "agent", uuid: session.agentUuid, name: agentName.get(session.agentUuid) ?? "" },
      evidence: [{ label: "pending.evidence.session", href }],
      impact: { stalledItems: 1 },
      mutating: [],
      passive: ["open_session", "open"],
    });
  }

  if (offlineAgentUuids.length > 0) {
    const agentOfAssignee = (type: string | null, uuid: string | null) =>
      type === "agent" ? uuid : type === "agent_instance" && uuid ? instanceToAgent.get(uuid) ?? null : null;
    const stalledByAgent = new Map<string, Map<string, number>>();
    const bump = (agentUuid: string | null | undefined, projectUuid: string) => {
      if (!agentUuid || !offlineSet.has(agentUuid)) return;
      const byProject = stalledByAgent.get(agentUuid) ?? new Map<string, number>();
      byProject.set(projectUuid, (byProject.get(projectUuid) ?? 0) + 1);
      stalledByAgent.set(agentUuid, byProject);
    };
    for (const t of stalledTasks) bump(agentOfAssignee(t.assigneeType, t.assigneeUuid), t.projectUuid);
    for (const i of stalledIdeas) {
      if (computeIdeaDerivedStatus(i, ideaContexts.get(i.uuid)).derivedStatus === "done") continue;
      bump(agentOfAssignee(i.assigneeType, i.assigneeUuid), i.projectUuid);
    }
    for (const [agentUuid, byProject] of stalledByAgent) {
      // One item per agent, anchored on the project holding most of its stalled work.
      let anchor = "";
      let best = -1;
      let total = 0;
      for (const [projectUuid, n] of byProject) {
        total += n;
        if (n > best) {
          best = n;
          anchor = projectUuid;
        }
      }
      const lastSeen = new Date(connectionsByAgent.get(agentUuid)!.lastSeen).toISOString();
      const name = agentName.get(agentUuid) ?? "";
      drafts.push({
        key: `agent_offline:${agentUuid}`,
        type: "agent_offline",
        projectUuid: anchor,
        entity: { type: "agent", uuid: agentUuid, title: name, href: AGENT_HREF },
        reason: "pending.reason.agentOffline",
        reasonParams: { agentName: name, stalledItems: total },
        waitingSince: lastSeen,
        version: lastSeen,
        actor: { type: "agent", uuid: agentUuid, name },
        evidence: [{ label: "pending.evidence.agent", href: AGENT_HREF }],
        impact: { stalledItems: total },
        mutating: [],
        passive: ["open"],
      });
    }
  }

  if (drafts.length === 0) return [];

  // ---- Phase 5: project names + editor gating (D5b) ----
  const itemProjects = [...new Set(drafts.map((d) => d.projectUuid))];
  const mutatingProjects = [...new Set(drafts.filter((d) => d.mutating.length > 0).map((d) => d.projectUuid))];
  const [projectRows, editorFlags] = await Promise.all([
    prisma.project.findMany({
      where: { companyUuid, uuid: { in: itemProjects } },
      select: { uuid: true, name: true },
    }),
    Promise.all(
      mutatingProjects.map(async (p) => {
        const { project, level } = await getProjectAccess(auth, p);
        return [p, !!project && levelAtLeast(level, "editor")] as const;
      }),
    ),
  ]);
  const projectName = new Map(projectRows.map((p) => [p.uuid, p.name]));
  const canEdit = new Map(editorFlags);

  const items: PendingItem[] = drafts.map(({ mutating, passive, ...rest }) => ({
    ...rest,
    category: CATEGORY[rest.type],
    projectName: projectName.get(rest.projectUuid) ?? "",
    actions: [...(canEdit.get(rest.projectUuid) ? mutating : []), ...passive],
  }));

  return sortPendingItems(items);
}

/** List + counts — the GET /api/pending payload. */
export async function getPendingActions(
  auth: AuthContext,
  options: BuildPendingOptions = {},
): Promise<{ items: PendingItem[]; counts: PendingCounts }> {
  const items = await buildPendingItems(auth, options);
  return { items, counts: countPendingItems(items) };
}
