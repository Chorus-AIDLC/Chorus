// src/app/api/swarm-runs/executors/route.ts
// add-swarm-cross-agent-delegation §8 — GET ?targetType=&targetUuid=&mode= : the REST twin of
// chorus_swarm_list_executors. The service admits only the target's main agent or that
// agent's owner (the swarm request form's "Agents" multi-select).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { requireAgentBit, requireAuth } from "@/lib/swarm-route";
import { listSwarmExecutors } from "@/services/swarm-executor.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:write");
  const targetType = request.nextUrl.searchParams.get("targetType");
  const targetUuid = request.nextUrl.searchParams.get("targetUuid");
  const mode = request.nextUrl.searchParams.get("mode") ?? undefined;
  if (!targetType || !targetUuid) return errors.badRequest("targetType and targetUuid are required");
  if (mode !== undefined && mode !== "readonly" && mode !== "writable") return errors.badRequest("mode must be readonly or writable");
  return success(await listSwarmExecutors(auth, { targetType, targetUuid, mode }));
});
