// src/app/api/ideas/[uuid]/team-context/route.ts
// add-swarm-cross-agent-delegation §9 — the REST twin of chorus_get_idea_team_context for the
// Idea panel's compact Team section. The private roster (`routing`) is returned only to the
// Team owner (and the owner's own agents), exactly as the MCP tool does.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext } from "@/lib/auth";
import { requireAgentBit } from "@/lib/swarm-route";
import { getIdeaTeamContext } from "@/services/idea-team.service";
import { requireEntityAccess } from "@/services/project-access.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const GET = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await getAuthContext(request);
  if (!auth) return errors.unauthorized();
  requireAgentBit(auth, "idea:read");
  const { uuid } = await context.params;
  await requireEntityAccess(auth, "idea", uuid, "viewer");
  return success(await getIdeaTeamContext(auth, uuid));
});
