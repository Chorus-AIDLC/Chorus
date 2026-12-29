// src/services/swarm-revoked-merge.service.ts
// add-swarm-cross-agent-delegation design §6 "Merge" — a revoked executor's retained writable
// branch (`revokedBranch=true`, set by swarm-revocation for every writable worker that started).
//
// Three steps, all server-enforced (see swarm-retained-branch for the shared state):
//   1. `reportRetainedHead` — the worker's executor daemon reports the branch's final HEAD once
//      the writer exited (a `revoked_branch_head` event). That, or a daemon-verified delivery,
//      is the branch's verifiable SHA; without one the branch stays retained pending verification.
//   2. `confirmRevokedMerge` — the main agent's human owner (project editor) "Allow merge"s that
//      exact SHA: a `revoked_merge_authorized` event (actor = the owner, payload.sha) plus a
//      comment on the run's target, so the main agent sees it in its normal comment flow.
//   3. The main agent's finalize (swarm-run `resolveMerged`) lists the worker as merged only with
//      `confirmRevokedMerge: true`, the owner's authorisation of the current verifiable SHA, and
//      merged SHA == that SHA. This module never merges and never finalizes.

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import type { AuthContext } from "@/types/auth";
import { getProjectAccess, levelAtLeast, requireProjectAccess } from "@/services/project-access.service";
import { createComment } from "@/services/comment.service";
import { appendEvent, emitRunChanged, lockRun } from "@/services/swarm-run.service";
import { SwarmError } from "@/services/swarm-run.types";
import {
  REVOKED_MERGE_EVENT,
  RETAINED_HEAD_EVENT,
  loadRetainedBranchStates,
  retainedHeadDedupeKey,
  revokedMergeDedupeKey,
  type RetainedBranchState,
} from "@/services/swarm-retained-branch";

export { REVOKED_MERGE_EVENT, RETAINED_HEAD_EVENT, revokedMergeDedupeKey, retainedHeadDedupeKey };
export const RETAINED_HEAD_REJECTED_EVENT = "revoked_branch_unverified";

/** Runs whose retained branches may still be merged by the main agent's finalize. */
const CONFIRMABLE_RUN_STATUSES = new Set(["running", "aggregating"]);
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export interface RevokedMergeAccessDTO {
  /** The caller is the main agent's owner AND a project editor (the POST's own predicate). */
  canConfirm: boolean;
  /** Workers whose CURRENT verifiable SHA the owner already authorised. */
  confirmedWorkerUuids: string[];
  /** Every revoked worker's retained branch: its verifiable SHA (null = pending verification). */
  branches: RetainedBranchState[];
}

export interface RevokedMergeConfirmationDTO {
  runUuid: string;
  workerUuid: string;
  confirmed: true;
  /** The authorised SHA: the only one finalize accepts for this worker. */
  sha: string;
  /** False when that SHA was already authorised (idempotent replay). */
  created: boolean;
}

async function loadRunForCaller(auth: AuthContext, runUuid: string) {
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid: auth.companyUuid } });
  if (!run) throw new SwarmError("not_found", "Swarm run not found");
  // An outsider learns nothing about the run.
  await requireProjectAccess(auth, run.projectUuid, "viewer");
  return run;
}

async function mainAgentOwnerUuid(companyUuid: string, mainAgentUuid: string): Promise<string | null> {
  const main = await prisma.agent.findFirst({ where: { companyUuid, uuid: mainAgentUuid }, select: { ownerUuid: true } });
  return main?.ownerUuid ?? null;
}

/**
 * The single "may this caller authorise?" predicate, used by both GET (`canConfirm`) and POST:
 * a user who is the main agent's owner and has editor access to the run's project.
 */
async function mayAuthorize(auth: AuthContext, run: { companyUuid: string; projectUuid: string; mainAgentUuid: string }): Promise<boolean> {
  if (auth.type !== "user") return false;
  const ownerUuid = await mainAgentOwnerUuid(run.companyUuid, run.mainAgentUuid);
  if (!ownerUuid || ownerUuid !== auth.actorUuid) return false;
  const { level } = await getProjectAccess(auth, run.projectUuid);
  return levelAtLeast(level, "editor");
}

/** Whether the caller may authorise, and each retained branch's verifiable / authorised state. */
export async function getRevokedMergeAccess(auth: AuthContext, runUuid: string): Promise<RevokedMergeAccessDTO> {
  const run = await loadRunForCaller(auth, runUuid);
  const [canConfirm, ownerUuid, workers] = await Promise.all([
    mayAuthorize(auth, run),
    mainAgentOwnerUuid(auth.companyUuid, run.mainAgentUuid),
    prisma.swarmWorker.findMany({ where: { runUuid, companyUuid: auth.companyUuid, revokedBranch: true }, select: { uuid: true } }),
  ]);
  const states = await loadRetainedBranchStates(prisma, {
    companyUuid: auth.companyUuid, runUuid, ownerUuid, workerUuids: workers.map((worker) => worker.uuid),
  });
  const branches = [...states.values()];
  return {
    canConfirm,
    confirmedWorkerUuids: branches.filter((branch) => branch.authorized).map((branch) => branch.workerUuid),
    branches,
  };
}

/**
 * The owner authorises the main agent to merge one revoked worker's retained branch AT its
 * verifiable SHA. Only the main agent's owner (a user with editor access) may do it, only for a
 * `revokedBranch` worker that is not merged / removed and has a verifiable SHA with commits, and
 * only while the run can still be finalized. `expectedSha` (what the owner saw) must still be
 * the current verifiable SHA.
 */
export async function confirmRevokedMerge(
  auth: AuthContext,
  runUuid: string,
  workerUuid: string,
  expectedSha?: string | null,
): Promise<RevokedMergeConfirmationDTO> {
  if (auth.type !== "user") throw new SwarmError("user_only", "Only the main agent's owner can allow a revoked merge");
  const pre = await loadRunForCaller(auth, runUuid);
  await requireProjectAccess(auth, pre.projectUuid, "editor");
  if (!(await mayAuthorize(auth, pre))) {
    throw new SwarmError("forbidden", "Only the main agent's owner can allow a revoked merge");
  }
  const expected = expectedSha ? expectedSha.trim().toLowerCase() : null;
  const named = auth as AuthContext & { name?: string; email?: string };
  const actor = { actorType: "user", actorUuid: auth.actorUuid, actorLabel: named.name || named.email || "user" };
  const outcome = await prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, runUuid);
    const worker = await tx.swarmWorker.findFirst({ where: { uuid: workerUuid, runUuid, companyUuid: auth.companyUuid } });
    if (!worker) throw new SwarmError("not_found", "Swarm worker not found");
    if (!worker.revokedBranch) {
      throw new SwarmError("invalid_transition", "The worker has no retained branch from a revoked executor");
    }
    if (worker.worktreeState === "merged" || worker.worktreeState === "removed") {
      throw new SwarmError("invalid_transition", `The worker's branch is already ${worker.worktreeState}`);
    }
    if (!CONFIRMABLE_RUN_STATUSES.has(run.status)) {
      throw new SwarmError("invalid_transition", `Run is ${run.status}; its branches can no longer be merged by finalize`);
    }
    const state = (await loadRetainedBranchStates(tx, {
      companyUuid: auth.companyUuid, runUuid, ownerUuid: auth.actorUuid, workerUuids: [worker.uuid],
    })).get(worker.uuid);
    if (!state?.verifiedSha || !state.hasCommits) {
      throw new SwarmError("revoked_branch_unverified",
        "The retained branch has no daemon-verified commit yet (waiting for the executor daemon's final-HEAD report)");
    }
    if (expected && expected !== state.verifiedSha) {
      throw new SwarmError("revoked_branch_unverified",
        `The retained branch's verified commit changed to ${state.verifiedSha}; review it again before allowing the merge`);
    }
    const { duplicate } = await appendEvent(tx, run, {
      type: REVOKED_MERGE_EVENT,
      dedupeKey: revokedMergeDedupeKey(workerUuid, state.verifiedSha),
      actor,
      workerUuid,
      attempt: worker.currentAttempt || null,
      payload: { branch: worker.branch, sha: state.verifiedSha, source: state.source },
    });
    return { run, worker, sha: state.verifiedSha, created: !duplicate };
  });
  if (outcome.created) {
    emitRunChanged(outcome.run, "updated", auth.actorUuid);
    try {
      // Tells the main agent, in its normal comment flow, which exact commit it may merge.
      await createComment({
        companyUuid: auth.companyUuid,
        targetType: outcome.run.targetType as Parameters<typeof createComment>[0]["targetType"],
        targetUuid: outcome.run.targetUuid,
        authorType: "user",
        authorUuid: auth.actorUuid,
        content:
          `Allowed merging the retained branch ${outcome.worker.branch ? `\`${outcome.worker.branch}\` ` : ""}` +
          `of swarm worker ${outcome.worker.index} (run ${runUuid}), whose executor was revoked, at commit \`${outcome.sha}\`. ` +
          "The main agent may merge exactly that commit and finalize with " +
          `\`confirmRevokedMerge: true\` and \`merged: [{ workerUuid: "${workerUuid}", sha: "${outcome.sha}" }]\`.`,
      });
    } catch (error) {
      // The event is the record; a lost comment is logged, never undone.
      logger.warn({ err: error, runUuid, workerUuid }, "Revoked-merge authorization comment failed");
    }
  }
  return { runUuid, workerUuid, confirmed: true, sha: outcome.sha, created: outcome.created };
}

export interface RetainedHeadInput {
  /** `git rev-parse --verify refs/heads/<branch>^{commit}` in the worker's worktree. */
  headSha?: string | null;
  /** `git merge-base --is-ancestor <baseSha> <headSha>`. */
  descendsFromBase?: boolean | null;
  /** headSha differs from the resolved base SHA (the branch carries at least one commit). */
  hasCommits?: boolean | null;
  reason?: string | null;
}

export interface RetainedHeadResultDTO {
  workerUuid: string;
  recorded: boolean;
  /** Why nothing was recorded: not_retained | rejected. */
  reason: string | null;
  sha: string | null;
}

/**
 * The worker's executor daemon reports the final HEAD of a revoked worker's retained branch,
 * after the writer exited (a late exit report) or on its cleanup pass. Only the worker's
 * executor (the daemon's own agent key) may report. A worker that is not a retained revoked
 * branch answers `recorded: false, reason: "not_retained"` (the daemon reports after any late
 * exit). A HEAD that is not a full SHA descending from the run's base is rejected (a
 * `revoked_branch_unverified` event, nothing to authorise). Idempotent per SHA; a new SHA
 * supersedes the earlier one and voids its authorisation.
 */
export async function reportRetainedHead(
  auth: AuthContext,
  workerUuid: string,
  input: RetainedHeadInput,
): Promise<RetainedHeadResultDTO> {
  if (auth.type !== "agent") throw new SwarmError("forbidden", "Only the daemon's agent key can report a retained branch");
  const pre = await prisma.swarmWorker.findFirst({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
  if (!pre || pre.executorAgentUuid !== auth.actorUuid) throw new SwarmError("not_found", "Swarm worker not found");
  const headSha = typeof input.headSha === "string" ? input.headSha.trim().toLowerCase() : "";
  const reasons: string[] = [];
  if (!FULL_SHA_RE.test(headSha)) reasons.push("invalid_head");
  if (input.descendsFromBase !== true) reasons.push("not_descendant_of_base");
  const actor = { actorType: "agent", actorUuid: auth.actorUuid, actorLabel: "daemon" };
  const result = await prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, pre.runUuid);
    const worker = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
    if (run.mode !== "writable" || !worker.revokedBranch || worker.worktreeState === "merged" || worker.worktreeState === "removed") {
      return { run, recorded: false, changed: false, reason: "not_retained" as string | null, sha: null as string | null };
    }
    if (reasons.length) {
      const { duplicate } = await appendEvent(tx, run, {
        type: RETAINED_HEAD_REJECTED_EVENT,
        dedupeKey: `revoked-branch-unverified:${worker.uuid}:${headSha || "none"}`,
        actor,
        workerUuid: worker.uuid,
        payload: {
          branch: worker.branch, headSha: headSha || null, reasons,
          ...(input.reason ? { daemonReason: String(input.reason).slice(0, 100) } : {}),
        },
      });
      return { run, recorded: false, changed: !duplicate, reason: "rejected", sha: null };
    }
    const { duplicate } = await appendEvent(tx, run, {
      type: RETAINED_HEAD_EVENT,
      dedupeKey: retainedHeadDedupeKey(worker.uuid, headSha),
      actor,
      workerUuid: worker.uuid,
      payload: { branch: worker.branch, sha: headSha, hasCommits: input.hasCommits !== false },
    });
    return { run, recorded: true, changed: !duplicate, reason: null, sha: headSha };
  });
  if (result.changed) emitRunChanged(result.run, "updated");
  return { workerUuid, recorded: result.recorded, reason: result.reason, sha: result.sha };
}
