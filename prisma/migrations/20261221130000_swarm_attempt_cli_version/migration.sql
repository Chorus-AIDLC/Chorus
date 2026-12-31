-- add-swarm-run-single-agent §3.7: the worker backend CLI version reported at ack.
ALTER TABLE "SwarmAttempt" ADD COLUMN "cliVersion" TEXT;
