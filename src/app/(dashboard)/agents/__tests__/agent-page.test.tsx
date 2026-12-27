// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { agentLimitState } from "@/lib/plan-limit-state";
import AgentPage from "../[uuid]/page";
import type { AgentSearchParams } from "../navigation";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  allowed: vi.fn(),
  limits: vi.fn(),
  capabilities: vi.fn(),
  dashboard: vi.fn(),
  log: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: mocks.auth }));
vi.mock("@/lib/agent-dashboard-access", () => ({ canViewAgentDashboard: mocks.allowed }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.log } }));
vi.mock("@/services/agent-capabilities.service", () => ({ readCapabilities: mocks.capabilities }));
vi.mock("@/services/agent-dashboard.service", () => ({ getAgentDashboard: mocks.dashboard }));
vi.mock("@/hooks/use-progress-router", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("../[uuid]/actions", () => ({ sessionLimits: mocks.limits }));

vi.mock("next/navigation", async importOriginal => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useSearchParams() {
    const search = useSyncExternalStore(subscribeToHistory, () => window.location.search);
    return new URLSearchParams(search);
  },
}));

// Model the App Router notification when its patched history method updates the URL.
function subscribeToHistory(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
}

const auth = { companyUuid: "company", actorUuid: "viewer" };
const generatedAt = "2026-12-22T23:00:00.000Z";
const builtin = { source: "builtin", fiveHourSlowPercent: 70, fiveHourStopPercent: 90, weeklySlowPercent: 70, weeklyStopPercent: 90 };
const totals = { in: 1000, out: 500, cacheRead: 0, cacheWrite: 0, estUsd: 3 };

/** Limits as the dashboard service returns them for these thresholds. */
function limitsFor({ source, ...limit }: typeof builtin) {
  return agentLimitState(
    [{ window: "five_hour", usedPercent: 60, resetsAt: "2026-12-23T01:00:00.000Z", observedAt: generatedAt }],
    { ...limit, source: source as "builtin" | "default" | "override" },
    new Date(generatedAt),
  );
}

function dashboardWith(effective: typeof builtin) {
  return {
    generatedAt,
    agents: [{
      online: true,
      owner: { name: "Example owner" },
      activeSessions: [{
        sessionUuid: "session", instance: null, lastActiveAt: generatedAt, stale: false,
        checkins: [{ taskUuid: "task", taskTitle: "Example task", ideaUuid: null, ideaTitle: null, projectUuid: "project" }],
      }],
      lastHeartbeatAt: null,
      busyPct: { "24h": 12, "7d": 6 },
      historyComplete: { "24h": true, "7d": false },
      tokens: { h24: totals, d7: totals, byModel: [{ model: "example-model", h24: totals, d7: totals }], coverage: ["daemon"] },
      planLimits: [],
      limits: limitsFor(effective),
    }],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, "", "/agents/agent");
  const replaceState = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, "replaceState").mockImplementation((...args) => {
    replaceState(...args);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  mocks.auth.mockResolvedValue(auth);
  mocks.allowed.mockResolvedValue(true);
  mocks.limits.mockResolvedValue({
    name: "Example agent",
    editable: true,
    effective: builtin,
    company: null,
  });
  mocks.capabilities.mockResolvedValue({ status: "not reported", reportedAt: null, items: null });
  mocks.dashboard.mockResolvedValue(dashboardWith(builtin));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function page(search: AgentSearchParams = {}) {
  return (
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      {await AgentPage({ params: Promise.resolve({ uuid: "agent" }), searchParams: Promise.resolve(search) })}
    </NextIntlClientProvider>
  );
}

async function openPage(search: AgentSearchParams = {}) {
  return render(await page(search));
}

const isBefore = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("Agent detail", () => {
  it("loads an allow-listed viewer's summary and opens capabilities first", async () => {
    await openPage({ from: "agents", q: "report" });

    expect(mocks.capabilities).toHaveBeenCalledWith(auth.companyUuid, "agent");
    expect(mocks.dashboard).toHaveBeenCalledWith(auth, undefined, "agent");
    expect(screen.getByRole("heading", { name: "Example agent" })).toBeVisible();
    for (const text of ["Online", "Example owner", "12%", "Partial history"]) {
      expect(screen.getByText(text)).toBeVisible();
    }
    expect(screen.getByText(/^As of/)).toHaveAttribute("datetime", generatedAt);
    expect(screen.getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Not reported")).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to Agents" })).toHaveAttribute("href", "/agents?q=report");
  });

  it("shows usage, then the session graphs, above the tabs without a click", async () => {
    await openPage();

    const usage = screen.getByRole("region", { name: "Token spend and plan limits" });
    const graphs = screen.getByTestId("agent-limits");
    expect(isBefore(usage, graphs)).toBe(true);
    expect(isBefore(graphs, screen.getByRole("tablist"))).toBe(true);
    expect(within(usage).getByRole("cell", { name: "example-model" })).toBeVisible();
    expect(within(usage).getByTestId("coverage-note")).toHaveTextContent("(none reported yet)");
    expect(graphs).toHaveTextContent("State (worst window)");
    expect(graphs).toHaveTextContent("5-hourOK60%Resets in 2 hours");
    expect(graphs).toHaveTextContent("WeeklyNo reading");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Capabilities", "Sessions", "Session limits"]);
  });

  it("opens Sessions from the URL and writes it on a tab change", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/agents/agent?from=agents&tab=sessions");
    await openPage({ from: "agents", tab: "sessions" });

    const sessions = screen.getByRole("tab", { name: "Sessions" });
    expect(sessions).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("link", { name: "Example task" })).toHaveAttribute("href", "/projects/project/tasks/task");
    await user.click(screen.getByRole("tab", { name: "Capabilities" }));
    expect(window.location.search).toBe("?from=agents");
    await user.click(sessions);
    expect(window.location.search).toBe("?from=agents&tab=sessions");
  });

  it("opens Capabilities for an unknown tab", async () => {
    window.history.replaceState(null, "", "/agents/agent?tab=usage");
    await openPage({ tab: "usage" });
    expect(screen.getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
  });

  describe("saving session limits", () => {
    const override = { ...builtin, source: "override", fiveHourSlowPercent: 40, fiveHourStopPercent: 50 };
    const companyDefault = { ...builtin, source: "default", fiveHourSlowPercent: 55, fiveHourStopPercent: 65 };
    const markers = () => within(screen.getByTestId("agent-limits")).getAllByRole("img").slice(0, 2).map((m) => m.getAttribute("aria-label"));

    /** Opens the page on Session limits. The result waits for the page's refresh, then re-renders it as the server would. */
    async function openLimits(before: typeof builtin, after: typeof builtin, company = builtin) {
      const snapshot = (effective: typeof builtin) => ({ name: "Example agent", editable: true, effective, company });
      mocks.dashboard.mockResolvedValue(dashboardWith(before));
      mocks.limits.mockImplementation(async (_uuid: string, change?: unknown) => {
        if (!change) return snapshot(before);
        mocks.dashboard.mockResolvedValue(dashboardWith(after));
        return snapshot(after);
      });
      window.history.replaceState(null, "", "/agents/agent?tab=limits");
      const { rerender } = await openPage({ tab: "limits" });
      return async () => {
        await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
        rerender(await page({ tab: "limits" }));
      };
    }

    it("moves the markers after the agent's limit is saved, not while typing", async () => {
      const user = userEvent.setup();
      const refreshed = await openLimits(builtin, override);
      expect(markers()).toEqual(["Slow at 70% · Source: Default", "Stop at 90% · Source: Default"]);
      const slow = screen.getAllByLabelText("5-hour slow (%)")[0];
      await user.clear(slow);
      await user.type(slow, "40");
      expect(markers()[0]).toBe("Slow at 70% · Source: Default");
      expect(mocks.refresh).not.toHaveBeenCalled();
      await user.click(screen.getAllByRole("button", { name: "Save" })[0]);

      await refreshed();
      expect(markers()).toEqual(["Slow at 40% · Source: Per-agent", "Stop at 50% · Source: Per-agent"]);
      expect(within(screen.getByTestId("agent-limits")).getAllByTestId("limit-state")[0]).toHaveTextContent("Stop");
    });

    it("moves the markers back after the agent's limit is cleared", async () => {
      const user = userEvent.setup();
      const refreshed = await openLimits(override, builtin);
      await user.click(screen.getByRole("button", { name: "Clear" }));
      await refreshed();
      expect(markers()).toEqual(["Slow at 70% · Source: Default", "Stop at 90% · Source: Default"]);
    });

    it("moves the markers after the company default is saved", async () => {
      const user = userEvent.setup();
      const refreshed = await openLimits(builtin, companyDefault);
      await user.click(screen.getAllByRole("button", { name: "Save" })[1]);
      await refreshed();
      expect(markers()).toEqual(["Slow at 55% · Source: Global", "Stop at 65% · Source: Global"]);
    });

    it("keeps unsaved agent values when the company default is saved and the agent has its own limit", async () => {
      const user = userEvent.setup();
      const refreshed = await openLimits(override, override);
      const slow = screen.getAllByLabelText("5-hour slow (%)")[0];
      await user.clear(slow);
      await user.type(slow, "33");
      await user.click(screen.getAllByRole("button", { name: "Save" })[1]);
      await refreshed();
      expect(screen.getByText("Saved")).toBeVisible();
      expect(screen.getAllByLabelText("5-hour slow (%)")[0]).toHaveValue(33);
    });

    it("does not refresh when a save fails", async () => {
      const user = userEvent.setup();
      await openPage({ tab: "limits" });
      mocks.limits.mockResolvedValue(null);
      await user.click(screen.getByRole("tab", { name: "Session limits" }));
      await user.click(screen.getByRole("button", { name: "Save" }));
      await vi.waitFor(() => expect(mocks.limits).toHaveBeenCalledTimes(2));
      expect(mocks.refresh).not.toHaveBeenCalled();
    });
  });

  it("opens limits from Settings and retains unsaved fields through keyboard tab switches", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/agents/agent?from=settings&tab=limits");
    await openPage({ from: "settings", tab: "limits" });

    const limits = screen.getByRole("tab", { name: "Session limits" });
    const capabilities = screen.getByRole("tab", { name: "Capabilities" });
    const input = screen.getByLabelText("Weekly slow (%)");
    expect(limits).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("link", { name: "Back to Settings" })).toHaveAttribute("href", "/settings");
    await user.clear(input);
    await user.type(input, "55");
    await user.click(limits);
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(capabilities).toHaveAttribute("aria-selected", "true");
    expect(window.location.search).toBe("?from=settings");
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(limits).toHaveAttribute("aria-selected", "true");
    expect(window.location.search).toBe("?from=settings&tab=limits");
    expect(input).toHaveValue(55);
  });

  it("selects the URL tab when history restores a cached page without it", async () => {
    window.history.replaceState(null, "", "/agents/agent?from=agents&tab=limits");
    await openPage({ from: "agents" });

    expect(screen.getByRole("tab", { name: "Session limits" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the name and limits and never fetches dashboard data for other viewers", async () => {
    mocks.allowed.mockResolvedValue(false);
    window.history.replaceState(null, "", "/agents/agent?tab=sessions");
    await openPage({ from: "agents", tab: "sessions" });

    expect(mocks.dashboard).not.toHaveBeenCalled();
    expect(mocks.capabilities).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Example agent" })).toBeVisible();
    expect(screen.getByLabelText("Weekly slow (%)")).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText("Example owner")).toBeNull();
    expect(screen.queryByRole("region", { name: "Token spend and plan limits" })).toBeNull();
    expect(screen.queryByTestId("agent-limits")).toBeNull();
    expect(screen.queryByText("Example task")).toBeNull();
    // What the server hands to the client component, and so to the browser.
    const element = await AgentPage({ params: Promise.resolve({ uuid: "agent" }) });
    expect(element.props).toMatchObject({ summary: null, capabilities: null });
    expect(screen.getByRole("link", { name: "Back to Settings" })).toHaveAttribute("href", "/settings");
  });

  it("logs a summary failure and retains capabilities and limits", async () => {
    const error = new Error("summary lookup failed");
    mocks.dashboard.mockRejectedValue(error);
    window.history.replaceState(null, "", "/agents/agent?tab=limits");
    await openPage({ tab: "limits" });

    expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ err: error }), expect.any(String));
    expect(screen.getByRole("heading", { name: "Example agent" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Capabilities" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Session limits" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Weekly slow (%)")).toBeVisible();
    expect(screen.queryByText("Partial history")).toBeNull();
    expect(screen.queryByTestId("agent-limits")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Sessions" })).toBeNull();
  });

  it("opens Capabilities for tab=sessions when the summary can't be read", async () => {
    mocks.dashboard.mockRejectedValue(new Error("summary lookup failed"));
    window.history.replaceState(null, "", "/agents/agent?tab=sessions");
    await openPage({ tab: "sessions" });
    expect(screen.getByRole("tab", { name: "Capabilities" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Not reported")).toBeVisible();
  });
});
