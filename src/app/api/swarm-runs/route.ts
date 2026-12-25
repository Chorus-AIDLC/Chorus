// src/app/api/swarm-runs/route.ts
// add-swarm-run-single-agent §3.5 — create / list swarm runs.
//   POST { targetType, targetUuid, plan, idempotencyKey } — a user STARTS the run (the
//        click is the authorisation); an agent (the target's main agent) creates it in
//        pending_confirmation (its idempotencyKey is optional).
//   POST { targetType, targetUuid, request: { goal, budgetTier }, idempotencyKey } — a user
//        goal request (simplify-swarm-goal-entry): a `requested` run the main agent plans
//        and launches. Users only.
//   GET  ?ideaUuid= — every run rooted at the Idea (drawer).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { readObject, requireAgentBit, requireAuth, requireString } from "@/lib/swarm-route";
import { listRunsForIdea, proposePlan, requestRun, startPlan } from "@/services/swarm-run.service";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  const body = await readObject(request);
  const target = { targetType: requireString(body, "targetType"), targetUuid: requireString(body, "targetUuid") };
  if (body.request !== undefined) {
    // requestRun rejects every non-user actor (`user_only`).
    return success(await requestRun(auth, { ...target, request: body.request, idempotencyKey: body.idempotencyKey }));
  }
  const input = { ...target, plan: body.plan };
  if (auth.type === "user") {
    return success(await startPlan(auth, { ...input, idempotencyKey: body.idempotencyKey }));
  }
  if (auth.type !== "agent") return errors.forbidden("Unsupported actor");
  requireAgentBit(auth, "task:write");
  return success(await proposePlan(auth, { ...input, idempotencyKey: body.idempotencyKey }));
});

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:read");
  const ideaUuid = request.nextUrl.searchParams.get("ideaUuid");
  if (!ideaUuid) return errors.badRequest("ideaUuid is required");
  return success(await listRunsForIdea(auth, ideaUuid));
});
