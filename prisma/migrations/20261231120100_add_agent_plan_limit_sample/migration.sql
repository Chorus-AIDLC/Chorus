-- CreateTable
CREATE TABLE "AgentPlanLimitSample" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "agentUuid" TEXT NOT NULL,
    "credentialKey" TEXT NOT NULL,
    "credentialKind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "window" TEXT NOT NULL,
    "usedPercent" DOUBLE PRECISION NOT NULL,
    "resetsAt" TIMESTAMP(3),
    "status" TEXT,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "turnUuid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentPlanLimitSample_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentPlanLimitSample_uuid_key" ON "AgentPlanLimitSample"("uuid");

-- CreateIndex
CREATE INDEX "AgentPlanLimitSample_agentUuid_credentialKey_window_observe_idx" ON "AgentPlanLimitSample"("agentUuid", "credentialKey", "window", "observedAt");

-- CreateIndex
CREATE INDEX "AgentPlanLimitSample_companyUuid_observedAt_idx" ON "AgentPlanLimitSample"("companyUuid", "observedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentPlanLimitSample_turnUuid_credentialKind_window_key" ON "AgentPlanLimitSample"("turnUuid", "credentialKind", "window");
