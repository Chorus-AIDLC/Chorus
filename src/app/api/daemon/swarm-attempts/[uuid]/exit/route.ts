// src/app/api/daemon/swarm-attempts/[uuid]/exit/route.ts
// add-swarm-run-single-agent §3.5 — POST { connectionUuid, exitReason, pidGone?, detail? } : the
// attempt's process exited (`pidGone: true`, the default, sets exitConfirmedAt). A live
// attempt that exits without delivering is retried or failed; a superseded one is logged
// as `late_exit`.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireAuth, requireString } from "@/lib/swarm-route";
import { reportAttemptExit } from "@/services/swarm-dispatch.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await reportAttemptExit(auth, uuid, {
    connectionUuid: requireString(body, "connectionUuid"),
    exitReason: requireString(body, "exitReason"),
    pidGone: body.pidGone !== false,
    detail: body.detail && typeof body.detail === "object" && !Array.isArray(body.detail)
      ? body.detail as { costUsd?: number | null; usageTokens?: number | null }
      : null,
  }));
});
