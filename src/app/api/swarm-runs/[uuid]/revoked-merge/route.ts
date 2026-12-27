// src/app/api/swarm-runs/[uuid]/revoked-merge/route.ts
// add-swarm-cross-agent-delegation design §6 "Merge" / §9 — the owner's "Merge retained branch"
// confirmation of a revoked executor's retained writable branch.
//   GET                 → { canConfirm, confirmedWorkerUuids } (any viewer of the run)
//   POST { workerUuid } → records the owner's authorisation (`revoked_merge_authorized` event +
//                         a comment on the target). Owner (user) only. The main agent then
//                         passes `confirmRevokedMerge: true` to finalize; this route never merges.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireAgentBit, requireAuth, requireString } from "@/lib/swarm-route";
import { confirmRevokedMerge, getRevokedMergeAccess } from "@/services/swarm-revoked-merge.service";

type RouteContext = { params: Promise<{ uuid: string }> };

export const GET = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:read");
  const { uuid } = await context.params;
  return success(await getRevokedMergeAccess(auth, uuid));
});

export const POST = withErrorHandler<{ uuid: string }>(async (request: NextRequest, context: RouteContext) => {
  const auth = await requireAuth(request);
  const { uuid } = await context.params;
  const body = await readObject(request);
  return success(await confirmRevokedMerge(auth, uuid, requireString(body, "workerUuid")));
});
