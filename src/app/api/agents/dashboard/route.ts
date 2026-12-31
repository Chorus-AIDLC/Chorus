// src/app/api/agents/dashboard/route.ts
// GET /api/agents/dashboard — presence and busy time of the agents the user may see.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext, isUser } from "@/lib/auth";
import { getAgentDashboardList } from "@/services/agent-dashboard.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await getAuthContext(request);
  if (!auth) return errors.unauthorized();
  if (!isUser(auth)) {
    return errors.forbidden("Agent dashboard access requires a signed-in user");
  }
  return success(await getAgentDashboardList(auth));
});
