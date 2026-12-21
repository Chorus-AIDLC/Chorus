-- add-swarm-run-single-agent §3.7: the daemon's verification of a writable delivery's commit SHA
-- (it must exist in the worker's worktree, be reachable from the worker branch and descend
-- from the attempt's startHead). finalize only cites / merges `verified` deliveries.
ALTER TABLE "SwarmDelivery" ADD COLUMN "shaVerification" TEXT;
ALTER TABLE "SwarmDelivery" ADD COLUMN "verifiedSha" TEXT;
