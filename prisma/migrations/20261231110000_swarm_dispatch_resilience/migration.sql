-- harden-swarm-dispatch-resilience: worker wait reason + clocks (D1) and the persisted plan key (D7).
-- No backfill: legacy rows keep waitReason = NULL (never timed out until a dispatch pass
-- classifies them) and planKey = NULL (a fresh key is assigned on the next plan edit).
ALTER TABLE "SwarmWorker" ADD COLUMN "waitReason" TEXT;
ALTER TABLE "SwarmWorker" ADD COLUMN "offlineSince" TIMESTAMP(3);
ALTER TABLE "SwarmWorker" ADD COLUMN "waitSeq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SwarmWorker" ADD COLUMN "planKey" TEXT;
