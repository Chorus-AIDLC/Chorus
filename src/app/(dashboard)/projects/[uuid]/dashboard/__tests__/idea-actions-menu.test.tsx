// @vitest-environment jsdom
import React, { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../../../messages/en.json";
import zh from "../../../../../../../messages/zh.json";
import { SwarmModalProvider, useSwarmModalOptional } from "@/components/swarm/swarm-modal-context";
import { IdeaActionsMenu } from "../panels/idea-actions-menu";

const mocks = vi.hoisted(() => ({
  start: vi.fn(), yolo: vi.fn(), reassign: vi.fn(), success: vi.fn(), error: vi.fn(),
  research: vi.fn(), researchEligibility: vi.fn(),
  connections: [{ agentUuid: "agent-1", effectiveStatus: "online" }],
}));
vi.mock("@/contexts/agent-presence-context", () => ({ useAgentPresenceOptional: () => ({ connections: mocks.connections }) }));
vi.mock("@/app/(dashboard)/projects/[uuid]/ideas/[ideaUuid]/stage-advance-actions", () => ({
  startDevelopmentAction: mocks.start, yoloRequestedAction: mocks.yolo,
}));
vi.mock("@/app/(dashboard)/projects/[uuid]/ideas/[ideaUuid]/actions", () => ({ reassignIdeaInstanceNoWakeAction: mocks.reassign }));
vi.mock("@/app/(dashboard)/projects/[uuid]/ideas/[ideaUuid]/research-actions", () => ({
  researchIdeaAction: mocks.research, researchEligibilityAction: mocks.researchEligibility,
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

const callbacks = { onVerify: vi.fn(), onDerive: vi.fn(), onSetParent: vi.fn(), onMove: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onStarted: vi.fn() };
const base = {
  ideaUuid: "idea-1", projectUuid: "project-1", assignee: { type: "agent", uuid: "agent-1" },
  assigneeName: "Agent", proposals: [{ status: "approved" }], tasks: [{ status: "open" }], busy: false, ...callbacks,
};
type Overrides = Partial<React.ComponentProps<typeof IdeaActionsMenu>>;
function Harness({ overrides = {}, locale = "en" }: { overrides?: Overrides; locale?: "en" | "zh" }) {
  const ref = useRef<HTMLButtonElement>(null);
  return <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : zh}>
    <IdeaActionsMenu {...base} triggerRef={ref} onCloseAutoFocus={(event) => { event.preventDefault(); ref.current?.focus(); }} {...overrides} />
  </NextIntlClientProvider>;
}
const instances = [1, 2].map((n) => ({ connectionUuid: `c${n}`, agentInstanceUuid: `i${n}`, host: `host-${n}`, cwd: `/repo-${n}`, effectiveStatus: "online", isOnline: true }));
function preview(outcome = "direct") {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { outcome, assigneeAgentUuid: "agent-1", onlineInstances: outcome === "pick" ? instances : outcome === "auto_pin" ? instances.slice(0, 1) : [] } }) }));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function mockViewport(mobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 639px)" ? mobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connections = [{ agentUuid: "agent-1", effectiveStatus: "online" }];
  mocks.start.mockResolvedValue({ success: true });
  mocks.yolo.mockResolvedValue({ success: true });
  mocks.reassign.mockResolvedValue({ success: true });
  mocks.research.mockResolvedValue({ success: true });
  mocks.researchEligibility.mockResolvedValue({ eligible: true });
  preview();
  mockViewport(false);
  window.history.replaceState(null, "", "/projects/project-1/dashboard?panel=old&tab=tasks&search=noise#hash");
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});
async function open(user: ReturnType<typeof userEvent.setup>) { await user.click(screen.getByRole("button", { name: "Actions" })); }

// Real Radix interactions take ~1s each; under full-suite parallel load they can exceed the 5s default.
describe("Tracker Actions — real Radix interactions", { timeout: 20_000 }, () => {
  describe.each([false, true])("Research cwd retry, mobile=%s", (mobile) => {
    it.each(["pick", "auto_pin"])("captures the %s selection and dispatches atomically without lifecycle assignment", async (outcome) => {
      mockViewport(mobile);
      preview(outcome);
      mocks.research.mockResolvedValueOnce({ success: false, errorCode: "assignment_required" });
      const retry = deferred<{ success: boolean }>();
      mocks.research.mockReturnValueOnce(retry.promise);
      const user = userEvent.setup();
      render(<Harness />);
      await open(user);
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      if (outcome === "pick") {
        const picker = await screen.findByRole("dialog");
        expect(picker.contains(document.activeElement)).toBe(true);
        expect(mocks.research).toHaveBeenCalledExactlyOnceWith("idea-1");
        await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
      }
      await waitFor(() => expect(mocks.research).toHaveBeenCalledTimes(2));
      expect(mocks.research).toHaveBeenLastCalledWith("idea-1", undefined, { agentUuid: "agent-1", instanceUuid: "i1" });
      expect(mocks.reassign).not.toHaveBeenCalled();
      expect(mocks.success).not.toHaveBeenCalled();
      await open(user);
      const research = screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" });
      expect(research.getAttribute("aria-disabled")).toBe("true");
      await user.click(research);
      act(() => research.focus());
      await user.keyboard("{Enter} ");
      expect(mocks.research).toHaveBeenCalledTimes(2);
      await act(async () => retry.resolve({ success: true }));
      expect(mocks.success).toHaveBeenCalledExactlyOnceWith(en.research.dispatched);
      expect(callbacks.onStarted).toHaveBeenCalledOnce();
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      expect(mocks.research).toHaveBeenLastCalledWith("idea-1");
      expect(mocks.research).toHaveBeenCalledTimes(3);
    });
    it("cancels cwd selection without dispatch and allows a fresh request", async () => {
      mockViewport(mobile);
      preview("pick");
      mocks.research.mockResolvedValueOnce({ success: false, errorCode: "assignment_required" });
      const user = userEvent.setup();
      render(<Harness />);
      await open(user);
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      await screen.findByRole("dialog");
      await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.cancel }));
      expect(mocks.research).toHaveBeenCalledExactlyOnceWith("idea-1");
      expect(mocks.reassign).not.toHaveBeenCalled();
      expect(mocks.success).not.toHaveBeenCalled();
      await open(user);
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      expect(mocks.research).toHaveBeenCalledTimes(2);
      expect(mocks.research).toHaveBeenLastCalledWith("idea-1");
    });
    it("surfaces a rejected cwd retry without reopening the picker or claiming success", async () => {
      mockViewport(mobile);
      preview("pick");
      mocks.research.mockResolvedValueOnce({ success: false, errorCode: "assignment_required" })
        .mockResolvedValueOnce({ success: false, errorCode: "target_changed" });
      const user = userEvent.setup();
      render(<Harness />);
      await open(user);
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      await screen.findByRole("dialog");
      await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
      await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(en.research.target_changed));
      expect(mocks.research).toHaveBeenCalledTimes(2);
      expect(mocks.reassign).not.toHaveBeenCalled();
      expect(mocks.success).not.toHaveBeenCalled();
      expect(callbacks.onStarted).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      await open(user);
      await user.click(screen.getByRole(mobile ? "button" : "menuitem", { name: "Research" }));
      expect(mocks.research).toHaveBeenLastCalledWith("idea-1");
      expect(mocks.research).toHaveBeenCalledTimes(3);
    });
  });
  it("uses a touch-sized bottom sheet on mobile with visible disabled reasons and safe-area padding", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    render(<Harness overrides={{ stageReason: en.ideaTracker.lineage.containerHint }} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    expect(trigger.className).toContain("h-11");
    await user.click(trigger);

    const sheet = screen.getByRole("dialog");
    expect(sheet.getAttribute("data-slot")).toBe("sheet-content");
    expect(sheet.className).toContain("rounded-t-2xl");
    expect(sheet.className).toContain("safe-area-inset-bottom");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("heading", { name: "Actions" })).toBeTruthy();

    const start = screen.getByRole("button", { name: "Start Development" });
    expect(start.className).toContain("min-h-12");
    expect(start.getAttribute("aria-disabled")).toBe("true");
    expect(start.textContent).toContain(en.ideaTracker.lineage.containerHint);
    await user.click(start);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("closes the mobile sheet before running an action and restores trigger focus on Escape", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Verify Elaborate" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callbacks.onVerify).toHaveBeenCalledOnce();

    await user.click(trigger);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("gives the AI-DLC actions distinct theme-safe foreground colors", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await open(user);
    expect(screen.getByRole("menuitem", { name: "Verify Elaborate" }).className).toContain("text-[#1976D2]");
    expect(screen.getByRole("menuitem", { name: "Verify Elaborate" }).className).toContain("dark:text-[#64B5F6]");
    expect(screen.getByRole("menuitem", { name: "Start Development" }).className).toContain("text-[#2E7D32]");
    expect(screen.getByRole("menuitem", { name: "Start Development" }).className).toContain("dark:text-[#72D572]");
    expect(screen.getByRole("menuitem", { name: "Yolo" }).className).toContain("text-[#6A4FB6]");
    expect(screen.getByRole("menuitem", { name: "Yolo" }).className).toContain("dark:text-[#B39DDB]");
  });

  it("groups all actions with separated destructive Delete and no nested buttons", async () => {
    const user = userEvent.setup(); render(<Harness />); await open(user);
    expect(screen.getAllByRole("menuitem")).toHaveLength(11);
    expect(screen.getByRole("menuitem", { name: /^Research$/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete Idea" }).getAttribute("data-variant")).toBe("destructive");
    expect(screen.getByRole("menuitem", { name: "Delete Idea" }).previousElementSibling?.getAttribute("role")).toBe("separator");
    expect(document.querySelector("button button")).toBeNull();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions" }));
  });

  it("keeps unavailable actions focusable and explained; pointer/Enter/Space cannot run them", async () => {
    const user = userEvent.setup();
    render(<Harness overrides={{ stageReason: en.ideaTracker.lineage.containerHint, editReason: en.ideaTracker.panel.actions.editUnavailable }} />);
    await open(user);
    const item = screen.getByRole("menuitem", { name: "Start Development" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    const id = item.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)?.textContent).toBe(en.ideaTracker.lineage.containerHint);
    act(() => item.focus());
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    await user.click(item);
    act(() => item.focus()); await user.keyboard("{Enter} ");
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.reassign).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Edit Idea" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("closes the menu and restores trigger focus when Escape dismisses a disabled-item tooltip", async () => {
    const user = userEvent.setup();
    render(<Harness overrides={{ stageReason: en.ideaTracker.lineage.containerHint }} />);
    await open(user);
    const item = screen.getByRole("menuitem", { name: "Start Development" });
    act(() => item.focus());
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions" }));
  });

  it.each([
    { overrides: { assignee: null }, label: "Yolo", reason: en.yolo.errorAssigneeNotAgent },
    { overrides: { proposals: [] }, label: "Start Development", reason: en.startDevelopment.errorNoApprovedProposal },
    { overrides: { tasks: [{ status: "done" }] }, label: "Yolo", reason: en.yolo.completedHint },
    { overrides: { busy: true }, label: en.ideaTracker.lineage.deriveIdea, reason: en.ideaTracker.panel.actions.busy },
  ])("explains gate $reason", async ({ overrides, label, reason }) => {
    const user = userEvent.setup(); render(<Harness overrides={overrides} />); await open(user);
    const item = screen.getByRole("menuitem", { name: label });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent).toContain(reason);
  });

  it("responds to late stage data and presence updates without stale eligibility", async () => {
    const user = userEvent.setup();
    const view = render(<Harness overrides={{ stageReason: en.ideaTracker.panel.actions.loadingStage }} />);
    await open(user);
    expect(screen.getByRole("menuitem", { name: "Yolo" }).getAttribute("aria-disabled")).toBe("true");
    view.rerender(<Harness overrides={{ tasks: [{ status: "done" }] }} />);
    expect(screen.getByRole("menuitem", { name: "Yolo" }).textContent).toContain(en.yolo.completedHint);
    mocks.connections = [];
    view.rerender(<Harness />);
    expect(screen.getByRole("menuitem", { name: "Yolo" }).textContent).toContain(en.yolo.offlineHint);
    mocks.connections = [{ agentUuid: "agent-1", effectiveStatus: "online" }];
    view.rerender(<Harness />);
    expect(screen.getByRole("menuitem", { name: "Yolo" }).getAttribute("aria-disabled")).toBe("false");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Research" }).getAttribute("aria-disabled")).toBe("false"));
  });

  it("copies canonical absolute link and exact UUID only after clipboard resolves", async () => {
    const user = userEvent.setup();
    let resolve!: () => void;
    const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementationOnce(() => new Promise<void>((r) => { resolve = r; })).mockResolvedValue(undefined);
    render(<Harness />); await open(user);
    await user.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(write).toHaveBeenCalledWith(`${window.location.origin}/projects/project-1/dashboard?panel=idea-1`);
    expect(mocks.success).not.toHaveBeenCalled(); await act(async () => resolve());
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith(en.ideaTracker.panel.actions.linkCopied));
    await open(user); await user.click(screen.getByRole("menuitem", { name: "Copy UUID" }));
    expect(write).toHaveBeenLastCalledWith("idea-1");
    expect(mocks.success).toHaveBeenLastCalledWith(en.ideaTracker.panel.actions.uuidCopied);
  });

  it.each(["missing", "rejected"])("reports %s clipboard without false success", async (mode) => {
    const user = userEvent.setup();
    if (mode === "missing") Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    else vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    render(<Harness />); await open(user); await user.click(screen.getByRole("menuitem", { name: "Copy UUID" }));
    expect(mocks.error).toHaveBeenCalledWith(en.ideaTracker.panel.actions.copyFailed);
    expect(mocks.success).not.toHaveBeenCalled(); await open(user); expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("Yolo keyboard confirmation survives menu closure; cancel restores focus without wake", async () => {
    const user = userEvent.setup(); render(<Harness />);
    act(() => screen.getByRole("button", { name: "Actions" }).focus()); await user.keyboard("{Enter}");
    act(() => screen.getByRole("menuitem", { name: "Yolo" }).focus()); await user.keyboard("{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByRole("alertdialog").contains(document.activeElement)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.yolo).not.toHaveBeenCalled(); expect(mocks.reassign).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions" }));
  });

  it.each(["Start Development", "Yolo"])("%s picker survives menu closure and pins before waking", async (label) => {
    preview("pick"); const user = userEvent.setup(); render(<Harness />); await open(user);
    await user.click(screen.getByRole("menuitem", { name: label }));
    if (label === "Yolo") await user.click(screen.getByRole("button", { name: en.yolo.confirmCta }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.start).not.toHaveBeenCalled(); expect(mocks.yolo).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
    await waitFor(() => expect(label === "Yolo" ? mocks.yolo : mocks.start).toHaveBeenCalledWith("idea-1"));
    expect(mocks.reassign).toHaveBeenCalledWith("idea-1", "agent-1", "i1");
    expect(mocks.reassign.mock.invocationCallOrder[0]).toBeLessThan((label === "Yolo" ? mocks.yolo : mocks.start).mock.invocationCallOrder[0]);
  });

  it.each(["Start Development", "Yolo"])("%s picker cancellation releases the gate without pin/wake", async (label) => {
    preview("pick"); const user = userEvent.setup(); render(<Harness />); await open(user);
    await user.click(screen.getByRole("menuitem", { name: label }));
    if (label === "Yolo") await user.click(screen.getByRole("button", { name: en.yolo.confirmCta }));
    await screen.findByRole("dialog"); await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.cancel }));
    expect(mocks.reassign).not.toHaveBeenCalled(); expect(mocks.start).not.toHaveBeenCalled(); expect(mocks.yolo).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Actions" }));
    await open(user);
    for (const name of ["Start Development", "Yolo", "Delete Idea"]) {
      expect(screen.getByRole("menuitem", { name }).getAttribute("aria-disabled")).toBe("false");
    }
    await user.click(screen.getByRole("menuitem", { name: label }));
    if (label === "Yolo") await user.click(screen.getByRole("button", { name: en.yolo.confirmCta }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
    await waitFor(() => expect(label === "Yolo" ? mocks.yolo : mocks.start).toHaveBeenCalledOnce());
  });

  it("uses Chinese menu, gate and clipboard feedback", async () => {
    const user = userEvent.setup(); vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(<Harness locale="zh" overrides={{ busy: true }} />);
    await user.click(screen.getByRole("button", { name: zh.common.actions }));
    expect(screen.getByRole("menuitem", { name: zh.ideas.editIdea }).textContent).toContain(zh.ideaTracker.panel.actions.busy);
    await user.click(screen.getByRole("menuitem", { name: zh.ideaTracker.panel.actions.copyLink }));
    expect(mocks.success).toHaveBeenCalledWith(zh.ideaTracker.panel.actions.linkCopied);
  });

  it("keeps Yolo confirmation mounted if presence changes, but disables confirmation", async () => {
    const user = userEvent.setup(); const view = render(<Harness />); await open(user);
    await user.click(screen.getByRole("menuitem", { name: "Yolo" }));
    mocks.connections = [];
    view.rerender(<Harness />);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: en.yolo.confirmCta }).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.yolo).not.toHaveBeenCalled();
  });

  it("blocks repeat and competing mutations while a wake is pending", async () => {
    let resolve!: (value: unknown) => void;
    mocks.start.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const user = userEvent.setup(); render(<Harness />); await open(user);
    await user.click(screen.getByRole("menuitem", { name: "Start Development" }));
    await waitFor(() => expect(mocks.start).toHaveBeenCalledOnce());
    await open(user);
    for (const name of ["Start Development", "Yolo", "Verify Elaborate", "Delete Idea", "Edit Idea"]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      await user.click(item);
    }
    expect(mocks.start).toHaveBeenCalledOnce(); expect(callbacks.onDelete).not.toHaveBeenCalled();
    expect(callbacks.onVerify).not.toHaveBeenCalled(); expect(mocks.yolo).not.toHaveBeenCalled();
    await act(async () => resolve({ success: true }));
    expect(callbacks.onStarted).toHaveBeenCalledOnce();
  });

  describe.each(["auto_pin", "pick"])("deferred %s flow", (outcome) => {
    it.each([
      ["Start Development", "success"], ["Yolo", "success"],
      ["Start Development", "failure"], ["Yolo", "failure"],
      ["Start Development", "throw"], ["Yolo", "throw"],
    ])("locks %s through pin+wake and releases after %s", async (label, result) => {
      preview(outcome);
      const pin = deferred<{ success: boolean }>();
      const wake = deferred<{ success: boolean }>();
      mocks.reassign.mockReturnValueOnce(pin.promise);
      const action = label === "Yolo" ? mocks.yolo : mocks.start;
      action.mockReturnValueOnce(wake.promise);
      const user = userEvent.setup(); render(<Harness />); await open(user);
      await user.click(screen.getByRole("menuitem", { name: label }));
      if (label === "Yolo") await user.click(screen.getByRole("button", { name: en.yolo.confirmCta }));
      if (outcome === "pick") {
        await screen.findByRole("dialog");
        await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
      }
      await waitFor(() => expect(mocks.reassign).toHaveBeenCalledOnce());
      expect(mocks.reassign).toHaveBeenCalledWith("idea-1", "agent-1", "i1");
      expect(action).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      await open(user);
      const assertLocked = async () => {
        for (const name of ["Start Development", "Yolo", "Verify Elaborate", "Delete Idea", "Edit Idea", en.ideaTracker.lineage.deriveIdea, en.ideas.actions.move]) {
          const item = screen.getByRole("menuitem", { name });
          expect(item.getAttribute("aria-disabled")).toBe("true");
          await user.click(item);
          act(() => item.focus()); await user.keyboard("{Enter} ");
        }
        expect(callbacks.onDelete).not.toHaveBeenCalled();
        expect(callbacks.onVerify).not.toHaveBeenCalled();
        expect(callbacks.onEdit).not.toHaveBeenCalled();
        expect(callbacks.onDerive).not.toHaveBeenCalled();
        expect(callbacks.onMove).not.toHaveBeenCalled();
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(mocks.reassign).toHaveBeenCalledOnce();
        expect(label === "Yolo" ? mocks.start : mocks.yolo).not.toHaveBeenCalled();
      };
      await assertLocked();
      // Even a failed/thrown best-effort pin proceeds to exactly one wake,
      // without an unlocked render between the two deferred requests.
      await act(async () => {
        if (result === "throw") pin.reject(new Error("pin failed"));
        else pin.resolve({ success: result === "success" });
      });
      expect(action).toHaveBeenCalledOnce();
      await assertLocked();
      await act(async () => {
        if (result === "throw") wake.reject(new Error("wake failed"));
        else wake.resolve({ success: result === "success" });
      });
      expect(action).toHaveBeenCalledOnce();
      expect(screen.getByRole("menuitem", { name: "Delete Idea" }).getAttribute("aria-disabled")).toBe("false");
      if (result !== "success") {
        expect(mocks.error).toHaveBeenCalledWith(label === "Yolo" ? en.yolo.errorGeneric : en.startDevelopment.errorGeneric);
        expect(mocks.success).not.toHaveBeenCalled();
        // Error releases both the hook and the surface's own pending flag.
        expect(screen.getByRole("menuitem", { name: label }).getAttribute("aria-disabled")).toBe("false");
        await user.click(screen.getByRole("menuitem", { name: label }));
        if (label === "Yolo") await user.click(screen.getByRole("button", { name: en.yolo.confirmCta }));
        if (outcome === "pick") {
          await screen.findByRole("dialog");
          await user.click(screen.getByRole("button", { name: en.wakeCwdPicker.confirm }));
        }
        await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
      }
    });
  });

  it("does not submit an IME-composing Enter selection", async () => {
    const user = userEvent.setup(); render(<Harness />); await open(user);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Yolo" }), { key: "Enter", isComposing: true });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

function OpenedSwarm() {
  const modal = useSwarmModalOptional();
  return <output>{modal?.plan?.kind === "create" ? modal.plan.target.eligibility?.mainAgentUuid : modal?.runUuid}</output>;
}

describe("Swarm in Actions", { timeout: 20_000 }, () => {
  it.each([false, true])("recovers eligibility in the menu or sheet (mobile: %s)", async (mobile) => {
    mockViewport(mobile);
    let checks = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/eligibility")) {
        checks++;
        return { ok: checks > 1, status: checks > 1 ? 200 : 503, json: async () => ({ success: checks > 1, data: { eligible: true, mainAgentUuid: "fresh-agent" } }) };
      }
      return { ok: true, json: async () => ({ success: true, data: url.includes("/swarm-runs") ? [] : { outcome: "direct", onlineInstances: [] } }) };
    }));
    const user = userEvent.setup();
    render(<SwarmModalProvider><Harness /><OpenedSwarm /></SwarmModalProvider>);
    await open(user);
    const role = mobile ? "button" : "menuitem";
    const retry = await screen.findByRole(role, { name: en.swarm.ux.retry });
    if (mobile) await user.click(retry); else { act(() => retry.focus()); await user.keyboard("{Enter}"); }
    const entry = await waitFor(() => {
      const current = screen.getByRole(role, { name: en.swarm.useSwarm });
      expect(current.getAttribute("aria-disabled")).toBe("false");
      return current;
    });
    if (mobile) await user.click(entry); else {
      await waitFor(() => expect(document.activeElement).toBe(entry));
      await user.keyboard("{Enter}");
    }
    expect(screen.getByText("fresh-agent")).toBeTruthy();
    expect(checks).toBe(2);
  });
  it("keeps keyboard focus on the swarm entry while its progress text updates; the item shows an inset focus ring", async () => {
    let done = 1;
    const run = () => ({ uuid: "live", targetType: "idea", targetUuid: "idea-1", status: "running", attentionCount: 0, waitingCounts: { queued: 0, main_place_pending: 0, executor_offline: 0, exit_confirm: 0 }, workerCounts: { succeeded: done, running: 3 - done } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => ({ success: true, data: url.includes("?ideaUuid=") ? [run()] : { eligible: true, outcome: "direct", onlineInstances: [] } }) })));
    const user = userEvent.setup();
    render(<SwarmModalProvider><Harness /></SwarmModalProvider>);
    await open(user);
    const entry = await screen.findByRole("menuitem", { name: /Running 1\/3/ });
    act(() => entry.focus());
    expect(document.activeElement).toBe(entry);
    expect(entry.className).toMatch(/focus-visible:ring-2/);
    expect(entry.className).toMatch(/focus-visible:ring-inset/);
    expect(entry.className).toMatch(/focus-visible:ring-muted-foreground/);
    done = 2;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await screen.findByRole("menuitem", { name: /Running 2\/3/ });
    // Keyed by a stable action id, not its label: the same element stays mounted and focused.
    expect(screen.getByRole("menuitem", { name: /Running 2\/3/ })).toBe(entry);
    expect(document.activeElement).toBe(entry);
  });
  it("uses the aggregate for progress and keeps a running dot static on reopen", async () => {
    const run = { uuid: "running-menu", targetType: "idea", targetUuid: "idea-1", status: "running", attentionCount: 0, waitingCounts: { queued: 1, main_place_pending: 0, executor_offline: 0, exit_confirm: 0 }, workerCounts: { succeeded: 2, retrying: 1, running: 1 } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => ({ success: true, data: url.includes("?ideaUuid=") ? [run] : { eligible: true, outcome: "direct", onlineInstances: [] } }) })));
    const user = userEvent.setup();
    render(<SwarmModalProvider><Harness overrides={{ busy: true }} /><OpenedSwarm /></SwarmModalProvider>);
    await open(user);
    const entry = await screen.findByRole("menuitem", { name: /Running 2\/4/ });
    expect(entry.querySelector(".swarm-breathe")).not.toBeNull();
    await user.keyboard("{Escape}");
    await open(user);
    const reopened = screen.getByRole("menuitem", { name: /Running 2\/4/ });
    expect(reopened.querySelector(".swarm-breathe")).toBeNull();
    await user.click(reopened);
    expect(screen.getByText("running-menu")).toBeTruthy();
    // Menu vs run-modal header agreement (unify-swarm-ux): the modal header derives health from
    // the loaded workers; the same run with a running worker + a `queued` retry is `running` there
    // too, and the menu dot carries exactly that state.
    const { deriveSwarmHealth } = await import("@/components/swarm/swarm-health");
    const detail = { status: "running", workers: [
      { uuid: "w1", status: "running", currentAttempt: 1, dispatchWaitStartedAt: null, waitReason: null, attempts: [{ attempt: 1, status: "running", ackAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), connectionUuid: null }] },
      { uuid: "w2", status: "retrying", currentAttempt: 1, dispatchWaitStartedAt: null, waitReason: "queued", attempts: [] },
    ] } as unknown as Parameters<typeof deriveSwarmHealth>[0];
    const modalHeader = deriveSwarmHealth(detail, null).state;
    expect(modalHeader).toBe("running");
    expect(reopened.querySelector("[data-testid=swarm-health-dot]")?.getAttribute("data-health")).toBe(modalHeader);
  });
});
