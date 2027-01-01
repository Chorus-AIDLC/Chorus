// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch, resyncRefreshTokenFromStore } from "@/lib/auth-client";
import { AuthProvider, useAuth } from "@/contexts/auth-context";
import type { WindowLimitState } from "@/lib/plan-limit-state";
import type { DashboardListAgent } from "@/services/agent-dashboard.service";
import en from "../../../../../messages/en.json";
import AgentsPage from "../page";
import { AgentsDashboard, LIST_MIN_TABLE_WIDTH, LIST_MODE_HYSTERESIS, LIST_WRAP_MIN_WIDTH, listOverflow } from "../agents-dashboard";

vi.mock("@/lib/auth-client", () => ({
  authFetch: vi.fn(),
  logout: vi.fn(),
  resyncRefreshTokenFromStore: vi.fn(),
  purgeDeadSession: vi.fn(),
}));
vi.mock("@/hooks/use-progress-router", () => {
  const router = { push: vi.fn() };
  return { useRouter: () => router };
});

const { observedSearch } = vi.hoisted(() => ({ observedSearch: { value: "" } }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useSearchParams: () => new URLSearchParams(observedSearch.value),
}));

function SignedInAs() {
  const { user, company } = useAuth();
  return user && company ? <p>{`${user.uuid} of ${company.uuid}`}</p> : null;
}
const SIGNED_IN = "member of company";

function sessionResponse() {
  return Response.json({ success: true, data: { user: { uuid: "member" }, company: { uuid: "company" } } });
}

const limitWindow = (window: WindowLimitState["window"], over: Partial<WindowLimitState> = {}): WindowLimitState => ({
  window, usedPercent: null, resetsAt: null, slow: 70, stop: 90, state: "ok", source: "default",
  observedAt: null, stale: true, staleReason: "no_reading", ...over,
});

const GENERATED_AT = "2026-12-03T12:00:00.000Z";

function agent(name: string, online: boolean, lastHeartbeatAt: string | null, busy24h: number, busy7d: number): DashboardListAgent {
  return {
    uuid: name,
    name,
    online,
    owner: null,
    lastHeartbeatAt,
    busyPct: { "24h": busy24h, "7d": busy7d },
    historyComplete: { "24h": true, "7d": true },
    limits: { effectiveState: "ok", windows: [limitWindow("five_hour"), limitWindow("seven_day")] },
  };
}

const AGENTS: DashboardListAgent[] = [
  agent("Abe", true, "2026-12-03T10:00:00.000Z", 35, 5),
  {
    ...agent("Zoe", true, "2026-12-03T11:45:00.000Z", 12.5, 15),
    owner: { uuid: "owner", name: "Ada" },
    historyComplete: { "24h": true, "7d": false },
    limits: {
      effectiveState: "slow",
      windows: [
        limitWindow("five_hour", {
          usedPercent: 75, resetsAt: "2026-12-03T15:00:00.000Z", state: "slow", observedAt: GENERATED_AT, stale: false, staleReason: null,
        }),
        limitWindow("seven_day", { usedPercent: 30, resetsAt: "2026-12-05T12:00:00.000Z", observedAt: GENERATED_AT, stale: false, staleReason: null }),
      ],
    },
  },
  agent("Bea", false, "2026-12-03T11:55:00.000Z", 0, 50),
  agent("Cal", false, null, 0, 0),
];

function response(agents: DashboardListAgent[] = AGENTS, generatedAt = GENERATED_AT) {
  return Response.json({ success: true, data: { agents, generatedAt } });
}

function renderLocalized(children = <AgentsDashboard />) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {children}
    </NextIntlClientProvider>,
  );
}

function rowNames() {
  return screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("link")[0].textContent);
}

beforeEach(() => {
  observedSearch.value = "";
  window.history.replaceState(null, "", "/agents");
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("Agents dashboard", () => {
  it("renders API values and plan limits in one table without tabs, sessions, tokens or cost", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response());
    renderLocalized();

    expect(screen.getByRole("status")).toHaveTextContent("Loading agents");
    const row = await screen.findByRole("row", { name: /Zoe/ });
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Name", "Owner", "Status", "Last heartbeat", "Busy (24h)", "Busy (7d)", "Plan limits",
    ]);
    const cells = within(row).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent("Ada");
    expect(cells[2]).toHaveTextContent("Online");
    expect(cells[3]).toHaveTextContent("15m ago");
    expect(cells[4]).toHaveTextContent("12.5%");
    expect(cells[4]).not.toHaveTextContent("Partial history");
    expect(cells[5]).toHaveTextContent("15%Partial history");
    expect(cells[6]).toHaveTextContent(/^5-hourSlow75%Resets in 3 hoursWeeklyOK30%Resets in 2 days$/);
    expect(within(cells[6]).getAllByRole("img").map((marker) => marker.getAttribute("aria-label"))).toEqual([
      "Slow at 70% · Source: Default", "Stop at 90% · Source: Default",
      "Slow at 70% · Source: Default", "Stop at 90% · Source: Default",
    ]);

    const missing = within(screen.getByRole("row", { name: /^Cal/ })).getAllByRole("cell");
    expect(missing[1]).toHaveTextContent("Unknown");
    expect(missing[3]).toHaveTextContent("Unknown");
    expect(missing[6]).toHaveTextContent(/^5-hourNo readingWeeklyNo reading$/);

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText(/Tokens|Accounts|API-equivalent|Active sessions/)).toBeNull();
    expect(screen.getByText(/Last refreshed/)).toHaveAttribute("datetime", GENERATED_AT);
  });

  it("ignores the tab stored before the tabs were removed", async () => {
    localStorage.setItem("chorus_agents_tab", "usage");
    try {
      vi.mocked(authFetch).mockResolvedValueOnce(response());
      renderLocalized();
      await screen.findByRole("table");
      expect(rowNames()).toEqual(["Zoe", "Abe", "Bea", "Cal"]);
      expect(screen.getByRole("group", { name: "View" })).toBeInTheDocument();
      expect(screen.getByRole("searchbox")).toBeVisible();
      expect(localStorage.getItem("chorus_agents_tab")).toBe("usage");
    } finally {
      localStorage.clear();
    }
  });

  it("defaults to online then recent and sorts by name, status, heartbeat and each busy window", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response());
    renderLocalized();
    await screen.findByRole("table");

    expect(rowNames()).toEqual(["Zoe", "Abe", "Bea", "Cal"]);
    fireEvent.click(screen.getByRole("button", { name: "Status" }));
    expect(rowNames()).toEqual(["Bea", "Cal", "Zoe", "Abe"]);
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    expect(rowNames()).toEqual(["Abe", "Bea", "Cal", "Zoe"]);
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    expect(rowNames()).toEqual(["Zoe", "Cal", "Bea", "Abe"]);
    fireEvent.click(screen.getByRole("button", { name: "Last heartbeat" }));
    expect(rowNames()).toEqual(["Bea", "Zoe", "Abe", "Cal"]);
    fireEvent.click(screen.getByRole("button", { name: "Busy (24h)" }));
    expect(rowNames()).toEqual(["Abe", "Zoe", "Bea", "Cal"]);
    fireEvent.click(screen.getByRole("button", { name: "Busy (7d)" }));
    expect(rowNames()).toEqual(["Bea", "Zoe", "Abe", "Cal"]);
    expect(screen.getByRole("columnheader", { name: "Busy (7d)" })).toHaveAttribute("aria-sort", "descending");
  });

  it("presents the empty and error states", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response([])).mockRejectedValueOnce(new Error("offline"));
    const first = renderLocalized();
    expect(await screen.findByText("No agents to display.")).toBeVisible();
    first.unmount();

    renderLocalized();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh");
    expect(screen.queryByText(/Last refreshed/)).toBeNull();
  });

  it("polls at 60 seconds, pauses when hidden, refreshes on return, and clears rows on a 403", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(authFetch);
    fetchMock
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response([], "2026-12-03T12:01:00.000Z"))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    renderLocalized();
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Last refreshed/)).toHaveAttribute("datetime", GENERATED_AT);

    await act(() => vi.advanceTimersByTimeAsync(59_999));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Last refreshed/)).toHaveAttribute("datetime", "2026-12-03T12:01:00.000Z");

    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("alert")).toHaveTextContent("not authorised");
    expect(screen.queryByText(/Last refreshed/)).toBeNull();
  });

  it("refreshes on returning to the tab even if the previous request is still settling", async () => {
    const fetchMock = vi.mocked(authFetch);
    let finishOldRequest!: (result: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishOldRequest = resolve; }))
      .mockResolvedValueOnce(response([], "2026-12-03T12:01:00.000Z"));
    renderLocalized();
    const signal = fetchMock.mock.calls[0][1]?.signal;

    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { finishOldRequest(response()); });
    expect(screen.getByText(/Last refreshed/)).toHaveAttribute("datetime", "2026-12-03T12:01:00.000Z");
    expect(screen.getByText("No agents to display.")).toBeVisible();
  });

  it("times out a stalled request and retries on the next poll", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(authFetch);
    fetchMock.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(response());
    renderLocalized();
    const signal = fetchMock.mock.calls[0][1]?.signal;

    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(signal?.aborted).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not refresh");
    await act(() => vi.advanceTimersByTimeAsync(45_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("table")).toBeVisible();
  });

  it("opens the direct route after cookie recovery", async () => {
    vi.mocked(authFetch)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(response());
    vi.mocked(resyncRefreshTokenFromStore).mockResolvedValueOnce(true);
    renderLocalized(<AuthProvider><SignedInAs /><AgentsPage /></AuthProvider>);

    expect(await screen.findByText(SIGNED_IN)).toBeVisible();
    expect(await screen.findByRole("table")).toBeVisible();
    expect(resyncRefreshTokenFromStore).toHaveBeenCalledTimes(1);
    expect(authFetch).toHaveBeenNthCalledWith(4, "/api/agents/dashboard", expect.any(Object));
  });

  it("recovers the user and company after repeated transient failures", async () => {
    vi.useFakeTimers();
    vi.mocked(authFetch)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(sessionResponse());
    renderLocalized(<AuthProvider><SignedInAs /></AuthProvider>);
    await act(async () => {});
    expect(screen.queryByText(SIGNED_IN)).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.queryByText(SIGNED_IN)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText(SIGNED_IN)).toBeVisible();
    // Once the session is known, the retries stop.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(authFetch).toHaveBeenCalledTimes(3);
  });

  it("does not show an access denial when the initial session probe is unavailable", async () => {
    vi.mocked(authFetch).mockImplementation(async (url) => (
      url === "/api/agents/dashboard" ? response() : new Response(null, { status: 503 })
    ));
    renderLocalized(<AuthProvider><AgentsPage /></AuthProvider>);

    expect(await screen.findByRole("table")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("recovers when a stalled initial probe outlives a visibility change", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const sessionFetches = vi.fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(sessionResponse());
    vi.mocked(authFetch).mockImplementation(async (url) => (
      url === "/api/agents/dashboard" ? response() : sessionFetches()
    ));
    renderLocalized(<AuthProvider><SignedInAs /><AgentsPage /></AuthProvider>);
    const signal = vi.mocked(authFetch).mock.calls[0][1]?.signal;

    visibility.mockReturnValue("visible");
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(sessionFetches).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(signal?.aborted).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText(SIGNED_IN)).toBeVisible();
    expect(screen.getByRole("table")).toBeVisible();
    expect(sessionFetches).toHaveBeenCalledTimes(2);
  });

  it("recovers a 401 on tab resume and retries the dashboard during the same refresh", async () => {
    let sessionCalls = 0;
    let dashboardCalls = 0;
    vi.mocked(resyncRefreshTokenFromStore).mockResolvedValueOnce(true);
    vi.mocked(authFetch).mockImplementation(async (url) => {
      if (url === "/api/agents/dashboard") {
        dashboardCalls++;
        if (dashboardCalls === 2) return new Response(null, { status: 401 });
        return response(AGENTS, dashboardCalls === 1 ? GENERATED_AT : "2026-12-03T12:01:00.000Z");
      }
      sessionCalls++;
      if (sessionCalls === 2 || sessionCalls === 3) return new Response(null, { status: 401 });
      return sessionResponse();
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    renderLocalized(<AuthProvider><AgentsPage /></AuthProvider>);
    expect(await screen.findByText(/Last refreshed/)).toHaveAttribute("datetime", GENERATED_AT);

    visibility.mockReturnValue("hidden");
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    visibility.mockReturnValue("visible");
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });

    expect(screen.getByText(/Last refreshed/)).toHaveAttribute("datetime", "2026-12-03T12:01:00.000Z");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(resyncRefreshTokenFromStore).toHaveBeenCalledTimes(1);
    expect(sessionCalls).toBe(4);
    expect(dashboardCalls).toBe(3);
  });

  it("never asks for the dashboard when the first probe finds a dead session", async () => {
    vi.useFakeTimers();
    vi.mocked(resyncRefreshTokenFromStore).mockResolvedValue(false);
    vi.mocked(authFetch).mockImplementation(async (url) => (
      url === "/api/session" ? new Response(null, { status: 401 }) : response()
    ));
    renderLocalized(<AuthProvider><AgentsPage /></AuthProvider>);
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(15_000));

    expect(vi.mocked(authFetch).mock.calls.map(([url]) => url)).toEqual(["/api/session", "/api/session"]);
  });

  it("asks for nothing more after logout", async () => {
    function Logout() {
      const { logout } = useAuth();
      return <button onClick={() => void logout()}>Log out</button>;
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    vi.mocked(authFetch).mockImplementation(async (url) => url === "/api/session" ? sessionResponse() : response());
    renderLocalized(<AuthProvider><SignedInAs /><Logout /><AgentsPage /></AuthProvider>);
    expect(await screen.findByRole("table")).toBeVisible();
    vi.mocked(authFetch).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(screen.queryByText(SIGNED_IN)).toBeNull());
    await act(async () => {});
    expect(screen.queryByRole("table")).toBeNull();
    expect(authFetch).not.toHaveBeenCalled();
  });

  it("shows the denial when the server answers 403", async () => {
    vi.mocked(authFetch).mockImplementation(async (url) => (
      url === "/api/session" ? sessionResponse() : new Response(null, { status: 403 })
    ));
    renderLocalized(<AuthProvider><AgentsPage /></AuthProvider>);

    expect(await screen.findByRole("alert")).toHaveTextContent("not authorised");
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("Agents dashboard grid view", () => {
  const VIEW_MODE_KEY = "chorus_agents_view_mode";

  afterEach(() => localStorage.clear());

  async function chooseSort(label: string) {
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Sort by" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: label }));
  }

  function cards() {
    return screen.queryAllByTestId("agent-card");
  }

  function cardNames() {
    return cards().map((card) => card.querySelector("[data-slot='card-title']")?.textContent);
  }

  it("defaults to the list, switches to cards and back, and remembers the choice", async () => {
    vi.mocked(authFetch).mockImplementation(async () => response());
    const first = renderLocalized();
    await screen.findByRole("table");

    const list = screen.getByRole("button", { name: "List" });
    const grid = screen.getByRole("button", { name: "Grid" });
    expect(list).toHaveAttribute("aria-pressed", "true");
    expect(cards()).toHaveLength(0);
    expect(localStorage.getItem(VIEW_MODE_KEY)).toBeNull();

    fireEvent.click(grid);
    expect(grid).toHaveAttribute("aria-pressed", "true");
    expect(cards()).toHaveLength(4);
    expect(localStorage.getItem(VIEW_MODE_KEY)).toBe("grid");
    first.unmount();

    renderLocalized();
    await screen.findAllByTestId("agent-card");
    expect(screen.getByRole("button", { name: "Grid" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "List" }));
    expect(cards()).toHaveLength(0);
    expect(localStorage.getItem(VIEW_MODE_KEY)).toBe("list");
  });

  it("shows the grid only from md up and keeps the table below md", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response());
    renderLocalized();
    const tableWrapper = () => screen.getByRole("table").closest(".rounded-md.border")!;
    await screen.findByRole("table");

    expect(screen.getByRole("group", { name: "View" })).toHaveClass("hidden", "md:flex");
    expect(tableWrapper()).not.toHaveClass("md:hidden");

    fireEvent.click(screen.getByRole("button", { name: "Grid" }));
    const grid = screen.getAllByTestId("agent-card")[0].closest("ul")!.parentElement!;
    expect(grid).toHaveClass("hidden", "md:block");
    expect(tableWrapper()).toHaveClass("md:hidden");
  });

  it("falls back to the list for an invalid stored value or unreadable storage", async () => {
    vi.mocked(authFetch).mockImplementation(async () => response());
    localStorage.setItem(VIEW_MODE_KEY, "tiles");
    const first = renderLocalized();
    await screen.findByRole("table");
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    expect(cards()).toHaveLength(0);
    first.unmount();

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    renderLocalized();
    await screen.findByRole("table");
    expect(cards()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Grid" }));
    expect(cards()).toHaveLength(4);
  });

  it("shows every list field on a card", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response());
    localStorage.setItem(VIEW_MODE_KEY, "grid");
    renderLocalized();
    await screen.findAllByTestId("agent-card");

    const zoe = cards().find((card) => card.textContent?.includes("Zoe"))!;
    expect(zoe).toHaveTextContent("Ada");
    expect(zoe).toHaveTextContent("Online");
    expect(zoe).toHaveTextContent("Last heartbeat15m ago");
    expect(zoe).toHaveTextContent("Busy (24h)12.5%");
    expect(zoe).toHaveTextContent("Busy (7d)15%Partial history");
    expect(zoe).toHaveTextContent("Plan limits5-hourSlow75%Resets in 3 hoursWeeklyOK30%Resets in 2 days");
    expect(zoe).not.toHaveTextContent(/Active sessions|check-in|Private task/);
    expect(within(zoe).getAllByRole("link")).toHaveLength(1);

    const cal = cards().find((card) => card.textContent?.includes("Cal"))!;
    expect(cal).toHaveTextContent("Offline");
    expect(cal).toHaveTextContent("Last heartbeatUnknown");
    expect(cal).toHaveTextContent("5-hourNo readingWeeklyNo reading");
  });

  it("sorts cards with a control that shares the table's sort order", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response());
    localStorage.setItem(VIEW_MODE_KEY, "grid");
    renderLocalized();
    await screen.findAllByTestId("agent-card");

    const select = screen.getByRole("combobox", { name: "Sort by" });
    expect(select).toHaveTextContent("Status");
    expect(cardNames()).toEqual(["Zoe", "Abe", "Bea", "Cal"]);
    fireEvent.keyDown(select, { key: "Enter" });
    expect((await screen.findAllByRole("option")).map((option) => option.textContent))
      .toEqual(["Name", "Status", "Last heartbeat", "Busy (24h)", "Busy (7d)"]);
    fireEvent.click(screen.getByRole("option", { name: "Name" }));
    expect(select).toHaveTextContent("Name");
    expect(cardNames()).toEqual(["Abe", "Bea", "Cal", "Zoe"]);
    expect(rowNames()).toEqual(["Abe", "Bea", "Cal", "Zoe"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort descending" }));
    expect(cardNames()).toEqual(["Zoe", "Cal", "Bea", "Abe"]);
    expect(screen.getByRole("button", { name: "Sort ascending" })).toBeInTheDocument();

    await chooseSort("Busy (7d)");
    expect(cardNames()).toEqual(["Bea", "Zoe", "Abe", "Cal"]);
    expect(screen.getByRole("columnheader", { name: "Busy (7d)" })).toHaveAttribute("aria-sort", "descending");
  });

  it("keeps the empty, error and forbidden states in grid mode", async () => {
    localStorage.setItem(VIEW_MODE_KEY, "grid");
    vi.mocked(authFetch).mockResolvedValueOnce(response([])).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const first = renderLocalized();
    expect(await screen.findByText("No agents to display.")).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
    first.unmount();

    const second = renderLocalized();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh");
    expect(cards()).toHaveLength(0);
    second.unmount();

    renderLocalized();
    expect(await screen.findByRole("alert")).toHaveTextContent("not authorised");
    expect(screen.queryByRole("group", { name: "View" })).toBeNull();
  });

  it("server-renders the list and hydrates without a mismatch when grid is stored", async () => {
    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    vi.mocked(authFetch).mockReturnValue(new Promise(() => {}));
    const tree = (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <AgentsDashboard />
      </NextIntlClientProvider>
    );
    // A real server has no storage, so render before the preference exists.
    const html = renderToString(tree);
    const server = document.createElement("div");
    server.innerHTML = html;
    expect(within(server).getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    localStorage.setItem(VIEW_MODE_KEY, "grid");

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recoverable = vi.fn();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, tree, { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(within(container).getByRole("button", { name: "Grid" })).toHaveAttribute("aria-pressed", "true");
    act(() => root?.unmount());
    container.remove();
  });
});

describe("Agents list cell overflow", () => {
  const LONG_NAME = "Orchestrator-of-the-extremely-long-running-integration-pipeline-agent";
  const LONG_OWNER = "Maximiliana Alexandra Featherstonehaugh-Worthington";
  const longAgent: DashboardListAgent = {
    ...agent(LONG_NAME, true, "2026-12-03T11:45:00.000Z", 10, 10),
    owner: { uuid: "long-owner", name: LONG_OWNER },
  };

  /** Reports `width` for the table container, and lets a test resize it. */
  function stubContainerWidth(width: number) {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.push(callback);
      }
      observe() {
        this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    });
    return (next: number) => act(() => {
      for (const callback of observers) callback([{ contentRect: { width: next } } as ResizeObserverEntry], {} as ResizeObserver);
    });
  }

  async function renderList(width: number) {
    const resize = stubContainerWidth(width);
    vi.mocked(authFetch).mockResolvedValueOnce(response([longAgent, ...AGENTS]));
    renderLocalized();
    const table = await screen.findByRole("table");
    const row = screen.getByRole("row", { name: new RegExp(LONG_NAME) });
    const wrapper = () => table.closest("[data-overflow]")!;
    // The table mounts in wrap mode before the ResizeObserver effect runs.
    await waitFor(() => expect(wrapper()).toHaveAttribute("data-overflow", listOverflow(width, "wrap")));
    return { table, row, wrapper, resize };
  }

  function cellText(row: HTMLElement, text: string) {
    return within(row).getByText(text);
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [null, "wrap"],
    [1440, "wrap"],
    [LIST_WRAP_MIN_WIDTH, "wrap"],
    [1023, "truncate"],
    [900, "truncate"],
    [LIST_MIN_TABLE_WIDTH, "truncate"],
    [767, "scroll"],
    [360, "scroll"],
  ] as const)("picks the overflow mode for a %s px container", (width, mode) => {
    expect(listOverflow(width)).toBe(mode);
  });

  it("documents the breakpoints the PR states: wrap from 1024px, truncate from 768px, scroll below", () => {
    expect(LIST_WRAP_MIN_WIDTH).toBe(1024);
    expect(LIST_MIN_TABLE_WIDTH).toBe(768);
  });

  it.each([
    ["wrap", 992, "wrap"],
    ["wrap", 991, "truncate"],
    ["truncate", 1010, "truncate"],
    ["truncate", 1024, "wrap"],
    ["truncate", 736, "truncate"],
    ["truncate", 735, "scroll"],
    ["scroll", 760, "scroll"],
    ["scroll", 768, "truncate"],
    ["wrap", 750, "truncate"],
  ] as const)("from %s, a %s px container gives %s (hysteresis below each threshold)", (current, width, mode) => {
    expect(listOverflow(width, current)).toBe(mode);
  });

  it("holds a mode 32px below its threshold", () => {
    expect(LIST_MODE_HYSTERESIS).toBe(32);
  });

  it("wraps long text inside fixed columns at a wide container, with no truncation", async () => {
    const { table, row, wrapper } = await renderList(1280);
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
    // Fixed layout with percentage widths: content can never widen the table past its container.
    expect(table).toHaveClass("table-fixed", "w-full");
    expect(table).not.toHaveClass("min-w-[768px]");
    for (const text of [LONG_NAME, LONG_OWNER]) {
      expect(cellText(row, text)).toHaveClass("whitespace-normal");
      expect(cellText(row, text)).not.toHaveClass("truncate");
      expect(cellText(row, text)).not.toHaveAttribute("title");
    }
    expect(within(row).getByRole("link", { name: LONG_NAME })).toHaveAttribute("href", expect.stringContaining("/agents/"));
  });

  it("truncates long text with the full text on hover at a medium container, still without scrolling", async () => {
    const { table, row, wrapper } = await renderList(900);
    expect(wrapper()).toHaveAttribute("data-overflow", "truncate");
    expect(table).toHaveClass("table-fixed", "w-full");
    expect(table).not.toHaveClass("min-w-[768px]");
    for (const text of [LONG_NAME, LONG_OWNER]) {
      expect(cellText(row, text)).toHaveClass("truncate");
      expect(cellText(row, text)).toHaveAttribute("title", text);
    }
    expect(within(row).getByRole("link", { name: LONG_NAME })).toBeVisible();
  });

  it("keeps a usable 768px table and scrolls horizontally at a narrow container", async () => {
    const { table, row, wrapper } = await renderList(480);
    expect(wrapper()).toHaveAttribute("data-overflow", "scroll");
    expect(table).toHaveClass("table-fixed", "min-w-[768px]");
    // The shadcn table container is the horizontal scroller.
    expect(table.parentElement).toHaveClass("overflow-x-auto");
    expect(cellText(row, LONG_NAME)).toHaveAttribute("title", LONG_NAME);
  });

  it("applies one rule to the whole list, with set column widths, and follows container resizes", async () => {
    const { table, row, wrapper, resize } = await renderList(1280);
    // Status has a fixed width that fits its badge; plan limits takes what is left.
    const widths = [...table.querySelectorAll("th")].map((th) => th.className.match(/(?:^|\s)w-\[([^\]]+)\]/)?.[1]);
    expect(widths).toEqual(["17%", "11%", "5.75rem", "12%", "10%", "10%", undefined]);

    resize(800);
    expect(wrapper()).toHaveAttribute("data-overflow", "truncate");
    expect(cellText(row, LONG_OWNER)).toHaveAttribute("title", LONG_OWNER);
    resize(500);
    expect(wrapper()).toHaveAttribute("data-overflow", "scroll");
    resize(1100);
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
    expect(cellText(row, LONG_OWNER)).not.toHaveAttribute("title");
  });

  it("does not flip modes when a mode change toggles a ~17px page scrollbar at the 1024px edge", async () => {
    const { wrapper, resize } = await renderList(1030);
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
    resize(1013); // wrapped rows add a scrollbar
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
    resize(1030);
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
    resize(990);
    expect(wrapper()).toHaveAttribute("data-overflow", "truncate");
    resize(1013); // truncated rows drop the scrollbar, still below 1024
    expect(wrapper()).toHaveAttribute("data-overflow", "truncate");
  });

  it("starts the first measurement from the painted wrap mode, so a load just under 1024px does not flip", async () => {
    const { wrapper } = await renderList(1010);
    expect(wrapper()).toHaveAttribute("data-overflow", "wrap");
  });
});

describe("Custom capabilities", () => {
  const items = [
    { type: "skill", name: "triage", source: "support" },
    { type: "skill", name: "inspect", source: "support" },
    { type: "tool", name: "capture", source: "browser" },
  ] as const;
  afterEach(() => localStorage.clear());

  it("counts both views and combines name and type on the same item", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response([
      { ...AGENTS[0], capabilities: [...items] },
      { ...AGENTS[1], capabilities: [] },
      { ...AGENTS[2], capabilities: null },
      { ...AGENTS[3], capabilities: "unavailable" },
    ]));
    renderLocalized();
    expect(await screen.findByText("Skills 2")).toBeVisible();
    expect(screen.getByText(/Inventory unavailable/)).toBeVisible();
    expect(screen.getByText(/Not reported/)).toBeVisible();
    expect(screen.getByText(/No custom capabilities/)).toBeVisible();
    const search = screen.getByRole("searchbox");
    async function chooseType(label: string) {
      fireEvent.keyDown(screen.getByRole("combobox", { name: "All capability types" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: label }));
    }
    fireEvent.change(search, { target: { value: " TRIAG " } });
    expect(rowNames()).toEqual(["Abe"]);
    await chooseType("Tools");
    expect(screen.getByText("No matching agents")).toBeVisible();
    fireEvent.change(search, { target: { value: "" } });
    expect(rowNames()).toEqual(["Abe"]);
    fireEvent.click(screen.getByRole("button", { name: "Grid" }));
    expect(within(screen.getByTestId("agent-card")).getByText("Tools 1")).toBeVisible();
    await chooseType("All capability types");
    expect(screen.getAllByTestId("agent-card")).toHaveLength(4);
    expect(screen.getAllByText(/Inventory unavailable/)).toHaveLength(2);
  });

  it("restores filters and sort from the URL and carries them into both detail links", async () => {
    observedSearch.value = "q=tri&type=skill&sort=name&dir=descending";
    window.history.replaceState(null, "", `/agents?${observedSearch.value}`);
    localStorage.setItem("chorus_agents_view_mode", "grid");
    vi.mocked(authFetch).mockResolvedValueOnce(response([
      { ...AGENTS[0], capabilities: [...items] },
      { ...AGENTS[1], capabilities: [...items] },
      { ...AGENTS[2], capabilities: [] },
    ]));
    renderLocalized();

    await screen.findByRole("table");
    expect(screen.getByRole("searchbox")).toHaveValue("tri");
    expect(screen.getByRole("combobox", { name: "All capability types" })).toHaveTextContent("Skills");
    expect(rowNames()).toEqual(["Zoe", "Abe"]);
    const links = screen.getAllByRole("link", { name: "Abe" });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute("href", "/agents/Abe?from=agents&q=tri&type=skill&sort=name&dir=descending");
    }
  });

  it("flushes typed text before navigating and restores it on browser Back", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(response([{ ...AGENTS[0], capabilities: [...items] }]));
    renderLocalized();
    await screen.findByRole("table");

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "triage" } });
    const link = screen.getByRole("link", { name: "Abe" });
    expect(link).toHaveAttribute("href", "/agents/Abe?from=agents&q=triage");
    // The Link click handler reads the URL from the prior history entry before leaving.
    let priorSearch = "";
    link.addEventListener("click", (event) => {
      event.preventDefault();
      priorSearch = window.location.search;
      window.history.pushState(null, "", link.getAttribute("href"));
    }, { once: true });
    fireEvent.click(link);
    expect(priorSearch).toBe("?q=triage");
    const detailUrl = window.location.href;
    await waitFor(() => expect(window.location.pathname).toBe("/agents/Abe"));
    expect(window.location.href).toBe(detailUrl);

    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe("/agents"));
    expect(window.location.search).toBe("?q=triage");
    expect(screen.getByRole("searchbox")).toHaveValue("triage");
  });

  it("adopts explicit filters on a same-page router navigation without popstate", async () => {
    observedSearch.value = "q=tri&type=skill";
    window.history.replaceState(null, "", `/agents?${observedSearch.value}`);
    vi.mocked(authFetch).mockResolvedValueOnce(response([
      { ...AGENTS[0], capabilities: [...items] },
      { ...AGENTS[1], capabilities: [...items] },
    ]));
    const tree = () => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <AgentsDashboard />
      </NextIntlClientProvider>
    );
    const { rerender } = render(tree());
    await screen.findByRole("table");
    expect(screen.getByRole("searchbox")).toHaveValue("tri");

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "tria" } });
    // App Router navigation changes the query without dispatching popstate.
    observedSearch.value = "q=cap&type=tool&sort=name&dir=descending";
    act(() => {
      window.history.pushState(null, "", `/agents?${observedSearch.value}`);
      // Two flushes may reach the old effect before its restored state commits.
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pagehide"));
    });
    rerender(tree());

    expect(window.location.search).toBe(`?${observedSearch.value}`);
    expect(screen.getByRole("searchbox")).toHaveValue("cap");
    expect(screen.getByRole("combobox", { name: "All capability types" })).toHaveTextContent("Tools");
    expect(rowNames()).toEqual(["Zoe", "Abe"]);
    expect(screen.getByRole("link", { name: "Abe" })).toHaveAttribute(
      "href",
      "/agents/Abe?from=agents&q=cap&type=tool&sort=name&dir=descending",
    );
  });

  it("mirrors its retained filter state back to the URL when the sidebar opens bare Agents", async () => {
    observedSearch.value = "q=tri&type=skill&sort=name";
    window.history.replaceState(null, "", `/agents?${observedSearch.value}`);
    vi.mocked(authFetch).mockResolvedValueOnce(response([{ ...AGENTS[0], capabilities: [...items] }]));
    const tree = () => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <a href="/agents" onClick={(event) => {
          event.preventDefault();
          observedSearch.value = "";
          window.history.pushState(null, "", "/agents");
        }}>Agents sidebar</a>
        <AgentsDashboard />
      </NextIntlClientProvider>
    );
    const { rerender } = render(tree());
    await screen.findByText("Skills 2");

    fireEvent.click(screen.getByRole("link", { name: "Agents sidebar" }));
    rerender(tree());
    expect(screen.getByRole("searchbox")).toHaveValue("tri");
    expect(screen.getByRole("combobox", { name: "All capability types" })).toHaveTextContent("Skills");
    await waitFor(() => expect(window.location.search).toBe("?q=tri&type=skill&sort=name"));
  });
});
