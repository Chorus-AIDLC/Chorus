-- simplify-swarm-goal-entry: goal-request runs (status `requested`) record the user's goal
-- and budget tier until the main agent launches them.
ALTER TABLE "SwarmRun" ADD COLUMN "requestGoal" TEXT;
ALTER TABLE "SwarmRun" ADD COLUMN "budgetTier" TEXT;
