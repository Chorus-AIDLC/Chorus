-- CreateTable
CREATE TABLE "agent_session_interval" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "agentUuid" TEXT NOT NULL,
    "sessionUuid" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_session_interval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_session_interval_uuid_key" ON "agent_session_interval"("uuid");

-- CreateIndex
CREATE INDEX "agent_session_interval_agentUuid_endedAt_idx" ON "agent_session_interval"("agentUuid", "endedAt");

-- CreateIndex
CREATE INDEX "agent_session_interval_sessionUuid_endedAt_idx" ON "agent_session_interval"("sessionUuid", "endedAt");

-- CreateIndex
CREATE INDEX "agent_session_interval_companyUuid_idx" ON "agent_session_interval"("companyUuid");


-- CreateIndex
CREATE INDEX "DaemonSessionTurn_endedAt_idx" ON "DaemonSessionTurn"("endedAt");

-- Sessions already active get an open interval; starting at lastActiveAt keeps a stale one's close cutoff after its start.
INSERT INTO "agent_session_interval" ("uuid", "companyUuid", "agentUuid", "sessionUuid", "startedAt")
SELECT gen_random_uuid()::text, "companyUuid", "agentUuid", "uuid", LEAST(CURRENT_TIMESTAMP, "lastActiveAt")
FROM "AgentSession" WHERE "status" = 'active';
