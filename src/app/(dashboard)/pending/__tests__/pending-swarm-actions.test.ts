// add-swarm-run-single-agent §4 — confirm / cancel a pending swarm plan card from the
// Pending view: same confirmPlan path (re-check + idempotency), stale-version guard.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: mockAuth }));
vi.mock("@/services/proposal.service", () => ({ getProposalByUuid: vi.fn() }));
vi.mock("@/services/task.service", () => ({ getTaskByUuid: vi.fn(), listAcceptanceCriteriaStatus: vi.fn() }));
vi.mock("@/lib/project-access-action", () => ({ denyUnlessEntityAccess: vi.fn() }));
vi.mock("@/app/(dashboard)/projects/[uuid]/proposals/[proposalUuid]/actions", () => ({ approveProposalAction: vi.fn(), rejectProposalAction: vi.fn() }));
vi.mock("@/app/(dashboard)/projects/[uuid]/tasks/[taskUuid]/actions", () => ({ verifyTaskAction: vi.fn(), updateTaskStatusAction: vi.fn() }));
vi.mock("@/app/(dashboard)/projects/comment-actions", () => ({ createCommentAction: vi.fn() }));

const swarm = vi.hoisted(() => {
  class SwarmError extends Error {
    constructor(public swarmCode: string, message = swarmCode) {
      super(message);
    }
  }
  return { SwarmError, getRun: vi.fn(), confirmPlan: vi.fn(), cancelRun: vi.fn() };
});
vi.mock("@/services/swarm-run.service", () => swarm);

import { confirmSwarmPlanFromPending, cancelSwarmPlanFromPending } from "../actions";

const auth = { type: "user", companyUuid: "c1", actorUuid: "u1" };

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(auth);
  swarm.getRun.mockResolvedValue({ uuid: "r1", status: "pending_confirmation", planVersion: 2 });
  swarm.confirmPlan.mockResolvedValue({ uuid: "r1", status: "running" });
  swarm.cancelRun.mockResolvedValue({ uuid: "r1", status: "cancelled" });
});

describe("confirmSwarmPlanFromPending", () => {
  it("confirms through confirmPlan with the seen version and the idempotency key", async () => {
    expect(await confirmSwarmPlanFromPending("r1", "2", "key-1")).toEqual({ success: true });
    expect(swarm.confirmPlan).toHaveBeenCalledWith(auth, "r1", { planVersion: 2, idempotencyKey: "key-1" });
  });

  it("is stale when the plan version moved or the run left pending_confirmation", async () => {
    expect(await confirmSwarmPlanFromPending("r1", "1", "k")).toEqual({ success: false, code: "stale" });
    swarm.getRun.mockResolvedValue({ uuid: "r1", status: "running", planVersion: 2 });
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, code: "stale" });
    expect(swarm.confirmPlan).not.toHaveBeenCalled();
  });

  it("maps a racing stale_plan_version to stale and other swarm errors to their code (translated client-side)", async () => {
    swarm.confirmPlan.mockRejectedValueOnce(new swarm.SwarmError("stale_plan_version"));
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, code: "stale" });
    swarm.confirmPlan.mockRejectedValueOnce(new swarm.SwarmError("target_not_actionable", "The task is done; the swarm run was cancelled"));
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, swarmCode: "target_not_actionable" });
    swarm.confirmPlan.mockRejectedValueOnce(new swarm.SwarmError("writable_requires_yolo", "Writable swarm runs are unavailable"));
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, swarmCode: "writable_requires_yolo" });
  });

  it("refuses unauthenticated callers and hidden runs", async () => {
    mockAuth.mockResolvedValueOnce(null);
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, swarmCode: "unauthorized" });
    swarm.getRun.mockRejectedValueOnce(new swarm.SwarmError("forbidden", "No access"));
    expect(await confirmSwarmPlanFromPending("r1", "2", "k")).toEqual({ success: false, swarmCode: "forbidden" });
  });

  it("rethrows non-swarm errors", async () => {
    swarm.confirmPlan.mockRejectedValueOnce(new Error("boom"));
    await expect(confirmSwarmPlanFromPending("r1", "2", "k")).rejects.toThrow("boom");
  });
});

describe("cancelSwarmPlanFromPending", () => {
  it("cancels a still-pending plan and is stale otherwise", async () => {
    expect(await cancelSwarmPlanFromPending("r1", "2")).toEqual({ success: true });
    expect(swarm.cancelRun).toHaveBeenCalledWith(auth, "r1", { reason: "cancelled_from_pending", expectedStatus: "pending_confirmation", expectedPlanVersion: 2 });
    swarm.getRun.mockResolvedValue({ uuid: "r1", status: "cancelled", planVersion: 2 });
    expect(await cancelSwarmPlanFromPending("r1", "2")).toEqual({ success: false, code: "stale" });
    swarm.getRun.mockResolvedValue({ uuid: "r1", status: "pending_confirmation", planVersion: 2 });
    swarm.cancelRun.mockRejectedValueOnce(new swarm.SwarmError("invalid_transition"));
    expect(await cancelSwarmPlanFromPending("r1", "2")).toEqual({ success: false, code: "stale" });
    // Confirmed by another editor between the guard read and the locked cancel: the service's
    // precondition refuses (stale_plan_version), surfaced as stale.
    swarm.cancelRun.mockRejectedValueOnce(new swarm.SwarmError("stale_plan_version"));
    expect(await cancelSwarmPlanFromPending("r1", "2")).toEqual({ success: false, code: "stale" });
  });
});
