// src/app/api/swarm-runs/[uuid]/events/route.ts
// add-swarm-run-single-agent §3.5 — GET ?afterSeq=&limit= : the run's event log with
// seq > afterSeq, in order (the replay source of truth; SSE only signals a change).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { requireAgentBit, requireAuth } from "@/lib/swarm-route";
import { listEvents } from "@/services/swarm-run.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const GET = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:read");
  const { uuid } = await context.params;
  const params = request.nextUrl.searchParams;
  const afterSeq = Number(params.get("afterSeq") ?? 0);
  const limit = Number(params.get("limit") ?? 200);
  const events = await listEvents(auth, uuid, Number.isFinite(afterSeq) ? afterSeq : 0, Number.isFinite(limit) ? limit : 200);
  return success({ events, lastSeq: events.at(-1)?.seq ?? Math.max(0, Math.floor(afterSeq) || 0) });
});
