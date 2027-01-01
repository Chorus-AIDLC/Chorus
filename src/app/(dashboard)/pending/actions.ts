"use server";

// Inline actions for the global Pending page (openspec add-pending-actions-view D6).
//
// Every mutating action takes the `expectedVersion` the viewer saw (the source
// row's `updatedAt` ISO string from PendingItem.version). It re-reads the row and
// refuses with `code: "stale"` — changing nothing — when the row is gone, has
// left its waiting status, or was updated since. Otherwise it delegates to the
// EXISTING detail-page action so editor-role checks, the acceptance-criteria
// gate, activity logging, notifications and wakes stay identical.

import { getServerAuthContext } from "@/lib/auth-server";
import { getProposalByUuid, type DocumentDraft, type TaskDraft } from "@/services/proposal.service";
import { getTaskByUuid, listAcceptanceCriteriaStatus } from "@/services/task.service";
import { denyUnlessEntityAccess } from "@/lib/project-access-action";
import {
  approveProposalAction,
  rejectProposalAction,
} from "@/app/(dashboard)/projects/[uuid]/proposals/[proposalUuid]/actions";
import {
  verifyTaskAction,
  updateTaskStatusAction,
} from "@/app/(dashboard)/projects/[uuid]/tasks/[taskUuid]/actions";
import { createCommentAction } from "@/app/(dashboard)/projects/comment-actions";
import { cancelRun, confirmPlan, getRun, SwarmError } from "@/services/swarm-run.service";
import {
  toApprovalScope,
  toAcceptanceScope,
  type ApprovalScopeData,
  type AcceptanceScopeData,
} from "@/lib/approval-scope";

export type PendingActionResult =
  | { success: true; warning?: "noteFailed" }
  | { success: false; code?: "stale"; error?: string; swarmCode?: string };

const STALE: PendingActionResult = { success: false, code: "stale" };

type GuardResult = { ok: true } | { ok: false; result: PendingActionResult };

async function guardProposal(proposalUuid: string, expectedVersion: string): Promise<GuardResult> {
  const auth = await getServerAuthContext();
  if (!auth) return { ok: false, result: { success: false, error: "Unauthorized" } };
  // Hidden entities are refused before the version compare (no stale oracle).
  const denied = await denyUnlessEntityAccess(auth, "proposal", proposalUuid, "viewer");
  if (denied) return { ok: false, result: denied };
  const proposal = await getProposalByUuid(auth.companyUuid, proposalUuid);
  if (!proposal || proposal.status !== "pending" || proposal.updatedAt.toISOString() !== expectedVersion) {
    return { ok: false, result: STALE };
  }
  return { ok: true };
}

async function guardTask(taskUuid: string, expectedVersion: string): Promise<GuardResult> {
  const auth = await getServerAuthContext();
  if (!auth) return { ok: false, result: { success: false, error: "Unauthorized" } };
  // Hidden entities are refused before the version compare (no stale oracle).
  const denied = await denyUnlessEntityAccess(auth, "task", taskUuid, "viewer");
  if (denied) return { ok: false, result: denied };
  const task = await getTaskByUuid(auth.companyUuid, taskUuid);
  if (!task || task.status !== "to_verify" || task.updatedAt.toISOString() !== expectedVersion) {
    return { ok: false, result: STALE };
  }
  return { ok: true };
}

function normalize(result: { success: boolean; error?: string }): PendingActionResult {
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function approveProposalFromPending(
  proposalUuid: string,
  expectedVersion: string,
  note?: string,
): Promise<PendingActionResult> {
  const guard = await guardProposal(proposalUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  return normalize(await approveProposalAction(proposalUuid, note?.trim() || undefined));
}

export async function rejectProposalFromPending(
  proposalUuid: string,
  expectedVersion: string,
  note?: string,
): Promise<PendingActionResult> {
  const guard = await guardProposal(proposalUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  return normalize(await rejectProposalAction(proposalUuid, note?.trim() || undefined));
}

export async function verifyTaskFromPending(
  taskUuid: string,
  expectedVersion: string,
): Promise<PendingActionResult> {
  const guard = await guardTask(taskUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  return normalize(await verifyTaskAction(taskUuid));
}

export async function reopenTaskFromPending(
  taskUuid: string,
  expectedVersion: string,
  note?: string,
): Promise<PendingActionResult> {
  // updateTaskStatusAction has no to_verify check of its own, so this guard is
  // the only "still waiting" protection on reopen (D6).
  const guard = await guardTask(taskUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  const result = await updateTaskStatusAction(taskUuid, "in_progress");
  if (!result.success) return normalize(result);
  const trimmed = note?.trim();
  if (trimmed) {
    // Posted after the status change succeeds, through the regular comment path.
    const comment = await createCommentAction("task", taskUuid, trimmed);
    if (!comment.success) return { success: true, warning: "noteFailed" };
  }
  return { success: true };
}

// ===== Swarm plan cards (add-swarm-run-single-agent §4) =====
//
// `expectedVersion` is the plan version the viewer saw — the dialog's loaded plan
// (detail.planVersion), the one it rendered, not the list row's older snapshot. Confirm
// goes through the same `confirmPlan` path as the plan-card dialog — start-time
// re-check (operator write access, actionable target, planVersion) and the
// idempotency key — so a stale card or a double click never starts twice.

const SWARM_STALE_CODES = new Set(["stale_plan_version", "invalid_transition", "not_found"]);

function swarmFailure(error: unknown): PendingActionResult {
  if (error instanceof SwarmError) {
    if (SWARM_STALE_CODES.has(error.swarmCode)) return STALE;
    // The code only: the client shows its translated label (the message is English).
    return { success: false, swarmCode: error.swarmCode };
  }
  throw error;
}

async function guardSwarmRun(runUuid: string, expectedVersion: string) {
  const auth = await getServerAuthContext();
  if (!auth) return { ok: false as const, result: { success: false, swarmCode: "unauthorized" } as PendingActionResult };
  try {
    const run = await getRun(auth, runUuid);
    if (run.status !== "pending_confirmation" || String(run.planVersion) !== expectedVersion) {
      return { ok: false as const, result: STALE };
    }
    return { ok: true as const, auth, planVersion: run.planVersion };
  } catch (error) {
    return { ok: false as const, result: swarmFailure(error) };
  }
}

export async function confirmSwarmPlanFromPending(
  runUuid: string,
  expectedVersion: string,
  idempotencyKey: string,
): Promise<PendingActionResult> {
  const guard = await guardSwarmRun(runUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  try {
    // A target that stopped being actionable cancels the run and throws
    // target_not_actionable — surfaced verbatim below.
    await confirmPlan(guard.auth, runUuid, { planVersion: guard.planVersion, idempotencyKey });
    return { success: true };
  } catch (error) {
    return swarmFailure(error);
  }
}

export async function cancelSwarmPlanFromPending(
  runUuid: string,
  expectedVersion: string,
): Promise<PendingActionResult> {
  const guard = await guardSwarmRun(runUuid, expectedVersion);
  if (!guard.ok) return guard.result;
  try {
    // Conditional under the run lock: a plan confirmed (or edited) after the guard read is
    // never interrupted — the mismatch (stale_plan_version) surfaces as stale.
    await cancelRun(guard.auth, runUuid, {
      reason: "cancelled_from_pending",
      expectedStatus: "pending_confirmation",
      expectedPlanVersion: guard.planVersion,
    });
    return { success: true };
  } catch (error) {
    return swarmFailure(error);
  }
}

// ===== Scope loaders for the confirm dialog (D7) — read-only, viewer access =====

export async function getProposalScopeAction(
  proposalUuid: string,
): Promise<{ success: true; data: ApprovalScopeData } | { success: false; error: string }> {
  const auth = await getServerAuthContext();
  if (!auth) return { success: false, error: "Unauthorized" };
  const denied = await denyUnlessEntityAccess(auth, "proposal", proposalUuid, "viewer");
  if (denied) return denied;
  const proposal = await getProposalByUuid(auth.companyUuid, proposalUuid);
  if (!proposal) return { success: false, error: "Proposal not found" };
  return {
    success: true,
    data: toApprovalScope(
      proposal.documentDrafts as DocumentDraft[] | null,
      proposal.taskDrafts as TaskDraft[] | null,
      proposal.updatedAt,
    ),
  };
}

export async function getTaskAcceptanceScopeAction(
  taskUuid: string,
): Promise<{ success: true; data: AcceptanceScopeData } | { success: false; error: string }> {
  const auth = await getServerAuthContext();
  if (!auth) return { success: false, error: "Unauthorized" };
  const denied = await denyUnlessEntityAccess(auth, "task", taskUuid, "viewer");
  if (denied) return denied;
  const task = await getTaskByUuid(auth.companyUuid, taskUuid);
  if (!task) return { success: false, error: "Task not found" };
  const rows = await listAcceptanceCriteriaStatus(taskUuid);
  return { success: true, data: toAcceptanceScope(rows) };
}
