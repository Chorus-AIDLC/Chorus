// src/app/api/swarm-runs/eligibility/route.ts
// add-swarm-run-single-agent §3.0 — GET ?targetType=&targetUuid= : whether "Use swarm" is
// available on a target and why not (no_agent_owner, not_main_agent, …), plus whether a
// swarm-capable daemon is online for its main agent.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { requireAuth } from "@/lib/swarm-route";
import { getSwarmEligibility } from "@/services/swarm-run.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  const targetType = request.nextUrl.searchParams.get("targetType");
  const targetUuid = request.nextUrl.searchParams.get("targetUuid");
  if (!targetType || !targetUuid) return errors.badRequest("targetType and targetUuid are required");
  return success(await getSwarmEligibility(auth, targetType, targetUuid));
});
