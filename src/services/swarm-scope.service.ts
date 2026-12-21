// src/services/swarm-scope.service.ts
// add-swarm-run-single-agent §3.3 — target-bound reads for swarm workers. A worker may read
// only its run's root Idea and that Idea's Proposals, Tasks and Documents (the run target
// is always inside that set). Anything else is 403 `swarm_worker_forbidden`, even when
// the executing agent itself could read it. An unknown entity is also 403, so the check
// is not an existence oracle.

import { resolveDirectIdeaUuid } from "@/services/lineage.service";
import {
  SwarmWorkerForbiddenError,
  isSwarmWorkerContext,
  type SwarmScopeEntityType,
} from "@/lib/swarm-worker-guard";
import type { AuthContext } from "@/types/auth";

/** No-op for a non-worker context; throws `SwarmWorkerForbiddenError` outside the run's subtree. */
export async function assertInSwarmScope(
  auth: AuthContext,
  entityType: SwarmScopeEntityType,
  uuid: string,
): Promise<void> {
  if (!isSwarmWorkerContext(auth)) return;
  const rootIdeaUuid = typeof uuid === "string" && uuid
    ? await resolveDirectIdeaUuid(auth.companyUuid, entityType, uuid)
    : null;
  if (!rootIdeaUuid || rootIdeaUuid !== auth.swarmWorker.rootIdeaUuid) {
    throw new SwarmWorkerForbiddenError(`This ${entityType} is outside the swarm run's scope`);
  }
}
