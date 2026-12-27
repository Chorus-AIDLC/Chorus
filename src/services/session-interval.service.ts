// src/services/session-interval.service.ts
// AgentSessionInterval writes: one row per active stretch of an AgentSession.

import type { prisma } from "@/lib/prisma";

// Accepts the root client or an interactive-transaction client.
type IntervalDb = Pick<typeof prisma, "agentSessionInterval">;

export interface OpenSessionIntervalParams {
  companyUuid: string;
  agentUuid: string;
  sessionUuid: string;
  startedAt: Date;
}

export async function openSessionInterval(
  db: IntervalDb,
  params: OpenSessionIntervalParams
): Promise<void> {
  await db.agentSessionInterval.create({ data: params });
}

export async function closeSessionIntervals(
  db: IntervalDb,
  sessionUuid: string,
  endedAt: Date
): Promise<void> {
  await db.agentSessionInterval.updateMany({
    where: { sessionUuid, endedAt: null },
    data: { endedAt },
  });
}
