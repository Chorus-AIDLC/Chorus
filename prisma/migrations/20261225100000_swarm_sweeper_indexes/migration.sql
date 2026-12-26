-- swarm review fixes: the sweeper selects only actionable rows.
-- `requestWakeDeliveredAt` marks a goal request whose `swarm_requested` wake turn exists, so
-- the re-drive pass never re-reads it; the composite indexes back the age-based expiry passes
-- (status + createdAt) and the dispatch-wait pass (status + dispatchWaitStartedAt).
ALTER TABLE "SwarmRun" ADD COLUMN "requestWakeDeliveredAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "SwarmRun_status_createdAt_idx" ON "SwarmRun"("status", "createdAt");

-- CreateIndex
CREATE INDEX "SwarmWorker_status_dispatchWaitStartedAt_idx" ON "SwarmWorker"("status", "dispatchWaitStartedAt");
