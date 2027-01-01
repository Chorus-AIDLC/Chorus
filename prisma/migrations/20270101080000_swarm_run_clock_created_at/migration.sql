-- AlterTable: SwarmRun."clockCreatedAt" is always stamped by the DB clock (UTC clock_timestamp),
-- the same clock as SwarmExecutorRevocation."cutoffAt". With a volatile default, ADD COLUMN
-- evaluates it for every existing row, so a run created before this migration (whose
-- "createdAt" may carry a skewed app-instance clock, see 20270101070000) receives the
-- migration-time DB clock: an upper bound of its true creation time. New rows get the same
-- DB clock as "createdAt". Revocation matches a run when
-- "cutoffAt" >= LEAST("createdAt", "clockCreatedAt"), which only ever errs fail-closed.
ALTER TABLE "SwarmRun" ADD COLUMN "clockCreatedAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp());
