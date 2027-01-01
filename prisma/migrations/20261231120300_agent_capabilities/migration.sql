CREATE TABLE "AgentCapabilitySnapshot" (
    "agentUuid" TEXT NOT NULL,
    "claudeCodeVersion" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentCapabilitySnapshot_pkey" PRIMARY KEY ("agentUuid")
);
