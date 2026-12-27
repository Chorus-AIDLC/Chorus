import { getServerAuthContext } from "@/lib/auth-server";
import { canViewAgentDashboard } from "@/lib/agent-dashboard-access";
import logger from "@/lib/logger";
import { readCapabilities } from "@/services/agent-capabilities.service";
import { getAgentDashboard } from "@/services/agent-dashboard.service";
import { notFound } from "next/navigation";
import { CapabilityDetail } from "../capabilities";
import { getAgentBackLink, type AgentSearchParams } from "../navigation";
import { AgentDetail, type AgentSummary } from "./agent-detail";
import { sessionLimits } from "./actions";
import { SessionLimits } from "./session-limits";

async function readSummary(auth: NonNullable<Awaited<ReturnType<typeof getServerAuthContext>>>, uuid: string): Promise<AgentSummary | null> {
  try {
    const { agents: [agent], generatedAt } = await getAgentDashboard(auth, undefined, uuid);
    if (!agent) return null;

    return {
      generatedAt,
      online: agent.online,
      ownerName: agent.owner?.name ?? null,
      activeSessions: agent.activeSessions,
      lastHeartbeatAt: agent.lastHeartbeatAt,
      busyPct: agent.busyPct,
      historyComplete: agent.historyComplete,
      tokens: agent.tokens,
      planLimits: agent.planLimits,
      limits: agent.limits,
    };
  } catch (error) {
    logger.error({ err: error, agentUuid: uuid }, "Failed to read agent summary");
    return null;
  }
}

export default async function AgentPage({ params, searchParams }: {
  params: Promise<{ uuid: string }>;
  searchParams?: Promise<AgentSearchParams>;
}) {
  const [{ uuid }, query] = await Promise.all([params, searchParams ?? {}]);
  const initial = await sessionLimits(uuid);
  if (!initial) notFound();
  const auth = await getServerAuthContext();
  const allowed = auth !== null && await canViewAgentDashboard(auth);
  const [snapshot, summary] = allowed && auth
    ? await Promise.all([readCapabilities(auth.companyUuid, uuid), readSummary(auth, uuid)])
    : [null, null];

  return (
    <AgentDetail
      key={uuid}
      name={initial.name}
      summary={summary}
      backLink={getAgentBackLink(query, allowed)}
      capabilities={snapshot && <CapabilityDetail snapshot={snapshot} />}
    >
      <SessionLimits uuid={uuid} initial={initial} />
    </AgentDetail>
  );
}
