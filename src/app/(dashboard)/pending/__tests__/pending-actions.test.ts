// Stale-guard + delegation tests for the Pending page inline actions (D6).
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: mockAuth }));

const mockGetProposal = vi.hoisted(() => vi.fn());
vi.mock("@/services/proposal.service", () => ({ getProposalByUuid: mockGetProposal }));

const mockGetTask = vi.hoisted(() => vi.fn());
const mockListAc = vi.hoisted(() => vi.fn());
vi.mock("@/services/task.service", () => ({
  getTaskByUuid: mockGetTask,
  listAcceptanceCriteriaStatus: mockListAc,
}));

const mockDeny = vi.hoisted(() => vi.fn());
vi.mock("@/lib/project-access-action", () => ({ denyUnlessEntityAccess: mockDeny }));

const mockApprove = vi.hoisted(() => vi.fn());
const mockReject = vi.hoisted(() => vi.fn());
vi.mock("@/app/(dashboard)/projects/[uuid]/proposals/[proposalUuid]/actions", () => ({
  approveProposalAction: mockApprove,
  rejectProposalAction: mockReject,
}));

const mockVerify = vi.hoisted(() => vi.fn());
const mockUpdateStatus = vi.hoisted(() => vi.fn());
vi.mock("@/app/(dashboard)/projects/[uuid]/tasks/[taskUuid]/actions", () => ({
  verifyTaskAction: mockVerify,
  updateTaskStatusAction: mockUpdateStatus,
}));

const mockCreateComment = vi.hoisted(() => vi.fn());
vi.mock("@/app/(dashboard)/projects/comment-actions", () => ({ createCommentAction: mockCreateComment }));

import {
  approveProposalFromPending,
  rejectProposalFromPending,
  verifyTaskFromPending,
  reopenTaskFromPending,
  getProposalScopeAction,
  getTaskAcceptanceScopeAction,
} from "../actions";

const V1 = "2026-11-20T10:00:00.000Z";
const V2 = "2026-11-21T10:00:00.000Z";
const auth = { type: "user", companyUuid: "c1", actorUuid: "u1" };

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(auth);
  mockDeny.mockResolvedValue(null);
  mockApprove.mockResolvedValue({ success: true });
  mockReject.mockResolvedValue({ success: true });
  mockVerify.mockResolvedValue({ success: true });
  mockUpdateStatus.mockResolvedValue({ success: true });
  mockCreateComment.mockResolvedValue({ success: true, comment: {} });
});

const proposal = (status: string, updatedAt: string) => ({ uuid: "p1", status, updatedAt: new Date(updatedAt) });
const task = (status: string, updatedAt: string) => ({ uuid: "t1", status, updatedAt: new Date(updatedAt) });

describe("approveProposalFromPending / rejectProposalFromPending", () => {
  it("delegates to approveProposalAction when version and status match", async () => {
    mockGetProposal.mockResolvedValue(proposal("pending", V1));
    const r = await approveProposalFromPending("p1", V1, "  looks good  ");
    expect(r).toEqual({ success: true });
    expect(mockGetProposal).toHaveBeenCalledWith("c1", "p1");
    expect(mockApprove).toHaveBeenCalledWith("p1", "looks good");
  });

  it("returns stale without side effects when the version changed", async () => {
    mockGetProposal.mockResolvedValue(proposal("pending", V2));
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, code: "stale" });
    expect(mockApprove).not.toHaveBeenCalled();
  });

  it("returns stale when the proposal left pending (e.g. rejected back to draft)", async () => {
    mockGetProposal.mockResolvedValue(proposal("draft", V1));
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, code: "stale" });
    expect(await rejectProposalFromPending("p1", V1, "no")).toEqual({ success: false, code: "stale" });
    expect(mockApprove).not.toHaveBeenCalled();
    expect(mockReject).not.toHaveBeenCalled();
  });

  it("returns stale when the proposal no longer exists", async () => {
    mockGetProposal.mockResolvedValue(null);
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, code: "stale" });
  });

  it("delegates reject with the reason and passes failures through", async () => {
    mockGetProposal.mockResolvedValue(proposal("pending", V1));
    mockReject.mockResolvedValue({ success: false, error: "Permission denied" });
    expect(await rejectProposalFromPending("p1", V1, "needs work")).toEqual({ success: false, error: "Permission denied" });
    expect(mockReject).toHaveBeenCalledWith("p1", "needs work");
  });

  it("refuses entities the caller cannot see before comparing versions", async () => {
    mockDeny.mockResolvedValue({ success: false, error: "Project not found" });
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, error: "Project not found" });
    expect(await verifyTaskFromPending("t1", V1)).toEqual({ success: false, error: "Project not found" });
    expect(mockGetProposal).not.toHaveBeenCalled();
    expect(mockGetTask).not.toHaveBeenCalled();
    expect(mockApprove).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated callers before reading", async () => {
    mockAuth.mockResolvedValue(null);
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, error: "Unauthorized" });
    expect(mockGetProposal).not.toHaveBeenCalled();
  });
});

describe("verifyTaskFromPending", () => {
  it("delegates to verifyTaskAction on match", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    expect(await verifyTaskFromPending("t1", V1)).toEqual({ success: true });
    expect(mockVerify).toHaveBeenCalledWith("t1");
  });

  it("returns stale on changed version or left status", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V2));
    expect(await verifyTaskFromPending("t1", V1)).toEqual({ success: false, code: "stale" });
    mockGetTask.mockResolvedValue(task("done", V1));
    expect(await verifyTaskFromPending("t1", V1)).toEqual({ success: false, code: "stale" });
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("surfaces the existing action's AC-gate refusal", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    mockVerify.mockResolvedValue({ success: false, error: "Not all required acceptance criteria are passed" });
    expect(await verifyTaskFromPending("t1", V1)).toEqual({
      success: false,
      error: "Not all required acceptance criteria are passed",
    });
  });
});

describe("reopenTaskFromPending", () => {
  it("moves the task to in_progress through updateTaskStatusAction and posts the note after", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    expect(await reopenTaskFromPending("t1", V1, " please fix X ")).toEqual({ success: true });
    expect(mockUpdateStatus).toHaveBeenCalledWith("t1", "in_progress");
    expect(mockCreateComment).toHaveBeenCalledWith("task", "t1", "please fix X");
    expect(mockUpdateStatus.mock.invocationCallOrder[0]).toBeLessThan(mockCreateComment.mock.invocationCallOrder[0]);
  });

  it("does not post a comment for an empty note", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    await reopenTaskFromPending("t1", V1, "   ");
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it("is stale (no status change, no comment) when the version changed or the task left to_verify", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V2));
    expect(await reopenTaskFromPending("t1", V1, "x")).toEqual({ success: false, code: "stale" });
    mockGetTask.mockResolvedValue(task("in_progress", V1));
    expect(await reopenTaskFromPending("t1", V1, "x")).toEqual({ success: false, code: "stale" });
    expect(mockUpdateStatus).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it("does not comment when the status change is refused", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    mockUpdateStatus.mockResolvedValue({ success: false, error: "denied" });
    expect(await reopenTaskFromPending("t1", V1, "x")).toEqual({ success: false, error: "denied" });
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it("reports a warning when the note fails after a successful reopen", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    mockCreateComment.mockResolvedValue({ success: false, error: "boom" });
    expect(await reopenTaskFromPending("t1", V1, "x")).toEqual({ success: true, warning: "noteFailed" });
  });
});

describe("scope loaders", () => {
  it("maps proposal drafts into the approval scope", async () => {
    mockGetProposal.mockResolvedValue({
      uuid: "p1",
      updatedAt: new Date(V1),
      documentDrafts: [{ uuid: "d", title: "PRD", type: "prd", content: "" }],
      taskDrafts: [{ uuid: "t", title: "Build", priority: "high", acceptanceCriteriaItems: [{ description: "a" }, { description: "b" }] }],
    });
    expect(await getProposalScopeAction("p1")).toEqual({
      success: true,
      data: {
        documents: [{ title: "PRD", type: "prd" }],
        tasks: [{ title: "Build", priority: "high", acCount: 2 }],
        updatedAt: V1,
      },
    });
    expect(mockDeny).toHaveBeenCalledWith(auth, "proposal", "p1", "viewer");
  });

  it("summarizes acceptance criteria for a task", async () => {
    mockGetTask.mockResolvedValue(task("to_verify", V1));
    mockListAc.mockResolvedValue([
      { required: true, status: "passed" },
      { required: true, status: "pending" },
      { required: false, status: "failed" },
    ]);
    expect(await getTaskAcceptanceScopeAction("t1")).toEqual({
      success: true,
      data: { total: 3, passed: 1, requiredUnmet: 1 },
    });
  });

  it("returns the access denial for hidden entities", async () => {
    mockDeny.mockResolvedValue({ success: false, error: "Project not found" });
    expect(await getTaskAcceptanceScopeAction("t1")).toEqual({ success: false, error: "Project not found" });
    expect(await getProposalScopeAction("p1")).toEqual({ success: false, error: "Project not found" });
    expect(mockGetTask).not.toHaveBeenCalled();
  });

  it("handles missing rows and anonymous callers", async () => {
    mockGetTask.mockResolvedValue(null);
    mockGetProposal.mockResolvedValue(null);
    expect(await getTaskAcceptanceScopeAction("t1")).toEqual({ success: false, error: "Task not found" });
    expect(await getProposalScopeAction("p1")).toEqual({ success: false, error: "Proposal not found" });
    mockAuth.mockResolvedValue(null);
    expect(await getTaskAcceptanceScopeAction("t1")).toEqual({ success: false, error: "Unauthorized" });
    expect(await getProposalScopeAction("p1")).toEqual({ success: false, error: "Unauthorized" });
  });
});
