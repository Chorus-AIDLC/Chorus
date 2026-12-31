// Regression (code review N1-verify-entrypoints-diverge): the task detail
// panel's "Mark as verified" and the Pending page's inline verify must refuse
// the SAME to_verify task when a required acceptance criterion is unmet.
//
// Both entry points run their real server actions here; only I/O is mocked.
// The AC gate itself (task.service checkAcceptanceCriteriaGate) is the real
// implementation reading the criterion rows from a mocked Prisma client, so a
// regression in either wiring (panel → verifyTaskAction, Pending →
// verifyTaskFromPending → verifyTaskAction) or in the gate shows up here.
import { beforeEach, describe, expect, it, vi } from "vitest";

const TASK = { uuid: "task-1", projectUuid: "project-1", status: "to_verify", updatedAt: new Date("2026-11-28T00:00:00Z") };
const VERSION = TASK.updatedAt.toISOString();

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  getTask: vi.fn(),
  updateTask: vi.fn(),
  criteria: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { acceptanceCriterion: { findMany: mocks.criteria } } }));
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: mocks.auth }));
vi.mock("@/lib/project-access-action", () => ({
  denyUnlessEntityAccess: mocks.access,
  denyUnlessProjectAccess: mocks.access,
}));
vi.mock("@/services/task.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/task.service")>();
  return {
    ...actual,
    getTaskByUuid: mocks.getTask,
    updateTask: mocks.updateTask,
  };
});
vi.mock("@/services/activity.service", () => ({ createActivity: vi.fn() }));
vi.mock("@/services/agent.service", () => ({}));
vi.mock("@/services/daemon-connection.service", () => ({}));
vi.mock("@/services/project-agent-cwd.service", () => ({}));
vi.mock("@/services/idea.service", () => ({}));
vi.mock("@/services/proposal.service", () => ({ getProposalByUuid: vi.fn() }));
vi.mock("@/app/(dashboard)/projects/[uuid]/proposals/[proposalUuid]/actions", () => ({
  approveProposalAction: vi.fn(),
  rejectProposalAction: vi.fn(),
}));
vi.mock("@/app/(dashboard)/projects/comment-actions", () => ({ createCommentAction: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { verifyTaskAction } from "../[uuid]/tasks/[taskUuid]/actions";
import { verifyTaskFromPending } from "../../pending/actions";

const row = (uuid: string, required: boolean, status: string) => ({
  uuid, taskUuid: TASK.uuid, description: `AC ${uuid}`, required, status, devStatus: "passed",
  evidence: null, devEvidence: null, markedByType: null, markedBy: null, markedAt: null,
  devMarkedByType: null, devMarkedBy: null, devMarkedAt: null, sortOrder: 0,
  createdAt: new Date(), updatedAt: new Date(),
});

// Same entry points the two UIs call: the panel's dialog confirms with
// verifyTaskAction(uuid); the Pending list confirms with verifyTaskFromPending.
const entryPoints = {
  "task detail panel": () => verifyTaskAction(TASK.uuid),
  "Pending inline verify": () => verifyTaskFromPending(TASK.uuid, VERSION),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ type: "user", companyUuid: "company-1", actorUuid: "user-1" });
  mocks.access.mockResolvedValue(null);
  mocks.getTask.mockResolvedValue(TASK);
});

describe("verify entry points share the AC gate", () => {
  it.each(Object.entries(entryPoints))("%s refuses a task with an unmet required AC", async (_name, verify) => {
    mocks.criteria.mockResolvedValue([row("a", true, "passed"), row("b", true, "pending"), row("c", false, "pending")]);
    const result: { success: boolean; error?: string } = await verify();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Not all required acceptance criteria are passed/);
    expect(mocks.updateTask).not.toHaveBeenCalled();
  });

  it("both refuse with the identical gate message", async () => {
    mocks.criteria.mockResolvedValue([row("a", true, "failed"), row("b", false, "passed")]);
    const [panel, pending] = [await entryPoints["task detail panel"](), await entryPoints["Pending inline verify"]()];
    expect(panel).toEqual(pending);
    expect(mocks.updateTask).not.toHaveBeenCalled();
  });

  it.each(Object.entries(entryPoints))("%s verifies once every required AC has passed", async (_name, verify) => {
    mocks.criteria.mockResolvedValue([row("a", true, "passed"), row("c", false, "pending")]);
    expect(await verify()).toEqual({ success: true });
    expect(mocks.updateTask).toHaveBeenCalledWith(TASK.uuid, { status: "done" }, { actorType: "user", actorUuid: "user-1" });
  });
});
