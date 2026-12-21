// src/app/api/daemon/swarm-workers/[uuid]/worktree/route.ts
// add-swarm-run-single-agent §3.7 — POST { state: "removed" | "retained", reason? } with the
// main agent's own key: the daemon's worktree cleanup outcome. `removed` is accepted only for
// a worktree the server marked merged; `retained` lists it in the run's `worktree_retained` events.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { optionalString, readObject, requireAuth, requireString } from "@/lib/swarm-route";
import { reportWorktreeState } from "@/services/swarm-dispatch.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await reportWorktreeState(auth, uuid, {
    state: requireString(body, "state"),
    reason: optionalString(body, "reason"),
  }));
});
