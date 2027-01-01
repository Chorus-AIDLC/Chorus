-- AlterTable
ALTER TABLE "Activity" ALTER COLUMN "projectUuid" DROP NOT NULL;

-- CreateTable
CREATE TABLE "agent_session_limit" (
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "agentUuid" TEXT,
    "fiveHourSlowPercent" INTEGER NOT NULL,
    "fiveHourStopPercent" INTEGER NOT NULL,
    "weeklySlowPercent" INTEGER NOT NULL,
    "weeklyStopPercent" INTEGER NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'percent',
    "updatedByUuid" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_session_limit_pkey" PRIMARY KEY ("uuid")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_session_limit_companyUuid_agentUuid_key" ON "agent_session_limit"("companyUuid", "agentUuid");

CREATE UNIQUE INDEX "agent_session_limit_company_default_key"
    ON "agent_session_limit" ("companyUuid") WHERE "agentUuid" IS NULL;
CREATE INDEX "agent_session_limit_agentUuid_idx" ON "agent_session_limit" ("agentUuid");
