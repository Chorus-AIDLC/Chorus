// src/services/swarm-executor.service.ts
// add-swarm-cross-agent-delegation design §4 / §8 — Team-aware swarm executor recommendation.
//
// `recommendSwarmExecutors` fills every worker that has no executor, at propose / start time
// only (a confirmed plan is never rewritten by a later Team change). It reads the main agent's
// owner's project Team directly — whether or not the run's Idea is Team-managed — and does NOT
// go through `recommendIdeaTeamRole` (owner-only, `manual` on unmanaged Ideas, orchestrator
// fallbacks). Callers are server paths that already authorised the run; the read-only
// `listSwarmExecutors` checks itself that the caller is the target's main agent (MCP) or that
// agent's owner (REST).
//
//   kind = worker.kind ?? (writable ? development : research)
//   rolePool = members(role(kind)) ∪ members(worker)       research→product, development→development, review→review
//   cands = pool ∩ rolePool ∩ eligible ∩ online ∩ capable(mode)
//   empty → cands = pool ∩ eligible ∩ online ∩ capable(mode)  (fallback; never the orchestrator path)
//   unique minimum load → that agent (`recommended`); tie / none → the main agent (`default`)
//   load[pick] += 1  (in-plan virtual accounting)
//   no Team / paused Team → every unfilled worker gets the main agent (`default`)

import { prisma } from "@/lib/prisma";
import { isAgentOwnerEligible } from "@/lib/api-key";
import { AGENT_TEAM_ROLES, type AgentTeamRole } from "@/lib/agent-team-roles";
import type { AuthContext } from "@/types/auth";
import type { ProjectAgentTeamDto } from "@/types/project-agent-team";
import { canActorAccessProject, requireEntityAccess } from "@/services/project-access.service";
import { gitCommonDirOf, isEffectivelyOnline } from "@/services/daemon-connection.service";
import { enrichAgentLiveness, type Mentionable } from "@/services/mention.service";
import { getProjectAgentTeam } from "@/services/project-agent-team.service";
import { getIdeaTeamContext } from "@/services/idea-team.service";
import { SWARM_READONLY_ONLY_CAPABILITY, SWARM_WORKER_CAPABILITY } from "@/services/notification-turn";
import { resolveSwarmOwner } from "@/services/swarm-owner.service";
import {
  SWARM_TARGET_TYPES,
  SWARM_WORKER_KINDS,
  SwarmError,
  type SwarmExecutorSource,
  type SwarmMode,
  type SwarmTargetType,
  type SwarmWorkerKind,
} from "@/services/swarm-run.types";

export type SwarmTeamState = "none" | "active" | "paused";

/** The Team role whose members are preferred for a worker kind (`lead` is never used). */
export const KIND_ROLE: Record<SwarmWorkerKind, Exclude<AgentTeamRole, "lead" | "worker">> = {
  research: "product",
  development: "development",
  review: "review",
};

/** Recommendation reasons (recorded on the worker as `recommendReason`). */
export type SwarmRecommendReason =
  | "role_minimum_load"
  | "pool_fallback_minimum_load"
  | "main_agent_minimum_load"
  | "tie_main_agent"
  | "no_candidate"
  | "team_paused"
  | "no_team";

export interface SwarmExecutorCandidate {
  agentUuid: string;
  name: string;
  isMainAgent: boolean;
  /** Team roles the agent is listed in (owner's project Team). */
  teamRoles: AgentTeamRole[];
  /** Executor-eligible: owner is an active account and the agent can read the project. */
  eligible: boolean;
  online: boolean;
  /** An online connection declares `swarmWorker`. */
  swarmCapable: boolean;
  /** An online, non-readonly-only swarm connection on the main agent's host. */
  writableCapable: boolean;
  /** activeCount: running/queued executions + live swarm attempts as executor (0 when offline). */
  load: number;
  /** In an agent-proposed plan's default pool (main agent + Team `worker` members). */
  inDefaultPool: boolean;
}

export interface SwarmWorkerRecommendation {
  executorAgentUuid: string;
  executorSource: Exclude<SwarmExecutorSource, "plan">;
  /** The kind used for role selection (the plan's kind, or the mode default). */
  effectiveKind: SwarmWorkerKind;
  recommendReason: SwarmRecommendReason;
}

export interface RecommendSwarmExecutorsInput {
  companyUuid: string;
  projectUuid: string;
  mainAgentUuid: string;
  /** The run's root Idea: a managed, paused Idea pauses the recommendation. */
  rootIdeaUuid: string | null;
  mode: SwarmMode;
  /** The run's candidate pool (contains the main agent). */
  pool: readonly string[];
  /** The main agent's swarm host (`run.executionHost` / A's connection); writable delegates must share it. */
  executionHost: string | null;
  workers: ReadonlyArray<{ executorAgentUuid?: string | null; kind?: SwarmWorkerKind | null }>;
}

export interface RecommendSwarmExecutorsResult {
  teamState: SwarmTeamState;
  /** One entry per worker; null where the plan already names an executor. */
  workers: Array<SwarmWorkerRecommendation | null>;
}

interface ExecutorFacts {
  ownerUuid: string | null;
  teamState: SwarmTeamState;
  team: ProjectAgentTeamDto | null;
  candidates: Map<string, SwarmExecutorCandidate>;
}

/** The kind a worker counts as: its own, else development for writable / research for readonly runs. */
export function effectiveKind(kind: SwarmWorkerKind | null | undefined, mode: SwarmMode): SwarmWorkerKind {
  return kind ?? (mode === "writable" ? "development" : "research");
}

/** The owner's Team members usable for a kind: the kind's role plus `worker`, eligible in that role. */
function rolePool(team: ProjectAgentTeamDto, kind: SwarmWorkerKind): Set<string> {
  const members = [...team.roles[KIND_ROLE[kind]], ...team.roles.worker];
  return new Set(members.filter((member) => member.eligible).map((member) => member.agentUuid));
}

async function teamStateFor(
  companyUuid: string,
  ownerUuid: string,
  projectUuid: string,
  rootIdeaUuid: string | null,
): Promise<{ team: ProjectAgentTeamDto | null; teamState: SwarmTeamState }> {
  const ownerAuth: AuthContext = { type: "user", companyUuid, actorUuid: ownerUuid };
  const team = await getProjectAgentTeam(ownerAuth, projectUuid).catch(() => null);
  if (!team) return { team: null, teamState: "none" };
  if (rootIdeaUuid) {
    // A managed Idea whose Team automation is paused (orchestrator_ineligible) pauses
    // recommendations; an unmanaged Idea still recommends from the owner's Team.
    const context = await getIdeaTeamContext(ownerAuth, rootIdeaUuid).catch(() => null);
    if (context?.state === "paused") return { team, teamState: "paused" };
  }
  return { team, teamState: "active" };
}

/**
 * Facts about `agents` (all of the main agent's owner) for executor selection: Team roles,
 * executor eligibility, presence, swarm / writable capability and load.
 */
async function loadExecutorFacts(input: {
  companyUuid: string;
  projectUuid: string;
  mainAgentUuid: string;
  rootIdeaUuid: string | null;
  executionHost: string | null;
  agentUuids: readonly string[] | "owner";
}): Promise<ExecutorFacts> {
  const { companyUuid, projectUuid, mainAgentUuid } = input;
  const main = await prisma.agent.findFirst({
    where: { companyUuid, uuid: mainAgentUuid },
    select: { uuid: true, ownerUuid: true },
  });
  const ownerUuid = main?.ownerUuid ?? null;
  const { team, teamState } = ownerUuid
    ? await teamStateFor(companyUuid, ownerUuid, projectUuid, input.rootIdeaUuid)
    : { team: null, teamState: "none" as const };

  const where = input.agentUuids === "owner"
    ? (ownerUuid ? { companyUuid, ownerUuid } : { companyUuid, uuid: mainAgentUuid })
    : { companyUuid, uuid: { in: [...new Set([mainAgentUuid, ...input.agentUuids])] } };
  const agents = await prisma.agent.findMany({
    where, select: { uuid: true, name: true, ownerUuid: true, companyUuid: true }, orderBy: { name: "asc" },
  });
  // Only the main agent and agents of its owner can ever execute (assertExecutorsValid).
  const sameOwner = agents.filter((agent) => agent.uuid === mainAgentUuid || (ownerUuid !== null && agent.ownerUuid === ownerUuid));
  const uuids = sameOwner.map((agent) => agent.uuid);

  const presence: Mentionable[] = sameOwner.map((agent) => ({ uuid: agent.uuid, name: agent.name, type: "agent" }));
  await enrichAgentLiveness(companyUuid, presence);
  const connections = uuids.length === 0 ? [] : await prisma.daemonConnection.findMany({
    where: { companyUuid, agentUuid: { in: uuids }, capabilities: { has: SWARM_WORKER_CAPABILITY } },
    select: { agentUuid: true, status: true, lastSeenAt: true, host: true, capabilities: true },
  });
  const now = Date.now();
  const defaultPool = new Set([mainAgentUuid, ...(team?.roles.worker ?? []).map((member) => member.agentUuid)]);

  const isLiveWritable = (row: (typeof connections)[number]) =>
    isEffectivelyOnline(row.status, row.lastSeenAt, now) && !row.capabilities.includes(SWARM_READONLY_ONLY_CAPABILITY);
  // The repositories the main agent serves on the run host (each connection's reported
  // `gitCommonDir`). A delegate writes into the main agent's repository, so it must be on the
  // same host AND report one of these — the dispatcher otherwise fails it
  // `executor_repo_mismatch` (design §5), so listing it as writable would only invite that.
  const mainRepos = new Set(connections
    .filter((row) => row.agentUuid === mainAgentUuid && row.host === input.executionHost && isLiveWritable(row))
    .map((row) => gitCommonDirOf(row.capabilities))
    .filter((dir): dir is string => dir !== null));

  const candidates = new Map<string, SwarmExecutorCandidate>();
  for (const agent of sameOwner) {
    const live = connections.filter((row) => row.agentUuid === agent.uuid && isEffectivelyOnline(row.status, row.lastSeenAt, now));
    const writableRows = live.filter((row) => !row.capabilities.includes(SWARM_READONLY_ONLY_CAPABILITY));
    const isMainAgent = agent.uuid === mainAgentUuid;
    const writableCapable = isMainAgent
      ? writableRows.length > 0
      : input.executionHost !== null && writableRows.some((row) => {
        const repo = gitCommonDirOf(row.capabilities);
        return row.host === input.executionHost && repo !== null && mainRepos.has(repo);
      });
    const eligible = isMainAgent || ((await isAgentOwnerEligible(agent)) &&
      (await canActorAccessProject(companyUuid, { type: "agent", uuid: agent.uuid }, projectUuid, "viewer")));
    const liveness = presence.find((entry) => entry.uuid === agent.uuid);
    candidates.set(agent.uuid, {
      agentUuid: agent.uuid,
      name: agent.name,
      isMainAgent,
      teamRoles: team ? AGENT_TEAM_ROLES.filter((role) => team.roles[role].some((member) => member.agentUuid === agent.uuid)) : [],
      eligible,
      online: liveness?.online ?? false,
      swarmCapable: live.length > 0,
      writableCapable,
      load: liveness?.activeCount ?? 0,
      inDefaultPool: defaultPool.has(agent.uuid),
    });
  }
  return { ownerUuid, teamState, team, candidates };
}

function capable(candidate: SwarmExecutorCandidate, mode: SwarmMode): boolean {
  return candidate.eligible && candidate.online && (mode === "writable" ? candidate.writableCapable : candidate.swarmCapable);
}

/** Pure selection over loaded facts (exported for unit tests). `load` is mutated (in-plan accounting). */
export function selectExecutors(input: {
  mainAgentUuid: string;
  mode: SwarmMode;
  pool: readonly string[];
  teamState: SwarmTeamState;
  team: ProjectAgentTeamDto | null;
  candidates: ReadonlyMap<string, SwarmExecutorCandidate>;
  load: Map<string, number>;
  workers: ReadonlyArray<{ executorAgentUuid?: string | null; kind?: SwarmWorkerKind | null }>;
}): Array<SwarmWorkerRecommendation | null> {
  const { mainAgentUuid, mode, team, candidates, load } = input;
  const pool = [...new Set([mainAgentUuid, ...input.pool])];
  // Workers the plan already places count toward their executor's load first.
  for (const worker of input.workers) {
    if (worker.executorAgentUuid) load.set(worker.executorAgentUuid, (load.get(worker.executorAgentUuid) ?? 0) + 1);
  }
  return input.workers.map((worker) => {
    if (worker.executorAgentUuid) return null;
    const kind = effectiveKind(worker.kind, mode);
    const assign = (agentUuid: string, recommendReason: SwarmRecommendReason): SwarmWorkerRecommendation => {
      load.set(agentUuid, (load.get(agentUuid) ?? 0) + 1);
      return {
        executorAgentUuid: agentUuid,
        // The main agent is the default executor: a `default` worker follows a reassigned target.
        executorSource: agentUuid === mainAgentUuid ? "default" : "recommended",
        effectiveKind: kind,
        recommendReason,
      };
    };
    if (input.teamState === "none" || !team) return assign(mainAgentUuid, "no_team");
    if (input.teamState === "paused") return assign(mainAgentUuid, "team_paused");
    const usable = pool.filter((uuid) => {
      const candidate = candidates.get(uuid);
      return candidate !== undefined && capable(candidate, mode);
    });
    const roleMembers = rolePool(team, kind);
    let picks = usable.filter((uuid) => roleMembers.has(uuid));
    let fallback = false;
    if (picks.length === 0) {
      picks = usable;
      fallback = true;
    }
    if (picks.length === 0) return assign(mainAgentUuid, "no_candidate");
    const minimum = Math.min(...picks.map((uuid) => load.get(uuid) ?? 0));
    const lowest = picks.filter((uuid) => (load.get(uuid) ?? 0) === minimum);
    if (lowest.length !== 1) return assign(mainAgentUuid, "tie_main_agent");
    if (lowest[0] === mainAgentUuid) return assign(mainAgentUuid, "main_agent_minimum_load");
    return assign(lowest[0], fallback ? "pool_fallback_minimum_load" : "role_minimum_load");
  });
}

/**
 * Fill every worker without an executor (design §4). A server path: the caller has already
 * authorised the run and validated its pool. Runs only at propose / start time.
 */
export async function recommendSwarmExecutors(input: RecommendSwarmExecutorsInput): Promise<RecommendSwarmExecutorsResult> {
  if (input.workers.every((worker) => worker.executorAgentUuid)) {
    return { teamState: "none", workers: input.workers.map(() => null) };
  }
  const facts = await loadExecutorFacts({
    companyUuid: input.companyUuid,
    projectUuid: input.projectUuid,
    mainAgentUuid: input.mainAgentUuid,
    rootIdeaUuid: input.rootIdeaUuid,
    executionHost: input.executionHost,
    agentUuids: input.pool,
  });
  const load = new Map([...facts.candidates.values()].map((candidate) => [candidate.agentUuid, candidate.load]));
  return {
    teamState: facts.teamState,
    workers: selectExecutors({
      mainAgentUuid: input.mainAgentUuid, mode: input.mode, pool: input.pool, teamState: facts.teamState,
      team: facts.team, candidates: facts.candidates, load, workers: input.workers,
    }),
  };
}

// ===== chorus_swarm_list_executors / GET /api/swarm-runs/executors =====

export interface SwarmExecutorListDTO {
  targetType: SwarmTargetType;
  targetUuid: string;
  mainAgentUuid: string;
  mode: SwarmMode;
  teamState: SwarmTeamState;
  /** The main agent's same-owner agents (main agent first). */
  candidates: SwarmExecutorCandidate[];
  /**
   * Per-kind recommendation for one unassigned worker over all listed agents; null when the
   * owner has no Team on the project.
   */
  recommendation: Record<SwarmWorkerKind, SwarmWorkerRecommendation> | null;
}

function parseTarget(targetType: string): SwarmTargetType {
  if (!(SWARM_TARGET_TYPES as readonly string[]).includes(targetType)) {
    throw new SwarmError("invalid_plan", `Unsupported swarm target type: ${targetType}`);
  }
  return targetType as SwarmTargetType;
}

/**
 * The executors a target's main agent may delegate swarm workers to. Only the target's main
 * agent (agent caller) or that agent's owner (user caller) may read it.
 */
export async function listSwarmExecutors(
  auth: AuthContext,
  input: { targetType: string; targetUuid: string; mode?: SwarmMode },
): Promise<SwarmExecutorListDTO> {
  const targetType = parseTarget(input.targetType);
  const mode: SwarmMode = input.mode ?? "readonly";
  await requireEntityAccess(auth, targetType, input.targetUuid, "viewer");
  const owner = await resolveSwarmOwner(auth.companyUuid, targetType, input.targetUuid, { mode });
  if (auth.type === "agent") {
    if (auth.actorUuid !== owner.mainAgentUuid) {
      throw new SwarmError("not_main_agent", `Only the ${targetType}'s assigned agent can list swarm executors`);
    }
  } else {
    const main = await prisma.agent.findFirst({
      where: { companyUuid: auth.companyUuid, uuid: owner.mainAgentUuid }, select: { ownerUuid: true },
    });
    if (auth.type !== "user" || !main?.ownerUuid || main.ownerUuid !== auth.actorUuid) {
      throw new SwarmError("forbidden", "Only the main agent's owner can list swarm executors");
    }
  }
  const facts = await loadExecutorFacts({
    companyUuid: auth.companyUuid,
    projectUuid: owner.projectUuid,
    mainAgentUuid: owner.mainAgentUuid,
    rootIdeaUuid: owner.rootIdeaUuid,
    executionHost: owner.connection?.host ?? null,
    agentUuids: "owner",
  });
  const candidates = [...facts.candidates.values()].sort((a, b) => Number(b.isMainAgent) - Number(a.isMainAgent));
  const pool = candidates.map((candidate) => candidate.agentUuid);
  const recommendation = facts.teamState === "none" ? null : Object.fromEntries(SWARM_WORKER_KINDS.map((kind) => {
    const load = new Map(candidates.map((candidate) => [candidate.agentUuid, candidate.load]));
    const [pick] = selectExecutors({
      mainAgentUuid: owner.mainAgentUuid, mode, pool, teamState: facts.teamState, team: facts.team,
      candidates: facts.candidates, load, workers: [{ kind }],
    });
    return [kind, pick!];
  })) as Record<SwarmWorkerKind, SwarmWorkerRecommendation>;
  return {
    targetType, targetUuid: input.targetUuid, mainAgentUuid: owner.mainAgentUuid, mode,
    teamState: facts.teamState, candidates, recommendation,
  };
}
