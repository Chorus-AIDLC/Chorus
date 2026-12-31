// src/app/api/swarm-runs/[uuid]/revoked-merge/route.ts
// add-swarm-cross-agent-delegation design §6 "Merge" / §9 — the owner's "Allow merge" of a
// revoked executor's retained writable branch.
//   GET                       → { canConfirm, confirmedWorkerUuids, branches } (any viewer of
//                               the run; `canConfirm` uses the POST's owner + editor predicate)
//   POST { workerUuid, sha? } → records the owner's authorisation of the branch's daemon-verified
//                               SHA (`revoked_merge_authorized` event + a comment on the target).
//                               Owner (user, project editor) only. Finalize then accepts exactly
//                               that SHA with `confirmRevokedMerge: true`; this route never merges.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { optionalString, readObject, requireAgentBit, requireAuth, requireString } from "@/lib/swarm-route";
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
  return success(await confirmRevokedMerge(auth, uuid, requireString(body, "workerUuid"), optionalString(body, "sha")));
});
