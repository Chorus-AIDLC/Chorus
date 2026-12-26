// src/app/api/daemon/swarm-attempts/[uuid]/ack/route.ts
// add-swarm-run-single-agent §3.5 — POST { connectionUuid, readonlyEnforcement?,
// budgetEnforcement?, credentialIsolation?, startHead?, worktree?, cliVersion? } : the worker process
// started. Sets ackAt / deadlineAt, scrubs the token from the turn payload. `current:
// false` in the response tells the daemon to stop the process.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { optionalString, readObject, requireAuth, requireString } from "@/lib/swarm-route";
import { ackAttempt } from "@/services/swarm-dispatch.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  const worktree = body.worktree && typeof body.worktree === "object" && !Array.isArray(body.worktree)
    ? body.worktree as Record<string, unknown>
    : null;
  return success(await ackAttempt(auth, uuid, {
    connectionUuid: requireString(body, "connectionUuid"),
    readonlyEnforcement: optionalString(body, "readonlyEnforcement"),
    budgetEnforcement: optionalString(body, "budgetEnforcement"),
    credentialIsolation: optionalString(body, "credentialIsolation"),
    startHead: optionalString(body, "startHead"),
    cliVersion: optionalString(body, "cliVersion"),
    worktree: worktree ? {
      workerUuid: optionalString(worktree, "workerUuid"), baseSha: optionalString(worktree, "baseSha"),
      branch: optionalString(worktree, "branch"), path: optionalString(worktree, "path"),
    } : null,
  }));
});
