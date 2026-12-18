// The inline actions run through the REAL detail-page actions, so the existing
// editor-role check and acceptance-criteria gate apply unchanged (D6, spec
// "Permission unchanged" / "AC gate unchanged"). Only services are mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: mockAuth }));

const mockDeny = vi.hoisted(() => vi.fn());
vi.mock("@/lib/project-access-action", () => ({
  denyUnlessEntityAccess: mockDeny,
  denyUnlessProjectAccess: vi.fn(async () => null),
  denyUnlessProposalInputsAccess: vi.fn(async () => null),
}));

const mockGetTask = vi.hoisted(() => vi.fn());
const mockGate = vi.hoisted(() => vi.fn());
const mockUpdateTask = vi.hoisted(() => vi.fn());
vi.mock("@/services/task.service", () => ({
  getTaskByUuid: mockGetTask,
  checkAcceptanceCriteriaGate: mockGate,
  updateTask: mockUpdateTask,
  listAcceptanceCriteriaStatus: vi.fn(),
  claimTask: vi.fn(),
  releaseTask: vi.fn(),
  createTask: vi.fn(),
  deleteTask: vi.fn(),
  replaceAcceptanceCriteria: vi.fn(),
}));

const mockGetProposal = vi.hoisted(() => vi.fn());
const mockApproveProposal = vi.hoisted(() => vi.fn());
vi.mock("@/services/proposal.service", () => ({
  getProposalByUuid: mockGetProposal,
  approveProposal: mockApproveProposal,
  rejectProposal: vi.fn(),
  closeProposal: vi.fn(),
  revokeProposal: vi.fn(),
  submitProposal: vi.fn(),
  deleteProposal: vi.fn(),
  addDocumentDraft: vi.fn(),
  addTaskDraft: vi.fn(),
  updateDocumentDraft: vi.fn(),
  updateTaskDraft: vi.fn(),
  removeDocumentDraft: vi.fn(),
  removeTaskDraft: vi.fn(),
}));

const mockCreateActivity = vi.hoisted(() => vi.fn());
vi.mock("@/services/activity.service", () => ({ createActivity: mockCreateActivity }));
vi.mock("@/services/agent.service", () => ({ getAssignableAgents: vi.fn(), getCompanyUsers: vi.fn() }));
vi.mock("@/services/daemon-connection.service", () => ({ listConnectionsForAgent: vi.fn() }));
vi.mock("@/services/project-agent-cwd.service", () => ({ resolveProjectAgentCwdTarget: vi.fn() }));
vi.mock("@/services/idea.service", () => ({ listIdeas: vi.fn() }));
vi.mock("@/services/comment.service", () => ({ createComment: vi.fn(), listComments: vi.fn(), deleteComment: vi.fn() }));

import { verifyTaskFromPending, approveProposalFromPending } from "../actions";

const V1 = "2026-11-20T10:00:00.000Z";

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ type: "user", companyUuid: "c1", actorUuid: "u1" });
  mockDeny.mockResolvedValue(null);
});

describe("inline verify keeps the AC gate", () => {
  it("is rejected by checkAcceptanceCriteriaGate when required criteria are unmet", async () => {
    mockGetTask.mockResolvedValue({ uuid: "t1", projectUuid: "pr1", status: "to_verify", updatedAt: new Date(V1) });
    mockGate.mockResolvedValue({ allowed: false, reason: "Not all required acceptance criteria are passed. Required: 2, Passed: 1" });
    const r = await verifyTaskFromPending("t1", V1);
    expect(r).toEqual({ success: false, error: "Not all required acceptance criteria are passed. Required: 2, Passed: 1" });
    expect(mockGate).toHaveBeenCalledWith("t1");
    expect(mockUpdateTask).not.toHaveBeenCalled();
  });

  it("verifies when the gate allows it", async () => {
    mockGetTask.mockResolvedValue({ uuid: "t1", projectUuid: "pr1", status: "to_verify", updatedAt: new Date(V1) });
    mockGate.mockResolvedValue({ allowed: true });
    expect(await verifyTaskFromPending("t1", V1)).toEqual({ success: true });
    expect(mockUpdateTask).toHaveBeenCalledWith("t1", { status: "done" }, { actorType: "user", actorUuid: "u1" });
  });
});

describe("inline approve keeps the editor-role check", () => {
  it("is refused by the existing permission check for a non-editor even with a fresh version", async () => {
    mockGetProposal.mockResolvedValue({ uuid: "p1", projectUuid: "pr1", status: "pending", updatedAt: new Date(V1) });
    // Project viewer: passes the guard's viewer check, fails the action's editor check.
    mockDeny.mockImplementation(async (_auth: unknown, _type: string, _uuid: string, min: string) =>
      min === "editor" ? { success: false, error: "Requires editor access" } : null,
    );
    expect(await approveProposalFromPending("p1", V1)).toEqual({ success: false, error: "Requires editor access" });
    expect(mockDeny).toHaveBeenCalledWith(expect.anything(), "proposal", "p1", "editor");
    expect(mockApproveProposal).not.toHaveBeenCalled();
    expect(mockCreateActivity).not.toHaveBeenCalled();
  });

  it("approves and logs activity for an editor", async () => {
    mockGetProposal.mockResolvedValue({ uuid: "p1", projectUuid: "pr1", status: "pending", updatedAt: new Date(V1) });
    expect(await approveProposalFromPending("p1", V1, "ok")).toEqual({ success: true });
    expect(mockApproveProposal).toHaveBeenCalledWith("p1", "c1", "u1", "ok");
    expect(mockCreateActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "approved", targetUuid: "p1" }));
  });
});
