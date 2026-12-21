// src/app/api/swarm-runs/route.ts
// add-swarm-run-single-agent §3.5 — create / list swarm runs.
//   POST { targetType, targetUuid, plan, idempotencyKey } — a user STARTS the run (the
//        click is the authorisation); an agent (the target's main agent) creates it in
//        pending_confirmation.
//   GET  ?ideaUuid= — every run rooted at the Idea (drawer).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { readObject, requireAgentBit, requireAuth, requireString } from "@/lib/swarm-route";
import { listRunsForIdea, proposePlan, startPlan } from "@/services/swarm-run.service";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  const body = await readObject(request);
  const input = { targetType: requireString(body, "targetType"), targetUuid: requireString(body, "targetUuid"), plan: body.plan };
  if (auth.type === "user") {
    return success(await startPlan(auth, { ...input, idempotencyKey: body.idempotencyKey }));
  }
  if (auth.type !== "agent") return errors.forbidden("Unsupported actor");
  requireAgentBit(auth, "task:write");
  return success(await proposePlan(auth, input));
});

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:read");
  const ideaUuid = request.nextUrl.searchParams.get("ideaUuid");
  if (!ideaUuid) return errors.badRequest("ideaUuid is required");
  return success(await listRunsForIdea(auth, ideaUuid));
});
