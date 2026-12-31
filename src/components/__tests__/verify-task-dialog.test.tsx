// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";

const loadScope = vi.hoisted(() => vi.fn());
vi.mock("@/app/(dashboard)/pending/actions", () => ({ getTaskAcceptanceScopeAction: loadScope }));

import { VerifyTaskDialog } from "../verify-task-dialog";

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

function renderDialog(props: Partial<React.ComponentProps<typeof VerifyTaskDialog>> = {}) {
  const onConfirm = props.onConfirm ?? vi.fn().mockResolvedValue({ success: true });
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <VerifyTaskDialog open onOpenChange={vi.fn()} taskUuid="t1" onConfirm={onConfirm} {...props} />
    </NextIntlClientProvider>,
  );
  return onConfirm;
}

describe("VerifyTaskDialog", () => {
  it("loads the acceptance scope when none is provided", async () => {
    loadScope.mockResolvedValue({ success: true, data: { total: 2, passed: 2, requiredUnmet: 0 } });
    renderDialog();
    expect(screen.getByText(en.pending.scope.loading)).toBeTruthy();
    expect(await screen.findByText("2/2 acceptance criteria passed")).toBeTruthy();
    expect(screen.getByText(en.pending.dialog.verifyDescriptionGeneric)).toBeTruthy();
    expect(loadScope).toHaveBeenCalledWith("t1");
  });

  it("shows a load failure message", async () => {
    loadScope.mockResolvedValue({ success: false, error: "nope" });
    renderDialog();
    expect(await screen.findByText(en.pending.scope.loadFailed)).toBeTruthy();
  });

  it("routes stale results to onStale and successes to onSuccess", async () => {
    const onStale = vi.fn();
    const onSuccess = vi.fn();
    renderDialog({
      scope: { total: 0, passed: 0, requiredUnmet: 0 },
      taskTitle: "T",
      onConfirm: vi.fn().mockResolvedValue({ success: false, code: "stale" }),
      onStale,
      onSuccess,
    });
    fireEvent.click(screen.getByTestId("verify-task-confirm"));
    await waitFor(() => expect(onStale).toHaveBeenCalled());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(loadScope).not.toHaveBeenCalled();
  });

  it("falls back to a localized error when the result has none", async () => {
    renderDialog({ scope: { total: 1, passed: 0, requiredUnmet: 1 }, onConfirm: vi.fn().mockResolvedValue({ success: false }) });
    fireEvent.click(screen.getByTestId("verify-task-confirm"));
    expect((await screen.findByRole("alert")).textContent).toBe(en.pending.actionFailed);
  });
});
