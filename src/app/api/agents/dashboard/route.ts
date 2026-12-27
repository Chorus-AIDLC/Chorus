// src/app/api/agents/dashboard/route.ts
// GET /api/agents/dashboard — company-wide agent presence and busy time.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext } from "@/lib/auth";
import { canViewAgentDashboard } from "@/lib/agent-dashboard-access";
import { getAgentDashboardList } from "@/services/agent-dashboard.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await getAuthContext(request);
  if (!auth) return errors.unauthorized();
  if (!(await canViewAgentDashboard(auth))) {
    return errors.forbidden("Agent dashboard access requires an allow-listed user");
  }
  return success(await getAgentDashboardList(auth));
});
