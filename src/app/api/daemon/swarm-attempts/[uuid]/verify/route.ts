// src/app/api/daemon/swarm-attempts/[uuid]/verify/route.ts
// add-swarm-run-single-agent §3.7 — POST { connectionUuid, deliveryUuid, resolvedSha, descendsFromStartHead,
// onBranch, reason? }: the daemon's own check of a writable delivery's commit in the worker's worktree
// (asked for by the exit response's `verify`). Only `verified` deliveries can be cited or merged by finalize.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { optionalString, readObject, requireAuth, requireString } from "@/lib/swarm-route";
import { verifyDeliverySha } from "@/services/swarm-dispatch.service";

type RouteContext = { params: Promise<{ uuid: string }> };

const bool = (value: unknown) => (typeof value === "boolean" ? value : null);

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await verifyDeliverySha(auth, uuid, {
    connectionUuid: requireString(body, "connectionUuid"),
    deliveryUuid: requireString(body, "deliveryUuid"),
    resolvedSha: optionalString(body, "resolvedSha"),
    descendsFromStartHead: bool(body.descendsFromStartHead),
    onBranch: bool(body.onBranch),
    reason: optionalString(body, "reason"),
  }));
});
