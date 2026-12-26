// src/app/api/swarm-runs/[uuid]/confirm/route.ts
// add-swarm-run-single-agent §3.5 — POST { planVersion, idempotencyKey } : a human
// confirms an agent-proposed plan (user only; no agent-side confirm exists).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { readObject, requireAuth } from "@/lib/swarm-route";
import { confirmPlan } from "@/services/swarm-run.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  if (typeof body.planVersion !== "number" || !Number.isInteger(body.planVersion)) {
    return errors.badRequest("planVersion is required");
  }
  return success(await confirmPlan(auth, uuid, { planVersion: body.planVersion, idempotencyKey: body.idempotencyKey }));
});
