// @vitest-environment jsdom
// Sidebar Pending badge: count from GET /api/pending, hidden at zero, refreshed
// on the notification SSE event (add-pending-actions-view D10).

import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authFetch: mockAuthFetch }));

let subscriber: ((e: Record<string, unknown>) => void) | null = null;
vi.mock("@/contexts/dashboard-event-context", () => ({
  useDashboardEventsOptional: () => ({
    subscribe: (cb: (e: Record<string, unknown>) => void) => {
      subscriber = cb;
      return () => {
        subscriber = null;
      };
    },
  }),
}));

import { PendingCountProvider, isNotificationEvent, usePendingCount } from "../pending-count-context";
import { PendingNavBadge } from "@/components/pending-nav-badge";

function respond(total: number) {
  mockAuthFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { items: [], counts: { total } } }) });
}

function Generation() {
  return <span data-testid="generation">{usePendingCount().generation}</span>;
}

beforeEach(() => {
  vi.useFakeTimers();
  mockAuthFetch.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const flush = async () => {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
};

describe("PendingCountProvider + PendingNavBadge", () => {
  it("is hidden when there are no pending items", async () => {
    respond(0);
    render(<PendingCountProvider><PendingNavBadge /></PendingCountProvider>);
    await flush();
    expect(mockAuthFetch).toHaveBeenCalledWith("/api/pending");
    expect(screen.queryByTestId("pending-nav-badge")).toBeNull();
  });

  it("shows the count and refreshes on a notification event only", async () => {
    respond(2);
    render(<PendingCountProvider><PendingNavBadge /><Generation /></PendingCountProvider>);
    await flush();
    expect(screen.getByTestId("pending-nav-badge").textContent).toBe("2");

    respond(150);
    act(() => subscriber?.({ type: "execution_update" }));
    await flush();
    expect(screen.getByTestId("pending-nav-badge").textContent).toBe("2");

    act(() => subscriber?.({ type: "new_notification", action: "proposal_submitted" }));
    await flush();
    expect(screen.getByTestId("pending-nav-badge").textContent).toBe("99+");
    expect(screen.getByTestId("generation").textContent).toBe("1");
  });

  it("refreshes the badge and bumps the list generation on a proposal_submitted notification", async () => {
    respond(0);
    render(<PendingCountProvider><PendingNavBadge /><Generation /></PendingCountProvider>);
    await flush();
    expect(screen.queryByTestId("pending-nav-badge")).toBeNull();
    const fetchesBefore = mockAuthFetch.mock.calls.length;

    // The SSE payload the notification service emits for the new proposal_submitted row.
    respond(1);
    act(() => subscriber?.({ type: "new_notification", action: "proposal_submitted", entityType: "proposal", entityUuid: "prop-1", unreadCount: 1 }));
    await flush();
    expect(mockAuthFetch.mock.calls.length).toBeGreaterThan(fetchesBefore);
    expect(screen.getByTestId("pending-nav-badge").textContent).toBe("1");
    expect(screen.getByTestId("generation").textContent).toBe("1");
  });

  it("returns a zero fallback outside the provider", () => {
    render(<PendingNavBadge />);
    expect(screen.queryByTestId("pending-nav-badge")).toBeNull();
  });

  it("classifies notification payloads", () => {
    expect(isNotificationEvent({ unreadCount: 3 })).toBe(true);
    expect(isNotificationEvent({ type: "count_update" })).toBe(true);
    expect(isNotificationEvent({ type: "new_notification" })).toBe(true);
    expect(isNotificationEvent({ type: "presence" })).toBe(false);
  });
});
