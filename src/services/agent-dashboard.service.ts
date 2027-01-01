// src/services/agent-dashboard.service.ts
// Agent dashboard, for the agents the user may see: presence, sessions, busy time, token spend and plan limits.

import { visibleCapabilities } from "./agent-capabilities.service";
import { viewableAgents } from "@/lib/agent-dashboard-access";
import { prisma } from "@/lib/prisma";
import { enrichAgentLiveness, type Mentionable } from "@/services/mention.service";
import { SESSION_STALE_THRESHOLD_MS } from "@/services/session.service";
import { directIdeaUuidOfProposal } from "@/services/lineage.service";
import { accessibleProjectUuids } from "@/services/project-access.service";
import { getEffectiveLimits } from "@/services/session-limit.service";
import { agentLimitState, type AgentLimitState } from "@/lib/plan-limit-state";
import type { AuthContext, UserAuthContext } from "@/types/auth";
import { emptyAgentTokens, getAgentTokenUsage, type AgentTokens } from "@/services/agent-token-usage.service";
import {
  buildPlanLimits,
  latestPlanLimitSamples,
  recentClientTypes,
  type PlanLimitEntry,
  type PlanLimitSampleRow,
} from "@/services/plan-limit.service";
import {
  BUSY_WINDOWS_MS,
  busyPctByWindow,
  historyCompleteByWindow,
  isSessionStale,
  sessionIntervalSpan,
  turnSpan,
  type BusyWindow,
  type Span,
} from "@/lib/agent-busy-time";

export interface DashboardCheckin {
  taskUuid: string;
  taskTitle: string | null;
  ideaUuid: string | null;
  ideaTitle: string | null;
  ideaProjectUuid?: string;
  projectUuid: string;
}

export interface DashboardSession {
  sessionUuid: string;
  instance: { host: string; cwd: string } | null;
  lastActiveAt: string;
  stale: boolean;
  checkins: DashboardCheckin[];
}

/** What the Agents list shows for one agent. */
export interface DashboardListAgent {
  capabilities?: Pick<NonNullable<ReturnType<typeof visibleCapabilities>["items"]>[number], "type" | "name">[] | "unavailable" | null;
  uuid: string;
  name: string;
  owner: { uuid: string; name: string | null } | null;
  online: boolean;
  lastHeartbeatAt: string | null;
  busyPct: Record<BusyWindow, number>;
  historyComplete: Record<BusyWindow, boolean>;
  limits: AgentLimitState;
}

export interface DashboardAgent extends DashboardListAgent {
  activeSessions: DashboardSession[];
  tokens: AgentTokens;
  planLimits: PlanLimitEntry[];
}

export interface AgentDashboardList {
  generatedAt: string;
  agents: DashboardListAgent[];
}

export interface AgentDashboard extends AgentDashboardList {
  agents: DashboardAgent[];
}

const HISTORY_MIGRATION_PATTERN = "%_add_agent_session_interval";

/** When agent_session_interval started recording, or null if unknown. */
export async function getSessionIntervalHistoryStart(): Promise<Date | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT finished_at FROM _prisma_migrations
      WHERE migration_name LIKE ${HISTORY_MIGRATION_PATTERN} AND finished_at IS NOT NULL
      ORDER BY finished_at ASC LIMIT 1`;
    return rows[0]?.finished_at ?? null;
  } catch (err) {
    // A schema applied with `prisma db push` has no _prisma_migrations table.
    if (/_prisma_migrations|42P01/.test(String(err))) return null;
    throw err;
  }
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function laterOf(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/** The Agents list: the agents the user may see, without sessions, tokens or limits per login. */
export async function getAgentDashboardList(auth: UserAuthContext, now: Date = new Date()): Promise<AgentDashboardList> {
  const agents = await findAgents(auth);
  const rows = agents.length > 0 ? await readListRows(auth.companyUuid, agents, now) : [];
  return { generatedAt: now.toISOString(), agents: rows.map((r) => r.agent) };
}

/** The list's fields plus active sessions, token usage and limits per login. */
export async function getAgentDashboard(
  auth: UserAuthContext,
  now: Date = new Date(),
  agentUuid?: string,
): Promise<AgentDashboard> {
  const { companyUuid } = auth;
  const agents = await findAgents(auth, agentUuid);
  if (agents.length === 0) return { generatedAt: now.toISOString(), agents: [] };
  const agentUuids = agents.map((a) => a.uuid);

  const [rows, sessionsByAgent, tokensByAgent, clientTypes] = await Promise.all([
    readListRows(companyUuid, agents, now),
    readActiveSessions(auth, agentUuids, now),
    getAgentTokenUsage(companyUuid, agentUuids, now),
    recentClientTypes(companyUuid, agentUuids, now),
  ]);

  return {
    generatedAt: now.toISOString(),
    agents: rows.map(({ agent, limitSamples }) => ({
      ...agent,
      activeSessions: sessionsByAgent.get(agent.uuid) ?? [],
      tokens: tokensByAgent.get(agent.uuid) ?? emptyAgentTokens(),
      planLimits: buildPlanLimits({
        agentName: agent.name,
        samples: limitSamples,
        clientTypes: clientTypes.get(agent.uuid),
        now,
      }),
    })),
  };
}

function findAgents(auth: UserAuthContext, agentUuid?: string) {
  return prisma.agent.findMany({
    where: { ...viewableAgents(auth), ...(agentUuid !== undefined && { uuid: agentUuid }) },
    select: { uuid: true, name: true, capabilitySnapshot: true, owner: { select: { uuid: true, name: true } } },
    orderBy: { name: "asc" },
  });
}

async function readListRows(
  companyUuid: string,
  agents: Awaited<ReturnType<typeof findAgents>>,
  now: Date,
): Promise<Array<{ agent: DashboardListAgent; limitSamples: PlanLimitSampleRow[] }>> {
  const agentUuids = agents.map((a) => a.uuid);
  const windowStart = new Date(now.getTime() - BUSY_WINDOWS_MS["7d"]);

  const mentionables: Mentionable[] = agents.map((a) => ({ type: "agent", uuid: a.uuid, name: a.name }));

  const [, connectionMax, sessionMax, intervals, turns, historyStart, limitSamples, limitsByAgent] = await Promise.all([
    enrichAgentLiveness(companyUuid, mentionables),
    prisma.daemonConnection.groupBy({
      by: ["agentUuid"],
      where: { companyUuid, agentUuid: { in: agentUuids } },
      _max: { lastSeenAt: true },
    }),
    prisma.agentSession.groupBy({
      by: ["agentUuid"],
      where: { companyUuid, agentUuid: { in: agentUuids } },
      _max: { lastActiveAt: true },
    }),
    prisma.agentSessionInterval.findMany({
      where: {
        companyUuid,
        agentUuid: { in: agentUuids },
        startedAt: { lt: now },
        OR: [
          // An open interval ends by lastActiveAt + threshold, so older ones add nothing.
          { endedAt: null, session: { lastActiveAt: { gt: new Date(windowStart.getTime() - SESSION_STALE_THRESHOLD_MS) } } },
          { endedAt: { gt: windowStart } },
        ],
      },
      select: {
        agentUuid: true,
        startedAt: true,
        endedAt: true,
        session: { select: { lastActiveAt: true } },
      },
    }),
    prisma.daemonSessionTurn.findMany({
      where: {
        session: { companyUuid, agentUuid: { in: agentUuids } },
        startedAt: { not: null, lt: now },
        OR: [{ endedAt: { gt: windowStart } }, { endedAt: null, status: "running" }],
      },
      select: {
        startedAt: true,
        endedAt: true,
        status: true,
        trigger: true,
        session: { select: { agentUuid: true, cliLeaseExpiresAt: true } },
      },
    }),
    getSessionIntervalHistoryStart(),
    latestPlanLimitSamples(companyUuid, agentUuids, now),
    getEffectiveLimits(companyUuid, agentUuids),
  ]);

  const onlineByAgent = new Map(mentionables.map((m) => [m.uuid, m.online === true]));
  const heartbeatByAgent = new Map<string, Date | null>();
  for (const c of connectionMax) heartbeatByAgent.set(c.agentUuid, c._max.lastSeenAt);
  for (const s of sessionMax) {
    heartbeatByAgent.set(s.agentUuid, laterOf(heartbeatByAgent.get(s.agentUuid), s._max.lastActiveAt));
  }

  const spansByAgent = new Map<string, Span[]>();
  for (const i of intervals) {
    pushTo(
      spansByAgent,
      i.agentUuid,
      sessionIntervalSpan(
        { startedAt: i.startedAt, endedAt: i.endedAt, sessionLastActiveAt: i.session.lastActiveAt },
        now,
        SESSION_STALE_THRESHOLD_MS
      )
    );
  }
  for (const t of turns) {
    const span = turnSpan({ ...t, cliLeaseExpiresAt: t.session.cliLeaseExpiresAt }, now);
    if (span) pushTo(spansByAgent, t.session.agentUuid, span);
  }

  const historyComplete = historyCompleteByWindow(historyStart, now);

  const samplesByAgent = new Map<string, PlanLimitSampleRow[]>();
  for (const s of limitSamples) pushTo(samplesByAgent, s.agentUuid, s);

  return agents.map((a) => {
    const agentSamples = samplesByAgent.get(a.uuid) ?? [];
    // Client types only add no_data placeholders, which never affect the limit state.
    const readings = buildPlanLimits({ agentName: a.name, samples: agentSamples, clientTypes: undefined, now });
    return {
      agent: {
        uuid: a.uuid,
        capabilities: a.capabilitySnapshot
          ? visibleCapabilities(a.capabilitySnapshot).items?.map(({ type, name }) => ({ type, name })) ?? "unavailable"
          : null,
        name: a.name,
        owner: a.owner ? { uuid: a.owner.uuid, name: a.owner.name } : null,
        online: onlineByAgent.get(a.uuid) ?? false,
        lastHeartbeatAt: heartbeatByAgent.get(a.uuid)?.toISOString() ?? null,
        busyPct: busyPctByWindow(spansByAgent.get(a.uuid) ?? [], now),
        historyComplete: { ...historyComplete },
        limits: agentLimitState(readings, limitsByAgent.get(a.uuid)!, now),
      },
      limitSamples: agentSamples,
    };
  });
}

async function readActiveSessions(
  auth: AuthContext,
  agentUuids: string[],
  now: Date,
): Promise<Map<string, DashboardSession[]>> {
  const { companyUuid } = auth;
  const sessions = await prisma.agentSession.findMany({
    where: { companyUuid, agentUuid: { in: agentUuids }, status: "active" },
    select: {
      uuid: true,
      agentUuid: true,
      lastActiveAt: true,
      taskCheckins: {
        where: { checkoutAt: null },
        select: {
          task: { select: { uuid: true, title: true, projectUuid: true, proposalUuid: true, ideaUuid: true } },
        },
      },
    },
    orderBy: { lastActiveAt: "desc" },
  });

  const checkinTasks = sessions.flatMap((s) => s.taskCheckins.map((c) => c.task));
  const [ideaByTask, visibleProjects] = await Promise.all([
    resolveTaskIdeas(companyUuid, checkinTasks),
    checkinTasks.length > 0 ? accessibleProjectUuids(auth).then((u) => new Set(u)) : new Set<string>(),
  ]);

  const sessionsByAgent = new Map<string, DashboardSession[]>();
  for (const s of sessions) {
    pushTo(sessionsByAgent, s.agentUuid, {
      sessionUuid: s.uuid,
      instance: null,
      lastActiveAt: s.lastActiveAt.toISOString(),
      stale: isSessionStale(s.lastActiveAt, now, SESSION_STALE_THRESHOLD_MS),
      // Titles from projects the caller cannot see are redacted to null.
      checkins: s.taskCheckins.map(({ task }) => {
        const idea = ideaByTask.get(task.uuid);
        const ideaVisible = idea !== undefined && visibleProjects.has(idea.projectUuid);
        return {
          taskUuid: task.uuid,
          taskTitle: visibleProjects.has(task.projectUuid) ? task.title : null,
          ideaUuid: ideaVisible ? idea.uuid : null,
          ideaTitle: ideaVisible ? idea.title : null,
          ...(ideaVisible && idea.projectUuid !== task.projectUuid
            ? { ideaProjectUuid: idea.projectUuid }
            : {}),
          projectUuid: task.projectUuid,
        };
      }),
    });
  }
  return sessionsByAgent;
}

// Batched form of lineage.service resolveDirectIdeaUuid for tasks: Task.ideaUuid wins.
async function resolveTaskIdeas(
  companyUuid: string,
  tasks: Array<{ uuid: string; proposalUuid: string | null; ideaUuid?: string | null }>
): Promise<Map<string, { uuid: string; title: string; projectUuid: string }>> {
  const result = new Map<string, { uuid: string; title: string; projectUuid: string }>();
  const proposalUuids = [
    ...new Set(tasks.flatMap((t) => (!t.ideaUuid && t.proposalUuid ? [t.proposalUuid] : []))),
  ];

  const ideaByProposal = new Map<string, string>();
  if (proposalUuids.length > 0) {
    const proposals = await prisma.proposal.findMany({
      where: { companyUuid, uuid: { in: proposalUuids } },
      select: { uuid: true, inputType: true, inputUuids: true },
    });
    for (const p of proposals) {
      const ideaUuid = directIdeaUuidOfProposal(p);
      if (ideaUuid) ideaByProposal.set(p.uuid, ideaUuid);
    }
  }

  const ideaUuidByTask = new Map<string, string>();
  for (const t of tasks) {
    const ideaUuid = t.ideaUuid || (t.proposalUuid ? ideaByProposal.get(t.proposalUuid) : undefined);
    if (ideaUuid) ideaUuidByTask.set(t.uuid, ideaUuid);
  }
  if (ideaUuidByTask.size === 0) return result;

  const ideas = await prisma.idea.findMany({
    where: { companyUuid, uuid: { in: [...new Set(ideaUuidByTask.values())] } },
    select: { uuid: true, title: true, projectUuid: true },
  });
  const ideaByUuid = new Map(ideas.map((i) => [i.uuid, i]));
  for (const [taskUuid, ideaUuid] of ideaUuidByTask) {
    const idea = ideaByUuid.get(ideaUuid);
    if (idea) result.set(taskUuid, idea);
  }
  return result;
}
