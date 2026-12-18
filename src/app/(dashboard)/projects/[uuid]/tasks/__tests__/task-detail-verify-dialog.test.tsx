// @vitest-environment jsdom
//
// Task detail panel — "Mark as verified" opens the shared VerifyTaskDialog with
// the AcceptanceScope (add-pending-actions-view D7) instead of verifying in one
// click. Confirm goes through the AC-gated verifyTaskAction (the same server
// path as the Pending inline verify), never the ungated updateTaskStatusAction.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  verify: vi.fn(),
  loadScope: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/hooks/use-progress-router", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("@/contexts/realtime-context", () => ({ useRealtimeEntityEvent: () => {}, useRealtimeEntityTypeEvent: () => {} }));
vi.mock("../[taskUuid]/actions", () => ({
  updateTaskStatusAction: mocks.updateStatus,
  verifyTaskAction: mocks.verify,
  createTaskAction: vi.fn(),
  updateTaskFieldsAction: vi.fn(),
  deleteTaskAction: vi.fn(),
  getTaskIdeaOptionsAction: vi.fn().mockResolvedValue({ success: true, data: [], hasMore: false }),
}));
vi.mock("@/app/(dashboard)/pending/actions", () => ({ getTaskAcceptanceScopeAction: mocks.loadScope }));
vi.mock("../[taskUuid]/criteria-actions", () => ({
  markCriteriaAction: vi.fn(), selfCheckCriteriaAction: vi.fn(), resetCriterionAction: vi.fn(),
}));
vi.mock("../[taskUuid]/activity-actions", () => ({ getTaskActivitiesAction: vi.fn().mockResolvedValue({ activities: [] }) }));
vi.mock("../[taskUuid]/source-actions", () => ({
  getTaskSourceAction: vi.fn().mockResolvedValue(null),
  getTaskIdeaSourceAction: vi.fn().mockResolvedValue(null),
}));
vi.mock("../[taskUuid]/dependency-actions", () => ({
  getTaskDependenciesAction: vi.fn().mockResolvedValue({ dependsOn: [], dependedBy: [] }),
  addTaskDependencyAction: vi.fn(),
  removeTaskDependencyAction: vi.fn(),
  getProjectTasksForDependencyAction: vi.fn().mockResolvedValue({ tasks: [] }),
}));
vi.mock("../session-actions", () => ({ getTaskSessionsAction: vi.fn().mockResolvedValue({ success: true, data: [] }) }));
vi.mock("../assign-task-modal", () => ({ AssignTaskModal: () => null }));
vi.mock("@/components/unified-comments", () => ({ UnifiedComments: () => null }));
vi.mock("@/components/references-section", () => ({ ReferencesSection: () => null }));
vi.mock("@/components/markdown-content", () => ({ MarkdownContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/mention-renderer", () => ({ ContentWithMentions: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import { TaskDetailPanel } from "../task-detail-panel";

const criterion = (uuid: string, required: boolean, status: string) => ({
  uuid, description: `AC ${uuid}`, required, devStatus: "passed", devEvidence: null, status, evidence: null, sortOrder: 0,
});

const toVerifyTask = {
  uuid: "task-1",
  title: "Ship badge",
  description: null,
  status: "to_verify",
  priority: "medium",
  storyPoints: null,
  proposalUuid: null as string | null,
  ideaUuid: null as string | null,
  acceptanceCriteriaItems: [criterion("a", true, "passed"), criterion("b", true, "pending"), criterion("c", false, "pending")],
  assignee: null,
};

const onClose = vi.fn();
function renderPanel(task: typeof toVerifyTask) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TaskDetailPanel task={task} projectUuid="project-1" currentUserUuid="user-1" onClose={onClose} />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(cleanup);

describe("TaskDetailPanel — verify confirm dialog", () => {
  it("opens the dialog with the AC scope and only verifies (via the gated action) on confirm", async () => {
    const user = userEvent.setup();
    mocks.verify.mockResolvedValue({ success: true });
    renderPanel({ ...toVerifyTask, acceptanceCriteriaItems: [criterion("a", true, "passed"), criterion("c", false, "pending")] });

    await user.click(screen.getByTestId("task-mark-verified"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(within(dialog).getByTestId("acceptance-scope")).toBeTruthy();
    expect(within(dialog).getByText("1/2 acceptance criteria passed")).toBeTruthy();
    // Scope is computed from the task's own criteria; nothing is fetched.
    expect(mocks.loadScope).not.toHaveBeenCalled();

    await user.click(within(dialog).getByTestId("verify-task-confirm"));
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith("task-1"));
    expect(mocks.updateStatus).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("surfaces the AC-gate refusal for an unmet required criterion and keeps the task open", async () => {
    const user = userEvent.setup();
    const gateError = "Not all required acceptance criteria are passed. Required: 2, Passed: 1, Failed: 0, Pending: 1";
    mocks.verify.mockResolvedValue({ success: false, error: gateError });
    renderPanel(toVerifyTask);

    await user.click(screen.getByTestId("task-mark-verified"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    expect(within(dialog).getByText("1/3 acceptance criteria passed")).toBeTruthy();
    expect(within(dialog).getByText("1 required criterion not yet passed")).toBeTruthy();

    await user.click(within(dialog).getByTestId("verify-task-confirm"));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(gateError);
    expect(mocks.verify).toHaveBeenCalledWith("task-1");
    // The ungated status path is never used to finish a task from the panel.
    expect(mocks.updateStatus).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("cancel closes without verifying", async () => {
    const user = userEvent.setup();
    renderPanel(toVerifyTask);
    await user.click(screen.getByTestId("task-mark-verified"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    await user.click(within(dialog).getByRole("button", { name: en.pending.dialog.cancel }));
    await waitFor(() => expect(screen.queryByTestId("verify-task-dialog")).toBeNull());
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and shows the server error on failure", async () => {
    const user = userEvent.setup();
    mocks.verify.mockResolvedValue({ success: false, error: "Failed to verify task" });
    renderPanel(toVerifyTask);
    await user.click(screen.getByTestId("task-mark-verified"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    await user.click(within(dialog).getByTestId("verify-task-confirm"));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Failed to verify task");
    expect(onClose).not.toHaveBeenCalled();
  });
});
