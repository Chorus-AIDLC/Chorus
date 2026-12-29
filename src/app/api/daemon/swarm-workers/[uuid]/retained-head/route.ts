// src/app/api/daemon/swarm-workers/[uuid]/retained-head/route.ts
// add-swarm-cross-agent-delegation design §6 "Merge" — POST { headSha, descendsFromBase,
// hasCommits, reason? } with the worker executor's own key: the final HEAD of a revoked
// worker's retained branch, checked by the daemon in the worktree once the writer exited.
// It becomes the branch's verifiable SHA, the only one the owner can "Allow merge" and the
// main agent can finalize as merged. A worker without a retained revoked branch answers
// `{ recorded: false, reason: "not_retained" }`.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { optionalString, readObject, requireAuth } from "@/lib/swarm-route";
import { reportRetainedHead } from "@/services/swarm-revoked-merge.service";

type RouteContext = { params: Promise<{ uuid: string }> };

const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await reportRetainedHead(auth, uuid, {
    headSha: optionalString(body, "headSha"),
    descendsFromBase: flag(body.descendsFromBase),
    hasCommits: flag(body.hasCommits),
    reason: optionalString(body, "reason"),
  }));
});
