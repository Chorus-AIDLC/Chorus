-- AlterTable: SwarmRun.createdAt is stamped by the DB clock (UTC clock_timestamp), the same clock
-- as SwarmExecutorRevocation.cutoffAt. Existing rows keep their stored values.
ALTER TABLE "SwarmRun" ALTER COLUMN "createdAt" SET DEFAULT timezone('UTC'::text, clock_timestamp());
