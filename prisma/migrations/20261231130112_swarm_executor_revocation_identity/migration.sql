-- AlterTable
ALTER TABLE "SwarmAttempt" ADD COLUMN     "executionCapability" TEXT;

-- CreateTable
CREATE TABLE "SwarmExecutorRevocation" (
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "scopeKind" TEXT NOT NULL,
    "agentName" TEXT,
    "agentUuid" TEXT,
    "ownerUuid" TEXT,
    "projectUuids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "source" TEXT NOT NULL,
    "cutoffAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp()),
    "processedAt" TIMESTAMP(3),
    "processAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "SwarmExecutorRevocation_pkey" PRIMARY KEY ("uuid")
);

-- CreateTable
CREATE TABLE "SwarmStopRequest" (
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "executorAgentUuid" TEXT NOT NULL,
    "connectionUuid" TEXT NOT NULL,
    "workerUuid" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "daemonSessionUuid" TEXT,
    "attempt" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSentAt" TIMESTAMP(3),
    "sendCount" INTEGER NOT NULL DEFAULT 0,
    "ackedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwarmStopRequest_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE INDEX "swarm_revoked_agent_cutoff_idx" ON "SwarmExecutorRevocation"("companyUuid", "scopeKind", "agentUuid", "cutoffAt");

-- CreateIndex
CREATE INDEX "swarm_revoked_owner_cutoff_idx" ON "SwarmExecutorRevocation"("companyUuid", "scopeKind", "ownerUuid", "cutoffAt");

-- CreateIndex
CREATE INDEX "SwarmExecutorRevocation_processedAt_lastAttemptAt_idx" ON "SwarmExecutorRevocation"("processedAt", "lastAttemptAt");

-- CreateIndex
CREATE INDEX "SwarmStopRequest_ackedAt_expiresAt_idx" ON "SwarmStopRequest"("ackedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "SwarmStopRequest_connectionUuid_ackedAt_idx" ON "SwarmStopRequest"("connectionUuid", "ackedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmStopRequest_workerUuid_attempt_key" ON "SwarmStopRequest"("workerUuid", "attempt");
