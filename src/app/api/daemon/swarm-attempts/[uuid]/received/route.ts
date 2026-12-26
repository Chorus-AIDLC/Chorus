// src/app/api/daemon/swarm-attempts/[uuid]/received/route.ts
// add-swarm-run-single-agent §3.5 — POST { connectionUuid } : the daemon queued the attempt's
// turn. Agent API key; the connection must own the attempt (else 404).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireAuth, requireString } from "@/lib/swarm-route";
import { receivedAttempt } from "@/services/swarm-dispatch.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await receivedAttempt(auth, uuid, { connectionUuid: requireString(body, "connectionUuid") }));
});
