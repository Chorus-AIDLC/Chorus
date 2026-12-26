-- AlterTable
ALTER TABLE "DaemonConnection" ADD COLUMN     "capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "SwarmRun" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "projectUuid" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetUuid" TEXT NOT NULL,
    "rootIdeaUuid" TEXT NOT NULL,
    "mainAgentUuid" TEXT NOT NULL,
    "mainSessionId" TEXT NOT NULL,
    "createdByType" TEXT NOT NULL,
    "createdByUuid" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "goal" TEXT NOT NULL,
    "planVersion" INTEGER NOT NULL DEFAULT 1,
    "confirmedVersion" INTEGER,
    "confirmedByUuid" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "startIdempotencyKey" TEXT,
    "spawnDepth" INTEGER NOT NULL DEFAULT 0,
    "maxWorkers" INTEGER NOT NULL,
    "workerTimeoutSec" INTEGER NOT NULL,
    "maxAttemptsPerWorker" INTEGER NOT NULL DEFAULT 2,
    "dispatchWaitSec" INTEGER NOT NULL DEFAULT 1800,
    "budgetTokens" INTEGER,
    "workerBudgetTokens" INTEGER,
    "workerBudgetUsd" DECIMAL(65,30),
    "baseSha" TEXT,
    "executionHost" TEXT,
    "executionCwd" TEXT,
    "summary" JSONB,
    "cancelReason" TEXT,
    "nextEventSeq" INTEGER NOT NULL DEFAULT 1,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwarmRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwarmWorker" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "runUuid" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "goal" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "expectedOutput" TEXT NOT NULL,
    "writeScope" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL,
    "currentAttempt" INTEGER NOT NULL DEFAULT 0,
    "dispatchWaitStartedAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "branch" TEXT,
    "worktreePath" TEXT,
    "worktreeState" TEXT,
    "acceptedDeliveryUuid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwarmWorker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwarmAttempt" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "workerUuid" TEXT NOT NULL,
    "runUuid" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "sessionId" TEXT NOT NULL,
    "daemonSessionUuid" TEXT,
    "connectionUuid" TEXT,
    "status" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3),
    "ackAt" TIMESTAMP(3),
    "lastHeartbeatAt" TIMESTAMP(3),
    "deadlineAt" TIMESTAMP(3),
    "exitConfirmedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "startHead" TEXT,
    "readonlyEnforcement" TEXT,
    "budgetEnforcement" TEXT,
    "credentialIsolation" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwarmAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwarmDelivery" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "runUuid" TEXT NOT NULL,
    "workerUuid" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "accepted" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "detail" JSONB,
    "commitSha" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SwarmDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwarmRunEvent" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "runUuid" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "wakeDeliveredAt" TIMESTAMP(3),
    "type" TEXT NOT NULL,
    "workerUuid" TEXT,
    "attempt" INTEGER,
    "actorType" TEXT NOT NULL,
    "actorUuid" TEXT NOT NULL,
    "actorLabel" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SwarmRunEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwarmWorkerCredential" (
    "id" SERIAL NOT NULL,
    "uuid" TEXT NOT NULL,
    "companyUuid" TEXT NOT NULL,
    "projectUuid" TEXT NOT NULL,
    "runUuid" TEXT NOT NULL,
    "workerUuid" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "agentUuid" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SwarmWorkerCredential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRun_uuid_key" ON "SwarmRun"("uuid");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRun_startIdempotencyKey_key" ON "SwarmRun"("startIdempotencyKey");

-- CreateIndex
CREATE INDEX "SwarmRun_companyUuid_rootIdeaUuid_idx" ON "SwarmRun"("companyUuid", "rootIdeaUuid");

-- CreateIndex
CREATE INDEX "SwarmRun_companyUuid_targetType_targetUuid_idx" ON "SwarmRun"("companyUuid", "targetType", "targetUuid");

-- CreateIndex
CREATE INDEX "SwarmRun_projectUuid_idx" ON "SwarmRun"("projectUuid");

-- CreateIndex
CREATE INDEX "SwarmRun_status_idx" ON "SwarmRun"("status");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmWorker_uuid_key" ON "SwarmWorker"("uuid");

-- CreateIndex
CREATE INDEX "SwarmWorker_companyUuid_idx" ON "SwarmWorker"("companyUuid");

-- CreateIndex
CREATE INDEX "SwarmWorker_status_idx" ON "SwarmWorker"("status");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmWorker_runUuid_index_key" ON "SwarmWorker"("runUuid", "index");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmAttempt_uuid_key" ON "SwarmAttempt"("uuid");

-- CreateIndex
CREATE INDEX "SwarmAttempt_runUuid_idx" ON "SwarmAttempt"("runUuid");

-- CreateIndex
CREATE INDEX "SwarmAttempt_companyUuid_status_idx" ON "SwarmAttempt"("companyUuid", "status");

-- CreateIndex
CREATE INDEX "SwarmAttempt_connectionUuid_status_idx" ON "SwarmAttempt"("connectionUuid", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmAttempt_workerUuid_attempt_key" ON "SwarmAttempt"("workerUuid", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmDelivery_uuid_key" ON "SwarmDelivery"("uuid");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmDelivery_dedupeKey_key" ON "SwarmDelivery"("dedupeKey");

-- CreateIndex
CREATE INDEX "SwarmDelivery_runUuid_idx" ON "SwarmDelivery"("runUuid");

-- CreateIndex
CREATE INDEX "SwarmDelivery_workerUuid_idx" ON "SwarmDelivery"("workerUuid");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRunEvent_uuid_key" ON "SwarmRunEvent"("uuid");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRunEvent_dedupeKey_key" ON "SwarmRunEvent"("dedupeKey");

-- CreateIndex
CREATE INDEX "SwarmRunEvent_companyUuid_type_wakeDeliveredAt_idx" ON "SwarmRunEvent"("companyUuid", "type", "wakeDeliveredAt");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRunEvent_runUuid_seq_key" ON "SwarmRunEvent"("runUuid", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmWorkerCredential_uuid_key" ON "SwarmWorkerCredential"("uuid");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmWorkerCredential_tokenHash_key" ON "SwarmWorkerCredential"("tokenHash");

-- CreateIndex
CREATE INDEX "SwarmWorkerCredential_runUuid_idx" ON "SwarmWorkerCredential"("runUuid");

-- CreateIndex
CREATE INDEX "SwarmWorkerCredential_workerUuid_attempt_idx" ON "SwarmWorkerCredential"("workerUuid", "attempt");
