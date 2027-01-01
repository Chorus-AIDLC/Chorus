-- AlterTable: owners recorded at credential issue (executor + main agent) for owner-scoped revocations.
ALTER TABLE "SwarmWorkerCredential" ADD COLUMN "agentOwnerUuid" TEXT,
ADD COLUMN "mainAgentOwnerUuid" TEXT;
