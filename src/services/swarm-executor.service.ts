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
//   empty → cands = pool ∩ eligible ∩ autoSelectable ∩ online ∩ capable(mode)  (fallback; never the orchestrator path)
//           autoSelectable = Team member eligible in a role it is listed in, else the five :read bits
//   unique minimum load → that agent (`recommended`); tie / none → the main agent (`default`)
//   load[pick] += 1  (in-plan virtual accounting)
//   no Team / paused Team → every unfilled worker gets the main agent (`default`)
//
// Writable capability uses the SAME repository reference dispatch uses (`mainRepoReference`
// in swarm-dispatch.service): the main agent's connection at the run's fixed host + cwd, or
// the place dispatch would fix (A's writable owner-precedence connection).

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { isAgentOwnerEligible } from "@/lib/api-key";
import { AGENT_TEAM_ROLES, getAgentTeamRoleEligibility, type AgentTeamRole } from "@/lib/agent-team-roles";
import { computeEffectivePermissions } from "@/lib/authz/permissions";
import type { AuthContext } from "@/types/auth";
import type { ProjectAgentTeamDto } from "@/types/project-agent-team";
import { canActorAccessProject, requireEntityAccess } from "@/services/project-access.service";
import { gitCommonDirOf, isEffectivelyOnline } from "@/services/daemon-connection.service";
import { enrichAgentLiveness, type Mentionable } from "@/services/mention.service";
import { getProjectAgentTeam, ProjectTeamError } from "@/services/project-agent-team.service";
import { isIdeaTeamPausedForOwner } from "@/services/idea-team.service";
import {
  resolveSwarmCapableConnection,
  SWARM_READONLY_ONLY_CAPABILITY,
  SWARM_WORKER_CAPABILITY,
} from "@/services/notification-turn";
import { resolveSwarmOwner } from "@/services/swarm-owner.service";
import {
  MAX_CANDIDATE_INPUT,
  assertPoolSize,
  SWARM_LIMITS,
  SWARM_TARGET_TYPES,
  SWARM_WORKER_KINDS,
  SwarmError,
  type SwarmExecutorSource,
  type SwarmMode,
  type SwarmTargetType,
  type SwarmWorkerKind,
} from "@/services/swarm-run.types";

const executorLogger = logger.child({ module: "swarm-executor.service" });

export type SwarmTeamState = "none" | "active" | "paused";

/**
 * The main agent's place a writable delegate must share (dispatch's repository reference):
 * the run's fixed host + cwd, or the connection dispatch would fix the run on.
 */
export interface SwarmMainPlace {
  host: string;
  cwd: string | null;
  /** The exact connection (when known); else A's newest capable connection on host + cwd. */
  connectionUuid?: string | null;
}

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
  /** Holds the five `:read` bits a worker needs (idea, proposal, document, task, project). */
  readPermissions: boolean;
  online: boolean;
  /** An online connection declares `swarmWorker`. */
  swarmCapable: boolean;
  /**
   * Writable dispatch would accept it: the main agent has an online non-readonly-only swarm
   * connection at the main place; a delegate has one on the main place's host reporting the
   * same `gitCommonDir` as the main agent's connection there.
   */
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
  /** The main agent's place (`run.executionHost/Cwd` or A's writable connection); null = none yet. */
  mainPlace: SwarmMainPlace | null;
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
  let team: ProjectAgentTeamDto | null;
  try {
    team = await getProjectAgentTeam(ownerAuth, projectUuid);
  } catch (error) {
    // The owner cannot see the project: they have no usable Team there. Any other failure is
    // a read error — never recorded as `no_team` (the caller's propose / start / list fails).
    if (error instanceof ProjectTeamError && error.code === "NOT_FOUND") return { team: null, teamState: "none" };
    executorLogger.error({ err: error, projectUuid, ownerUuid }, "Swarm executor Team read failed");
    throw error;
  }
  if (!team) return { team: null, teamState: "none" };
  if (rootIdeaUuid) {
    // Only a root Idea managed under THIS owner's Team can pause it (orchestrator_ineligible);
    // another owner's managed Idea, or an unmanaged one, still recommends from the owner's Team.
    let paused: boolean;
    try {
      paused = await isIdeaTeamPausedForOwner(companyUuid, rootIdeaUuid, ownerUuid);
    } catch (error) {
      executorLogger.error({ err: error, rootIdeaUuid, ownerUuid }, "Swarm executor Idea Team state read failed");
      throw error;
    }
    if (paused) return { team, teamState: "paused" };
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
  mainPlace: SwarmMainPlace | null;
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
    where,
    select: { uuid: true, name: true, ownerUuid: true, companyUuid: true, roles: true, permissions: true },
    orderBy: { name: "asc" },
  });
  // Only the main agent and agents of its owner can ever execute (assertExecutorsValid).
  const sameOwner = agents.filter((agent) => agent.uuid === mainAgentUuid || (ownerUuid !== null && agent.ownerUuid === ownerUuid));
  const uuids = sameOwner.map((agent) => agent.uuid);

  const presence: Mentionable[] = sameOwner.map((agent) => ({ uuid: agent.uuid, name: agent.name, type: "agent" }));
  await enrichAgentLiveness(companyUuid, presence);
  const connections = uuids.length === 0 ? [] : await prisma.daemonConnection.findMany({
    where: { companyUuid, agentUuid: { in: uuids }, capabilities: { has: SWARM_WORKER_CAPABILITY } },
    select: { uuid: true, agentUuid: true, status: true, lastSeenAt: true, host: true, cwd: true, capabilities: true },
    orderBy: { lastSeenAt: "desc" },
  });
  const now = Date.now();
  const defaultPool = new Set([mainAgentUuid, ...(team?.roles.worker ?? []).map((member) => member.agentUuid)]);

  const isLiveWritable = (row: (typeof connections)[number]) =>
    isEffectivelyOnline(row.status, row.lastSeenAt, now) && !row.capabilities.includes(SWARM_READONLY_ONLY_CAPABILITY);
  // The repository a writable delegate must serve: exactly dispatch's reference — the main
  // agent's connection at the main place (the given connection, else — harden-swarm-dispatch-
  // resilience D5 — A's newest ONLINE capable one on host + cwd; with none online there is no
  // fresh reference and no delegate is writable-capable, as dispatch then waits). A delegate on that host reporting another `gitCommonDir` (even
  // one A serves elsewhere on the host) would fail `executor_repo_mismatch` (design §5).
  const place = input.mainPlace;
  const atPlace = place === null ? [] : connections.filter((row) =>
    row.agentUuid === mainAgentUuid && row.host === place.host && row.cwd === place.cwd);
  const referenceRow = place?.connectionUuid
    ? connections.find((row) => row.uuid === place.connectionUuid && row.agentUuid === mainAgentUuid)
    : atPlace.find((row) => isEffectivelyOnline(row.status, row.lastSeenAt, now));
  const mainRepo = gitCommonDirOf(referenceRow?.capabilities);

  const candidates = new Map<string, SwarmExecutorCandidate>();
  for (const agent of sameOwner) {
    const live = connections.filter((row) => row.agentUuid === agent.uuid && isEffectivelyOnline(row.status, row.lastSeenAt, now));
    const writableRows = live.filter((row) => !row.capabilities.includes(SWARM_READONLY_ONLY_CAPABILITY));
    const isMainAgent = agent.uuid === mainAgentUuid;
    const writableCapable = place === null ? false : isMainAgent
      ? atPlace.some(isLiveWritable)
      : mainRepo !== null && writableRows.some((row) => row.host === place.host && gitCommonDirOf(row.capabilities) === mainRepo);
    const eligible = isMainAgent || ((await isAgentOwnerEligible(agent)) &&
      (await canActorAccessProject(companyUuid, { type: "agent", uuid: agent.uuid }, projectUuid, "viewer")));
    const liveness = presence.find((entry) => entry.uuid === agent.uuid);
    candidates.set(agent.uuid, {
      agentUuid: agent.uuid,
      name: agent.name,
      isMainAgent,
      teamRoles: team ? AGENT_TEAM_ROLES.filter((role) => team.roles[role].some((member) => member.agentUuid === agent.uuid)) : [],
      eligible,
      readPermissions: getAgentTeamRoleEligibility("worker", computeEffectivePermissions(agent.roles, agent.permissions)).eligible,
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

/**
 * May the fallback pick this agent automatically? A Team member only when it is eligible in a
 * role it is listed in; an agent outside the Team only with the five `:read` bits (project
 * access is `candidate.eligible`). A human may still name any eligible executor by hand.
 */
function autoSelectable(candidate: SwarmExecutorCandidate, team: ProjectAgentTeamDto, mainAgentUuid: string): boolean {
  if (candidate.agentUuid === mainAgentUuid) return true;
  const listings = AGENT_TEAM_ROLES.flatMap((role) => team.roles[role].filter((member) => member.agentUuid === candidate.agentUuid));
  return listings.length > 0 ? listings.some((member) => member.eligible) : candidate.readPermissions;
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
      picks = usable.filter((uuid) => autoSelectable(candidates.get(uuid)!, team, mainAgentUuid));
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
    mainPlace: input.mainPlace,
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
  /** The run the preview was made for (its pool, mode and fixed place), or null. */
  runUuid: string | null;
  mainAgentUuid: string;
  mode: SwarmMode;
  teamState: SwarmTeamState;
  /** The main agent's same-owner agents (main agent first) — who CAN be added to a pool. */
  candidates: SwarmExecutorCandidate[];
  /**
   * The candidate pool the recommendations were made within (main agent first): the given
   * `candidateAgentUuids`, else the run's stored pool; null = every listed agent.
   */
  pool: string[] | null;
  /**
   * Per-kind recommendation for ONE unassigned worker within `pool`; null when the owner has
   * no Team on the project. Not a per-worker assignment: copying it into many workers skips
   * the in-plan load balancing — use `workers` (pass `kinds`) or leave executors empty.
   */
  recommendation: Record<SwarmWorkerKind, SwarmWorkerRecommendation> | null;
  /**
   * With `kinds`: one recommendation per planned worker, in order, within `pool` and with
   * in-plan load accounting (each pick adds 1 to that agent's load) — what the server assigns
   * at propose / start to workers left without an executor. Null without `kinds`.
   */
  workers: SwarmWorkerRecommendation[] | null;
}

export interface ListSwarmExecutorsInput {
  targetType?: string | null;
  targetUuid?: string | null;
  /** Preview within this run: its pool, mode and fixed place (target defaults to the run's). */
  runUuid?: string | null;
  mode?: SwarmMode;
  /** Preview within this pool (the main agent is always added); narrows a requested run's pool. */
  candidateAgentUuids?: readonly string[] | null;
  /** The planned workers' kinds, in order (null = the mode default). */
  kinds?: ReadonlyArray<SwarmWorkerKind | null> | null;
}

function parseTarget(targetType: string): SwarmTargetType {
  if (!(SWARM_TARGET_TYPES as readonly string[]).includes(targetType)) {
    throw new SwarmError("invalid_plan", `Unsupported swarm target type: ${targetType}`);
  }
  return targetType as SwarmTargetType;
}

function parseKinds(kinds: ListSwarmExecutorsInput["kinds"]): Array<SwarmWorkerKind | null> | null {
  if (kinds === undefined || kinds === null) return null;
  if (kinds.length < 1 || kinds.length > SWARM_LIMITS.maxWorkers) {
    throw new SwarmError("invalid_plan", `kinds must list 1-${SWARM_LIMITS.maxWorkers} workers`);
  }
  return kinds.map((kind) => {
    if (kind === null) return null;
    if (!(SWARM_WORKER_KINDS as readonly string[]).includes(kind)) throw new SwarmError("invalid_plan", `Unknown worker kind: ${kind}`);
    return kind;
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parsePool(pool: ListSwarmExecutorsInput["candidateAgentUuids"]): string[] | null {
  if (pool === undefined || pool === null) return null;
  // A loose abuse bound on the raw list; the real cap runs after normalisation (assertPoolSize).
  if (pool.length > MAX_CANDIDATE_INPUT) throw new SwarmError("invalid_plan", `At most ${MAX_CANDIDATE_INPUT} candidate agent UUIDs`);
  return pool.map((uuid) => {
    const value = String(uuid).toLowerCase();
    if (!UUID_RE.test(value)) throw new SwarmError("invalid_plan", `Invalid candidate agent UUID: ${uuid}`);
    return value;
  });
}

const withMain = (mainAgentUuid: string, agents: readonly string[] | null | undefined) => [...new Set([mainAgentUuid, ...(agents ?? [])])];

/**
 * The place dispatch would fix the run on for a writable delegation (the unfixed branch of
 * `mainRepoReference`): A's writable owner-precedence connection.
 */
async function placeDispatchWouldFix(input: {
  companyUuid: string; projectUuid: string; mainAgentUuid: string;
  targetType: SwarmTargetType; targetUuid: string; rootIdeaUuid: string | null;
}): Promise<SwarmMainPlace | null> {
  const found = await resolveSwarmCapableConnection({
    companyUuid: input.companyUuid, agentUuid: input.mainAgentUuid, projectUuid: input.projectUuid,
    entityType: input.targetType, entityUuid: input.targetUuid, directIdeaUuid: input.rootIdeaUuid, mode: "writable",
  });
  return found ? { host: found.host, cwd: found.cwd, connectionUuid: found.uuid } : null;
}

/**
 * The executors a target's main agent may delegate swarm workers to. Only the target's (or
 * run's) main agent (agent caller) or that agent's owner (user caller) may read it. With a
 * `runUuid` or `candidateAgentUuids` the recommendations are made within that pool; with
 * `kinds` they are previewed per planned worker with in-plan load accounting.
 */
export async function listSwarmExecutors(auth: AuthContext, input: ListSwarmExecutorsInput): Promise<SwarmExecutorListDTO> {
  const suppliedPool = parsePool(input.candidateAgentUuids);
  const kinds = parseKinds(input.kinds);
  let targetType: SwarmTargetType;
  let targetUuid: string;
  let mode: SwarmMode;
  let context: { projectUuid: string; mainAgentUuid: string; rootIdeaUuid: string | null };
  let mainPlace: SwarmMainPlace | null;
  let runPool: string[] | null = null;
  let narrowsTo: string[] | null = null;
  const runUuid = input.runUuid ?? null;
  if (runUuid) {
    const swarmRun = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid: auth.companyUuid } });
    if (!swarmRun) throw new SwarmError("not_found", "Swarm run not found");
    targetType = parseTarget(swarmRun.targetType);
    targetUuid = swarmRun.targetUuid;
    await requireEntityAccess(auth, targetType, targetUuid, "viewer");
    if ((input.targetType && input.targetType !== targetType) || (input.targetUuid && input.targetUuid !== targetUuid)) {
      throw new SwarmError("invalid_plan", "runUuid belongs to another target");
    }
    mode = input.mode ?? (swarmRun.mode as SwarmMode);
    context = { projectUuid: swarmRun.projectUuid, mainAgentUuid: swarmRun.mainAgentUuid, rootIdeaUuid: swarmRun.rootIdeaUuid };
    // Dispatch's reference: the run's fixed place, else the place it would fix.
    mainPlace = swarmRun.executionHost !== null
      ? { host: swarmRun.executionHost, cwd: swarmRun.executionCwd }
      : await placeDispatchWouldFix({ companyUuid: auth.companyUuid, ...context, targetType, targetUuid });
    runPool = withMain(swarmRun.mainAgentUuid, swarmRun.candidateAgentUuids);
    // A goal request's pool is the authorisation: a plan may only narrow it.
    if (swarmRun.status === "requested") narrowsTo = runPool;
  } else {
    if (!input.targetType || !input.targetUuid) {
      throw new SwarmError("invalid_plan", "targetType and targetUuid (or runUuid) are required");
    }
    targetType = parseTarget(input.targetType);
    targetUuid = input.targetUuid;
    mode = input.mode ?? "readonly";
    await requireEntityAccess(auth, targetType, targetUuid, "viewer");
    const owner = await resolveSwarmOwner(auth.companyUuid, targetType, targetUuid, { mode });
    context = { projectUuid: owner.projectUuid, mainAgentUuid: owner.mainAgentUuid, rootIdeaUuid: owner.rootIdeaUuid };
    mainPlace = await placeDispatchWouldFix({ companyUuid: auth.companyUuid, ...context, targetType, targetUuid });
  }
  const { mainAgentUuid } = context;
  if (auth.type === "agent") {
    if (auth.actorUuid !== mainAgentUuid) {
      throw new SwarmError("not_main_agent", `Only the ${targetType}'s assigned agent can list swarm executors`);
    }
  } else {
    const main = await prisma.agent.findFirst({
      where: { companyUuid: auth.companyUuid, uuid: mainAgentUuid }, select: { ownerUuid: true },
    });
    if (auth.type !== "user" || !main?.ownerUuid || main.ownerUuid !== auth.actorUuid) {
      throw new SwarmError("forbidden", "Only the main agent's owner can list swarm executors");
    }
  }
  const facts = await loadExecutorFacts({
    companyUuid: auth.companyUuid,
    projectUuid: context.projectUuid,
    mainAgentUuid,
    rootIdeaUuid: context.rootIdeaUuid,
    mainPlace,
    agentUuids: "owner",
  });
  const candidates = [...facts.candidates.values()].sort((a, b) => Number(b.isMainAgent) - Number(a.isMainAgent));
  let pool = suppliedPool ? withMain(mainAgentUuid, suppliedPool) : runPool;
  if (pool) assertPoolSize(pool);
  if (pool && narrowsTo) pool = pool.filter((uuid) => narrowsTo.includes(uuid));
  const within = pool ?? candidates.map((candidate) => candidate.agentUuid);
  const select = (workers: Array<{ kind: SwarmWorkerKind | null }>) => selectExecutors({
    mainAgentUuid, mode, pool: within, teamState: facts.teamState, team: facts.team, candidates: facts.candidates,
    load: new Map(candidates.map((candidate) => [candidate.agentUuid, candidate.load])), workers,
  }) as SwarmWorkerRecommendation[];
  const recommendation = facts.teamState === "none" ? null : Object.fromEntries(
    SWARM_WORKER_KINDS.map((kind) => [kind, select([{ kind }])[0]]),
  ) as Record<SwarmWorkerKind, SwarmWorkerRecommendation>;
  return {
    targetType, targetUuid, runUuid, mainAgentUuid, mode, teamState: facts.teamState, candidates, pool, recommendation,
    workers: kinds ? select(kinds.map((kind) => ({ kind }))) : null,
  };
}
