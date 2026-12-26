-- swarm review 2: an agent's propose call takes an optional idempotency key; a start idempotency key is unique per company (a client-chosen key used in
-- another company is no longer an existence oracle nor a way to pre-claim keys), and a
-- partial index serves the completion re-drive (type = 'completed' AND wakeDeliveredAt IS
-- NULL, oldest first, across companies).

-- AlterTable: the optional idempotency key of an agent's propose call.
ALTER TABLE "SwarmRun" ADD COLUMN "proposeIdempotencyKey" TEXT;

-- DropIndex
DROP INDEX "SwarmRun_startIdempotencyKey_key";

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRun_companyUuid_startIdempotencyKey_key" ON "SwarmRun"("companyUuid", "startIdempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "SwarmRun_companyUuid_proposeIdempotencyKey_key" ON "SwarmRun"("companyUuid", "proposeIdempotencyKey");

-- CreateIndex
CREATE INDEX "SwarmRunEvent_completed_undelivered_idx" ON "SwarmRunEvent"("createdAt") WHERE ("type" = 'completed' AND "wakeDeliveredAt" IS NULL);
