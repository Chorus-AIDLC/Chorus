// src/app/api/swarm-runs/[uuid]/cancel/route.ts
// add-swarm-run-single-agent §3.5 — POST { workerUuid?, reason?, expectedStatus?, expectedPlanVersion? } :
// cancel the run, or one of its workers. Tokens are revoked and live attempts interrupted.
// `expectedStatus` / `expectedPlanVersion` make a run cancel conditional (checked under the run
// lock): "Cancel plan" sends pending_confirmation + the plan version shown, so a plan another
// editor confirmed meanwhile is never interrupted — the server answers 409 stale_plan_version.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { optionalString, readObject, requireAgentBit, requireAuth } from "@/lib/swarm-route";
import { cancelRun, cancelWorker, getRun } from "@/services/swarm-run.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:write");
  const { uuid } = await context.params;
  const body = await readObject(request);
  const workerUuid = optionalString(body, "workerUuid");
  if (workerUuid) {
    const run = await getRun(auth, uuid);
    if (!run.workers.some((worker) => worker.uuid === workerUuid)) return errors.notFound("Swarm worker");
    return success(await cancelWorker(auth, workerUuid));
  }
  const expectedStatus = optionalString(body, "expectedStatus") ?? undefined;
  const rawVersion = body.expectedPlanVersion;
  if (rawVersion !== undefined && rawVersion !== null && (typeof rawVersion !== "number" || !Number.isInteger(rawVersion))) {
    return errors.badRequest("expectedPlanVersion must be an integer");
  }
  return success(await cancelRun(auth, uuid, {
    reason: optionalString(body, "reason") ?? undefined,
    expectedStatus,
    expectedPlanVersion: typeof rawVersion === "number" ? rawVersion : undefined,
  }));
});
