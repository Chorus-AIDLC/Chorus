-- add-swarm-cross-agent-delegation (design §2): per-worker executor and the run's candidate pool.

-- SwarmRun: the agents the run's workers may be assigned to (always contains the main agent).
ALTER TABLE "SwarmRun" ADD COLUMN "candidateAgentUuids" TEXT[] DEFAULT ARRAY[]::TEXT[];
UPDATE "SwarmRun" SET "candidateAgentUuids" = ARRAY["mainAgentUuid"];

-- SwarmWorker: executor, kind, source, and the worker-level execution place.
ALTER TABLE "SwarmWorker" ADD COLUMN "executorAgentUuid" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "kind" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "executorSource" TEXT NOT NULL DEFAULT 'default';
ALTER TABLE "SwarmWorker" ADD COLUMN "recommendReason" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "executionHost" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "executionCwd" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "revokedBranch" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: every phase-1 worker ran on the main agent, at the run's place.
UPDATE "SwarmWorker" AS w
SET "executorAgentUuid" = r."mainAgentUuid",
    "executionHost" = r."executionHost",
    "executionCwd" = r."executionCwd"
FROM "SwarmRun" AS r
WHERE r."uuid" = w."runUuid";

-- relationMode = "prisma": orphan rows (no run) cannot exist through the app; drop them so
-- the NOT NULL constraint holds.
DELETE FROM "SwarmWorker" WHERE "executorAgentUuid" IS NULL;
ALTER TABLE "SwarmWorker" ALTER COLUMN "executorAgentUuid" SET NOT NULL;

-- SwarmAttempt: the executor, copied at attempt creation.
ALTER TABLE "SwarmAttempt" ADD COLUMN "executorAgentUuid" TEXT;
UPDATE "SwarmAttempt" AS a
SET "executorAgentUuid" = r."mainAgentUuid"
FROM "SwarmRun" AS r
WHERE r."uuid" = a."runUuid";
DELETE FROM "SwarmAttempt" WHERE "executorAgentUuid" IS NULL;
ALTER TABLE "SwarmAttempt" ALTER COLUMN "executorAgentUuid" SET NOT NULL;

-- CreateIndex
CREATE INDEX "SwarmWorker_runUuid_executorAgentUuid_idx" ON "SwarmWorker"("runUuid", "executorAgentUuid");

-- CreateIndex
CREATE INDEX "SwarmWorker_executorAgentUuid_status_idx" ON "SwarmWorker"("executorAgentUuid", "status");

-- CreateIndex
CREATE INDEX "SwarmAttempt_executorAgentUuid_status_idx" ON "SwarmAttempt"("executorAgentUuid", "status");
