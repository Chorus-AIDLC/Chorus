// src/services/swarm-scope.service.ts
// Read scope of a swarm worker (`chw_`) request.
//
// add-swarm-cross-agent-delegation §6: the phase-1 restriction to the run's root Idea
// subtree is lifted, for single-agent runs too. A worker reads through the normal
// project-access wrapper (`enablePresence` → `authorizeToolProjectAccess`) with its
// executor's identity, so it can read anything its executor can read in any project the
// executor's owner can access. What stays restricted is the tool surface: only the read tools in
// SWARM_WORKER_READ_TOOLS (get_task / get_document / get_idea / get_proposal, each gated by its
// `:read` bit; the worker context carries the executor's five `:read` bits) plus the four worker tools (SWARM_WORKER_ALLOWED_TOOLS); every
// write, approve, verify, comment, elaboration, claim and spawn tool remains forbidden.
// Project access itself is re-checked on every request by `validateWorkerToken`
// (`project_access_lost`).
//
// `assertInSwarmScope` is kept, as a no-op, as the hook a future scoped mode would fill in.

import type { SwarmScopeEntityType } from "@/lib/swarm-worker-guard";
import type { AuthContext } from "@/types/auth";

/** Scope hook for worker reads. Currently a no-op: worker reads use the executor's full read access. */
export async function assertInSwarmScope(
  _auth: AuthContext,
  _entityType: SwarmScopeEntityType,
  _uuid: string,
): Promise<void> {
  void _auth; void _entityType; void _uuid;
}
