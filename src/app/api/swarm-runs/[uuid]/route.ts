// src/app/api/swarm-runs/[uuid]/route.ts
// add-swarm-run-single-agent §3.5 — GET the run (workers, attempts, redacted deliveries,
// usage); PATCH { plan } edits a plan still awaiting confirmation.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireAgentBit, requireAuth } from "@/lib/swarm-route";
import { getRun, updatePlan } from "@/services/swarm-run.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const GET = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:read");
  const { uuid } = await context.params;
  return success(await getRun(auth, uuid));
});

export const PATCH = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:write");
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await updatePlan(auth, uuid, body.plan));
});
