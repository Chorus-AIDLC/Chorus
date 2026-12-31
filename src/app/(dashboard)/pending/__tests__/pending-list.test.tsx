// @vitest-environment jsdom
// Rendering tests for the Pending list: item types, empty states, filters,
// permission-hidden actions and the confirm dialog with scope (D7, D10).

import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import type { PendingItem } from "@/services/pending-actions.service";

const actions = vi.hoisted(() => ({
  approveProposalFromPending: vi.fn(),
  rejectProposalFromPending: vi.fn(),
  verifyTaskFromPending: vi.fn(),
  reopenTaskFromPending: vi.fn(),
  getProposalScopeAction: vi.fn(),
  getTaskAcceptanceScopeAction: vi.fn(),
}));
vi.mock("../actions", () => actions);

const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authFetch: mockAuthFetch }));

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { PendingList, filterPendingItems } from "../pending-list";

const NOW = new Date("2026-11-28T12:00:00.000Z").getTime();
const base = { reasonParams: undefined, evidence: [], impact: {}, version: "2026-11-27T12:00:00.000Z" };

function item(partial: Partial<PendingItem> & Pick<PendingItem, "type" | "key">): PendingItem {
  return {
    category: partial.type.startsWith("exec") || partial.type === "agent_offline" ? "execution" : "human_wait",
    projectUuid: "pa",
    projectName: "Alpha",
    entity: { type: "proposal", uuid: "e-" + partial.key, title: "Title " + partial.key, href: "/projects/pa/x" },
    reason: "pending.reason.proposalPending",
    waitingSince: new Date(NOW - 3 * 3600_000).toISOString(),
    actions: ["open"],
    ...base,
    ...partial,
  } as PendingItem;
}

const proposalItem = item({
  key: "proposal_pending:p1",
  type: "proposal_pending",
  entity: { type: "proposal", uuid: "p1", title: "Ship pending view", href: "/projects/pa/proposals/p1" },
  actor: { type: "agent", uuid: "a1", name: "Clay" },
  evidence: [{ label: "pending.evidence.drafts", href: "/projects/pa/proposals/p1" }],
  impact: { tasks: 3, documents: 2 },
  actions: ["approve_proposal", "reject_proposal", "open"],
});
const taskItem = item({
  key: "task_to_verify:t1",
  type: "task_to_verify",
  projectUuid: "pb",
  projectName: "Beta",
  entity: { type: "task", uuid: "t1", title: "Build badge", href: "/projects/pb/tasks/t1" },
  reason: "pending.reason.taskToVerify",
  reasonParams: { acTotal: 4, acPassed: 2, acDevPassed: 4, acRequiredUnmet: 2 },
  impact: { unblockedTasks: 1 },
  actions: ["verify_task", "reopen_task", "open"],
});
const elaborationItem = item({
  key: "elaboration_pending:i1",
  type: "elaboration_pending",
  entity: { type: "idea", uuid: "i1", title: "Pending idea", href: "/projects/pa/dashboard/i1" },
  reason: "pending.reason.elaborationPending",
  reasonParams: { roundNumber: 2 },
  impact: { ideaCanProceed: true },
  actions: ["answer_elaboration", "open"],
});
const failedTurnItem = item({
  key: "exec_failed_turn:x1",
  type: "exec_failed_turn",
  entity: { type: "idea", uuid: "i2", title: "Session", href: "/projects/pa/dashboard/i2" },
  reason: "pending.reason.execFailedTurn",
  reasonParams: { agentName: "Clay" },
  impact: { stalledItems: 1 },
  actions: ["open_session", "open"],
});
const offlineItem = item({
  key: "agent_offline:a1",
  type: "agent_offline",
  entity: { type: "agent", uuid: "a1", title: "Clay", href: "/settings" },
  reason: "pending.reason.agentOffline",
  reasonParams: { agentName: "Clay", stalledItems: 3 },
  impact: { stalledItems: 3 },
  actions: ["open"],
});
const all = [proposalItem, taskItem, elaborationItem, failedTurnItem, offlineItem];

function renderList(items: PendingItem[], opts: { locale?: string; messages?: object; project?: string | null } = {}) {
  const onError = vi.fn();
  const utils = render(
    <NextIntlClientProvider locale={opts.locale ?? "en"} messages={opts.messages ?? en} onError={onError}>
      <PendingList initialItems={items} initialProjectUuid={opts.project ?? null} />
    </NextIntlClientProvider>,
  );
  return { ...utils, onError };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const fn of Object.values(actions)) fn.mockReset();
  mockAuthFetch.mockReset();
  mockAuthFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { items: [] } }) });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(Object.entries({ en, zh }))("%s pending list", (locale, messages) => {
  it("renders every item type without missing translations", () => {
    const { onError } = renderList(all, { locale, messages });
    expect(screen.getAllByTestId("pending-item")).toHaveLength(5);
    expect(onError).not.toHaveBeenCalled();
  });

  it("renders the empty state without missing translations", () => {
    const { onError } = renderList([], { locale, messages });
    expect(screen.getByTestId("pending-empty")).toBeTruthy();
    expect(screen.getByText(messages.pending.empty.title)).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("PendingList (en)", () => {
  it("shows reason, actor, waiting duration, impact chips and evidence links", () => {
    renderList([proposalItem, taskItem]);
    const [proposalRow, taskRow] = screen.getAllByTestId("pending-item");
    const p = within(proposalRow);
    expect(p.getByText("Proposal approval")).toBeTruthy();
    expect(p.getByText("Ship pending view").closest("a")?.getAttribute("href")).toBe("/projects/pa/proposals/p1");
    expect(p.getByText("Proposal submitted and waiting for your approval")).toBeTruthy();
    expect(p.getByText("From Clay")).toBeTruthy();
    expect(p.getByText("Waiting 3h")).toBeTruthy();
    expect(p.getByText("3 tasks")).toBeTruthy();
    expect(p.getByText("2 documents")).toBeTruthy();
    expect(p.getByText("Drafts").closest("a")?.getAttribute("href")).toBe("/projects/pa/proposals/p1");
    const tk = within(taskRow);
    expect(tk.getByText("Submitted for verification · 2/4 criteria passed")).toBeTruthy();
    expect(tk.getByText("Unblocks 1 task")).toBeTruthy();
  });

  it("links elaboration items to the idea's Elaboration tab", () => {
    renderList([elaborationItem]);
    const row = within(screen.getByTestId("pending-item"));
    expect(row.getByText("Answer questions").closest("a")?.getAttribute("href")).toBe("/projects/pa/dashboard/i1?tab=elaboration");
    expect(row.getByText("Pending idea").closest("a")?.getAttribute("href")).toBe("/projects/pa/dashboard/i1?tab=elaboration");
    expect(row.getByText("Idea can proceed")).toBeTruthy();
  });

  it("renders only the actions the service allowed (viewer without editor role)", () => {
    const viewerCopy = { ...proposalItem, actions: ["open"] as PendingItem["actions"] };
    renderList([viewerCopy]);
    expect(screen.queryByTestId("pending-action-approve_proposal")).toBeNull();
    expect(screen.queryByTestId("pending-action-reject_proposal")).toBeNull();
    expect(screen.getByText("Open")).toBeTruthy();
  });

  it("renders mutating actions for editors", () => {
    renderList([proposalItem, taskItem]);
    expect(screen.getByTestId("pending-action-approve_proposal")).toBeTruthy();
    expect(screen.getByTestId("pending-action-reject_proposal")).toBeTruthy();
    expect(screen.getByTestId("pending-action-verify_task")).toBeTruthy();
    expect(screen.getByTestId("pending-action-reopen_task")).toBeTruthy();
  });

  it("hides open-session without an agent presence provider", () => {
    renderList([failedTurnItem]);
    expect(screen.queryByText("Open session")).toBeNull();
    expect(screen.getByText("Waking Clay failed")).toBeTruthy();
  });

  it("filters by the initial project and shows a filtered empty state", () => {
    renderList(all, { project: "pb" });
    expect(screen.getAllByTestId("pending-item")).toHaveLength(1);
    cleanup();
    renderList(all, { project: "zz" });
    expect(screen.getByText("No pending items match the current filter.")).toBeTruthy();
  });

  it("adopts a new initial project on same-route navigation (digest click while on /pending)", () => {
    const { rerender } = renderList(all, { project: null });
    expect(screen.getAllByTestId("pending-item")).toHaveLength(5);
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <PendingList initialItems={all} initialProjectUuid="pb" />
      </NextIntlClientProvider>,
    );
    expect(screen.getAllByTestId("pending-item")).toHaveLength(1);
  });

  it("opens the approve dialog with the approval scope and submits the seen version", async () => {
    actions.getProposalScopeAction.mockResolvedValue({
      success: true,
      data: {
        documents: [{ title: "PRD doc", type: "prd" }],
        tasks: [{ title: "Task A", priority: "high", acCount: 2 }],
        updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
    });
    actions.approveProposalFromPending.mockResolvedValue({ success: true });
    renderList([proposalItem]);
    fireEvent.click(screen.getByTestId("pending-action-approve_proposal"));
    const dialog = await screen.findByTestId("pending-action-dialog");
    await within(dialog).findByTestId("approval-scope");
    expect(within(dialog).getByText("PRD doc")).toBeTruthy();
    expect(within(dialog).getByText("1 task draft")).toBeTruthy();
    expect(within(dialog).getByText("2 criteria")).toBeTruthy();
    expect(within(dialog).getByText("Last updated 5 min ago")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("pending-dialog-confirm"));
    await waitFor(() => expect(actions.approveProposalFromPending).toHaveBeenCalledWith("p1", proposalItem.version, undefined));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Proposal approved"));
    expect(mockAuthFetch).toHaveBeenCalledWith("/api/pending");
  });

  it("requires a reason before rejecting", async () => {
    actions.getProposalScopeAction.mockResolvedValue({ success: true, data: { documents: [], tasks: [], updatedAt: new Date(NOW).toISOString() } });
    renderList([proposalItem]);
    fireEvent.click(screen.getByTestId("pending-action-reject_proposal"));
    const dialog = await screen.findByTestId("pending-action-dialog");
    const confirm = within(dialog).getByTestId("pending-dialog-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Scope too big" } });
    expect(confirm.disabled).toBe(false);
  });

  it("shows the acceptance scope for verify and reports stale refusals", async () => {
    actions.getTaskAcceptanceScopeAction.mockResolvedValue({ success: true, data: { total: 4, passed: 2, requiredUnmet: 2 } });
    actions.verifyTaskFromPending.mockResolvedValue({ success: false, code: "stale" });
    renderList([taskItem]);
    fireEvent.click(screen.getByTestId("pending-action-verify_task"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    await within(dialog).findByTestId("acceptance-scope");
    expect(within(dialog).getByText("2/4 acceptance criteria passed")).toBeTruthy();
    expect(within(dialog).getByText(/2 required criteria not yet passed/)).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("verify-task-confirm"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(en.pending.stale));
    expect(actions.verifyTaskFromPending).toHaveBeenCalledWith("t1", taskItem.version);
  });

  it("keeps the dialog open with the server error (e.g. AC gate)", async () => {
    actions.getTaskAcceptanceScopeAction.mockResolvedValue({ success: true, data: { total: 1, passed: 0, requiredUnmet: 1 } });
    actions.verifyTaskFromPending.mockResolvedValue({ success: false, error: "Not all required acceptance criteria are passed" });
    renderList([taskItem]);
    fireEvent.click(screen.getByTestId("pending-action-verify_task"));
    const dialog = await screen.findByTestId("verify-task-dialog");
    fireEvent.click(within(dialog).getByTestId("verify-task-confirm"));
    expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Not all required acceptance criteria are passed");
  });

  it("passes the reopen note through", async () => {
    actions.getTaskAcceptanceScopeAction.mockResolvedValue({ success: true, data: { total: 0, passed: 0, requiredUnmet: 0 } });
    actions.reopenTaskFromPending.mockResolvedValue({ success: true });
    renderList([taskItem]);
    fireEvent.click(screen.getByTestId("pending-action-reopen_task"));
    const dialog = await screen.findByTestId("pending-action-dialog");
    expect(await within(dialog).findByText("No acceptance criteria")).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Fix lint" } });
    fireEvent.click(within(dialog).getByTestId("pending-dialog-confirm"));
    await waitFor(() => expect(actions.reopenTaskFromPending).toHaveBeenCalledWith("t1", taskItem.version, "Fix lint"));
  });
});

describe("filterPendingItems", () => {
  it("filters by project and type group", () => {
    expect(filterPendingItems(all, null, "all")).toHaveLength(5);
    expect(filterPendingItems(all, null, "approvals").map((i) => i.type)).toEqual(["proposal_pending", "task_to_verify"]);
    expect(filterPendingItems(all, null, "elaboration")).toHaveLength(1);
    expect(filterPendingItems(all, null, "execution")).toHaveLength(2);
    expect(filterPendingItems(all, "pb", "all")).toEqual([taskItem]);
    expect(filterPendingItems(all, "pb", "execution")).toEqual([]);
  });
});
