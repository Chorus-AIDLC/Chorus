// @vitest-environment jsdom
// add-swarm-run-single-agent §4 — a pending swarm plan card in the Pending view:
// approvals tab, confirm / cancel dialog, stale handling, count refresh.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import type { PendingItem } from "@/services/pending-actions.service";

const actions = vi.hoisted(() => ({
  approveProposalFromPending: vi.fn(),
  rejectProposalFromPending: vi.fn(),
  verifyTaskFromPending: vi.fn(),
  reopenTaskFromPending: vi.fn(),
  getProposalScopeAction: vi.fn(),
  getTaskAcceptanceScopeAction: vi.fn(),
  confirmSwarmPlanFromPending: vi.fn(),
  cancelSwarmPlanFromPending: vi.fn(),
}));
vi.mock("../actions", () => actions);
const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authFetch: mockAuthFetch }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock("@/contexts/pending-count-context", () => ({ usePendingCount: () => ({ count: 1, generation: 0, refresh }) }));

import { PendingList } from "../pending-list";

const swarmItem: PendingItem = {
  key: "swarm_plan_pending:r1",
  type: "swarm_plan_pending",
  category: "human_wait",
  projectUuid: "pa",
  projectName: "Alpha",
  entity: { type: "idea", uuid: "i1", title: "Audit idea", href: "/projects/pa/dashboard/i1" },
  reason: "pending.reason.swarmPlanPending",
  reasonParams: { agentName: "Clay", mode: "readonly", workers: 2, goal: "Split the audit" },
  waitingSince: new Date().toISOString(),
  version: "2",
  actor: { type: "agent", uuid: "a1", name: "Clay" },
  evidence: [{ label: "pending.evidence.swarmPlan", href: "/projects/pa/dashboard/i1" }],
  impact: { workers: 2 },
  actions: ["confirm_swarm_plan", "cancel_swarm_plan", "open"],
  swarmRun: { uuid: "r1", planVersion: 2, mode: "readonly", goal: "Split the audit" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthFetch.mockImplementation(async (url: string) => ({ ok: true, json: async () => ({ success: true, data: url === "/api/swarm-runs/r1" ? {
    ...swarmItem.swarmRun, targetType: "idea", targetUuid: "i1", workerTimeoutSec: 1800, maxAttemptsPerWorker: 2, dispatchWaitSec: 1800,
    budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null, workers: [],
  } : { items: [] } }) }));
});
afterEach(cleanup);

function renderList() {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <PendingList initialItems={[swarmItem]} />
    </NextIntlClientProvider>,
  );
}

describe("Pending swarm plan card", () => {
  it("renders in the approvals tab with reason, workers chip and confirm / cancel", () => {
    renderList();
    fireEvent.mouseDown(screen.getByTestId("pending-tab-approvals"));
    const row = screen.getByTestId("pending-item");
    expect(row.getAttribute("data-type")).toBe("swarm_plan_pending");
    expect(row.textContent).toContain(en.pending.type.swarm_plan_pending);
    expect(row.textContent).toContain("Clay proposed a read-only swarm with 2 workers: Split the audit");
    expect(row.textContent).toContain("2 workers");
    expect(screen.getByTestId("pending-action-confirm_swarm_plan")).toBeTruthy();
    expect(screen.getByTestId("pending-action-cancel_swarm_plan")).toBeTruthy();
  });

  it("confirms with the seen version and one idempotency key, then refreshes the list and the count", async () => {
    actions.confirmSwarmPlanFromPending.mockResolvedValue({ success: true });
    renderList();
    fireEvent.click(screen.getByTestId("pending-action-confirm_swarm_plan"));
    const dialog = screen.getByTestId("pending-swarm-dialog");
    await within(dialog).findByTestId("swarm-plan-summary");
    expect(dialog.textContent).toContain("Split the audit");
    fireEvent.click(within(dialog).getByTestId("pending-dialog-confirm"));
    await waitFor(() => expect(actions.confirmSwarmPlanFromPending).toHaveBeenCalledTimes(1));
    const [runUuid, version, key] = actions.confirmSwarmPlanFromPending.mock.calls[0];
    expect([runUuid, version, typeof key]).toEqual(["r1", "2", "string"]);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(mockAuthFetch).toHaveBeenCalledWith("/api/pending");
    expect(toast.success).toHaveBeenCalledWith(en.pending.toast.confirm_swarm_plan);
  });

  it("treats a stale result as a refresh and shows translated server errors inline", async () => {
    actions.cancelSwarmPlanFromPending.mockResolvedValueOnce({ success: false, swarmCode: "target_not_actionable" });
    renderList();
    fireEvent.click(screen.getByTestId("pending-action-cancel_swarm_plan"));
    fireEvent.click(within(screen.getByTestId("pending-swarm-dialog")).getByTestId("pending-dialog-confirm"));
    expect((await screen.findByRole("alert")).textContent).toBe(en.swarm.serverError.target_not_actionable);
    // An unknown code gets the translated generic message, never raw text.
    actions.cancelSwarmPlanFromPending.mockResolvedValueOnce({ success: false, swarmCode: "something_new" });
    const retry = within(screen.getByTestId("pending-swarm-dialog")).getByTestId("pending-dialog-confirm");
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(en.swarm.serverError.generic));
    actions.cancelSwarmPlanFromPending.mockResolvedValueOnce({ success: false, code: "stale" });
    const again = within(screen.getByTestId("pending-swarm-dialog")).getByTestId("pending-dialog-confirm");
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(screen.getByTestId("pending-swarm-dialog")).getByTestId("pending-dialog-confirm"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(en.pending.stale));
    await waitFor(() => expect(screen.queryByTestId("pending-swarm-dialog")).toBeNull());
  });

  it("the confirm dialog shows the full plan (workers, budget, limits), not only the goal", async () => {
    const worker = (uuid: string, index: number, goal: string) => ({
      uuid, runUuid: "r1", index, goal, input: null, expectedOutput: "Findings", writeScope: [], status: "pending", currentAttempt: 0,
      dispatchWaitStartedAt: null, failureReason: null, branch: null, worktreePath: null, worktreeState: null, acceptedDeliveryUuid: null, attempts: [],
    });
    mockAuthFetch.mockImplementation(async (url: string) => {
      if (url === "/api/swarm-runs/r1") {
        return { ok: true, status: 200, json: async () => ({ success: true, data: {
          uuid: "r1", targetType: "idea", targetUuid: "i1", goal: "Split the audit", mode: "readonly", baseSha: null, planVersion: 2,
          workerTimeoutSec: 1800, maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: 1_000_000, workerBudgetTokens: 250_000, workerBudgetUsd: 1.25,
          workers: [worker("w1", 1, "Audit the API"), worker("w2", 2, "Audit the UI")],
        } }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: { items: [] } }) };
    });
    renderList();
    fireEvent.click(screen.getByTestId("pending-action-confirm_swarm_plan"));
    const dialog = screen.getByTestId("pending-swarm-dialog");
    const summary = await within(dialog).findByTestId("swarm-plan-summary");
    expect(summary.textContent).toContain("Audit the API");
    expect(summary.textContent).toContain("Audit the UI");
    expect(within(summary).getByTestId("swarm-estimate").textContent).toContain("Up to $5");
    expect(within(summary).getByTestId("swarm-plan-summary-limits").textContent).toContain("30 min per attempt");
  });

  it("does not confirm an unread plan and offers a fresh load after failure", async () => {
    mockAuthFetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ success: false }) });
    renderList();
    fireEvent.click(screen.getByTestId("pending-action-confirm_swarm_plan"));
    const dialog = within(screen.getByTestId("pending-swarm-dialog"));
    const retry = await dialog.findByRole("button", { name: en.swarm.ux.retry });
    expect((dialog.getByTestId("pending-dialog-confirm") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry);
    await dialog.findByTestId("swarm-plan-summary");
    expect((dialog.getByTestId("pending-dialog-confirm") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a synchronous double click sends one cancel", async () => {
    let resolve!: (value: { success: true }) => void;
    actions.cancelSwarmPlanFromPending.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    renderList();
    fireEvent.click(screen.getByTestId("pending-action-cancel_swarm_plan"));
    const confirm = within(screen.getByTestId("pending-swarm-dialog")).getByTestId("pending-dialog-confirm");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    resolve({ success: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(actions.cancelSwarmPlanFromPending).toHaveBeenCalledTimes(1);
  });
});
