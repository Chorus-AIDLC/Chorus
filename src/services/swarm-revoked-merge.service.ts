// src/services/swarm-revoked-merge.service.ts
// add-swarm-cross-agent-delegation design §6 "Merge" — the owner's "Merge retained branch"
// confirmation (UI §9). A writable worker that failed `executor_revoked` after committing keeps
// its branch (`revokedBranch=true`); finalize refuses to list it as merged unless the main agent
// passes `confirmRevokedMerge: true`, which it may only do after a human authorised it.
//
// This module RECORDS that human authorisation: a `revoked_merge_authorized` run event (actor =
// the owner, deduped per worker) plus a comment on the run's target, so the main agent sees the
// authorisation in its normal comment flow. It never merges anything and never finalizes — the
// main agent's finalize does that, passing the flag.

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import type { AuthContext } from "@/types/auth";
import { requireProjectAccess } from "@/services/project-access.service";
import { createComment } from "@/services/comment.service";
import { appendEvent, emitRunChanged, lockRun } from "@/services/swarm-run.service";
import { SwarmError } from "@/services/swarm-run.types";

export const REVOKED_MERGE_EVENT = "revoked_merge_authorized";
export const revokedMergeDedupeKey = (workerUuid: string): string => `revoked-merge:${workerUuid}`;

/** Runs whose retained branches may still be merged by the main agent's finalize. */
const CONFIRMABLE_RUN_STATUSES = new Set(["running", "aggregating"]);

export interface RevokedMergeAccessDTO {
  /** The caller is the main agent's owner (the only one who may confirm). */
  canConfirm: boolean;
  /** Workers whose revoked branch the owner already confirmed. */
  confirmedWorkerUuids: string[];
}

export interface RevokedMergeConfirmationDTO {
  runUuid: string;
  workerUuid: string;
  confirmed: true;
  /** False when the worker was already confirmed (idempotent replay). */
  created: boolean;
}

async function loadRunForCaller(auth: AuthContext, runUuid: string) {
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid: auth.companyUuid } });
  if (!run) throw new SwarmError("not_found", "Swarm run not found");
  // An outsider learns nothing about the run.
  await requireProjectAccess(auth, run.projectUuid, "viewer");
  return run;
}

async function isMainAgentOwner(auth: AuthContext, companyUuid: string, mainAgentUuid: string): Promise<boolean> {
  if (auth.type !== "user") return false;
  const main = await prisma.agent.findFirst({ where: { companyUuid, uuid: mainAgentUuid }, select: { ownerUuid: true } });
  return !!main?.ownerUuid && main.ownerUuid === auth.actorUuid;
}

/** Whether the caller may confirm, and which revoked branches are already confirmed. */
export async function getRevokedMergeAccess(auth: AuthContext, runUuid: string): Promise<RevokedMergeAccessDTO> {
  const run = await loadRunForCaller(auth, runUuid);
  const [canConfirm, events] = await Promise.all([
    isMainAgentOwner(auth, auth.companyUuid, run.mainAgentUuid),
    prisma.swarmRunEvent.findMany({
      where: { runUuid, companyUuid: auth.companyUuid, type: REVOKED_MERGE_EVENT },
      select: { workerUuid: true },
    }),
  ]);
  return {
    canConfirm,
    confirmedWorkerUuids: [...new Set(events.map((event) => event.workerUuid).filter((uuid): uuid is string => !!uuid))],
  };
}

/**
 * The owner authorises the main agent to merge one revoked worker's retained branch. Only the
 * main agent's owner (a user with editor access) may do it, only for a `revokedBranch` worker
 * that is not merged / removed, and only while the run can still be finalized.
 */
export async function confirmRevokedMerge(
  auth: AuthContext,
  runUuid: string,
  workerUuid: string,
): Promise<RevokedMergeConfirmationDTO> {
  if (auth.type !== "user") throw new SwarmError("user_only", "Only the main agent's owner can confirm a revoked merge");
  const pre = await loadRunForCaller(auth, runUuid);
  await requireProjectAccess(auth, pre.projectUuid, "editor");
  if (!(await isMainAgentOwner(auth, auth.companyUuid, pre.mainAgentUuid))) {
    throw new SwarmError("forbidden", "Only the main agent's owner can confirm a revoked merge");
  }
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
    const { duplicate } = await appendEvent(tx, run, {
      type: REVOKED_MERGE_EVENT,
      dedupeKey: revokedMergeDedupeKey(workerUuid),
      actor,
      workerUuid,
      attempt: worker.currentAttempt || null,
      payload: { branch: worker.branch, confirmRevokedMerge: true },
    });
    return { run, worker, created: !duplicate };
  });
  if (outcome.created) {
    emitRunChanged(outcome.run, "updated", auth.actorUuid);
    try {
      // The human authorisation the main agent needs before it passes confirmRevokedMerge.
      await createComment({
        companyUuid: auth.companyUuid,
        targetType: outcome.run.targetType as Parameters<typeof createComment>[0]["targetType"],
        targetUuid: outcome.run.targetUuid,
        authorType: "user",
        authorUuid: auth.actorUuid,
        content:
          `Authorized merging the retained branch ${outcome.worker.branch ? `\`${outcome.worker.branch}\` ` : ""}` +
          `of swarm worker ${outcome.worker.index} (run ${runUuid}), whose executor was revoked. ` +
          "Finalize may list it as merged with `confirmRevokedMerge: true`.",
      });
    } catch (error) {
      // The event is the record; a lost comment is logged, never undone.
      logger.warn({ err: error, runUuid, workerUuid }, "Revoked-merge authorization comment failed");
    }
  }
  return { runUuid, workerUuid, confirmed: true, created: outcome.created };
}
