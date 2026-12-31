import { getServerAuthContext } from "@/lib/auth-server";
import logger from "@/lib/logger";
import { readCapabilities } from "@/services/agent-capabilities.service";
import { getAgentDashboard } from "@/services/agent-dashboard.service";
import type { UserAuthContext } from "@/types/auth";
import { notFound } from "next/navigation";
import { CapabilityDetail } from "../capabilities";
import { getAgentBackLink, type AgentSearchParams } from "../navigation";
import { AgentDetail, type AgentSummary } from "./agent-detail";
import { sessionLimits } from "./actions";
import { SessionLimits } from "./session-limits";

async function readSummary(auth: UserAuthContext, uuid: string): Promise<AgentSummary | null> {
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
  const [auth, initial] = await Promise.all([getServerAuthContext(), sessionLimits(uuid)]);
  // No limits: an unknown agent, or one this user may not see.
  if (!auth || !initial) notFound();
  const [snapshot, summary] = await Promise.all([readCapabilities(auth, uuid), readSummary(auth, uuid)]);
  if (!snapshot) notFound();

  return (
    <AgentDetail
      key={uuid}
      name={initial.name}
      summary={summary}
      backLink={getAgentBackLink(query)}
      capabilities={<CapabilityDetail snapshot={snapshot} />}
    >
      <SessionLimits uuid={uuid} initial={initial} />
    </AgentDetail>
  );
}
