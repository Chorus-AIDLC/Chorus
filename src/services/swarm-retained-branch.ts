// src/services/swarm-retained-branch.ts
// add-swarm-cross-agent-delegation design §6 "Merge" — the state of a revoked executor's
// retained writable branch (`SwarmWorker.revokedBranch`), shared by the owner's "Allow merge"
// action (swarm-revoked-merge.service) and the main agent's finalize (swarm-run.service).
//
// A retained branch has ONE verifiable SHA at a time:
//   1. the newest `revoked_branch_head` event — the final HEAD of the branch, reported by the
//      worker's executor daemon once the writer exited (late exit / cleanup pass);
//   2. else the newest daemon-verified delivery of the worker (accepted or late);
//   3. else none: the branch is retained pending verification and cannot be authorised.
// The owner authorises exactly that SHA (`revoked_merge_authorized` event, actor = the user,
// payload.sha). Finalize accepts the worker as merged only when the main agent's CURRENT owner
// authorised the CURRENT verifiable SHA and the merged SHA equals it. A later head report with
// a different SHA therefore needs a fresh authorisation.
//
// Read-only and import-light (no swarm-run import) so both services can use it in their
// transactions without a cycle.

export const REVOKED_MERGE_EVENT = "revoked_merge_authorized";
export const RETAINED_HEAD_EVENT = "revoked_branch_head";

export const revokedMergeDedupeKey = (workerUuid: string, sha: string): string => `revoked-merge:${workerUuid}:${sha}`;
export const retainedHeadDedupeKey = (workerUuid: string, sha: string): string => `revoked-branch-head:${workerUuid}:${sha}`;

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export interface RetainedBranchState {
  workerUuid: string;
  /** The SHA the owner may authorise and the main agent may merge; null = pending verification. */
  verifiedSha: string | null;
  /** Where `verifiedSha` came from. */
  source: "daemon_head" | "delivery" | null;
  /** False when the reported final HEAD carries no commit beyond the run's base (nothing to merge). */
  hasCommits: boolean;
  /** The owner's authorisation of `verifiedSha` exists. */
  authorized: boolean;
}

interface EventLike {
  type: string;
  workerUuid: string | null;
  actorType: string;
  actorUuid: string;
  payload: unknown;
  seq: number;
}

/** The minimal read client (prisma or a transaction). */
export interface RetainedBranchClient {
  swarmRunEvent: { findMany(args: unknown): Promise<unknown[]> };
  swarmDelivery: { findMany(args: unknown): Promise<unknown[]> };
}

function shaOf(payload: unknown): string | null {
  const sha = (payload as { sha?: unknown } | null)?.sha;
  return typeof sha === "string" && FULL_SHA_RE.test(sha) ? sha : null;
}

/**
 * The retained-branch state of `workerUuids` in a run. `ownerUuid` is the main agent's human
 * owner, re-read by the caller (null = no owner: nothing can be authorised).
 */
export async function loadRetainedBranchStates(
  client: RetainedBranchClient,
  scope: { companyUuid: string; runUuid: string; ownerUuid: string | null; workerUuids: readonly string[] },
): Promise<Map<string, RetainedBranchState>> {
  const result = new Map<string, RetainedBranchState>();
  const workerUuids = [...new Set(scope.workerUuids)];
  if (workerUuids.length === 0) return result;
  const [events, deliveries] = await Promise.all([
    client.swarmRunEvent.findMany({
      where: {
        companyUuid: scope.companyUuid, runUuid: scope.runUuid, workerUuid: { in: workerUuids },
        type: { in: [RETAINED_HEAD_EVENT, REVOKED_MERGE_EVENT] },
      },
      select: { type: true, workerUuid: true, actorType: true, actorUuid: true, payload: true, seq: true },
      orderBy: { seq: "desc" },
    }) as Promise<EventLike[]>,
    client.swarmDelivery.findMany({
      where: {
        companyUuid: scope.companyUuid, runUuid: scope.runUuid, workerUuid: { in: workerUuids },
        shaVerification: "verified", verifiedSha: { not: null },
      },
      select: { workerUuid: true, verifiedSha: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }) as Promise<Array<{ workerUuid: string; verifiedSha: string | null }>>,
  ]);
  for (const workerUuid of workerUuids) {
    const own = events.filter((event) => event.workerUuid === workerUuid);
    const head = own.find((event) => event.type === RETAINED_HEAD_EVENT && shaOf(event.payload));
    let verifiedSha: string | null = null;
    let source: RetainedBranchState["source"] = null;
    let hasCommits = true;
    if (head) {
      verifiedSha = shaOf(head.payload);
      source = "daemon_head";
      hasCommits = (head.payload as { hasCommits?: unknown }).hasCommits !== false;
    } else {
      const delivered = deliveries.find((delivery) => delivery.workerUuid === workerUuid && delivery.verifiedSha);
      if (delivered?.verifiedSha && FULL_SHA_RE.test(delivered.verifiedSha.toLowerCase())) {
        verifiedSha = delivered.verifiedSha.toLowerCase();
        source = "delivery";
      }
    }
    const authorized = !!verifiedSha && hasCommits && !!scope.ownerUuid && own.some((event) =>
      event.type === REVOKED_MERGE_EVENT && event.actorType === "user" && event.actorUuid === scope.ownerUuid &&
      shaOf(event.payload) === verifiedSha);
    result.set(workerUuid, { workerUuid, verifiedSha, source, hasCommits, authorized });
  }
  return result;
}
